// December 2026 hardening of the account-registration, verification-panel and
// evidence-file lanes, one describe per finding of the adversarial review:
//
//   1. a registration made the node verify an ML-DSA signature before anything
//      cheap, even for an account that already existed or was already queued;
//   2. registrations could be flooded at a fixed, cheap difficulty, and one
//      peer could fill the whole queue;
//   3. evidence uploads went into the consensus database with no node-wide
//      limit, from anyone;
//   4. the panel rules lived only in the API, so gossip, the proposer's queue
//      and block apply took ops the API would refuse;
//   5. op signatures and derived ids named the network id but not the genesis
//      block, so an op could be replayed on another chain with the same id;
//   6. evidence cleanup scanned every panel on every block;
//   7. files were deleted while their review was still open.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { initializeSchema, SCHEMA_VERSION } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { runTransaction } from '../src/db/connection.js';
import { chainDomain, type ChainDomain } from '../src/core/chain-domain.js';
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
import { applyBlockAccountRegistrations, applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import { applyMinerOperation, deriveMinerId, signMinerRegister, verifyMinerOperation } from '../src/mining/miner-operation.js';
import { deriveVouchId, signVouchCreate, verifyVouchOperation } from '../src/verification/vouch-operation.js';
import { deriveProductId, signProductRegister, verifyTaggingOperation } from '../src/tagging/tagging-operation.js';
import {
  applyPanelOperation,
  blockPanelLaneSizeProblem,
  derivePanelId,
  drainPanelOperations,
  DUPLICATE_FILE_PROBLEM,
  enqueuePanelOperation,
  MAX_PANEL_CREATES_PER_BLOCK,
  MAX_PANEL_OPERATIONS_PER_BLOCK,
  MAX_PENDING_PANEL_OPERATIONS_PER_ACCOUNT,
  panelAdmissionProblem,
  panelOperationProblem,
  panelQueueProblem,
  pendingPanelOperationCount,
  signPanelCreate,
  signPanelScore,
  signPanelWithdraw,
  verifyPanelOperation,
} from '../src/verification/panel-operation.js';
import { verificationStore } from '../src/verification/panel.js';
import {
  attachDraftsToPanel,
  EVIDENCE_DRAFT_RETENTION_SEC,
  EVIDENCE_SWEEP_INTERVAL_SEC,
  EvidenceRejected,
  EvidenceStore,
  evidenceChainView,
  evidenceDbPathFor,
  existingEvidenceStore,
  PANEL_OP_MAX_AGE_SEC,
  storeEvidenceDraft,
  sweepOrphanEvidence,
  useEvidenceStore,
} from '../src/verification/evidence-files.js';
import { AENode } from '../src/network/node.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';
import { lowerRegistrationPow, testRegistration, TEST_POW_BITS } from './helpers/registration.js';
import { signedBody } from './helpers/auth.js';

const T0 = 1_786_890_000;
const HOST = 'https://node.example.org';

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

/** An active validator row (only the count matters to the loopback-host rule). */
function addValidator(db: DatabaseSync): void {
  const v = party(db, 'individual', 100);
  db.prepare(
    "INSERT INTO validators (account_id, node_public_key, vrf_public_key, stake, is_active, registered_at) VALUES (?, ?, ?, '0', 1, 0)",
  ).run(v.id, `node-${v.id}`, `vrf-${v.id}`);
}

const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(200)]);

