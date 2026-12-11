// December 2026, second pass over the lanes: one describe per finding.
//
//   1. one cap for every panel op type, so a flood of cheap requests could
//      keep miners' scores out of the queue, and gossiped requests had no
//      per-peer share;
//   2. a registration sent to a node that never proposes said "pending"
//      forever;
//   3. the duplicate-file rule was checked when a review was requested, not
//      when it completed;
//   4. throwaway accounts could fill the evidence disk for everyone;
//   5. evidence slashed unbonding stake from a seat taken after the offense;
//   6. the proposer judged registrations and panel ops at its own clock, not
//      the block's timestamp;
//   7. the last validator could be slashed again and again for one fault;
//   9. a slash was logged as a court burn, though the points go to the fee
//      pool (the log type is checked in phase41.test.ts).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { runTransaction } from '../src/db/connection.js';
import { chainDomain } from '../src/core/chain-domain.js';
import type { AccountType } from '../src/core/types.js';
import { PRECISION } from '../src/core/constants.js';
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
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import { applyMinerOperation, signMinerRegister } from '../src/mining/miner-operation.js';
import {
  derivePanelId,
  drainPanelOperations,
  enqueuePanelOperation,
  MAX_PANEL_CREATES_PER_BLOCK,
  MAX_PENDING_PANEL_CREATES_PER_PEER,
  MAX_PENDING_PANEL_OPERATIONS,
  PANEL_WITHDRAW_COOLDOWN_SEC,
  PEER_PANEL_CREATE_QUEUE_LIMIT,
  panelOperationProblem,
  panelQueueProblem,
  signPanelCreate,
  signPanelScore,
  signPanelWithdraw,
  type PanelOperation,
} from '../src/verification/panel-operation.js';
import { verificationStore } from '../src/verification/panel.js';
import {
  EVIDENCE_DRAFT_RETENTION_SEC,
  EVIDENCE_MAX_BYTES_PER_SOURCE,
  EvidenceRejected,
  EvidenceStore,
  evidenceChainView,
  evidenceStoreFor,
  storeEvidenceDraft,
  sweepOrphanEvidence,
} from '../src/verification/evidence-files.js';
import { AENode } from '../src/network/node.js';
import { PeerManager } from '../src/network/peer.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import type { IncomingBlockPayload } from '../src/network/block-validator.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { signValidatorChangeDeregister, signValidatorChangeRegister } from '../src/core/consensus/validator-change.js';
import { listUnbonding } from '../src/core/consensus/unbonding.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';
import { makeNetwork, openNode, commitOnAll, doubleVote, GENESIS_TS } from './helpers/lane-chain.js';
import { lowerRegistrationPow, testRegistration } from './helpers/registration.js';
import { signedBody } from './helpers/auth.js';

const T0 = 1_786_890_000;
const HOST = 'https://node.example.org';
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

interface Party {
  id: string;
  pub: string;
  priv: string;
}

function party(db?: DatabaseSync, type: AccountType = 'individual', percentHuman = 0): Party {
  const kp = generateKeyPair();
  if (db) createAccount(db, type, 1, percentHuman, kp.publicKey);
  return { id: deriveAccountId(kp.publicKey), pub: kp.publicKey, priv: kp.privateKey };
}

/** `n` placeholder rows of `opType` in the panel queue, filed under `source`. */
function fillPanelQueue(db: DatabaseSync, opType: PanelOperation['type'], source: string, n: number): void {
  const stmt = db.prepare(
    `INSERT INTO pending_panel_operations (account_id, op_json, created_at, panel_id, op_key, op_type, source)
     VALUES (?, '{}', 0, NULL, ?, ?, ?)`,
  );
  runTransaction(db, () => {
    for (let i = 0; i < n; i++) {
      const tag = `${source}-${opType}-${i}-${randomBytes(4).toString('hex')}`;
      stmt.run(`acct-${tag}`, `key-${tag}`, opType, source);
    }
  });
}

function createOp(db: DatabaseSync, p: Party, ts = T0): PanelOperation {
  return signPanelCreate({ domain: chainDomain(db), accountId: p.id, timestamp: ts, accountPrivateKey: p.priv });
}

