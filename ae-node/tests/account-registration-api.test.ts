// Creating an account through the API, gossip and the proposer.
//
// POST /accounts no longer writes an account. It checks the registration
// (proof of work plus the account key's own signature), queues it, gossips it
// and answers 202 { accountId, pending: true }. A gossiped registration is
// checked and queued the same way. The proposer drains at most
// accounts.max_registrations_per_block into its block, and the account exists
// once that block commits. These tests pin each of those steps.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams, setParam } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { getAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { runTransaction } from '../src/db/connection.js';
import {
  drainAccountRegistrations,
  isAccountRegistrationPending,
  MAX_PENDING_ACCOUNT_REGISTRATIONS,
  MAX_REGISTRATIONS_PER_BLOCK_PARAM,
  registrationPowZeroBits,
  findRegistrationNonce,
  type AccountRegistration,
} from '../src/core/account-registration.js';
import { DEFAULT_NETWORK_ID } from '../src/core/network-id.js';
import { AENode } from '../src/network/node.js';
import { PeerManager } from '../src/network/peer.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import type { IncomingBlockPayload } from '../src/network/block-validator.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';
import {
  commitPendingAccountRegistrations,
  lowerRegistrationPow,
  testRegistration,
  TEST_POW_BITS,
} from './helpers/registration.js';

interface Res { status: number; data: any }

function call(app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const bodyStr = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = bodyStr
        ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bodyStr)) }
        : {};
      const req = http.request(`http://127.0.0.1:${port}${path}`, { method, headers }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          server.close();
          let parsed: unknown = data;
          try { parsed = JSON.parse(data); } catch { /* not JSON */ }
          resolve({ status: res.statusCode!, data: parsed });
        });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initializeSchema(db);
  seedParams(db);
  lowerRegistrationPow(db);
  return db;
}

function body(reg: AccountRegistration): Record<string, unknown> {
  return { type: reg.type, publicKey: reg.publicKey, nonce: reg.nonce, signature: reg.signature, inviteId: reg.inviteId, inviteSignature: reg.inviteSignature };
}

function rowCount(db: DatabaseSync): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number }).n;
}

