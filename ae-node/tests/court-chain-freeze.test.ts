// Stage 2 of the on-chain court: filing, arbitration, and the ONE freeze rule
// (court/freeze.ts). From the filing block on, a defendant's savings cannot
// leave through any lane. One test per escape route, plus the arbitration
// rules (withdrawal fee and cooldown, who may skip the response window, one
// open case per defendant) and the guarantee that a freeze cannot last forever.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { PRECISION } from '../src/core/constants.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { signTransactionPayload } from '../src/core/crypto.js';
import {
  acceptPendingTransaction,
  deriveSpendValue,
  deriveTxId,
  replayTransaction,
  type ReplayInput,
} from '../src/core/transaction.js';
import { dryRunBlockTransactions, selectApplicableTransactions } from '../src/core/consensus/BftBlockProducer.js';
import { validateValidatorChangeApplicable } from '../src/core/consensus/validator-change.js';
import { createVouch } from '../src/verification/vouching.js';
import { applyVouchOperation, validateVouchOperationApplicable, type VouchOperation } from '../src/verification/vouch-operation.js';
import { claimInheritance } from '../src/core/inheritance.js';
import { checkBlockContentIntegrity, type WireTransaction } from '../src/network/block-validator.js';
import { computeBlockHash, computeMerkleRoot, getLatestBlock } from '../src/core/block.js';
import { chainBinding, computeCourtOperationsHash, deriveCaseId, type CourtOpFile } from '../src/court/court-operation.js';
import { validateCourtOperationApplicable, getCourtCase, JURY_SEED_BLOCKS } from '../src/court/case-apply.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { eligibleJurors } from '../src/court/jury.js';
import { isFrozen } from '../src/court/freeze.js';
import { getFeePool } from '../src/core/fee-pool.js';
import {
  makeCourtNetwork,
  openCourtNode,
  commitCourt,
  advanceBlocks,
  courtState,
  caseRow,
  balances,
  type CourtNetwork,
} from './helpers/court-chain.js';

const pts = (n: number) => BigInt(n) * PRECISION;

function file(net: CourtNetwork, db: DatabaseSync, by = 'alice', against = 'bob', extra: Partial<CourtOpFile> = {}): CourtOpFile {
  return net.sign(db, by, {
    type: 'court_file',
    defendantId: net.actor(against).accountId,
    caseType: 'not_human',
    counterpartId: '',
    stakePercent: 10,
    text: '',
    attachments: [],
    ...extra,
  } as never) as CourtOpFile;
}

/** File against bob on every node; returns the case id. */
function openCase(net: CourtNetwork, nodes: DatabaseSync[], by = 'alice', against = 'bob'): string {
  const op = file(net, nodes[0], by, against);
  commitCourt(nodes, { court: [op] });
  return deriveCaseId(op, chainBinding(nodes[0]));
}

function payment(net: CourtNetwork, db: DatabaseSync, from: string, to: string, points: number, ts: number): ReplayInput {
  const a = net.actor(from);
  const amount = pts(points);
  const payload = {
    from: a.accountId,
    to: net.actor(to).accountId,
    amount: amount.toString(),
    pointType: 'earned' as const,
    isInPerson: false,
    recipientIsHuman: false,
    memo: '',
  };
  const signature = signTransactionPayload(payload, ts, a.privateKey, chainDomain(db));
  const d = deriveSpendValue(amount, 'earned', 'individual', 100);
  return { ...payload, id: deriveTxId(signature), amount, fee: d.fee, netAmount: d.netAmount, signature, receiverSignature: null, timestamp: ts };
}

function wire(tx: ReplayInput): WireTransaction {
  return { ...tx, amount: tx.amount.toString(), fee: tx.fee.toString(), netAmount: tx.netAmount.toString() };
}

