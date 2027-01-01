// December 2026, second pass over the lanes: one describe per finding.
//
//   2. a registration sent to a node that never proposes said "pending"
//      forever;
//   6. the proposer judged registrations and panel ops at its own clock, not
//      the block's timestamp;
//
// (5, 7 and 9 were about points taken for signing twice, which no longer
// happens: double-sign-slashing.test.ts. 1, 3 and 4 were about the panel
// queue, duplicate evidence files and the evidence disk, which went with
// verification reviews: the add chain replaced them.)

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:http';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
import {
  ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC,
  isAccountRegistrationPending,
  maintainAccountRegistrationQueue,
  registrationDropFor,
  registrationPowZeroBits,
  REGISTRATION_REGOSSIP_EVERY_SEC,
  REGISTRATION_RELAY_WINDOW_SEC,
  submitAccountRegistration,
  type AccountRegistration,
} from '../src/core/account-registration.js';
import { AENode } from '../src/network/node.js';
import { PeerManager } from '../src/network/peer.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import type { IncomingBlockPayload } from '../src/network/block-validator.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';
import { lowerRegistrationPow, testRegistration } from './helpers/registration.js';

const T0 = 1_786_890_000;
const PEER_A = `peer:${'a1'.repeat(32)}` as const;
const PEER_B = `peer:${'b2'.repeat(32)}` as const;

// ── Fixtures ──────────────────────────────────────────────────────────

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initializeSchema(db);
  seedParams(db);
  lowerRegistrationPow(db);
  return db;
}

function storedRegistration(db: DatabaseSync, accountId: string): { reg: AccountRegistration; created_at: number; source: string } {
  const row = db
    .prepare('SELECT registration_json, created_at, source FROM pending_account_registrations WHERE account_id = ?')
    .get(accountId) as { registration_json: string; created_at: number; source: string };
  return { reg: JSON.parse(row.registration_json) as AccountRegistration, created_at: Number(row.created_at), source: row.source };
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

async function startApp(db: DatabaseSync, opts: Parameters<typeof createApp>[1] = {}): Promise<string> {
  resetRateLimits();
  server = createServer(createApp(db, opts));
  const port: number = await new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port));
  });
  return `http://127.0.0.1:${port}`;
}

// ── 2. Registration queue ─────────────────────────────────────────────