function panelCount(db: DatabaseSync, accountId: string): number {
  return verificationStore(db).findPanelsByAccount(accountId).length;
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
  it('the consensus database has no evidence table; files live in their own database next to it', () => {
    const db = freshDb();
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'evidence_files'").get(), undefined);
    assert.equal(evidenceDbPathFor(join('data', 'ae-node.db')), join('data', 'ae-node-evidence.db'));
    const dir = mkdtempSync(join(tmpdir(), 'ae-evidence-'));
    try {
      const path = evidenceDbPathFor(join(dir, 'node.db'));
      const store = EvidenceStore.openFile(path);
      storeEvidenceDraft(store, { accountId: party().id, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: T0 });
      store.close();
      const reopened = EvidenceStore.openFile(path);
      assert.ok(reopened.usedBytes() > 0, 'kept in its own file');
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('upgrading drops the old evidence table from the consensus database', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    db.exec('CREATE TABLE evidence_files (account_id TEXT, hash TEXT, data BLOB); UPDATE schema_version SET version = 27');
    initializeSchema(db);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'evidence_files'").get(), undefined);
    assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION);
  });

  it('a full evidence store refuses new files plainly, with 507', () => {
    const store = EvidenceStore.inMemory(300);
    const who = party().id;
    storeEvidenceDraft(store, { accountId: who, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: T0 });
    assert.throws(
      () => storeEvidenceDraft(store, { accountId: who, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: T0 }),
      (e: unknown) => e instanceof EvidenceRejected && e.code === 'EVIDENCE_STORAGE_FULL' && e.httpStatus === 507,
    );
  });

  it('one account holds at most 10 drafts', () => {
    const store = EvidenceStore.inMemory();
    const who = party().id;
    for (let i = 0; i < 10; i++) storeEvidenceDraft(store, { accountId: who, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: T0 });
    assert.throws(
      () => storeEvidenceDraft(store, { accountId: who, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: T0 }),
      (e: unknown) => e instanceof EvidenceRejected && e.code === 'EVIDENCE_TOO_MANY_FILES',
    );
  });

  it('only an individual who is not yet fully verified can upload', async () => {
    const db = freshDb();
    createGenesisBlock(db);
    const url = await startApp(db);
    const upload = async (who: Party) => {
      const path = '/api/v1/evidence/uploads';
      const res = await fetch(url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          signedBody('POST', path, who.id, who.priv, { mimeType: 'image/jpeg', data: Buffer.from(jpeg()).toString('base64') }, { db }),
        ),
      });
      return { status: res.status, body: (await res.json()) as { error?: { code: string } } };
    };
    const company = await upload(party(db, 'company'));
    assert.equal(company.status, 400);
    assert.equal(company.body.error?.code, 'NOT_AN_INDIVIDUAL');
    const verified = await upload(party(db, 'individual', 100));
    assert.equal(verified.status, 409);
    assert.equal(verified.body.error?.code, 'ALREADY_VERIFIED');
    assert.equal((await upload(party(db, 'individual', 40))).status, 200);
  });
});

// ── 4. Panel rules at every step ──────────────────────────────────────