describe('court freeze: one rule, every lane', () => {
  it('payments: a frozen defendant cannot send earned points, but can still receive them', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const ts = getLatestBlock(db)!.timestamp + 5;
    const before = payment(net, db, 'bob', 'alice', 100, ts);
    // Before the filing the payment applies (rehearsal only).
    assert.deepEqual(selectApplicableTransactions(db, [wire(before)], 1), [wire(before)]);
    openCase(net, [db]);
    assert.equal(isFrozen(db, net.actor('bob').accountId), true);
    // The proposer leaves it out, and a block carrying it fails every validator's dry run.
    assert.deepEqual(selectApplicableTransactions(db, [wire(before)], 2), []);
    assert.equal(dryRunBlockTransactions(db, [wire(before)], 2).valid, false);
    assert.throws(() => replayTransaction(db, before, 2), /frozen by court case/);
    // Gossip to this node is refused too.
    const now = Math.floor(Date.now() / 1000);
    assert.throws(() => acceptPendingTransaction(db, payment(net, db, 'bob', 'alice', 50, now)), /frozen by court case/);
    // Receiving is fine.
    const incoming = payment(net, db, 'alice', 'bob', 10, ts);
    assert.deepEqual(selectApplicableTransactions(db, [wire(incoming)], 2), [wire(incoming)]);
  });

  it('same block: a block that files against an account cannot also carry its earned payment', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const prev = getLatestBlock(db)!;
    const op = file(net, db);
    const tx = wire(payment(net, db, 'bob', 'alice', 100, prev.timestamp + 5));
    const merkleRoot = computeMerkleRoot([tx.id]);
    const ts = prev.timestamp + 10;
    const hash = computeBlockHash(prev.number + 1, prev.hash, ts, merkleRoot, prev.day, null, null, null, null, null, null, null, null, null, null, computeCourtOperationsHash([op]));
    const payload = {
      number: prev.number + 1, day: prev.day, timestamp: ts, previousHash: prev.hash, hash, merkleRoot,
      transactionCount: 1, rebaseEvent: null, txIds: [tx.id], transactions: [tx], courtOperations: [op],
    };
    const res = checkBlockContentIntegrity(payload);
    assert.equal(res.valid, false);
    assert.match(String(res.error), /also carries an earned payment/);
  });

  it('validator stake: a defendant cannot register as a validator', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const ts = getLatestBlock(db)!.timestamp + 10;
    const change = {
      type: 'register', accountId: net.actor('bob').accountId, nodePublicKey: 'aa'.repeat(32), vrfPublicKey: Ed25519VrfProvider.generateKeyPair().publicKey,
      stake: pts(1000).toString(), timestamp: ts, signature: 'cc'.repeat(32),
    } as never;
    assert.equal(validateValidatorChangeApplicable(db, change, ts), null);
    openCase(net, [db]);
    assert.match(String(validateValidatorChangeApplicable(db, change, ts + 20)), /frozen by court case/);
  });

  it('vouches: a defendant cannot lock savings into a new vouch', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const op: VouchOperation = {
      type: 'vouch_create', voucherId: net.actor('bob').accountId, vouchedId: net.actor('juror-1').accountId,
      stakePercent: 10, timestamp: getLatestBlock(db)!.timestamp, signature: 'dd'.repeat(32),
    } as never;
    assert.equal(validateVouchOperationApplicable(db, op), null);
    openCase(net, [db]);
    assert.match(String(validateVouchOperationApplicable(db, op)), /frozen by court case/);
  });

  it('vouchers pulling out: before the filing the stake returns; after it the vouch stops counting but the stake is held with the case', () => {
    const net = makeCourtNetwork({ extra: ['carol', 'dave'] });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const [carol, dave, bob] = ['carol', 'dave', 'bob'].map((n) => net.actor(n).accountId);
    const vouchIds = nodes.map((db) => [createVouch(db, carol, bob, 10, { id: 'v-carol', now: 1 }).id, createVouch(db, dave, bob, 10, { id: 'v-dave', now: 1 }).id]);
    assert.deepEqual(vouchIds[0], vouchIds[1]);
    const withdraw = (voucherId: string, vouchId: string, ts: number): VouchOperation =>
      ({ type: 'vouch_withdraw', voucherId, vouchId, timestamp: ts, signature: 'ee'.repeat(32) }) as never;

    const carolBefore = balances(nodes[0], carol);
    for (const db of nodes) applyVouchOperation(db, withdraw(carol, 'v-carol', 10), getLatestBlock(db)!.timestamp, getLatestBlock(db)!.number + 1);
    assert.equal(balances(nodes[0], carol).earned, carolBefore.earned + carolBefore.locked, 'pulled out before any filing: stake back');

    const caseId = openCase(net, nodes);
    const daveBefore = balances(nodes[0], dave);
    for (const db of nodes) applyVouchOperation(db, withdraw(dave, 'v-dave', 20), getLatestBlock(db)!.timestamp, getLatestBlock(db)!.number + 1);
    const daveAfter = balances(nodes[0], dave);
    assert.deepEqual(daveAfter, daveBefore, 'stake still locked');
    const vouch = nodes[0].prepare("SELECT is_active FROM vouches WHERE id = 'v-dave'").get() as { is_active: number };
    assert.equal(vouch.is_active, 0, 'the vouch stopped counting');
    const held = nodes[0].prepare('SELECT account_id, amount FROM court_held_stakes WHERE case_id = ?').all(caseId) as Array<{ account_id: string; amount: string }>;
    assert.deepEqual(held.map((h) => [h.account_id, BigInt(h.amount)]), [[dave, daveBefore.locked]]);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('court stakes: a defendant cannot file a case, but stays in jury pools (its stake goes into escrow like any member)', () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net)];
    const bobCase = openCase(net, nodes, 'alice', 'bob');
    // juror-1 is a defendant now too (filed by alice).
    openCase(net, nodes, 'alice', 'juror-1');
    // A frozen miner cannot file.
    const byJuror = file(net, nodes[0], 'juror-1', 'juror-2');
    assert.match(String(validateCourtOperationApplicable(nodes[0], byJuror, byJuror.timestamp)), /frozen by court case/);
    // It is NOT left out of jury pools: leaving frozen miners out let an ally
    // strike honest jurors with cheap filings (court/jury.ts).
    const pool = eligibleJurors(nodes[0], getCourtCase(nodes[0], bobCase)!, getLatestBlock(nodes[0])!.timestamp).map((j) => j.accountId);
    assert.ok(pool.includes(net.actor('juror-1').accountId));
    assert.ok(pool.includes(net.actor('juror-2').accountId));
  });

  it('inheritance: a claim cannot drain a frozen account', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    openCase(net, [db]);
    assert.throws(() => claimInheritance(db, net.actor('bob').accountId, 1, []), /frozen by court case/);
  });

  it('a freeze cannot last forever: with nobody left to judge, the case is dismissed (the challenger pays the minimum stake into the fee pool)', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const alice = net.actor('alice').accountId;
    const bob = net.actor('bob').accountId;
    const aliceBefore = balances(nodes[0], alice);
    const bobBefore = balances(nodes[0], bob);
    const poolBefore = getFeePool(nodes[0]).totalAccumulated;
    const caseId = openCase(net, nodes);
    assert.notDeepEqual(balances(nodes[0], alice), aliceBefore);
    // The three possible jurors stop mining before the case reaches a jury.
    for (const db of nodes) db.exec("UPDATE miners SET is_active = 0 WHERE id LIKE 'miner-juror-%'");
    commitCourt(nodes, { advance: 120 }); // response window closes
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending');
    advanceBlocks(nodes, JURY_SEED_BLOCKS + 1);
    for (const db of nodes) {
      const row = caseRow(db, caseId);
      assert.equal(row.status, 'dismissed');
      assert.match(String(row.outcome_reason), /too few eligible jurors/);
      assert.equal(isFrozen(db, bob), false);
    }
    const fee = pts(100); // court.min_challenge_stake_points in the test genesis
    // alice is the only miner left, so the fee pool pays her own fee back to her
    // as a miner reward; what matters here is where the fee went.
    const aliceLoss = aliceBefore.earned - balances(nodes[0], alice).earned;
    assert.ok(aliceLoss >= 0n && aliceLoss <= fee);
    assert.equal(balances(nodes[0], alice).locked, aliceBefore.locked);
    // The fee goes to the fee pool, not the defendant.
    assert.equal(balances(nodes[0], bob).earned, bobBefore.earned);
    assert.equal(getFeePool(nodes[0]).totalAccumulated - poolBefore, fee);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });
});