function panelCount(db: DatabaseSync, accountId: string): number {
  return verificationStore(db).findPanelsByAccount(accountId).length;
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

const jpeg = (extra = 200) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(extra)]);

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

// ── 1. Panel queue ────────────────────────────────────────────────────

describe('panel queue: requests cannot crowd out reviews (finding 1)', () => {
  it('a queue full of requests still takes scores and withdrawals', () => {
    const db = freshDb();
    fillPanelQueue(db, 'panel_create', 'local', MAX_PENDING_PANEL_OPERATIONS);
    const domain = chainDomain(db);
    const m = party(db, 'individual', 100);
    const a = party(db);
    const panelId = 'f'.repeat(64);
    const score = signPanelScore({ domain, accountId: m.id, panelId, score: 70, timestamp: T0, accountPrivateKey: m.priv });
    const withdraw = signPanelWithdraw({ domain, accountId: a.id, panelId, timestamp: T0, accountPrivateKey: a.priv });
    assert.equal(panelQueueProblem(db, score), null, 'scores have room of their own');
    assert.equal(panelQueueProblem(db, withdraw), null, 'so do withdrawals');
    assert.match(panelQueueProblem(db, createOp(db, party(db))) ?? '', /too many review requests/);
  });

  it('a peer gets a share of the requests, and the last room is kept for local users', () => {
    const db = freshDb();
    fillPanelQueue(db, 'panel_create', PEER_A, MAX_PENDING_PANEL_CREATES_PER_PEER);
    const op = createOp(db, party(db));
    assert.match(panelQueueProblem(db, op, PEER_A) ?? '', /this peer already has/);
    assert.equal(panelQueueProblem(db, op, PEER_B), null, 'another peer still gets in');
    assert.equal(panelQueueProblem(db, op, 'local'), null);
    fillPanelQueue(db, 'panel_create', 'local', PEER_PANEL_CREATE_QUEUE_LIMIT - MAX_PENDING_PANEL_CREATES_PER_PEER);
    assert.match(panelQueueProblem(db, op, PEER_B) ?? '', /nearly full/);
    assert.equal(panelQueueProblem(db, op, 'local'), null, "this node's own users still get in");
  });

  it("the proposer takes this node's own users first, then one request from each peer in turn", () => {
    const db = freshDb();
    const fromA = Array.from({ length: 5 }, () => party(db));
    const fromB = Array.from({ length: 5 }, () => party(db));
    const locals = Array.from({ length: 2 }, () => party(db));
    for (const p of fromA) enqueuePanelOperation(db, createOp(db, p), PEER_A);
    for (const p of fromB) enqueuePanelOperation(db, createOp(db, p), PEER_B);
    for (const p of locals) enqueuePanelOperation(db, createOp(db, p), 'local');
    const order = drainPanelOperations(db, undefined, T0).map((op) => op.accountId);
    assert.equal(order.length, MAX_PANEL_CREATES_PER_BLOCK);
    assert.deepEqual(order, [
      locals[0].id,
      locals[1].id,
      fromA[0].id,
      fromB[0].id,
      fromA[1].id,
      fromB[1].id,
      fromA[2].id,
      fromB[2].id,
      fromA[3].id,
      fromB[3].id,
    ]);
  });

  it('gossip files a request under the peer that sent it, and holds that peer to its share', () => {
    const { db, node } = gossipNode();
    const now = Math.floor(Date.now() / 1000);
    const pk = 'c3'.repeat(32);
    const first = party(db);
    node.peerManager.emit('panel_op:received', createOp(db, first, now), 'some-peer', pk);
    const row = db.prepare('SELECT source, op_type FROM pending_panel_operations WHERE account_id = ?').get(first.id) as {
      source: string;
      op_type: string;
    };
    assert.deepEqual({ ...row }, { source: `peer:${pk}`, op_type: 'panel_create' });
    fillPanelQueue(db, 'panel_create', `peer:${pk}`, MAX_PENDING_PANEL_CREATES_PER_PEER);
    const second = party(db);
    node.peerManager.emit('panel_op:received', createOp(db, second, now), 'some-peer', pk);
    assert.equal(db.prepare('SELECT 1 FROM pending_panel_operations WHERE account_id = ?').get(second.id), undefined);
  });

  it('one waiting score per miner and review', () => {
    const db = freshDb();
    const domain = chainDomain(db);
    const m = party(db, 'individual', 100);
    const panelId = 'e'.repeat(64);
    const s1 = signPanelScore({ domain, accountId: m.id, panelId, score: 60, timestamp: T0, accountPrivateKey: m.priv });
    const s2 = signPanelScore({ domain, accountId: m.id, panelId, score: 90, timestamp: T0 + 1, accountPrivateKey: m.priv });
    enqueuePanelOperation(db, s1);
    assert.match(panelQueueProblem(db, s2) ?? '', /already waiting/);
    assert.equal(panelQueueProblem(db, s1), null, 'the same op again is fine (ignored)');
  });

  it('after a withdrawal the same account waits an hour of block time to ask again', () => {
    const db = freshDb();
    const domain = chainDomain(db);
    const a = party(db);
    const create = createOp(db, a, T0);
    applyBlockOperations(db, { panelOperations: [create] }, T0, 2);
    const panelId = derivePanelId(create, domain);
    const withdraw = signPanelWithdraw({ domain, accountId: a.id, panelId, timestamp: T0 + 10, accountPrivateKey: a.priv });
    applyBlockOperations(db, { panelOperations: [withdraw] }, T0 + 10, 3);
    assert.equal(verificationStore(db).findPanelById(panelId)?.status, 'withdrawn');

    const tooSoon = createOp(db, a, T0 + 20);
    assert.match(panelOperationProblem(db, tooSoon, T0 + 20) ?? '', /withdrew a review recently/);
    applyBlockOperations(db, { panelOperations: [tooSoon] }, T0 + 20, 4);
    assert.equal(panelCount(db, a.id), 1, 'skipped at apply too');

    const later = createOp(db, a, T0 + 10 + PANEL_WITHDRAW_COOLDOWN_SEC);
    assert.equal(panelOperationProblem(db, later, T0 + 10 + PANEL_WITHDRAW_COOLDOWN_SEC), null);
    applyBlockOperations(db, { panelOperations: [later] }, T0 + 10 + PANEL_WITHDRAW_COOLDOWN_SEC, 5);
    assert.equal(panelCount(db, a.id), 2);
  });
});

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