describe('panel rules hold at gossip, the queue and apply, not just the API (finding 4)', () => {
  it('a company cannot open a review: refused at admission, dropped from the queue, skipped at apply', () => {
    const db = freshDb();
    const co = party(db, 'company');
    const op = signPanelCreate({ domain: chainDomain(db), accountId: co.id, timestamp: T0, accountPrivateKey: co.priv });
    assert.match(panelAdmissionProblem(db, op, T0) ?? '', /individual/);
    enqueuePanelOperation(db, op); // as an older node might have
    assert.deepEqual(drainPanelOperations(db, undefined, T0), []);
    assert.equal(pendingPanelOperationCount(db), 0, 'the dead op is deleted, not kept forever');
    applyBlockOperations(db, { panelOperations: [op] }, T0, 2);
    assert.equal(panelCount(db, co.id), 0);
  });

  it('gossip receipt runs the same rules before queueing', () => {
    const { db, node } = gossipNode();
    const domain = chainDomain(db);
    const now = Math.floor(Date.now() / 1000);
    const co = party(db, 'company');
    const person = party(db);
    node.peerManager.emit('panel_op:received', signPanelCreate({ domain, accountId: co.id, timestamp: now, accountPrivateKey: co.priv }));
    assert.equal(pendingPanelOperationCount(db), 0);
    node.peerManager.emit(
      'panel_op:received',
      signPanelCreate({ domain, accountId: person.id, timestamp: now - 2 * PANEL_OP_MAX_AGE_SEC, accountPrivateKey: person.priv }),
    );
    assert.equal(pendingPanelOperationCount(db), 0, 'a stale op is refused too');
    node.peerManager.emit('panel_op:received', signPanelCreate({ domain, accountId: person.id, timestamp: now, accountPrivateKey: person.priv }));
    assert.equal(pendingPanelOperationCount(db), 1);
  });

  it('a second request while a review is open is skipped, even inside the same block', () => {
    const db = freshDb();
    const domain = chainDomain(db);
    const a = party(db);
    const sign = (ts: number) => signPanelCreate({ domain, accountId: a.id, timestamp: ts, accountPrivateKey: a.priv });
    applyBlockOperations(db, { panelOperations: [sign(T0), sign(T0 + 1)] }, T0 + 5, 2);
    assert.equal(panelCount(db, a.id), 1);
    applyBlockOperations(db, { panelOperations: [sign(T0 + 20)] }, T0 + 25, 3);
    assert.equal(panelCount(db, a.id), 1);
  });

  it('a local-only evidence address is refused once the chain has more than one validator', () => {
    const db = freshDb();
    const a = party(db);
    const op = signPanelCreate({
      domain: chainDomain(db),
      accountId: a.id,
      timestamp: T0,
      accountPrivateKey: a.priv,
      evidenceHashes: ['a'.repeat(64)],
      evidenceHost: 'http://127.0.0.1:3000',
    });
    assert.equal(panelOperationProblem(db, op, T0), null, 'fine while everything runs on one computer');
    addValidator(db);
    addValidator(db);
    assert.match(panelOperationProblem(db, op, T0) ?? '', /local-only address/);
    applyBlockOperations(db, { panelOperations: [op] }, T0, 2);
    assert.equal(panelCount(db, a.id), 0);
  });

  it('at most 10 new reviews per block: the proposer takes 10 and apply skips the 11th', () => {
    const db = freshDb();
    const domain = chainDomain(db);
    const people = Array.from({ length: MAX_PANEL_CREATES_PER_BLOCK + 1 }, () => party(db));
    const ops = people.map((p) => signPanelCreate({ domain, accountId: p.id, timestamp: T0, accountPrivateKey: p.priv }));
    for (const op of ops) enqueuePanelOperation(db, op);
    assert.equal(drainPanelOperations(db, undefined, T0).length, MAX_PANEL_CREATES_PER_BLOCK);
    applyBlockOperations(db, { panelOperations: ops }, T0, 2);
    assert.deepEqual(
      people.map((p) => panelCount(db, p.id)),
      [...Array(MAX_PANEL_CREATES_PER_BLOCK).fill(1), 0],
    );
    assert.match(blockPanelLaneSizeProblem(ops) ?? '', /verification requests/, 'block validation refuses an 11th request');
    assert.ok(blockPanelLaneSizeProblem(new Array(MAX_PANEL_OPERATIONS_PER_BLOCK + 1).fill({})));
    assert.equal(blockPanelLaneSizeProblem(new Array(MAX_PANEL_OPERATIONS_PER_BLOCK).fill({})), null);
  });

  it('an op signed more than a day before its block, or too far ahead, is refused and skipped', () => {
    const db = freshDb();
    const domain = chainDomain(db);
    const a = party(db);
    const op = signPanelCreate({ domain, accountId: a.id, timestamp: T0, accountPrivateKey: a.priv });
    const late = T0 + PANEL_OP_MAX_AGE_SEC + 1;
    assert.match(panelAdmissionProblem(db, op, late) ?? '', /more than a day ago/);
    applyBlockOperations(db, { panelOperations: [op] }, late, 2);
    assert.equal(panelCount(db, a.id), 0, 'a skipped request cannot be replayed later');
    const early = signPanelCreate({ domain, accountId: a.id, timestamp: T0 + 3600, accountPrivateKey: a.priv });
    assert.match(panelOperationProblem(db, early, T0) ?? '', /future/);
  });

  it("an open review does not lock its files; a completed one does", () => {
    const db = freshDb();
    const domain = chainDomain(db);
    const alice = party(db);
    const bob = party(db);
    const m = party(db, 'individual', 100);
    applyMinerOperation(db, signMinerRegister({ domain, accountId: m.id, timestamp: T0, accountPrivateKey: m.priv }), T0);
    const file = 'c'.repeat(64);
    const create = (p: Party, ts: number) =>
      signPanelCreate({ domain, accountId: p.id, timestamp: ts, accountPrivateKey: p.priv, evidenceHashes: [file], evidenceHost: HOST });
    const aliceCreate = create(alice, T0 + 10);
    applyBlockOperations(db, { panelOperations: [aliceCreate] }, T0 + 10, 2);
    const bobCreate = create(bob, T0 + 20);
    assert.equal(panelOperationProblem(db, bobCreate, T0 + 20), null, "alice's open review does not squat on the file");
    const panelId = derivePanelId(aliceCreate, domain);
    const score = signPanelScore({ domain, accountId: m.id, panelId, score: 80, timestamp: T0 + 30, accountPrivateKey: m.priv });
    applyBlockOperations(db, { panelOperations: [score] }, T0 + 30, 3);
    assert.equal(verificationStore(db).findPanelById(panelId)?.status, 'complete');
    assert.equal(panelOperationProblem(db, bobCreate, T0 + 40), DUPLICATE_FILE_PROBLEM);
  });

  it("one account cannot fill this node's panel queue", () => {
    const db = freshDb();
    const a = party(db);
    const stmt = db.prepare(
      "INSERT INTO pending_panel_operations (account_id, op_json, created_at, panel_id, op_key) VALUES (?, '{}', 0, NULL, ?)",
    );
    for (let i = 0; i < MAX_PENDING_PANEL_OPERATIONS_PER_ACCOUNT; i++) stmt.run(a.id, `filler-${i}`);
    const op = signPanelCreate({ domain: chainDomain(db), accountId: a.id, timestamp: T0, accountPrivateKey: a.priv });
    assert.match(panelQueueProblem(db, op) ?? '', /too many/);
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
    const p = party();
    const q = party();
    const vouch = signVouchCreate({ domain: A, voucherId: p.id, vouchedId: q.id, stakePercent: 5, timestamp: T0, voucherPrivateKey: p.priv });
    const miner = signMinerRegister({ domain: A, accountId: p.id, timestamp: T0, accountPrivateKey: p.priv });
    const panel = signPanelCreate({ domain: A, accountId: p.id, timestamp: T0, accountPrivateKey: p.priv });
    const tag = signProductRegister({ domain: A, accountId: p.id, name: 'chair', category: 'furniture', timestamp: T0, accountPrivateKey: p.priv });
    assert.notEqual(deriveVouchId(vouch, A), deriveVouchId(vouch, B));
    assert.notEqual(deriveMinerId(miner, A), deriveMinerId(miner, B));
    assert.notEqual(derivePanelId(panel, A), derivePanelId(panel, B));
    assert.notEqual(deriveProductId(tag, A), deriveProductId(tag, B));
  });
});