describe('filing and arbitration', () => {
  it('stakes at least the minimum, needs an active miner, and allows one open case per defendant', () => {
    const net = makeCourtNetwork({ extra: ['carol'] });
    const db = openCourtNode(net);
    // 0.5% of 10,000 = 50 points, below the 100-point floor: 100 is staked.
    const op = file(net, db, 'alice', 'bob', { stakePercent: 0.5 });
    commitCourt([db], { court: [op] });
    const row = caseRow(db, deriveCaseId(op, chainBinding(db)));
    assert.equal(BigInt(row.challenger_stake as string), pts(100));
    // carol is not a miner.
    const byCarol = file(net, db, 'carol', 'juror-3');
    assert.match(String(validateCourtOperationApplicable(db, byCarol, byCarol.timestamp)), /only active miners/);
    // A second case against bob while the first is open.
    const second = file(net, db, 'juror-2', 'bob');
    assert.match(String(validateCourtOperationApplicable(db, second, second.timestamp)), /already has an open case/);
    // A stake the challenger cannot cover.
    const tooBig = file(net, db, 'juror-2', 'juror-3', { stakePercent: 100 });
    assert.equal(validateCourtOperationApplicable(db, tooBig, tooBig.timestamp), null, '100% of earned is coverable');
  });

  it('withdrawing costs the minimum stake (paid into the fee pool, not to the defendant), returns the rest, and blocks refiling for a while', () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const [alice, bob] = [net.actor('alice').accountId, net.actor('bob').accountId];
    const aliceBefore = balances(nodes[0], alice);
    const bobBefore = balances(nodes[0], bob);
    const caseId = openCase(net, nodes);
    const poolBefore = getFeePool(nodes[0]).totalAccumulated;
    // Only the challenger may withdraw.
    const byBob = net.sign(nodes[0], 'bob', { type: 'court_withdraw', caseId });
    assert.match(String(validateCourtOperationApplicable(nodes[0], byBob, byBob.timestamp)), /only the challenger/);
    commitCourt(nodes, { court: [net.sign(nodes[0], 'alice', { type: 'court_withdraw', caseId })] });
    for (const db of nodes) {
      assert.equal(caseRow(db, caseId).status, 'withdrawn');
      assert.equal(isFrozen(db, bob), false);
    }
    const aliceAfter = balances(nodes[0], alice);
    assert.equal(aliceAfter.locked, aliceBefore.locked);
    // alice is a miner, so the fee pool hands her a share of her own fee back.
    assert.ok(aliceBefore.earned - aliceAfter.earned > 0n && aliceBefore.earned - aliceAfter.earned <= pts(100));
    assert.equal(balances(nodes[0], bob).earned, bobBefore.earned);
    assert.equal(getFeePool(nodes[0]).totalAccumulated - poolBefore, pts(100));
    // Refile cooldown (30 days by default).
    const again = file(net, nodes[0]);
    assert.match(String(validateCourtOperationApplicable(nodes[0], again, again.timestamp)), /ended without a verdict recently/);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('only the defendant can cut the response window short; the challenger cannot rush a trial', () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseId = openCase(net, nodes);
    const byAlice = net.sign(nodes[0], 'alice', { type: 'court_demand_trial', caseId });
    assert.match(String(validateCourtOperationApplicable(nodes[0], byAlice, byAlice.timestamp)), /only the defendant/);
    commitCourt(nodes, { court: [byAlice] });
    assert.equal(caseRow(nodes[0], caseId).status, 'arbitration', 'a challenger demand is skipped');
    const p = commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    for (const db of nodes) {
      const row = caseRow(db, caseId);
      assert.equal(row.status, 'jury_pending');
      assert.equal(row.trial_demanded, 1);
      assert.equal(row.jury_seed_height, p.number + JURY_SEED_BLOCKS);
    }
    // Withdrawal is over once the case leaves arbitration.
    const late = net.sign(nodes[0], 'alice', { type: 'court_withdraw', caseId });
    assert.match(String(validateCourtOperationApplicable(nodes[0], late, late.timestamp)), /before it goes to a jury/);
  });

  it('arguments: only the parties, text up to 5,000 characters, files by fingerprint', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const caseId = openCase(net, [db]);
    const stranger = net.sign(db, 'juror-1', { type: 'court_argue', caseId, text: 'hello', attachments: [], offers: [] });
    assert.match(String(validateCourtOperationApplicable(db, stranger, stranger.timestamp)), /only the challenger or the defendant/);
    const long = net.sign(db, 'bob', { type: 'court_argue', caseId, text: 'x'.repeat(5001), attachments: [], offers: [] });
    assert.match(String(validateCourtOperationApplicable(db, long, long.timestamp)), /at most 5000 characters/);
    const ok = net.sign(db, 'bob', { type: 'court_argue', caseId, text: 'x'.repeat(5000), attachments: [{ name: 'id.pdf', hash: 'ab'.repeat(32) }], offers: ['in_person'] });
    assert.equal(validateCourtOperationApplicable(db, ok, ok.timestamp), null);
  });
});
