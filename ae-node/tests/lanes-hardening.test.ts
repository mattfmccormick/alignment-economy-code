// December 2026 hardening of the account-registration, verification-panel and
// evidence-file lanes, one describe per finding of the adversarial review:
//
//   1. a registration made the node verify an ML-DSA signature before anything
//      cheap, even for an account that already existed or was already queued;
//   2. registrations could be flooded at a fixed, cheap difficulty, and one
//      peer could fill the whole queue;
//   3. evidence uploads went into the consensus database with no node-wide
//      limit, from anyone;
//   5. op signatures and derived ids named the network id but not the genesis
//      block, so an op could be replayed on another chain with the same id.
//
// Findings 4, 6 and 7 (panel rules at gossip and apply, evidence cleanup, files
// kept for open reviews) went with verification reviews and the evidence file
// store: the add chain replaced them, and the panel lane is closed
// (core/consensus/closed-lanes.ts: still checked in a block, never applied).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { initializeSchema, SCHEMA_VERSION } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { runTransaction } from '../src/db/connection.js';
import { type ChainDomain } from '../src/core/chain-domain.js';
import { DEFAULT_NETWORK_ID } from '../src/core/network-id.js';
import { UnavailableError, ValidationError } from '../src/core/errors.js';
import type { AccountType } from '../src/core/types.js';
import {
  applyAccountRegistration,
  blockAccountRegistrationsProblem,
  drainAccountRegistrations,
  extraRegistrationPowBits,
  findRegistrationNonce,
  MAX_PENDING_REGISTRATIONS_PER_PEER,
  PEER_REGISTRATION_QUEUE_LIMIT,
  queueAccountRegistration,
  REGISTRATION_POW_MAX_EXTRA_BITS,
  REGISTRATION_POW_TARGET_PER_WINDOW,
  REGISTRATION_POW_WINDOW_SEC,
  registrationPowBits,
  registrationPowZeroBits,
  registrationSignatureProblem,
  registrationWorkProblem,
  requiredRegistrationPowBits,
  signAccountRegistration,
  submitAccountRegistration,
  type AccountRegistration,
} from '../src/core/account-registration.js';
import { applyBlockAccountRegistrations } from '../src/core/consensus/apply-operations.js';
import { deriveMinerId, signMinerRegister, verifyMinerOperation } from '../src/mining/miner-operation.js';
import { signPanelCreate, signVouchCreate, verifyPanelOperation, verifyVouchOperation } from '../src/core/consensus/closed-lanes.js';
import { deriveProductId, signProductRegister, verifyTaggingOperation } from '../src/tagging/tagging-operation.js';
import { AENode } from '../src/network/node.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';
import { lowerRegistrationPow, testRegistration, TEST_POW_BITS } from './helpers/registration.js';

const T0 = 1_786_890_000;

// ── Fixtures ──────────────────────────────────────────────────────────

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initializeSchema(db);
  seedParams(db);
  lowerRegistrationPow(db);
  return db;
}

interface Party {
  id: string;
  pub: string;
  priv: string;
}

/** A key pair, and its account on `db` when one is given. */
function party(db?: DatabaseSync, type: AccountType = 'individual', percentHuman = 0): Party {
  const kp = generateKeyPair();
  if (db) createAccount(db, type, 1, percentHuman, kp.publicKey);
  return { id: deriveAccountId(kp.publicKey), pub: kp.publicKey, priv: kp.privateKey };
}

/** `n` accounts that joined at `atSec` (only created_at matters to the difficulty). */
function addJoiners(db: DatabaseSync, n: number, atSec: number): void {
  const stmt = db.prepare("INSERT INTO accounts (id, public_key, type, created_at) VALUES (?, ?, 'individual', ?)");
  runTransaction(db, () => {
    for (let i = 0; i < n; i++) {
      const tag = `${atSec}-${i}-${randomBytes(4).toString('hex')}`;
      stmt.run(`joiner-${tag}`, `pk-${tag}`, atSec);
    }
  });
}

/** `n` placeholder rows in the registration queue, filed under `source`. */
function fillRegistrationQueue(db: DatabaseSync, source: string, n: number): void {
  const stmt = db.prepare(
    "INSERT INTO pending_account_registrations (account_id, registration_json, created_at, source) VALUES (?, '{}', 0, ?)",
  );
  runTransaction(db, () => {
    for (let i = 0; i < n; i++) stmt.run(`fill-${source}-${i}-${randomBytes(4).toString('hex')}`, source);
  });
}