describe('registrations never wait forever (finding 2)', () => {
  it('a registration no block takes is dropped after its hour, and the status route says why', async () => {
    const db = freshDb();
    const kp = generateKeyPair();
    const reg = testRegistration(db, kp);
    assert.equal(submitAccountRegistration(db, reg, 'local', T0), 'queued');
    assert.deepEqual(maintainAccountRegistrationQueue(db, T0 + 30), { dropped: 0, resend: [] }, 'just sent: nothing to do');
    const resent = maintainAccountRegistrationQueue(db, T0 + REGISTRATION_REGOSSIP_EVERY_SEC);
    assert.deepEqual(resent.resend.map((r) => r.accountId), [reg.accountId], 'quiet for a minute: sent to peers again');
    assert.equal(maintainAccountRegistrationQueue(db, T0 + ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC).dropped, 1);
    assert.equal(isAccountRegistrationPending(db, reg.accountId), false);
    assert.equal(registrationDropFor(db, reg.accountId)?.reason, 'expired');

    const base = await startApp(db);
    const res = await fetch(`${base}/api/v1/accounts/${reg.accountId}`);
    const body = (await res.json()) as { error: { code: string; pending: boolean; dropped?: { reason: string; message: string } } };
    assert.equal(res.status, 404);
    assert.equal(body.error.pending, false);
    assert.equal(body.error.dropped?.reason, 'expired');
    assert.match(body.error.dropped?.message ?? '', /Send a fresh one/);

    // The wallet sends a fresh one: queued again, and the note goes.
    assert.equal(submitAccountRegistration(db, testRegistration(db, kp), 'local', T0 + ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC + 5), 'queued');
    assert.equal(registrationDropFor(db, reg.accountId), null);
  });

  it('a registration a busier hour no longer accepts is dropped as too little work', () => {
    const db = freshDb();
    const reg = testRegistration(db);
    submitAccountRegistration(db, reg, 'local', T0);
    const bits = registrationPowZeroBits(chainDomain(db).networkId, reg.publicKey, reg.signature, reg.nonce);
    lowerRegistrationPow(db, bits + 1);
    assert.equal(maintainAccountRegistrationQueue(db, T0 + 5).dropped, 1);
    assert.equal(registrationDropFor(db, reg.accountId)?.reason, 'weak_pow');
  });

  it("the re-send takes this node's own users first and paces itself", () => {
    const db = freshDb();
    const fromPeer1 = testRegistration(db);
    const fromPeer2 = testRegistration(db);
    const local = testRegistration(db);
    submitAccountRegistration(db, fromPeer1, PEER_A, T0);
    submitAccountRegistration(db, fromPeer2, PEER_B, T0);
    submitAccountRegistration(db, local, 'local', T0);
    const at = T0 + REGISTRATION_REGOSSIP_EVERY_SEC;
    assert.deepEqual(
      maintainAccountRegistrationQueue(db, at, 2).resend.map((r) => r.accountId),
      [local.accountId, fromPeer1.accountId],
    );
    assert.deepEqual(maintainAccountRegistrationQueue(db, at + 1, 2).resend.map((r) => r.accountId), [fromPeer2.accountId]);
    assert.deepEqual(maintainAccountRegistrationQueue(db, at + 2, 2).resend, [], 'each one waits another minute');
  });

  it('a fresh registration from the wallet takes the old one\'s place; one from gossip is passed on', () => {
    const db = freshDb();
    const kp = generateKeyPair();
    const first = testRegistration(db, kp);
    const second = testRegistration(db, kp);
    const third = testRegistration(db, kp);
    assert.notEqual(first.signature, second.signature, 'each signing is randomized');
    assert.equal(submitAccountRegistration(db, first, 'local', T0), 'queued');
    // Gossip passes a fresh one on once ours has waited the relay window
    // (registration-relay-cap.test.ts covers the cap itself).
    const later = T0 + REGISTRATION_RELAY_WINDOW_SEC;
    assert.equal(submitAccountRegistration(db, second, PEER_A, later), 'relayed');
    assert.equal(storedRegistration(db, first.accountId).reg.signature, first.signature, 'ours stays');
    assert.equal(submitAccountRegistration(db, third, 'local', later + 5), 'queued');
    const held = storedRegistration(db, first.accountId);
    assert.equal(held.reg.signature, third.signature);
    assert.equal(held.created_at, later + 5, 'the hour starts again');
    assert.equal(held.source, 'local');
  });

  it('gossip passes a fresh registration on even when this node holds an older one', () => {
    const { db, node } = gossipNode();
    const kp = generateKeyPair();
    const first = testRegistration(db, kp);
    // Ours has waited the relay window (the wallet makes a fresh one only after a minute).
    assert.equal(submitAccountRegistration(db, first, 'local', Math.floor(Date.now() / 1000) - REGISTRATION_RELAY_WINDOW_SEC), 'queued');
    let relayed = 0;
    node.peerManager.emit('account:received', testRegistration(db, kp), 'some-peer', 'd4'.repeat(32), () => relayed++);
    assert.equal(relayed, 1);
    assert.equal(storedRegistration(db, first.accountId).reg.signature, first.signature);
    node.peerManager.emit('account:received', first, 'some-peer', 'd4'.repeat(32), () => relayed++);
    assert.equal(relayed, 1, 'the same one again is not passed on');
  });

  it('a waiting registration that expired is replaced by the same one sent again', () => {
    const db = freshDb();
    const reg = testRegistration(db);
    submitAccountRegistration(db, reg, 'local', T0);
    assert.equal(submitAccountRegistration(db, reg, 'local', T0 + 10), 'already_queued');
    assert.equal(submitAccountRegistration(db, reg, 'local', T0 + ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC), 'queued');
    assert.equal(storedRegistration(db, reg.accountId).created_at, T0 + ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC);
  });
});

// ── 6. The block's own timestamp ──────────────────────────────────────

describe("the proposer judges queued work at the block's timestamp (finding 6)", () => {
  it('passes the timestamp of the block it is building to the registration, standing order and add-chain drains', () => {
    // (The panel drain was checked here too; that lane is closed and the
    // proposer never fills it: core/consensus/closed-lanes.ts.)
    const v = makeValidator('validator-1');
    const chain = freshValidatorDb(v);
    const seen: { regs?: number; standing?: number; human?: number; humanHeight?: number } = {};
    const producer = new BftBlockProducer({
      db: chain.db,
      peerManager: new PeerManager(v.identity, v.accountId, 'lanes2-timestamp'),
      validatorSet: chain.set,
      localValidator: { accountId: v.accountId, publicKey: v.identity.publicKey, secretKey: v.identity.secretKey, vrfSecretKey: v.vrfSecretKey },
      day: 1,
      pendingAccountRegistrations: (ts) => {
        seen.regs = ts;
        return [];
      },
      pendingStandingOperations: (ts) => {
        seen.standing = ts;
        return [];
      },
      pendingHumanOperations: (ts, height) => {
        seen.human = ts;
        seen.humanHeight = height;
        return [];
      },
    });
    const p = producer as unknown as {
      buildCandidateBlock(height: number, round: number): string;
      stash: Map<string, { payload: IncomingBlockPayload }>;
    };
    const hash = p.buildCandidateBlock(1, 0);
    const ts = p.stash.get(hash)!.payload.timestamp;
    assert.equal(typeof ts, 'number');
    assert.equal(seen.regs, ts);
    assert.equal(seen.standing, ts);
    assert.equal(seen.human, ts);
    assert.equal(seen.humanHeight, 1);
  });
});
