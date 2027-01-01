// The closed lanes: vouches, verification panels and the court
// (core/consensus/closed-lanes.ts). The add chain replaced them, but a block
// still has room for them, so every node agrees on what a block is:
//
//   1. a block may carry correctly signed vouch, panel and court operations.
//      It passes block validation, every node skips each one at apply, nothing
//      is written (the state is exactly the state of the same block without
//      them), and the chain goes on;
//   2. block validation still refuses a closed-lane operation with a bad
//      signature or an unknown signer, and a lane over its per-block cap,
//      exactly as before. (Vouches have no count cap; only the block size
//      limits them: block-size.test.ts.)
//   3. the proposer never fills them, whatever is left in their old queues,
//      and its vote gate checks them in a peer's block as sync does.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { generateKeyPair, deriveAccountId, sha256 } from '../src/core/crypto.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { PRECISION } from '../src/core/constants.js';
import { blockStore, getLatestBlock } from '../src/core/block.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { computeStateRoot, computeStateTableDigests } from '../src/core/state-root.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { signVote } from '../src/core/consensus/votes.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { PeerManager } from '../src/network/peer.js';
import {
  chainBinding,
  signCourtOperation,
  signPanelCreate,
  signPanelScore,
  signVouchCreate,
  signVouchWithdraw,
  MAX_COURT_OPS_PER_BLOCK,
  MAX_COURT_POOL_OPS_PER_BLOCK,
  MAX_PANEL_CREATES_PER_BLOCK,
  MAX_PANEL_OPERATIONS_PER_BLOCK,
  type CourtOperation,
  type PanelOperation,
  type VouchOperation,
} from '../src/core/consensus/closed-lanes.js';
import { signMinerRegister } from '../src/mining/miner-operation.js';
import {
  computeBlockPayloadHash,
  validateIncomingBlock,
  type IncomingBlockPayload,
  type ValidationResult,
  type WireTransaction,
} from '../src/network/block-validator.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import {
  nextStateChainBlock,
  openStateChainNode,
  signedPayment,
  stateChainNetwork,
  type Member,
  type StateChainNetwork,
} from './helpers/state-chain.js';
import { proveTestBlock } from './helpers/block-vrf.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';

const NET = 'ae-test-closed-lanes';
const GENESIS = 1_790_000_000;
const T1 = GENESIS + 30;
const T2 = GENESIS + 60;

// ── Fixtures ──────────────────────────────────────────────────────────

interface Signer {
  id: string;
  priv: string;
}

interface ClosedOps {
  vouchOperations: VouchOperation[];
  panelOperations: PanelOperation[];
  courtOperations: CourtOperation[];
}

const validator = (net: StateChainNetwork, i: number): Signer => ({
  id: net.keystores[i].accountId,
  priv: net.keystores[i].account.privateKey,
});
const member = (m: Member): Signer => ({ id: m.id, priv: m.priv });
const hex40 = (seed: string) => sha256(seed).slice(0, 40);

function vouch(db: DatabaseSync, by: Signer, vouched: string, ts: number, stakePercent = 5): VouchOperation {
  return signVouchCreate({ voucherId: by.id, vouchedId: vouched, stakePercent, timestamp: ts, voucherPrivateKey: by.priv, domain: chainDomain(db) });
}

function panelCreate(db: DatabaseSync, by: Signer, ts: number): PanelOperation {
  return signPanelCreate({ accountId: by.id, timestamp: ts, accountPrivateKey: by.priv, domain: chainDomain(db) });
}

function panelScore(db: DatabaseSync, by: Signer, panelId: string, ts: number, score = 80): PanelOperation {
  return signPanelScore({ accountId: by.id, panelId, score, timestamp: ts, accountPrivateKey: by.priv, domain: chainDomain(db) });
}