describe('POST /accounts queues a registration; a block creates the account', () => {
  beforeEach(() => resetRateLimits());

  it('register via the API, commit a block, and the account exists', async () => {
    const db = freshDb();
    db.prepare('UPDATE day_cycle_state SET current_day = 7 WHERE id = 1').run();
    const app = createApp(db);
    const reg = testRegistration(db);
    const before = rowCount(db); // the founder whose invite this uses

    const r = await call(app, 'POST', '/api/v1/accounts', body(reg));
    assert.equal(r.status, 202, JSON.stringify(r.data));
    assert.deepEqual(r.data.data, { accountId: reg.accountId, publicKey: reg.publicKey, type: 'individual', pending: true });
    assert.equal(rowCount(db), before, 'the API writes no account row');

    const waiting = await call(app, 'GET', `/api/v1/accounts/${reg.accountId}`);
    assert.equal(waiting.status, 404);
    assert.equal(waiting.data.error.pending, true, 'a waiting wallet is told to keep waiting');

    const carried = commitPendingAccountRegistrations(db, 1_786_890_000);
    assert.deepEqual(carried.map((x) => x.accountId), [reg.accountId]);

    const got = await call(app, 'GET', `/api/v1/accounts/${reg.accountId}`);
    assert.equal(got.status, 200);
    assert.equal(got.data.data.publicKey, reg.publicKey);
    assert.equal(got.data.data.joinedDay, 7, 'joinedDay is the chain day when the block applied');
    assert.equal(got.data.data.percentHuman, 100, 'a person added by someone counts as a person');
  });

  it('resubmitting is harmless, before and after the block', async () => {
    const db = freshDb();
    const app = createApp(db);
    const reg = testRegistration(db);
    const sent: AccountRegistration[] = [];
    const appWithGossip = createApp(db, { accountBroadcaster: (x) => sent.push(x) });

    assert.equal((await call(app, 'POST', '/api/v1/accounts', body(reg))).status, 202);
    const again = await call(appWithGossip, 'POST', '/api/v1/accounts', body(reg));
    assert.equal(again.status, 202);
    assert.equal(again.data.data.pending, true);
    assert.deepEqual(sent, [reg], 'a retry is gossiped again, exactly the wire registration');
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS n FROM pending_account_registrations').get() as { n: number }).n,
      1,
      'queued once',
    );

    commitPendingAccountRegistrations(db);
    const after = await call(app, 'POST', '/api/v1/accounts', body(reg));
    assert.equal(after.status, 200);
    assert.equal(after.data.data.pending, false);
    assert.equal(after.data.data.alreadyRegistered, true);
    assert.equal(after.data.data.account.id, reg.accountId);
    // Re-sending just the public key of an existing account still answers.
    const keyOnly = await call(app, 'POST', '/api/v1/accounts', { type: 'individual', publicKey: reg.publicKey });
    assert.equal(keyOnly.status, 200);
  });

  it('refuses a new account without the proofs', async () => {
    const db = freshDb();
    const app = createApp(db);
    const kp = generateKeyPair();
    const r = await call(app, 'POST', '/api/v1/accounts', { type: 'individual', publicKey: kp.publicKey });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, 'REGISTRATION_PROOF_REQUIRED');
    assert.match(r.data.error.message, /8 leading zero bits/);
    assert.equal(rowCount(db), 0);
  });

  it('refuses too little proof of work', async () => {
    const db = freshDb();
    const app = createApp(db);
    const reg = testRegistration(db);
    let weak = 0;
    while (registrationPowZeroBits(DEFAULT_NETWORK_ID, reg.publicKey, reg.signature, weak) >= 4) weak++;
    const r = await call(app, 'POST', '/api/v1/accounts', { ...body(reg), nonce: weak });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, 'INVALID_POW');
    assert.equal(isAccountRegistrationPending(db, reg.accountId), false);
  });

  it('refuses a signature by another key', async () => {
    const db = freshDb();
    const app = createApp(db);
    const mine = testRegistration(db);
    const theirs = testRegistration(db);
    // Fresh work over the swapped signature, so it gets as far as the signature check.
    const nonce = findRegistrationNonce(DEFAULT_NETWORK_ID, mine.publicKey, theirs.signature, TEST_POW_BITS);
    const r = await call(app, 'POST', '/api/v1/accounts', { ...body(mine), signature: theirs.signature, nonce });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, 'INVALID_SIGNATURE');
    assert.equal(isAccountRegistrationPending(db, mine.accountId), false);
  });

  it('accepts an upper-case key by checking the proofs over the lowercase form', async () => {
    const db = freshDb();
    const reg = testRegistration(db);
    const r = await call(createApp(db), 'POST', '/api/v1/accounts', { ...body(reg), publicKey: reg.publicKey.toUpperCase() });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    assert.equal(r.data.data.accountId, reg.accountId);
  });

  it('answers 503 when the queue is full', async () => {
    const db = freshDb();
    const insert = db.prepare(
      'INSERT INTO pending_account_registrations (account_id, registration_json, created_at) VALUES (?, ?, 0)',
    );
    runTransaction(db, () => {
      for (let i = 0; i < MAX_PENDING_ACCOUNT_REGISTRATIONS; i++) insert.run(`filler-${i}`, '{}');
    });
    const r = await call(createApp(db), 'POST', '/api/v1/accounts', body(testRegistration(db)));
    assert.equal(r.status, 503);
    assert.equal(r.data.error.code, 'REGISTRATION_QUEUE_FULL');
  });

  it('GET /status says what a registration needs', async () => {
    const db = freshDb();
    setParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 9);
    const r = await call(createApp(db), 'GET', '/api/v1/status');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.accountRegistration, { powBits: 8, basePowBits: 8, maxPerBlock: 9 });
    assert.equal(r.data.genesisHash, 'no-genesis', 'block 0 hash; this test database has none');
  });
});