// ── 3. Duplicate files at completion ──────────────────────────────────

describe('a file proves one person, checked again when a review completes (finding 3)', () => {
  it('two open reviews naming the same file: the first to complete counts, the second is refused', () => {
    const db = freshDb();
    const domain = chainDomain(db);
    const alice = party(db);
    const bob = party(db);
    const m = party(db, 'individual', 100);
    applyMinerOperation(db, signMinerRegister({ domain, accountId: m.id, timestamp: T0, accountPrivateKey: m.priv }), T0);
    const file = 'd'.repeat(64);
    const create = (p: Party, ts: number) =>
      signPanelCreate({ domain, accountId: p.id, timestamp: ts, accountPrivateKey: p.priv, evidenceHashes: [file], evidenceHost: HOST });
    const aliceCreate = create(alice, T0 + 10);
    const bobCreate = create(bob, T0 + 11);
    applyBlockOperations(db, { panelOperations: [aliceCreate, bobCreate] }, T0 + 12, 2);
    const alicePanel = derivePanelId(aliceCreate, domain);
    const bobPanel = derivePanelId(bobCreate, domain);
    assert.equal(panelCount(db, bob.id), 1, 'both opened: an open review does not lock its files');

    const score = (panelId: string, ts: number) =>
      signPanelScore({ domain, accountId: m.id, panelId, score: 80, timestamp: ts, accountPrivateKey: m.priv });
    applyBlockOperations(db, { panelOperations: [score(alicePanel, T0 + 20)] }, T0 + 20, 3);
    assert.equal(verificationStore(db).findPanelById(alicePanel)?.status, 'complete');
    assert.equal(getAccount(db, alice.id)?.percentHuman, 80);

    applyBlockOperations(db, { panelOperations: [score(bobPanel, T0 + 30)] }, T0 + 30, 4);
    const refused = verificationStore(db).findPanelById(bobPanel)!;
    assert.equal(refused.status, 'refused');
    assert.equal(refused.medianScore, 80, 'the scores are kept for the record');
    assert.equal(getAccount(db, bob.id)?.percentHuman, 0, 'percentHuman is not raised');
  });
});