function courtFile(db: DatabaseSync, by: Signer, defendant: string, ts: number, stakePercent = 5): CourtOperation {
  return signCourtOperation(
    { type: 'court_file', accountId: by.id, timestamp: ts, defendantId: defendant, caseType: 'not_human', counterpartId: '', stakePercent, text: 'not a person', attachments: [] },
    by.priv,
    chainBinding(db),
  );
}

function courtArgue(db: DatabaseSync, by: Signer, caseId: string, ts: number, text = 'I am a person'): CourtOperation {
  return signCourtOperation(
    { type: 'court_argue', accountId: by.id, timestamp: ts, caseId, text, attachments: [], offers: ['call'] },
    by.priv,
    chainBinding(db),
  );
}

/** Two of each closed lane's operations, each signed by an account on `db`'s chain. */
function closedOps(db: DatabaseSync, net: StateChainNetwork, ts: number): ClosedOps {
  const v1 = validator(net, 0);
  const v2 = validator(net, 1);
  const alice = member(net.alice);
  const create = panelCreate(db, alice, ts);
  const caseId = hex40('a case filed before the court closed');
  return {
    vouchOperations: [
      vouch(db, v1, alice.id, ts),
      signVouchWithdraw({ voucherId: v2.id, vouchId: hex40('an old vouch'), timestamp: ts, voucherPrivateKey: v2.priv, domain: chainDomain(db) }),
    ],
    panelOperations: [create, panelScore(db, v1, sha256(create.signature).slice(0, 40), ts)],
    courtOperations: [
      courtFile(db, v1, alice.id, ts),
      signCourtOperation(
        { type: 'court_vote_commit', accountId: v2.id, timestamp: ts, caseId, round: 1, commitment: sha256('human|salt') },
        v2.priv,
        chainBinding(db),
      ),
      courtArgue(db, alice, caseId, ts),
    ],
  };
}

/**
 * The next block on `db`, carrying `lanes` (the court lane too, which the
 * state-chain helper leaves out), hashed and proven by its proposer.
 */
function blockWith(
  db: DatabaseSync,
  ts: number,
  lanes: Partial<ClosedOps> & { transactions?: WireTransaction[] },
  parentCertificate: Parameters<typeof nextStateChainBlock>[3] = null,
): IncomingBlockPayload {
  const { courtOperations, ...rest } = lanes;
  const payload = nextStateChainBlock(db, ts, rest, parentCertificate);
  if (courtOperations) {
    payload.courtOperations = courtOperations;
    proveTestBlock(db, payload); // recomputes the hash over the court lane
  }
  return payload;
}

/** Block validation as catch-up sync runs it: shape, hash, lanes, every signature, parent certificate, VRF. */
function verdict(db: DatabaseSync, payload: IncomingBlockPayload): ValidationResult {
  return validateIncomingBlock(db, { validateBlockProducer: () => false } as never, payload, 'peer', '', {
    bftValidatorSet: new SqliteValidatorSet(db),
    skipProducerCheck: true,
    skipBlockTimestampWindow: true,
    skipCertTimestampWindow: true,
  });
}

function refusedWith(db: DatabaseSync, payload: IncomingBlockPayload, pattern: RegExp): void {
  const v = verdict(db, payload);
  assert.equal(v.valid, false, `expected the block to be refused with ${pattern}`);
  assert.match(String(v.error), pattern);
}

/** Every consensus table of the closed features, with its row count. */
function closedFeatureRows(db: DatabaseSync): Record<string, number> {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'vouch%' OR name LIKE 'verification_panel%' OR name LIKE 'panel_%' OR name LIKE 'court_%') ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return Object.fromEntries(tables.map(({ name }) => [name, Number((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n)]));
}