describe('gossiped registrations are queued, never written', () => {
  function node() {
    const chain = freshValidatorDb(makeValidator('validator-1'));
    lowerRegistrationPow(chain.db);
    const n = new AENode(chain.db, {
      nodeId: 'validator-1',
      genesisHash: 'g',
      networkId: 'ae-test',
      p2pPort: 0,
      identity: makeValidator('observer').identity,
      validatorSet: chain.set,
    });
    return { db: chain.db, node: n };
  }

  it('a valid gossiped registration is queued and creates no row', () => {
    const { db, node: n } = node();
    const reg = testRegistration(db);
    const before = rowCount(db);
    n.peerManager.emit('account:received', reg, 'peer-1');
    assert.equal(getAccount(db, reg.accountId), null, 'gossip does not create a row');
    assert.equal(rowCount(db), before);
    assert.equal(isAccountRegistrationPending(db, reg.accountId), true, 'queued for the next block this node proposes');
  });

  it('a gossiped registration with a bad proof is dropped', () => {
    const { db, node: n } = node();
    const reg = testRegistration(db);
    const other = testRegistration(db);
    n.peerManager.emit('account:received', { ...reg, signature: other.signature }, 'peer-1');
    n.peerManager.emit('account:received', { ...other, nonce: other.nonce + 1, signature: other.signature, joinedDay: 1 }, 'peer-1');
    n.peerManager.emit('account:received', null, 'peer-1');
    assert.equal(isAccountRegistrationPending(db, reg.accountId), false);
    assert.equal(isAccountRegistrationPending(db, other.accountId), false);
    assert.equal(getAccount(db, reg.accountId), null);
  });
});

describe('the proposer takes at most the per-block cap', () => {
  function producerWith(regs: () => AccountRegistration[]) {
    const v = makeValidator('validator-1');
    const chain = freshValidatorDb(v);
    lowerRegistrationPow(chain.db);
    const producer = new BftBlockProducer({
      db: chain.db,
      peerManager: new PeerManager(v.identity, v.accountId, 'accounts-cap'),
      validatorSet: chain.set,
      localValidator: { accountId: v.accountId, publicKey: v.identity.publicKey, secretKey: v.identity.secretKey, vrfSecretKey: v.vrfSecretKey },
      day: 1,
      pendingAccountRegistrations: regs,
    });
    // Private methods, reached directly so the test needs no running rounds.
    const p = producer as unknown as {
      buildCandidateBlock(height: number, round: number): string;
      validateStashedBlock(hash: string): { valid: boolean; error?: string };
      stash: Map<string, { payload: IncomingBlockPayload }>;
    };
    return { db: chain.db, p };
  }

  it('drains the queue up to the cap and the block passes its own vote gate', () => {
    let db!: DatabaseSync;
    const { db: d, p } = producerWith(() => drainAccountRegistrations(db));
    db = d;
    setParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 2);
    const regs = [testRegistration(db), testRegistration(db), testRegistration(db)];
    for (const r of regs) {
      db.prepare(
        'INSERT INTO pending_account_registrations (account_id, registration_json, created_at) VALUES (?, ?, 0)',
      ).run(r.accountId, JSON.stringify(r));
    }
    const hash = p.buildCandidateBlock(1, 0);
    const carried = p.stash.get(hash)!.payload.accountRegistrations!;
    assert.deepEqual(carried.map((r) => r.accountId), [regs[0].accountId, regs[1].accountId]);
    const verdict = p.validateStashedBlock(hash);
    assert.equal(verdict.valid, true, verdict.error);
    assert.equal(getAccount(db, regs[0].accountId), null, 'the dry run rolled back');
  });

  it('slices an over-long queue, and a block over the cap fails the vote gate', () => {
    let db!: DatabaseSync;
    let regs: AccountRegistration[] = [];
    const { db: d, p } = producerWith(() => regs);
    db = d;
    regs = [testRegistration(db), testRegistration(db), testRegistration(db)];
    setParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 2);
    assert.equal(p.stash.get(p.buildCandidateBlock(1, 0))!.payload.accountRegistrations!.length, 2, 'proposer never ships more');

    // A block built under a cap of 3, judged by a validator whose cap is 2.
    setParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 3);
    const big = p.buildCandidateBlock(1, 0);
    assert.equal(p.stash.get(big)!.payload.accountRegistrations!.length, 3);
    setParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 2);
    const verdict = p.validateStashedBlock(big);
    assert.equal(verdict.valid, false);
    assert.match(verdict.error ?? '', /at most 2/);
  });
});