function queuedCount(db: DatabaseSync): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM pending_account_registrations').get() as { n: number }).n);
}

/** The registration with a forged signature (right shape, wrong bytes) and real proof of work over it. */
function forgeSignature(reg: AccountRegistration): AccountRegistration {
  const signature = randomBytes(3309).toString('hex');
  return { ...reg, signature, nonce: findRegistrationNonce(DEFAULT_NETWORK_ID, reg.publicKey, signature, TEST_POW_BITS) };
}

/** The registration with a nonce whose work is exactly `bits` leading zero bits. */
function exactWork(reg: AccountRegistration, bits: number): AccountRegistration {
  let nonce = 0;
  while (registrationPowZeroBits(DEFAULT_NETWORK_ID, reg.publicKey, reg.signature, nonce) !== bits) nonce++;
  return { ...reg, nonce };
}

/** A gossip-receiving node over a one-validator chain. */
function gossipNode() {
  const chain = freshValidatorDb(makeValidator('validator-1'));
  lowerRegistrationPow(chain.db);
  const node = new AENode(chain.db, {
    nodeId: 'validator-1',
    genesisHash: 'g',
    networkId: 'ae-test',
    p2pPort: 0,
    identity: makeValidator('observer').identity,
    validatorSet: chain.set,
  });
  return { db: chain.db, node };
}

let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

async function startApp(db: DatabaseSync): Promise<string> {
  resetRateLimits();
  server = createServer(createApp(db, {}));
  const port: number = await new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port));
  });
  return `http://127.0.0.1:${port}`;
}

// ── 1. Registration: cheap checks before any signature work ───────────

describe('registration: nothing expensive before the cheap checks (finding 1)', () => {
  it('the proof of work covers the signature, so a new signature needs new work before anyone checks it', () => {
    const db = freshDb();
    const reg = testRegistration(db, generateKeyPair(), { powBits: 12 });
    assert.equal(registrationWorkProblem(reg, DEFAULT_NETWORK_ID, 12), null);
    // The same nonce with a forged signature: refused by a few hashes.
    const swapped = { ...reg, signature: randomBytes(3309).toString('hex') };
    assert.equal(registrationWorkProblem(swapped, DEFAULT_NETWORK_ID, 12)?.code, 'INVALID_POW');
  });

  it('an account already queued or already on chain is answered before its signature is checked', () => {
    const db = freshDb();
    const reg = testRegistration(db);
    const forged = forgeSignature(reg);
    // Control: for an account nobody has, the forged signature is refused.
    assert.throws(
      () => submitAccountRegistration(db, forgeSignature(testRegistration(db))),
      (e: unknown) => e instanceof ValidationError && e.code === 'INVALID_SIGNATURE',
    );
    assert.equal(submitAccountRegistration(db, reg), 'queued');
    assert.equal(submitAccountRegistration(db, reg), 'already_queued', 'the same registration again: no signature check');
    // A different one for an account already queued may take the old one's
    // place (a fresh registration from the wallet), so it is checked like a
    // new one: its own proof of work first, and only then the signature.
    assert.throws(
      () => submitAccountRegistration(db, exactWork(forged, 0)),
      (e: unknown) => e instanceof ValidationError && e.code === 'INVALID_POW',
    );
    assert.throws(
      () => submitAccountRegistration(db, forged),
      (e: unknown) => e instanceof ValidationError && e.code === 'INVALID_SIGNATURE',
    );
    assert.equal(
      JSON.parse((db.prepare('SELECT registration_json FROM pending_account_registrations WHERE account_id = ?').get(reg.accountId) as { registration_json: string }).registration_json).signature,
      reg.signature,
      'the good registration is still the one waiting',
    );
    runTransaction(db, () => applyBlockAccountRegistrations(db, drainAccountRegistrations(db), T0, 1));
    assert.ok(getAccount(db, reg.accountId));
    assert.equal(submitAccountRegistration(db, forged), 'exists', 'no signature check for an existing account');
    assert.equal(applyAccountRegistration(db, forged, T0 + 10), false, 'apply answers an existing account without a signature check');
  });

  it('a forged signature sent again is refused from memory', () => {
    const db = freshDb();
    const bad = forgeSignature(testRegistration(db));
    assert.throws(() => submitAccountRegistration(db, bad), (e: unknown) => e instanceof ValidationError && !/already refused/.test(e.message));
    assert.throws(() => submitAccountRegistration(db, bad), /already refused/);
  });
});