// ── 6 and 7. Evidence cleanup ─────────────────────────────────────────

/** A review opened on chain with one file attached in `store`. */
function openReviewWithFile(db: DatabaseSync, store: EvidenceStore, who: Party, ts: number) {
  const domain = chainDomain(db);
  const { hash } = storeEvidenceDraft(store, { accountId: who.id, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: ts });
  const op = signPanelCreate({ domain, accountId: who.id, timestamp: ts, accountPrivateKey: who.priv, evidenceHashes: [hash], evidenceHost: HOST });
  const panelId = derivePanelId(op, domain);
  attachDraftsToPanel(store, who.id, [hash], panelId, ts, ts);
  applyPanelOperation(db, op, ts, 1);
  return { hash, panelId };
}

function storedHashes(store: EvidenceStore): string[] {
  return (store.db.prepare('SELECT hash FROM evidence_files ORDER BY hash').all() as Array<{ hash: string }>).map((r) => r.hash);
}

describe('evidence cleanup after a block (finding 6)', () => {
  it('a node that holds no evidence does no cleanup work', () => {
    const db = freshDb();
    applyBlockOperations(db, {}, T0, 2);
    assert.equal(existingEvidenceStore(db), undefined, 'no store is made just to clean it');
    const store = EvidenceStore.inMemory();
    useEvidenceStore(db, store);
    applyBlockOperations(db, {}, T0 + 10, 3);
    assert.equal(store.lastSweepAt, Number.NEGATIVE_INFINITY, 'an empty store is not swept');
  });

  it('only the reviews this block closed lose their files', () => {
    const db = freshDb();
    const store = EvidenceStore.inMemory();
    useEvidenceStore(db, store);
    const alice = party(db);
    const bob = party(db);
    const a = openReviewWithFile(db, store, alice, T0);
    const b = openReviewWithFile(db, store, bob, T0);
    const withdraw = signPanelWithdraw({ domain: chainDomain(db), accountId: alice.id, panelId: a.panelId, timestamp: T0 + 50, accountPrivateKey: alice.priv });
    applyBlockOperations(db, { panelOperations: [withdraw] }, T0 + 60, 2);
    assert.deepEqual(storedHashes(store), [b.hash]);
  });

  it('the orphan sweep runs at most once a minute of block time', () => {
    const db = freshDb();
    const store = EvidenceStore.inMemory();
    useEvidenceStore(db, store);
    const who = party(db);
    const oldDraft = () =>
      storeEvidenceDraft(store, { accountId: who.id, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: T0 - EVIDENCE_DRAFT_RETENTION_SEC - 10 });
    oldDraft();
    applyBlockOperations(db, {}, T0, 2);
    assert.deepEqual(storedHashes(store), [], 'swept');
    oldDraft();
    applyBlockOperations(db, {}, T0 + EVIDENCE_SWEEP_INTERVAL_SEC / 2, 3);
    assert.equal(storedHashes(store).length, 1, 'not swept again so soon');
    applyBlockOperations(db, {}, T0 + EVIDENCE_SWEEP_INTERVAL_SEC, 4);
    assert.deepEqual(storedHashes(store), [], 'swept a minute later');
  });
});