// ── 4. Evidence quota ─────────────────────────────────────────────────

describe('throwaway accounts cannot fill the evidence disk (finding 4)', () => {
  function placeholder(store: EvidenceStore, sourceIp: string, sizeBytes: number): void {
    store.db
      .prepare(
        `INSERT INTO evidence_files (account_id, hash, mime_type, size_bytes, data, panel_id, created_at, source_ip)
         VALUES (?, ?, 'image/jpeg', ?, x'00', NULL, ?, ?)`,
      )
      .run(`filler-${randomBytes(4).toString('hex')}`, randomBytes(32).toString('hex'), sizeBytes, T0, sourceIp);
  }

  it('files sent from one address share a cap; an IPv6 /64 counts as one address', () => {
    const store = EvidenceStore.inMemory();
    placeholder(store, '203.0.113.5', EVIDENCE_MAX_BYTES_PER_SOURCE - 100);
    const up = (sourceIp: string) =>
      storeEvidenceDraft(store, { accountId: party().id, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: T0, sourceIp });
    assert.throws(() => up('203.0.113.5'), (e: unknown) => e instanceof EvidenceRejected && e.code === 'EVIDENCE_SOURCE_LIMIT');
    assert.throws(() => up('::ffff:203.0.113.5'), (e: unknown) => e instanceof EvidenceRejected && e.code === 'EVIDENCE_SOURCE_LIMIT');
    up('203.0.113.6');

    placeholder(store, '2001:db8:1:2::/64', EVIDENCE_MAX_BYTES_PER_SOURCE - 100);
    assert.throws(() => up('2001:db8:1:2:ffff::9'), (e: unknown) => e instanceof EvidenceRejected && e.code === 'EVIDENCE_SOURCE_LIMIT');
    assert.throws(() => up('2001:0db8:0001:0002:0:0:0:5'), (e: unknown) => e instanceof EvidenceRejected && e.code === 'EVIDENCE_SOURCE_LIMIT');
    up('2001:db8:1:3::5');
  });

  it('when the disk is nearly full, an account that already holds a file cannot add another; a new person still can', () => {
    const store = EvidenceStore.inMemory(10_000);
    placeholder(store, '198.51.100.1', 7_800);
    const holder = party();
    storeEvidenceDraft(store, { accountId: holder.id, declaredType: 'image/jpeg', bytes: jpeg(100), nowSec: T0 });
    assert.throws(
      () => storeEvidenceDraft(store, { accountId: holder.id, declaredType: 'image/jpeg', bytes: jpeg(100), nowSec: T0 }),
      (e: unknown) => e instanceof EvidenceRejected && e.code === 'EVIDENCE_STORAGE_NEARLY_FULL',
    );
    storeEvidenceDraft(store, { accountId: party().id, declaredType: 'image/jpeg', bytes: jpeg(100), nowSec: T0 });
  });

  it('a draft nobody sent is gone after two hours', () => {
    const db = freshDb();
    const store = evidenceStoreFor(db);
    storeEvidenceDraft(store, { accountId: party(db).id, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: T0 });
    assert.ok(EVIDENCE_DRAFT_RETENTION_SEC <= 2 * 3600);
    sweepOrphanEvidence(store, evidenceChainView(db), T0 + 2 * 3600 + 1);
    assert.equal(store.isEmpty(), true);
  });

  it('the upload route counts the address the request came from (behind a trusted proxy, the forwarded one)', async () => {
    const db = freshDb();
    placeholder(evidenceStoreFor(db), '198.51.100.7', EVIDENCE_MAX_BYTES_PER_SOURCE);
    const base = await startApp(db, { trustProxy: 'true' });
    const path = '/api/v1/evidence/uploads';
    const upload = async (who: Party, forwardedFor: string) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
        body: JSON.stringify(signedBody('POST', path, who.id, who.priv, { mimeType: 'image/jpeg', data: Buffer.from(jpeg()).toString('base64') })),
      });
      return { status: res.status, body: (await res.json()) as { error?: { code: string; message: string } } };
    };
    const blocked = await upload(party(db), '198.51.100.7');
    assert.equal(blocked.status, 429, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error?.code, 'EVIDENCE_SOURCE_LIMIT');
    assert.doesNotMatch(blocked.body.error?.message ?? '', /—/);
    const other = await upload(party(db), '198.51.100.8');
    assert.equal(other.status, 200, JSON.stringify(other.body));
  });
});