// ── 2. Registration floods ────────────────────────────────────────────

describe('registration floods (finding 2)', () => {
  it("the difficulty rises a bit each time the last hour's sign-ups double past the target", () => {
    const db = freshDb();
    const base = registrationPowBits(db);
    assert.equal(requiredRegistrationPowBits(db, T0), base);
    addJoiners(db, REGISTRATION_POW_TARGET_PER_WINDOW, T0 - 60);
    assert.equal(requiredRegistrationPowBits(db, T0), base, 'up to the target, no extra work');
    addJoiners(db, 1, T0 - 60);
    assert.equal(requiredRegistrationPowBits(db, T0), base + 1);
    addJoiners(db, REGISTRATION_POW_TARGET_PER_WINDOW, T0 - 60);
    assert.equal(requiredRegistrationPowBits(db, T0), base + 2);
    assert.equal(requiredRegistrationPowBits(db, T0 + REGISTRATION_POW_WINDOW_SEC), base, 'an hour later it is calm again');
    assert.equal(extraRegistrationPowBits(Number.MAX_SAFE_INTEGER), REGISTRATION_POW_MAX_EXTRA_BITS, 'capped');
  });

  it('in a busy hour a block with only calm-hour work is invalid, and apply skips it the same way', () => {
    const db = freshDb();
    const reg = exactWork(testRegistration(db), TEST_POW_BITS);
    addJoiners(db, REGISTRATION_POW_TARGET_PER_WINDOW + 1, T0 - 60);
    assert.match(blockAccountRegistrationsProblem(db, [reg], T0) ?? '', /proof of work too weak/);
    runTransaction(db, () => applyBlockAccountRegistrations(db, [reg], T0, 1));
    assert.equal(getAccount(db, reg.accountId), null, 'skipped on every node');
    assert.equal(blockAccountRegistrationsProblem(db, [reg], T0 + REGISTRATION_POW_WINDOW_SEC + 60), null, 'enough once calm');
  });

  it('GET /status says how much work a registration needs right now', async () => {
    const db = freshDb();
    const base = registrationPowBits(db);
    addJoiners(db, REGISTRATION_POW_TARGET_PER_WINDOW + 1, Math.floor(Date.now() / 1000) - 10);
    const url = await startApp(db);
    const st = (await (await fetch(`${url}/api/v1/status`)).json()) as {
      accountRegistration: { powBits: number; basePowBits: number };
    };
    assert.equal(st.accountRegistration.powBits, base + 1);
    assert.equal(st.accountRegistration.basePowBits, base);
  });

  it("the proposer takes this node's own users first, then one from each peer in turn", () => {
    const db = freshDb();
    const regs = Array.from({ length: 5 }, () => testRegistration(db));
    queueAccountRegistration(db, regs[0], 'peer:a');
    queueAccountRegistration(db, regs[1], 'peer:a');
    queueAccountRegistration(db, regs[2], 'peer:a');
    queueAccountRegistration(db, regs[3], 'peer:b');
    queueAccountRegistration(db, regs[4], 'local');
    const picked = drainAccountRegistrations(db, 3).map((r) => r.accountId);
    assert.deepEqual(picked, [regs[4].accountId, regs[0].accountId, regs[3].accountId]);
  });

  it("one peer cannot take the whole queue, and gossip leaves room for this node's own users", () => {
    const db = freshDb();
    fillRegistrationQueue(db, 'peer:a', MAX_PENDING_REGISTRATIONS_PER_PEER);
    // Refused for its share before its (forged) signature is ever looked at.
    assert.throws(
      () => submitAccountRegistration(db, forgeSignature(testRegistration(db)), 'peer:a'),
      (e: unknown) => e instanceof UnavailableError && e.code === 'REGISTRATION_QUEUE_FULL',
    );
    assert.equal(submitAccountRegistration(db, testRegistration(db), 'peer:b'), 'queued');
    fillRegistrationQueue(db, 'peer:c', PEER_REGISTRATION_QUEUE_LIMIT - queuedCount(db));
    assert.throws(() => submitAccountRegistration(db, testRegistration(db), 'peer:d'), UnavailableError);
    assert.equal(submitAccountRegistration(db, testRegistration(db), 'local'), 'queued', 'the API still gets in');
  });

  it('a gossiped registration counts against its sender only when that sender is a connected peer', () => {
    const { db, node } = gossipNode();
    const reg = testRegistration(db);
    // 'peer-1' is just a name in the message: nobody by that id is connected.
    node.peerManager.emit('account:received', reg, 'peer-1');
    const row = db.prepare('SELECT source FROM pending_account_registrations WHERE account_id = ?').get(reg.accountId) as
      | { source: string }
      | undefined;
    assert.equal(row?.source, 'peer:unknown');
  });
});