/** console.log lines (the logger writes warnings there) while `fn` runs. */
function logged(fn: () => void): string[] {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

/** Precommits from every validator for block `height`, signed for `db`'s chain (as sync checks them). */
function certificateOn(db: DatabaseSync, net: StateChainNetwork, height: number, blockHash: string, at: number): CommitCertificate {
  return {
    height,
    round: 0,
    blockHash,
    precommits: net.keystores.map((ks) =>
      signVote({
        kind: 'precommit',
        height,
        round: 0,
        blockHash,
        validatorAccountId: ks.accountId,
        validatorPublicKey: ks.publicKey,
        validatorSecretKey: ks.secretKey,
        now: at,
        chainDomain: chainDomainFor(db),
      }),
    ),
  };
}

function twoNodes() {
  const net = stateChainNetwork({ networkId: NET, genesisTimestamp: GENESIS });
  return { net, a: openStateChainNode(net.spec), b: openStateChainNode(net.spec) };
}

// ── 1. Accepted, skipped, nothing written ─────────────────────────────

describe('a block with correctly signed closed-lane operations', () => {
  it('passes validation, applies with no state change, and the chain goes on', () => {
    const { net, a, b } = twoNodes();
    const v1 = validator(net, 0);
    // A payment in both blocks: the rest of the block still applies.
    const pay = signedPayment(a, NET, { accountId: v1.id, privateKey: v1.priv }, net.alice.id, 10n, T1);
    const ops = closedOps(a, net, T1);
    const withOps = blockWith(a, T1, { transactions: [pay], ...ops });
    const without = blockWith(b, T1, { transactions: [pay] });
    assert.notEqual(withOps.hash, without.hash, 'the lanes are in the block hash');

    assert.deepEqual(verdict(a, withOps), { valid: true });
    assert.deepEqual(verdict(b, without), { valid: true });
    const before = closedFeatureRows(a);
    const lines = logged(() => applySyncedBlock(a, withOps, new SqliteValidatorSet(a)));
    applySyncedBlock(b, without, new SqliteValidatorSet(b));

    // Every operation skipped, the same way on every node.
    for (const [lane, n] of [['vouch', 2], ['panel', 2], ['court', 3]] as const) {
      assert.equal(lines.filter((l) => l.includes(`Skipped a ${lane} operation`)).length, n, `${lane} operations skipped`);
    }
    // Nothing written: every consensus table is as the block without them left it.
    assert.deepEqual(computeStateTableDigests(a), computeStateTableDigests(b));
    assert.equal(computeStateRoot(a), computeStateRoot(b));
    assert.deepEqual(closedFeatureRows(a), before);
    for (const table of ['vouches', 'verification_panels', 'panel_reviews', 'court_cases', 'court_votes']) assert.ok(table in before, table);
    assert.ok(Object.values(before).every((n) => n === 0), JSON.stringify(before));
    // The payment did apply (alice started with 1,000 points).
    assert.ok(getAccount(a, net.alice.id)!.earnedBalance > 1000n * PRECISION);
    // The block keeps its lanes, so the node can serve it onward with the hash it was signed with.
    const stored = blockStore(a).findByNumber(1)!;
    assert.equal(stored.vouchOperations?.length, 2);
    assert.equal(stored.panelOperations?.length, 2);
    assert.equal(stored.courtOperations?.length, 3);

    // The chain goes on: the next block builds on that state, validates and applies.
    const cert = certificateOn(a, net, 1, withOps.hash, T1);
    const next = blockWith(a, T2, { ...closedOps(a, net, T2) }, cert);
    assert.deepEqual(verdict(a, next), { valid: true });
    logged(() => applySyncedBlock(a, next, new SqliteValidatorSet(a)));
    assert.equal(getLatestBlock(a)!.number, 2);
    a.close();
    b.close();
  });

  it('a lane right at its cap is still a valid block', () => {
    const { net, a } = twoNodes();
    const v1 = validator(net, 0);
    const alice = member(net.alice);
    const creates = Array.from({ length: MAX_PANEL_CREATES_PER_BLOCK }, (_, i) => panelCreate(a, alice, T1 - i));
    const scores = Array.from({ length: MAX_PANEL_OPERATIONS_PER_BLOCK - creates.length }, (_, i) =>
      panelScore(a, v1, hex40(`panel ${i}`), T1),
    );
    const filings = Array.from({ length: MAX_COURT_POOL_OPS_PER_BLOCK }, (_, i) => courtFile(a, v1, alice.id, T1 - i));
    const arguments_ = Array.from({ length: MAX_COURT_OPS_PER_BLOCK - filings.length }, (_, i) =>
      courtArgue(a, alice, hex40('case'), T1, `argument ${i}`),
    );
    const full = blockWith(a, T1, { panelOperations: [...creates, ...scores], courtOperations: [...filings, ...arguments_] });
    assert.deepEqual(verdict(a, full), { valid: true });
    const before = computeStateTableDigests(a);
    logged(() => applySyncedBlock(a, full, new SqliteValidatorSet(a)));
    assert.deepEqual(closedFeatureRows(a), Object.fromEntries(Object.keys(closedFeatureRows(a)).map((k) => [k, 0])));
    // Only the tables every block writes moved; none of the closed features'.
    const after = computeStateTableDigests(a);
    for (const table of Object.keys(closedFeatureRows(a))) assert.equal(after[table], before[table], table);
    a.close();
  });
});

// ── 2. Refused exactly as before ──────────────────────────────────────

describe('block validation still refuses a bad closed-lane operation', () => {
  it('a bad signature: a field changed after signing, or signed for another chain', () => {
    const { net, a } = twoNodes();
    const ops = closedOps(a, net, T1);
    const otherChain = openStateChainNode(stateChainNetwork({ networkId: `${NET}-other`, genesisTimestamp: GENESIS }).spec);
    const v1 = validator(net, 0);

    const tamperedVouch = { ...ops.vouchOperations[0], stakePercent: 50 } as VouchOperation;
    refusedWith(a, blockWith(a, T1, { vouchOperations: [tamperedVouch] }), /vouchOperations\[0\] signature does not verify/);
    refusedWith(a, blockWith(a, T1, { vouchOperations: [vouch(otherChain, v1, net.alice.id, T1)] }), /vouchOperations\[0\] signature does not verify/);

    const tamperedScore = { ...ops.panelOperations[1], score: 100 } as PanelOperation;
    refusedWith(a, blockWith(a, T1, { panelOperations: [ops.panelOperations[0], tamperedScore] }), /panelOperations\[1\] signature does not verify/);

    const tamperedFiling = { ...ops.courtOperations[0], text: 'something else' } as CourtOperation;
    refusedWith(a, blockWith(a, T1, { courtOperations: [tamperedFiling] }), /courtOperations\[0\] signature does not verify/);
    refusedWith(a, blockWith(a, T1, { courtOperations: [courtFile(otherChain, v1, net.alice.id, T1)] }), /courtOperations\[0\] signature does not verify/);

    // The same operations, untouched, are fine.
    assert.deepEqual(verdict(a, blockWith(a, T1, ops)), { valid: true });
    otherChain.close();
    a.close();
  });

  it('an unknown signer: a key that is no account on this chain', () => {
    const { net, a } = twoNodes();
    const kp = generateKeyPair();
    const stranger = { id: deriveAccountId(kp.publicKey), priv: kp.privateKey };
    refusedWith(a, blockWith(a, T1, { vouchOperations: [vouch(a, stranger, net.alice.id, T1)] }), /vouchOperations\[0\]\.voucherId .* is not a known account/);
    refusedWith(a, blockWith(a, T1, { panelOperations: [panelCreate(a, stranger, T1)] }), /panelOperations\[0\]\.accountId .* is not a known account/);
    refusedWith(a, blockWith(a, T1, { courtOperations: [courtArgue(a, stranger, hex40('case'), T1)] }), /courtOperations\[0\] is not signed by a known account/);
    a.close();
  });

  it('a lane over its per-block cap, a repeated court operation, or a filing with a payment from the one it names', () => {
    const { net, a } = twoNodes();
    const v1 = validator(net, 0);
    const alice = member(net.alice);

    const scores = Array.from({ length: MAX_PANEL_OPERATIONS_PER_BLOCK + 1 }, (_, i) => panelScore(a, v1, hex40(`panel ${i}`), T1));
    refusedWith(a, blockWith(a, T1, { panelOperations: scores }), new RegExp(`carries ${MAX_PANEL_OPERATIONS_PER_BLOCK + 1} panel operations`));
    const creates = Array.from({ length: MAX_PANEL_CREATES_PER_BLOCK + 1 }, (_, i) => panelCreate(a, alice, T1 - i));
    refusedWith(a, blockWith(a, T1, { panelOperations: creates }), new RegExp(`carries ${MAX_PANEL_CREATES_PER_BLOCK + 1} verification requests`));

    const argues = Array.from({ length: MAX_COURT_OPS_PER_BLOCK + 1 }, (_, i) => courtArgue(a, alice, hex40('case'), T1, `argument ${i}`));
    refusedWith(a, blockWith(a, T1, { courtOperations: argues }), new RegExp(`courtOperations carries ${MAX_COURT_OPS_PER_BLOCK + 1} entries`));
    const filings = Array.from({ length: MAX_COURT_POOL_OPS_PER_BLOCK + 1 }, (_, i) => courtFile(a, v1, alice.id, T1 - i));
    refusedWith(a, blockWith(a, T1, { courtOperations: filings }), new RegExp(`more than ${MAX_COURT_POOL_OPS_PER_BLOCK} filings`));

    const once = courtArgue(a, alice, hex40('case'), T1);
    refusedWith(a, blockWith(a, T1, { courtOperations: [once, once] }), /courtOperations repeats an operation/);

    const fromAlice = signedPayment(a, NET, { accountId: alice.id, privateKey: alice.priv }, v1.id, 10n, T1);
    refusedWith(
      a,
      blockWith(a, T1, { transactions: [fromAlice], courtOperations: [courtFile(a, v1, alice.id, T1)] }),
      /files a court case against .* and also carries an earned payment from it/,
    );
    a.close();
  });
});

// ── 3. The proposer ───────────────────────────────────────────────────

function producerFor(extra: Record<string, unknown> = {}) {
  const v = makeValidator('validator-1');
  const chain = freshValidatorDb(v);
  const kp = generateKeyPair();
  createAccount(chain.db, 'individual', 1, 100, kp.publicKey);
  const account = { id: deriveAccountId(kp.publicKey), priv: kp.privateKey };
  const producer = new BftBlockProducer({
    db: chain.db,
    peerManager: new PeerManager(v.identity, v.accountId, 'closed-lanes'),
    validatorSet: chain.set,
    localValidator: { accountId: v.accountId, publicKey: v.identity.publicKey, secretKey: v.identity.secretKey, vrfSecretKey: v.vrfSecretKey },
    day: 1,
    ...extra,
  } as ConstructorParameters<typeof BftBlockProducer>[0]);
  const p = producer as unknown as {
    buildCandidateBlock(height: number, round: number): string;
    validateStashedBlock(blockHash: string, round?: number): ValidationResult;
    stash: Map<string, { payload: IncomingBlockPayload; relayer: string; deliverers: Set<string>; fromValidator: boolean; digest: string }>;
  };
  return { v, db: chain.db, account, p };
}

/** One of each closed lane's operations, signed on `db` by `by`. */
function oneOfEach(db: DatabaseSync, by: Signer): ClosedOps {
  const ts = Math.floor(Date.now() / 1000);
  return {
    vouchOperations: [vouch(db, by, hex40('someone'), ts)],
    panelOperations: [panelCreate(db, by, ts)],
    courtOperations: [courtArgue(db, by, hex40('case'), ts)],
  };
}

describe('the proposer never fills the closed lanes', () => {
  it('leaves them empty with work left in their old queues and old drains, and still fills a kept lane', () => {
    let drained = 0;
    const setup = producerFor();
    const ops = oneOfEach(setup.db, setup.account);
    const now = Math.floor(Date.now() / 1000);
    // Rows a node left in the old queues before the upgrade.
    setup.db.prepare('INSERT INTO pending_vouch_operations (voucher_id, op_json, created_at) VALUES (?, ?, ?)').run(setup.account.id, JSON.stringify(ops.vouchOperations[0]), now);
    setup.db.prepare('INSERT INTO pending_panel_operations (account_id, op_json, created_at) VALUES (?, ?, ?)').run(setup.account.id, JSON.stringify(ops.panelOperations[0]), now);
    const court = ops.courtOperations[0];
    setup.db
      .prepare('INSERT INTO pending_court_operations (account_id, signature, op_json, created_at, op_key, op_timestamp, op_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(setup.account.id, court.signature, JSON.stringify(court), now, 'key', court.timestamp, 100);

    const minerOp = signMinerRegister({ accountId: setup.account.id, timestamp: now, accountPrivateKey: setup.account.priv, domain: chainDomain(setup.db) });
    // The drains an older node wired in, by their old names.
    const { p } = producerFor({
      pendingVouchOperations: () => (drained++, ops.vouchOperations),
      pendingPanelOperations: () => (drained++, ops.panelOperations),
      pendingCourtOperations: () => (drained++, ops.courtOperations),
      pendingMinerOperations: () => [minerOp],
    });
    // One producer with only the old queue rows, one with only the old drains.
    for (const producer of [setup.p, p]) {
      const hash = producer.buildCandidateBlock(1, 0);
      const payload = producer.stash.get(hash)!.payload;
      for (const lane of ['vouchOperations', 'panelOperations', 'courtOperations'] as const) {
        assert.ok(!payload[lane] || payload[lane]!.length === 0, `${lane} stays empty`);
      }
      // Its hash is the one a block with those lanes absent hashes to.
      const bare: IncomingBlockPayload = { ...payload };
      delete bare.vouchOperations;
      delete bare.panelOperations;
      delete bare.courtOperations;
      assert.equal(hash, computeBlockPayloadHash(bare));
    }
    assert.equal(drained, 0, 'the old drains are never called');
    // A kept lane is still filled.
    assert.deepEqual(p.stash.get(p.buildCandidateBlock(1, 0))!.payload.minerOperations, [minerOp]);
  });

  it("its vote gate takes a peer's block with correctly signed closed-lane operations and refuses a forged one", () => {
    const { v, db, account, p } = producerFor();
    const base = p.stash.get(p.buildCandidateBlock(1, 0))!.payload;
    const gate = (lanes: Partial<ClosedOps>): ValidationResult => {
      const copy = proveTestBlock(db, { ...base, ...lanes }, { proposer: { accountId: v.accountId, vrfSecretKey: v.vrfSecretKey } });
      p.stash.set(copy.hash, { payload: copy, relayer: 'peer', deliverers: new Set(['peer']), fromValidator: true, digest: '' });
      return p.validateStashedBlock(copy.hash, 0);
    };
    const ops = oneOfEach(db, account);
    assert.deepEqual(gate(ops), { valid: true });
    const forged = { ...ops.vouchOperations[0], stakePercent: 99 } as VouchOperation;
    const v1 = gate({ ...ops, vouchOperations: [forged] });
    assert.equal(v1.valid, false);
    assert.match(String(v1.error), /vouchOperations\[0\] signature does not verify/);
    const overCap = gate({ panelOperations: Array.from({ length: MAX_PANEL_CREATES_PER_BLOCK + 1 }, (_, i) => panelCreate(db, account, base.timestamp - i)) });
    assert.equal(overCap.valid, false);
    assert.match(String(overCap.error), /verification requests/);
  });
});