describe('files stay while a review may still need them (finding 7)', () => {
  it('the sweep keeps open reviews and requests still waiting, and removes what can never be used', () => {
    const db = freshDb();
    const store = EvidenceStore.inMemory();
    useEvidenceStore(db, store);
    const [u1, u2, u3, u4, u5] = Array.from({ length: 5 }, () => party(db));
    const draft = (who: Party, at: number) =>
      storeEvidenceDraft(store, { accountId: who.id, declaredType: 'image/jpeg', bytes: jpeg(), nowSec: at }).hash;
    const queue = (who: Party, panelId: string, key: string) =>
      db
        .prepare("INSERT INTO pending_panel_operations (account_id, op_json, created_at, panel_id, op_key) VALUES (?, '{}', 0, ?, ?)")
        .run(who.id, panelId, key);
    const now = T0;
    const longAgo = now - 3 * EVIDENCE_DRAFT_RETENTION_SEC;

    const staleDraft = draft(u1, now - EVIDENCE_DRAFT_RETENTION_SEC - 1);
    const freshDraft = draft(u1, now - 10);
    // A request still in this node's queue, signed recently (files uploaded long ago).
    const waiting = draft(u2, longAgo);
    attachDraftsToPanel(store, u2.id, [waiting], 'panel-waiting', longAgo, now - 100);
    queue(u2, 'panel-waiting', 'k-waiting');
    // A request that is neither on chain nor queued: it can never land.
    const lost = draft(u3, now - 100);
    attachDraftsToPanel(store, u3.id, [lost], 'panel-lost', now - 100, now - 100);
    // Still queued, but signed more than a day ago: it can never land either.
    const expired = draft(u4, longAgo);
    attachDraftsToPanel(store, u4.id, [expired], 'panel-expired', longAgo, now - PANEL_OP_MAX_AGE_SEC - 1);
    queue(u4, 'panel-expired', 'k-expired');
    // An open review on chain whose files were uploaded long ago.
    const open = openReviewWithFile(db, store, u5, now - 1000);

    sweepOrphanEvidence(store, evidenceChainView(db), now);
    assert.deepEqual(storedHashes(store), [freshDraft, waiting, open.hash].sort());
    void staleDraft;
    void lost;
    void expired;
  });
});