// ── 3. Evidence storage ───────────────────────────────────────────────

describe('evidence storage (finding 3)', () => {
  // The evidence file store went with verification reviews (the add chain
  // replaced them). What is left is the schema: the consensus database never
  // holds files.
  it('the consensus database has no evidence table', () => {
    const db = freshDb();
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'evidence_files'").get(), undefined);
  });

  it('upgrading drops the old evidence table from the consensus database', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    db.exec('CREATE TABLE evidence_files (account_id TEXT, hash TEXT, data BLOB); UPDATE schema_version SET version = 27');
    initializeSchema(db);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'evidence_files'").get(), undefined);
    assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION);
  });
});

// ── 5. Cross-chain replay ─────────────────────────────────────────────

describe('ops signed for one chain are worthless on another (finding 5)', () => {
  const A: ChainDomain = { networkId: 'ae-local', genesisHash: 'a'.repeat(64) };
  const B: ChainDomain = { networkId: 'ae-local', genesisHash: 'b'.repeat(64) }; // same network id, other genesis
  const C: ChainDomain = { networkId: 'ae-other', genesisHash: 'a'.repeat(64) };

  it('vouch, miner, panel and tag signatures verify only on the chain they were signed for', () => {
    const p = party();
    const q = party();
    const vouch = signVouchCreate({ domain: A, voucherId: p.id, vouchedId: q.id, stakePercent: 5, timestamp: T0, voucherPrivateKey: p.priv });
    const miner = signMinerRegister({ domain: A, accountId: p.id, timestamp: T0, accountPrivateKey: p.priv });
    const panel = signPanelCreate({ domain: A, accountId: p.id, timestamp: T0, accountPrivateKey: p.priv });
    const tag = signProductRegister({ domain: A, accountId: p.id, name: 'chair', category: 'furniture', timestamp: T0, accountPrivateKey: p.priv });
    const checks: Array<[string, (d: ChainDomain) => boolean]> = [
      ['vouch', (d) => verifyVouchOperation(vouch, p.pub, d)],
      ['miner', (d) => verifyMinerOperation(miner, p.pub, d)],
      ['panel', (d) => verifyPanelOperation(panel, p.pub, d)],
      ['tag', (d) => verifyTaggingOperation(tag, p.pub, d)],
    ];
    for (const [lane, verify] of checks) {
      assert.equal(verify(A), true, `${lane} verifies on its own chain`);
      assert.equal(verify(B), false, `${lane} does not verify on another chain with the same network id`);
      assert.equal(verify(C), false, `${lane} does not verify on another network`);
    }
  });

  it('a registration signed for one chain does not verify on another with the same network id', () => {
    const kp = generateKeyPair();
    const reg = signAccountRegistration({ domain: A, publicKey: kp.publicKey, privateKey: kp.privateKey, powBits: 4 });
    assert.equal(registrationSignatureProblem(reg, A), null);
    assert.equal(registrationSignatureProblem(reg, B)?.code, 'INVALID_SIGNATURE');
  });

  it('ids derived from an op differ between chains', () => {
    // (Vouch and panel ids went with those lanes: nothing applies them now.)
    const p = party();
    const miner = signMinerRegister({ domain: A, accountId: p.id, timestamp: T0, accountPrivateKey: p.priv });
    const tag = signProductRegister({ domain: A, accountId: p.id, name: 'chair', category: 'furniture', timestamp: T0, accountPrivateKey: p.priv });
    assert.notEqual(deriveMinerId(miner, A), deriveMinerId(miner, B));
    assert.notEqual(deriveProductId(tag, A), deriveProductId(tag, B));
  });
});