// ── 5 and 7. Slashing ─────────────────────────────────────────────────

const STAKE = 200n * PRECISION;

describe('a slash takes only stake bonded at the offense, and only once (findings 5 and 7)', () => {
  it('evidence of an old offense skips the unbonding stake of a seat taken after it', () => {
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    const v = net.keystores[3];
    const deregister = (ts: number) =>
      signValidatorChangeDeregister({ accountId: v.accountId, timestamp: ts, accountPrivateKey: v.account.privateKey });
    commitOnAll([db]); // 1: v double-signs at height 1
    commitOnAll([db], { validatorChanges: [deregister(GENESIS_TS + 20)] }); // 2: leaves (first seat, signed 1..2)
    const comeBack = signValidatorChangeRegister({
      accountId: v.accountId,
      nodePublicKey: v.publicKey,
      vrfPublicKey: v.vrf.publicKey,
      stake: (150n * PRECISION).toString(),
      timestamp: GENESIS_TS + 30,
      accountPrivateKey: v.account.privateKey,
    });
    commitOnAll([db], { validatorChanges: [comeBack] }); // 3: a new seat, bonded at 3
    commitOnAll([db], { validatorChanges: [deregister(GENESIS_TS + 40)] }); // 4: leaves again (second seat, signed 4)
    assert.deepEqual(
      listUnbonding(db, v.accountId).map((u) => [u.amount, u.startedHeight, u.bondedHeight]),
      [
        [STAKE, 2, 0],
        [150n * PRECISION, 4, 3],
      ],
    );

    commitOnAll([db], { evidence: [doubleVote(v, 1)] }); // 5
    assert.equal(getAccount(db, v.accountId)!.lockedBalance, 150n * PRECISION, 'the second seat was not bonded at height 1');
    assert.deepEqual(
      listUnbonding(db, v.accountId).map((u) => [u.amount, u.startedHeight, u.reason]),
      [[150n * PRECISION, 4, 'deregister']],
    );
  });

  it('the last validator is slashed once for a fault, not again for more evidence of it', () => {
    const net = makeNetwork({ validators: 1, protocolParams: { 'consensus.double_sign_slash_percent': 50 } });
    const db = openNode(net);
    const v = net.keystores[0];
    commitOnAll([db]); // 1
    commitOnAll([db]); // 2
    commitOnAll([db], { evidence: [doubleVote(v, 1)] }); // 3
    const set = new SqliteValidatorSet(db);
    assert.equal(set.findByAccountId(v.accountId)!.isActive, true, 'the last validator stays');
    assert.equal(set.findByAccountId(v.accountId)!.stake, STAKE / 2n);
    assert.equal(getAccount(db, v.accountId)!.lockedBalance, STAKE / 2n);

    commitOnAll([db], { evidence: [doubleVote(v, 2)] }); // 4
    assert.equal(set.findByAccountId(v.accountId)!.stake, STAKE / 2n, 'not halved again');
    assert.equal(getAccount(db, v.accountId)!.lockedBalance, STAKE / 2n);
  });
});

// ── 6. The block's own timestamp ──────────────────────────────────────

describe("the proposer judges queued work at the block's timestamp (finding 6)", () => {
  it('passes the timestamp of the block it is building to the registration and panel drains', () => {
    const v = makeValidator('validator-1');
    const chain = freshValidatorDb(v);
    const seen: { regs?: number; panels?: number } = {};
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
      pendingPanelOperations: (ts) => {
        seen.panels = ts;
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
    assert.equal(seen.panels, ts);
  });
});
