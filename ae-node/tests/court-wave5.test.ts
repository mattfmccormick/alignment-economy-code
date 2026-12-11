// Court re-fix (wave 5). One block per finding; each test fails without its fix.
// Item 1 (the jury seed from each block's VRF proof) is in block-vrf.test.ts.
// Item 9 (a guilty holder's held payouts are paid before the burn) is
// court-wave4.test.ts "11. a frozen challenger cannot pay anyone out of their
// stakes". Dismissal and withdrawal fees into the fee pool (items 3 and 5) are
// also asserted in court-chain-freeze.test.ts and court-wave4.test.ts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PRECISION } from '../src/core/constants.js';
import { getLatestBlock } from '../src/core/block.js';
import { updateBalance } from '../src/core/account.js';
import { getFeePool } from '../src/core/fee-pool.js';
import { rebase } from '../src/core/day-cycle.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { initializeSchema } from '../src/db/schema.js';
import { createVouch, withdrawVouch } from '../src/verification/vouching.js';
import { frozenProblem } from '../src/court/freeze.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { checkValidatorDeregistration } from '../src/core/consensus/registration.js';
import { MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL } from '../src/core/consensus/validator-liveness.js';
import { checkBlockContentIntegrity } from '../src/network/block-validator.js';
import {
  chainBinding,
  deriveCaseId,
  enqueueCourtOperation,
  isCourtPoolOperation,
  MAX_COURT_POOL_OPS_PER_BLOCK,
  type CourtOperation,
  type CourtOpFile,
} from '../src/court/court-operation.js';
import { selectCourtOperationsForBlock } from '../src/court/admission.js';
import { COURT_CONSENSUS_TABLES } from '../src/court/tables.js';
import { closeCase, getCourtCase, JURY_SEED_BLOCKS, MAX_TEXT_CHARS_PER_PARTY, validateCourtOperationApplicable } from '../src/court/case-apply.js';
import { eligibleJurors } from '../src/court/jury.js';
import { courtTakeable, percentOf, takeLocked } from '../src/court/stakes.js';
import { applyVouchOperation, type VouchOperation } from '../src/verification/vouch-operation.js';
import { applyPanelOperation, signPanelCreate, signPanelScore, validatePanelOperationApplicable } from '../src/verification/panel-operation.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { removeConvictedValidators } from '../src/court/settlement.js';
import { MAX_TRIAL_MOVES_PER_BLOCK } from '../src/court/sweep.js';
import { commitOp, fileCase, revealOp, seatJury, vote } from './helpers/court-case.js';
import { rememberVrfKey } from './helpers/block-vrf.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import {
  makeCourtNetwork,
  openCourtNode,
  buildCourtPayload,
  commitCourt,
  advanceBlocks,
  balances,
  caseRow,
  courtState,
  totalSupply,
  type CourtNetwork,
} from './helpers/court-chain.js';

const pts = (n: number) => BigInt(n) * PRECISION;

function fileOp(net: CourtNetwork, db: DatabaseSync, by: string, against: string, extra: Partial<CourtOpFile> = {}): CourtOpFile {
  return net.sign(db, by, {
    type: 'court_file', defendantId: net.actor(against).accountId, caseType: 'not_human', counterpartId: '', stakePercent: 1, text: '', attachments: [],
    ...extra,
  } as never) as CourtOpFile;
}

function openOn(net: CourtNetwork, nodes: DatabaseSync[], by = 'alice', against = 'bob'): string {
  const op = fileOp(net, nodes[0], by, against);
  commitCourt(nodes, { court: [op] });
  return deriveCaseId(op, chainBinding(nodes[0]));
}

let vouchSeq = 0;
function vouchOn(nodes: DatabaseSync[], net: CourtNetwork, voucher: string, vouched: string): void {
  const id = `w5-vouch-${++vouchSeq}`;
  for (const db of nodes) createVouch(db, net.actor(voucher).accountId, net.actor(vouched).accountId, 5, { id, now: getLatestBlock(db)!.timestamp });
}

const ids = (net: CourtNetwork, names: string[]) => names.map((n) => net.actor(n).accountId);
const poolIds = (db: DatabaseSync, caseId: string) =>
  eligibleJurors(db, getCourtCase(db, caseId)!, getLatestBlock(db)!.timestamp).map((j) => j.accountId);
const nameOf = (net: CourtNetwork, accountId: string) => [...net.actors.values()].find((a) => a.accountId === accountId)!.name;

let keySeq = 0;
/** Seat `accountId` as a validator on every node (with a real VRF key, since it may be scheduled to propose). */
function addValidator(nodes: DatabaseSync[], accountId: string): void {
  const k = (++keySeq).toString(16).padStart(2, '0');
  const vrf = Ed25519VrfProvider.generateKeyPair();
  rememberVrfKey(accountId, vrf.secretKey);
  for (const db of nodes) {
    new SqliteValidatorSet(db).insert({
      accountId, nodePublicKey: `a${k}`.padEnd(64, '1'), vrfPublicKey: vrf.publicKey, stake: 0n, registeredAt: getLatestBlock(db)!.timestamp,
    });
  }
}

/** File against a validator and run the case to a guilty verdict. */
function convictValidator(net: CourtNetwork, nodes: DatabaseSync[], validatorId: string): string {
  const op = net.sign(nodes[0], 'alice', {
    type: 'court_file', defendantId: validatorId, caseType: 'not_human', counterpartId: '', stakePercent: 1, text: '', attachments: [],
  });
  commitCourt(nodes, { court: [op] });
  const caseId = deriveCaseId(op, chainBinding(nodes[0]));
  commitCourt(nodes, { advance: 120 }); // the response window closes
  for (let i = 0; i < 24 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
  const jury = (nodes[0].prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ?').all(caseId) as Array<{ juror_account_id: string }>).map((r) =>
    nameOf(net, r.juror_account_id),
  );
  vote(net, nodes, caseId, Object.fromEntries(jury.map((n) => [n, 'not_human' as const])));
  commitCourt(nodes, { advance: 120 });
  assert.equal(caseRow(nodes[0], caseId).final_verdict, 'guilty');
  return caseId;
}

describe('2. vouching cannot strike jurors or make an account unchallengeable', () => {
  it('a defendant who vouches for every miner can still be challenged, and those miners still judge', () => {
    const net = makeCourtNetwork({ jurors: 4 });
    const nodes = [openCourtNode(net)];
    for (const j of ['juror-1', 'juror-2', 'juror-3', 'juror-4']) vouchOn(nodes, net, 'bob', j);
    const op = fileOp(net, nodes[0], 'alice', 'bob');
    assert.equal(validateCourtOperationApplicable(nodes[0], op, op.timestamp), null);
    commitCourt(nodes, { court: [op] });
    const pool = poolIds(nodes[0], deriveCaseId(op, chainBinding(nodes[0])));
    for (const id of ids(net, ['juror-1', 'juror-2', 'juror-3', 'juror-4'])) assert.ok(pool.includes(id));
  });

  it("a challenger's own vouches strike nobody; vouches for a party still do", () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const nodes = [openCourtNode(net)];
    vouchOn(nodes, net, 'alice', 'juror-1'); // the challenger vouches: stays in
    vouchOn(nodes, net, 'alice', 'juror-2'); // the challenger vouches: stays in
    vouchOn(nodes, net, 'juror-3', 'bob'); // vouched for the defendant: out
    vouchOn(nodes, net, 'juror-4', 'alice'); // vouched for the challenger: out
    const caseId = openOn(net, nodes);
    const pool = poolIds(nodes[0], caseId);
    for (const id of ids(net, ['juror-1', 'juror-2', 'juror-5', 'juror-6'])) assert.ok(pool.includes(id));
    for (const id of ids(net, ['juror-3', 'juror-4'])) assert.ok(!pool.includes(id));
  });
});

describe('3. the jury cannot change after the seed', () => {
  it('every pool member puts its juror stake in escrow when the pool is fixed: spending, vouching savings away or closing its miner afterwards leaves that stake at risk', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const id = (n: string) => net.actor(n).accountId;
    const members = ['juror-1', 'juror-2', 'juror-3'];
    const caseId = openOn(net, nodes);
    const before = new Map(members.map((n) => [n, balances(nodes[0], id(n))]));
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending');
    // The move's block moved each member's juror stake from earned into locked.
    const escrow = (n: string) =>
      BigInt((nodes[0].prepare('SELECT amount FROM court_juror_escrow WHERE account_id = ?').get(id(n)) as { amount: string }).amount);
    for (const n of members) {
      assert.ok(escrow(n) > 0n, n);
      assert.equal(balances(nodes[0], id(n)).locked - before.get(n)!.locked, escrow(n), `${n}: escrow locked`);
      assert.equal(before.get(n)!.earned - balances(nodes[0], id(n)).earned, escrow(n), `${n}: escrow out of earned`);
    }
    const escrowed = new Map(members.map((n) => [n, escrow(n)]));
    // After the pool is fixed (on a real chain, after seeing the seed blocks):
    // juror-1 empties its savings (spent, or locked in a refundable vouch: the
    // old way to sit with nothing at risk), and juror-2 stops mining.
    const spent = balances(nodes[0], id('juror-1')).earned;
    for (const db of nodes) {
      updateBalance(db, id('juror-1'), 'earned_balance', 0n);
      db.prepare("UPDATE miners SET is_active = 0 WHERE id = 'miner-juror-2'").run();
    }
    for (let i = 0; i < 24 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
    assert.equal(caseRow(nodes[0], caseId).status, 'voting', 'the jury is seated, not shrunk away');
    const seated = nodes[0].prepare('SELECT juror_account_id, stake, stake_short FROM court_jurors WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{
      juror_account_id: string;
      stake: string;
      stake_short: number;
    }>;
    assert.deepEqual(seated.map((s) => s.juror_account_id), ids(net, members).sort());
    for (const n of members) {
      const row = seated.find((s) => s.juror_account_id === id(n))!;
      assert.deepEqual([BigInt(row.stake), row.stake_short], [escrowed.get(n)!, 0], `${n} sits with its escrow at risk`);
    }
    // juror-1 votes against the verdict and loses the stake it put in escrow; juror-2 and juror-3 split it.
    const mid = new Map(members.map((n) => [n, balances(nodes[0], id(n))]));
    vote(net, nodes, caseId, { 'juror-1': 'not_human', 'juror-2': 'human', 'juror-3': 'human' });
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).final_verdict, 'innocent');
    const lost = escrowed.get('juror-1')!;
    const total = (n: string) => balances(nodes[0], id(n)).earned + balances(nodes[0], id(n)).locked;
    assert.equal(mid.get('juror-1')!.earned, 0n);
    assert.ok(spent > 0n);
    assert.equal(total('juror-1'), mid.get('juror-1')!.locked - lost, 'juror-1 lost its stake');
    for (const n of ['juror-2', 'juror-3']) {
      assert.equal(total(n), mid.get(n)!.earned + mid.get(n)!.locked + lost / 2n, `${n} took half the forfeit`);
    }
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('members not drawn get their escrow back at the draw, and a case that closes before its draw gives every member its escrow back', () => {
    const net = makeCourtNetwork({ jurors: 5 });
    const nodes = [openCourtNode(net)];
    const id = (n: string) => net.actor(n).accountId;
    const members = ['juror-1', 'juror-2', 'juror-3', 'juror-4', 'juror-5'];
    const caseId = openOn(net, nodes);
    const before = new Map(members.map((n) => [n, balances(nodes[0], id(n))]));
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    for (const n of members) assert.ok(balances(nodes[0], id(n)).locked > before.get(n)!.locked, `${n} in escrow`);
    for (let i = 0; i < 24 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
    const seated = new Set(
      (nodes[0].prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ?').all(caseId) as Array<{ juror_account_id: string }>).map((r) => r.juror_account_id),
    );
    assert.equal(seated.size, 3);
    for (const n of members) {
      if (seated.has(id(n))) continue;
      assert.equal(balances(nodes[0], id(n)).locked, before.get(n)!.locked, `${n}: escrow back`);
      assert.equal(balances(nodes[0], id(n)).earned, before.get(n)!.earned, `${n}: escrow back into earned`);
    }
    assert.equal(nodes[0].prepare('SELECT COUNT(*) AS n FROM court_jury_pool').get()!.n, 0);

    // A pool fixed but never drawn: close the case directly while the pool stands.
    const net2 = makeCourtNetwork({ jurors: 3 });
    const db2 = openCourtNode(net2);
    const id2 = (n: string) => net2.actor(n).accountId;
    const case2 = openOn(net2, [db2]);
    const before2 = new Map(['juror-1', 'juror-2', 'juror-3'].map((n) => [n, balances(db2, id2(n))]));
    commitCourt([db2], { court: [net2.sign(db2, 'bob', { type: 'court_demand_trial', caseId: case2 })] });
    closeCase(db2, case2, 'dismissed', 'dismissed', 'test', getLatestBlock(db2)!.timestamp, getLatestBlock(db2)!.number);
    for (const n of ['juror-1', 'juror-2', 'juror-3']) assert.deepEqual(balances(db2, id2(n)), before2.get(n), `${n}: escrow back on close`);
  });

  it('a pool member frozen after the pool is fixed keeps its seat and its escrowed stake at risk (so filing against a juror cannot knock it off or empty its stake)', () => {
    const net = makeCourtNetwork({ jurors: 4 });
    const nodes = [openCourtNode(net)];
    const caseId = openOn(net, nodes);
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    const escrow = new Map(
      (
        nodes[0]
          .prepare('SELECT e.account_id, e.stake FROM court_juror_escrow e JOIN court_jury_pool p ON p.juror_account_id = e.account_id WHERE p.case_id = ?')
          .all(caseId) as Array<{ account_id: string; stake: string }>
      ).map((r) => [r.account_id, r.stake]),
    );
    assert.equal(escrow.size, 4);
    // Pool of 4, jury of 3: every pool member becomes a defendant (frozen)
    // before the draw, so whoever is drawn is frozen. (Written straight into
    // court_cases: four real filings would each need three free jurors.)
    const template = nodes[0].prepare('SELECT * FROM court_cases WHERE id = ?').get(caseId) as Record<string, unknown>;
    const cols = Object.keys(template);
    for (const db of nodes) {
      for (const j of ['juror-1', 'juror-2', 'juror-3', 'juror-4']) {
        const row = { ...template, id: `freeze-${j}`, defendant_id: net.actor(j).accountId, status: 'arbitration', challenger_stake: '0' };
        db.prepare(`INSERT INTO court_cases (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
          ...(cols.map((c) => row[c as keyof typeof row]) as Array<string | number | null>),
        );
      }
    }
    for (let i = 0; i < 24 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
    assert.equal(caseRow(nodes[0], caseId).status, 'voting');
    const seated = nodes[0].prepare('SELECT juror_account_id, stake, stake_short FROM court_jurors WHERE case_id = ?').all(caseId) as Array<{
      juror_account_id: string;
      stake: string;
      stake_short: number;
    }>;
    assert.equal(seated.length, 3);
    for (const s of seated) assert.deepEqual([s.stake, s.stake_short], [escrow.get(s.juror_account_id), 0]);
  });

  it('a miner who is a defendant when the pool is fixed is in it like anyone, with its stake in escrow (a cheap filing strikes nobody)', () => {
    const net = makeCourtNetwork({ jurors: 4 });
    const nodes = [openCourtNode(net)];
    const caseId = openOn(net, nodes);
    // Before the move, juror-1 becomes a defendant elsewhere (written straight
    // into court_cases, as above).
    const template = nodes[0].prepare('SELECT * FROM court_cases WHERE id = ?').get(caseId) as Record<string, unknown>;
    const cols = Object.keys(template);
    const row = { ...template, id: 'freeze-juror-1', defendant_id: net.actor('juror-1').accountId, status: 'arbitration', challenger_stake: '0' };
    nodes[0].prepare(`INSERT INTO court_cases (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
      ...(cols.map((c) => row[c as keyof typeof row]) as Array<string | number | null>),
    );
    const before = balances(nodes[0], net.actor('juror-1').accountId);
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    const pool = nodes[0].prepare('SELECT juror_account_id FROM court_jury_pool WHERE case_id = ?').all(caseId) as Array<{ juror_account_id: string }>;
    assert.equal(pool.length, 4);
    assert.ok(pool.some((p) => p.juror_account_id === net.actor('juror-1').accountId));
    const j1 = nodes[0].prepare('SELECT amount FROM court_juror_escrow WHERE account_id = ?').get(net.actor('juror-1').accountId) as { amount: string };
    assert.ok(BigInt(j1.amount) > 0n);
    assert.equal(balances(nodes[0], net.actor('juror-1').accountId).locked - before.locked, BigInt(j1.amount));
  });

  it('the dismissal fee goes to the fee pool, not the defendant', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net)];
    const bob = net.actor('bob').accountId;
    const bobBefore = balances(nodes[0], bob).earned;
    const caseId = openOn(net, nodes);
    for (const db of nodes) db.exec("UPDATE miners SET is_active = 0 WHERE id LIKE 'miner-juror-%'");
    const poolBefore = getFeePool(nodes[0]).totalAccumulated;
    commitCourt(nodes, { advance: 120 });
    advanceBlocks(nodes, JURY_SEED_BLOCKS + 1);
    assert.equal(caseRow(nodes[0], caseId).status, 'dismissed');
    assert.equal(balances(nodes[0], bob).earned, bobBefore);
    assert.equal(getFeePool(nodes[0]).totalAccumulated - poolBefore, pts(100));
  });
});

describe('4. held payouts move with the rebase', () => {
  it('a deferred payout is scaled with the locked balance it sits in, and releasing it after a rebase leaves nothing stranded', () => {
    const net = makeCourtNetwork({ jurors: 9 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseA = openOn(net, nodes, 'alice', 'bob');
    const caseB = openOn(net, nodes, 'juror-6', 'alice'); // alice is frozen
    const jury = seatJury(net, nodes, caseA);
    vote(net, nodes, caseA, Object.fromEntries(jury.map((n) => [n, 'human' as const])));
    commitCourt(nodes, { advance: 120 });
    const [alice, bob] = ids(net, ['alice', 'bob']);
    const heldBefore = BigInt((nodes[0].prepare('SELECT amount FROM court_deferred_payouts').get() as { amount: string }).amount);
    assert.ok(heldBefore > 0n);
    const lockedBefore = balances(nodes[0], alice).locked;

    let ratio: { target: bigint; pre: bigint } | null = null;
    for (const db of nodes) {
      const ev = rebase(db, getLatestBlock(db)!.timestamp)!;
      ratio = { target: ev.targetTotal, pre: ev.preRebaseTotal };
    }
    assert.ok(ratio && ratio.target !== ratio.pre, 'the rebase changed balances');
    const held = BigInt((nodes[0].prepare('SELECT amount FROM court_deferred_payouts').get() as { amount: string }).amount);
    assert.equal(held, (heldBefore * ratio!.target) / ratio!.pre);
    const lockedAfterRebase = balances(nodes[0], alice).locked;
    assert.equal(lockedAfterRebase, (lockedBefore * ratio!.target) / ratio!.pre);

    // alice is found human: the held payout is released to bob.
    const bobBefore = balances(nodes[0], bob).earned;
    const juryB = seatJury(net, nodes, caseB);
    vote(net, nodes, caseB, Object.fromEntries(juryB.map((n) => [n, 'human' as const])));
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseB).final_verdict, 'innocent');
    assert.equal(balances(nodes[0], bob).earned - bobBefore, held);
    // What alice had locked beyond the payout is still exactly what it was, scaled.
    assert.equal(balances(nodes[0], alice).locked, lockedAfterRebase - held);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });
});

describe('5. a friendly case buys no immunity', () => {
  it('withdrawing pays the fee into the fee pool, and anyone else can file against the defendant at once', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const nodes = [openCourtNode(net)];
    const bob = net.actor('bob').accountId;
    const bobBefore = balances(nodes[0], bob).earned;
    const caseId = openOn(net, nodes, 'alice', 'bob');
    const poolBefore = getFeePool(nodes[0]).totalAccumulated;
    commitCourt(nodes, { court: [net.sign(nodes[0], 'alice', { type: 'court_withdraw', caseId })] });
    assert.equal(caseRow(nodes[0], caseId).status, 'withdrawn');
    assert.equal(balances(nodes[0], bob).earned, bobBefore, 'the defendant gets nothing back from its friend');
    assert.equal(getFeePool(nodes[0]).totalAccumulated - poolBefore, pts(100));
    const other = fileOp(net, nodes[0], 'juror-1', 'bob');
    assert.equal(validateCourtOperationApplicable(nodes[0], other, other.timestamp), null);
  });
});

describe('6 and 10. a validator found not human never shrinks the set below the liveness floor', () => {
  it(`with ${MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL} validators the convicted one keeps its seat and bonded stake, cannot leave, and is removed (stake taken by the guilty rules) once a fourth is active`, () => {
    const net = makeCourtNetwork({ jurors: 6, validators: 3 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const v3 = net.set.keystores[2].accountId;
    const stake = BigInt((nodes[0].prepare('SELECT stake FROM validators WHERE account_id = ?').get(v3) as { stake: string }).stake);
    const caseId = convictValidator(net, nodes, v3);
    const vs = new SqliteValidatorSet(nodes[0]);
    assert.equal(vs.findByAccountId(v3)!.isActive, true, 'removing it would leave two');
    assert.equal(vs.activeCount(), 3);
    assert.deepEqual(balances(nodes[0], v3), { earned: 0n, locked: stake });
    assert.match(String(checkValidatorDeregistration(nodes[0], v3)), /court found this validator not human/);
    advanceBlocks(nodes, 2);
    assert.equal(vs.findByAccountId(v3)!.isActive, true);

    const alice = net.actor('alice').accountId;
    const aliceBefore = balances(nodes[0], alice).earned;
    const supplyBefore = totalSupply(nodes[0]);
    addValidator(nodes, net.actor('juror-6').accountId);
    commitCourt(nodes);
    for (const db of nodes) {
      assert.equal(new SqliteValidatorSet(db).findByAccountId(v3)!.isActive, false);
      assert.equal(new SqliteValidatorSet(db).activeCount(), MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL);
      assert.deepEqual(balances(db, v3), { earned: 0n, locked: 0n });
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM court_validator_removals').get()!.n, 0);
    }
    const bounty = percentOf(stake, 20);
    assert.ok(balances(nodes[0], alice).earned - aliceBefore >= bounty, 'the challenger gets the bounty on the bonded stake');
    const burnedNow = (nodes[0].prepare("SELECT reference_id, amount FROM transaction_log WHERE reference_id = ?").all(`court:${caseId}:validator-stake-burn`) as unknown[]).length;
    assert.equal(burnedNow, 1);
    assert.ok(supplyBefore - totalSupply(nodes[0]) >= stake - bounty, 'the rest is burned');
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('the last validator: kept while it is the only one, removed only once the set is above the floor', () => {
    const net = makeCourtNetwork({ jurors: 6, validators: 1 });
    const nodes = [openCourtNode(net)];
    const v = net.set.keystores[0].accountId;
    convictValidator(net, nodes, v);
    assert.match(String(checkValidatorDeregistration(nodes[0], v)), /last active validator/);
    addValidator(nodes, net.actor('juror-5').accountId);
    addValidator(nodes, net.actor('juror-6').accountId);
    commitCourt(nodes);
    assert.equal(new SqliteValidatorSet(nodes[0]).findByAccountId(v)!.isActive, true, 'three active: removing one would leave two');
    addValidator(nodes, net.actor('bob').accountId);
    commitCourt(nodes);
    assert.equal(new SqliteValidatorSet(nodes[0]).findByAccountId(v)!.isActive, false);
    assert.deepEqual(balances(nodes[0], v), { earned: 0n, locked: 0n });
  });

  it("is not removed while the parent certificate's other signers would fall short of a quorum of the smaller set", () => {
    const net = makeCourtNetwork({ validators: 5 });
    const db = openCourtNode(net);
    const [v1, v2, v3, v4] = net.set.keystores.map((k) => k.accountId);
    db.prepare("INSERT INTO court_validator_removals (account_id, case_id, found_at) VALUES (?, 'no-case', 1)").run(v1);
    const cert = (signers: string[]) =>
      ({ height: 1, round: 0, blockHash: 'ab'.repeat(32), precommits: signers.map((id) => ({ validatorAccountId: id, blockHash: 'ab'.repeat(32) })) }) as never;
    const now = getLatestBlock(db)!.timestamp;
    // Four would remain (quorum 3); only two other validators signed.
    assert.equal(removeConvictedValidators(db, now, cert([v1, v2, v3])), 0);
    assert.equal(new SqliteValidatorSet(db).findByAccountId(v1)!.isActive, true);
    // Three others signed: safe.
    assert.equal(removeConvictedValidators(db, now, cert([v2, v3, v4])), 1);
    assert.equal(new SqliteValidatorSet(db).findByAccountId(v1)!.isActive, false);
  });
});

describe('7. court work per block is bounded', () => {
  it(`a block carries at most ${MAX_COURT_POOL_OPS_PER_BLOCK} filings, trial demands and appeals; the producer leaves the rest queued`, () => {
    const net = makeCourtNetwork({ jurors: 30 });
    const db = openCourtNode(net);
    const ops: CourtOperation[] = [];
    for (let k = 1; k <= 25; k++) ops.push(fileOp(net, db, `juror-${k}`, `juror-${k + 1}`));
    const tooMany = buildCourtPayload(db, { court: ops.slice(0, MAX_COURT_POOL_OPS_PER_BLOCK + 1) });
    const res = checkBlockContentIntegrity(tooMany);
    assert.equal(res.valid, false);
    assert.match(String(res.error), /more than 20 filings, trial demands and appeals/);
    assert.equal(checkBlockContentIntegrity(buildCourtPayload(db, { court: ops.slice(0, MAX_COURT_POOL_OPS_PER_BLOCK) })).valid, true);
    const ts = getLatestBlock(db)!.timestamp + 10;
    for (const op of ops) assert.equal(enqueueCourtOperation(db, op, ts), true);
    const picked = selectCourtOperationsForBlock(db, ts);
    assert.equal(picked.filter((o) => isCourtPoolOperation(o)).length, MAX_COURT_POOL_OPS_PER_BLOCK);
  });

  it(`at most ${MAX_TRIAL_MOVES_PER_BLOCK} cases move to trial in one block; the rest move in the next`, () => {
    const net = makeCourtNetwork({ jurors: 30 });
    const nodes = [openCourtNode(net)];
    const ops = Array.from({ length: MAX_TRIAL_MOVES_PER_BLOCK + 1 }, (_, i) => fileOp(net, nodes[0], `juror-${i + 1}`, `juror-${i + 12}`));
    commitCourt(nodes, { court: ops });
    const count = (status: string) => (nodes[0].prepare('SELECT COUNT(*) AS n FROM court_cases WHERE status = ?').get(status) as { n: number }).n;
    assert.equal(count('arbitration'), MAX_TRIAL_MOVES_PER_BLOCK + 1);
    commitCourt(nodes, { advance: 120 }); // every response window closes
    assert.equal(count('arbitration'), 1);
    assert.equal(count('jury_pending'), MAX_TRIAL_MOVES_PER_BLOCK);
    commitCourt(nodes);
    assert.equal(count('arbitration'), 0);
  });
});

describe('8. the per-party character limit reads stored lengths, not text', () => {
  const post = (net: CourtNetwork, db: DatabaseSync, who: string, caseId: string, text: string) =>
    net.sign(db, who, { type: 'court_argue', caseId, text, attachments: [], offers: [] } as never);

  it('a node holding different text (outside the state root) still refuses the same post as every other node', () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseId = openOn(net, nodes);
    const full = 'x'.repeat(4999);
    commitCourt(nodes, { court: Array.from({ length: 10 }, (_, i) => post(net, nodes[0], 'bob', caseId, `${full}${i}`)) });
    const stored = nodes[0].prepare("SELECT SUM(text_chars) AS n FROM court_arguments WHERE role = 'defendant'").get() as { n: number };
    assert.equal(stored.n, MAX_TEXT_CHARS_PER_PARTY);
    // Node B lost the text (it is not in the state root, so the chain still agrees).
    nodes[1].prepare("UPDATE court_arguments SET text = '' WHERE role = 'defendant'").run();
    assert.equal(computeStateRoot(nodes[1]), computeStateRoot(nodes[0]));
    const more = post(net, nodes[0], 'bob', caseId, 'one more thing');
    for (const db of nodes) assert.match(String(validateCourtOperationApplicable(db, more, more.timestamp)), /characters per party per case/);
  });

  it('the stored length is in the state root', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const caseId = openOn(net, [db]);
    commitCourt([db], { court: [post(net, db, 'bob', caseId, 'hello')] });
    const before = computeStateRoot(db);
    db.prepare("UPDATE court_arguments SET text_chars = 0 WHERE role = 'defendant'").run();
    assert.notEqual(computeStateRoot(db), before);
  });

  it('the schema v34 migration (from v32, what main shipped, or v33, which never did) fills the length of posts already stored and adds the new tables', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    db.exec(`
      ALTER TABLE court_arguments DROP COLUMN text_chars;
      ALTER TABLE court_jurors DROP COLUMN stake_short;
      DROP TABLE court_validator_removals;
      DROP TABLE court_juror_escrow;
      DROP TABLE proposer_rosters;
      CREATE TABLE blocks_v32 AS SELECT number, day, timestamp, previous_hash, hash, merkle_root, transaction_count,
        rebase_event, prev_commit_cert_hash, validator_changes, account_registrations, vouch_operations, miner_operations,
        panel_operations, tagging_operations, evidence, param_changes, parent_state_root, court_operations FROM blocks;
      DROP TABLE blocks;
      ALTER TABLE blocks_v32 RENAME TO blocks;
      INSERT INTO court_arguments (id, case_id, seq, submitter_id, role, text, attachments, offers, created_at, height, content_hash)
        VALUES ('arg-1', 'case-1', 1, 'acct', 'challenger', 'hello there', NULL, NULL, 1, 1, 'h');
      UPDATE schema_version SET version = 32;
    `);
    initializeSchema(db);
    assert.equal((db.prepare('SELECT text_chars FROM court_arguments').get() as { text_chars: number }).text_chars, 11);
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols('court_jurors').includes('stake_short'));
    assert.deepEqual(cols('court_juror_escrow'), ['account_id', 'stake', 'amount'], 'miners get their one juror escrow');
    assert.ok(cols('proposer_rosters').length > 0, 'proposer rosters get their table');
    assert.ok(cols('court_validator_removals').length > 0);
    for (const c of ['proposer_id', 'proposer_round', 'vrf_proof', 'parent_seed']) assert.ok(cols('blocks').includes(c), `blocks gain ${c}`);
    // A database this branch stamped v33 (never shipped; one holding blocks is
    // refused by the chain rules check) is brought to the same shape: the
    // escrow table, and no per-member stake left in the pool.
    const dev = new DatabaseSync(':memory:');
    initializeSchema(dev);
    dev.exec(`
      DROP TABLE court_juror_escrow;
      DROP TABLE court_jury_pool;
      CREATE TABLE court_jury_pool (case_id TEXT NOT NULL, round INTEGER NOT NULL, juror_account_id TEXT NOT NULL,
        miner_id TEXT NOT NULL, stake TEXT NOT NULL DEFAULT '0', PRIMARY KEY (case_id, round, juror_account_id));
      INSERT INTO court_jury_pool VALUES ('case-1', 1, 'acct', 'miner', '5');
      UPDATE schema_version SET version = 33;
    `);
    initializeSchema(dev);
    const devCols = (t: string) => (dev.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    assert.deepEqual(devCols('court_juror_escrow'), ['account_id', 'stake', 'amount'], 'v33 to v34 adds court_juror_escrow');
    assert.deepEqual(devCols('court_jury_pool'), ['case_id', 'round', 'juror_account_id', 'miner_id'], 'and drops the pool stake column');
    assert.equal((dev.prepare('SELECT COUNT(*) AS n FROM court_jury_pool').get() as { n: number }).n, 1, 'keeping the rows');
    for (const spec of COURT_CONSENSUS_TABLES) {
      const known = [...spec.columns, ...Object.keys(spec.excludedColumns ?? {})].sort();
      assert.deepEqual(devCols(spec.table).sort(), known, `${spec.table}: exactly the columns the state root registry knows`);
    }
  });
});

describe('11. a convicted validator keeps exactly its bond until it is removed', () => {
  it('its stakes in other cases go to zero with the verdict, so an accomplice cannot be paid out of the bond, and the record and the locked balance keep agreeing', () => {
    const net = makeCourtNetwork({ jurors: 8, validators: 2, protocolParams: { 'court.max_appeals': 0 } });
    const nodes = [openCourtNode(net)];
    const db = nodes[0];
    const id = (n: string) => net.actor(n).accountId;
    const V = 'juror-8';
    addValidator(nodes, id(V));
    // Bond 2,000 points: the validator record and the locked balance agree.
    const bond = pts(2000);
    db.prepare('UPDATE validators SET stake = ? WHERE account_id = ?').run(bond.toString(), id(V));
    const b0 = balances(db, id(V));
    updateBalance(db, id(V), 'earned_balance', b0.earned - bond);
    updateBalance(db, id(V), 'locked_balance', b0.locked + bond);
    const record = () => new SqliteValidatorSet(db).findByAccountId(id(V))!;
    // V files case X against an accomplice (juror-7) at 50%; then alice files Z against V.
    const opX = net.sign(db, V, { type: 'court_file', defendantId: id('juror-7'), caseType: 'not_human', counterpartId: '', stakePercent: 50, text: '', attachments: [] });
    commitCourt(nodes, { court: [opX] });
    const X = deriveCaseId(opX, chainBinding(db));
    assert.ok(caseRow(db, X).challenger_stake !== '0');
    const opZ = net.sign(db, 'alice', { type: 'court_file', defendantId: id(V), caseType: 'not_human', counterpartId: '', stakePercent: 1, text: '', attachments: [] });
    commitCourt(nodes, { court: [opZ] });
    const Z = deriveCaseId(opZ, chainBinding(db));
    commitCourt(nodes, { court: [net.sign(db, V, { type: 'court_demand_trial', caseId: Z })] });
    const zJury = seatJury(net, nodes, Z);
    vote(net, nodes, Z, Object.fromEntries(zJury.map((n) => [n, 'not_human' as const])));
    assert.equal(caseRow(db, Z).final_verdict, 'guilty');
    // The set is at the floor, so V keeps its seat for now, bond and all.
    assert.equal(new SqliteValidatorSet(db).activeCount(), MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM court_validator_removals').get() as { n: number }).n, 1);
    assert.equal(record().isActive, true);
    assert.equal(record().stake, bond);
    assert.equal(balances(db, id(V)).locked, bond, 'only the bond is left, and it matches the record');
    assert.equal(caseRow(db, X).challenger_stake, '0', 'its stake in case X went with the verdict');
    // Case X now ends with juror-7 found human: under the old rules 50% of a
    // stake that was already taken would come out of the bond, to juror-7.
    const accompliceBefore = balances(db, id('juror-7')).earned;
    if (caseRow(db, X).status === 'arbitration') commitCourt(nodes, { court: [net.sign(db, 'juror-7', { type: 'court_demand_trial', caseId: X })] });
    const xJury = seatJury(net, nodes, X);
    vote(net, nodes, X, Object.fromEntries(xJury.map((n) => [n, 'human' as const])));
    assert.equal(caseRow(db, X).final_verdict, 'innocent');
    assert.equal(balances(db, id('juror-7')).earned, accompliceBefore, 'nothing paid out of the bond');
    assert.equal(balances(db, id(V)).locked, bond);
    assert.equal(record().stake, bond);
  });

  it('no court take reaches below the bond of a validator waiting for removal', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const db = openCourtNode(net);
    const id = net.actor('juror-3').accountId;
    addValidator([db], id);
    const bond = pts(500);
    db.prepare('UPDATE validators SET stake = ? WHERE account_id = ?').run(bond.toString(), id);
    updateBalance(db, id, 'locked_balance', bond + pts(100));
    db.prepare("INSERT INTO court_validator_removals (account_id, case_id, found_at) VALUES (?, 'some-case', 1)").run(id);
    assert.equal(courtTakeable(db, id), pts(100));
    assert.equal(takeLocked(db, id, pts(1000)), pts(100));
    assert.equal(balances(db, id).locked, bond);
    assert.equal(takeLocked(db, id, pts(1)), 0n);
    // Once it has left the set, nothing is held back.
    db.prepare('UPDATE validators SET is_active = 0 WHERE account_id = ?').run(id);
    assert.equal(courtTakeable(db, id), bond);
  });

  it('a closed account cannot vote, whatever seat it holds', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net)];
    const caseId = fileCase(net, nodes);
    const jury = seatJury(net, nodes, caseId);
    nodes[0].prepare('UPDATE accounts SET is_active = 0 WHERE id = ?').run(net.actor(jury[0]).accountId);
    const op = commitOp(net, nodes[0], jury[0], caseId, 1, 'human');
    assert.match(String(validateCourtOperationApplicable(nodes[0], op, op.timestamp)), /closed account cannot vote/);
    const ok = commitOp(net, nodes[0], jury[1], caseId, 1, 'human');
    assert.equal(validateCourtOperationApplicable(nodes[0], ok, ok.timestamp), null);
  });
});

describe('12. panel reviewers on the jury', () => {
  /** Write a panel for `account` with the given status, completion time and reviewing miners. */
  function panel(db: DatabaseSync, account: string, panelId: string, status: string, completedAt: number | null, reviewers: string[]): void {
    db.prepare('INSERT INTO verification_panels (id, account_id, status, created_at, completed_at) VALUES (?, ?, ?, 1, ?)').run(panelId, account, status, completedAt);
    for (const r of reviewers) {
      db.prepare("INSERT INTO panel_reviews (id, panel_id, miner_id, score, evidence_hash_of_review, submitted_at) VALUES (?, ?, ?, 90, 'x', 1)").run(`${panelId}-${r}`, panelId, `miner-${r}`);
    }
  }

  it('only the reviewers of the panel that set the defendant score are left out: older, withdrawn or expired panels strike nobody', () => {
    const net = makeCourtNetwork({ jurors: 8 });
    const db = openCourtNode(net);
    const bob = net.actor('bob').accountId;
    panel(db, bob, 'p-old', 'complete', 10, ['juror-1']); // superseded by p-current
    panel(db, bob, 'p-current', 'complete', 20, ['juror-2', 'juror-3']); // set the score
    panel(db, bob, 'p-withdrawn', 'withdrawn', 30, ['juror-4']); // scored, then withdrawn
    panel(db, bob, 'p-expired', 'expired', 40, ['juror-5']);
    const caseId = openOn(net, [db]);
    const conflicts = (db.prepare('SELECT account_id FROM court_case_conflicts WHERE case_id = ? ORDER BY account_id').all(caseId) as Array<{ account_id: string }>).map((r) => r.account_id);
    assert.deepEqual(conflicts, ids(net, ['juror-2', 'juror-3']).sort());
    const pool = poolIds(db, caseId);
    for (const n of ['juror-2', 'juror-3']) assert.ok(!pool.includes(net.actor(n).accountId), `${n} out`);
    for (const n of ['juror-1', 'juror-4', 'juror-5', 'juror-6']) assert.ok(pool.includes(net.actor(n).accountId), `${n} in`);
  });

  it('the conflicts are fixed at filing: a panel written after the filing strikes nobody', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const db = openCourtNode(net);
    const bob = net.actor('bob').accountId;
    const caseId = openOn(net, [db]);
    panel(db, bob, 'p-late', 'complete', 99, ['juror-1', 'juror-2']);
    const pool = poolIds(db, caseId);
    for (const n of ['juror-1', 'juror-2']) assert.ok(pool.includes(net.actor(n).accountId), `${n} in`);
  });

  it('a defendant cannot ask for a new review panel while its case is open', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const db = openCourtNode(net);
    const bob = net.actor('bob');
    const op = () => signPanelCreate({ domain: chainDomain(db), accountId: bob.accountId, timestamp: getLatestBlock(db)!.timestamp, accountPrivateKey: bob.privateKey });
    assert.equal(validatePanelOperationApplicable(db, op(), getLatestBlock(db)!.timestamp), null);
    openOn(net, [db]);
    assert.match(String(validatePanelOperationApplicable(db, op(), getLatestBlock(db)!.timestamp)), /frozen by court case/);
  });
});

describe('13. one juror escrow per miner (third review C1, C2, C3)', () => {
  const poolOf = (db: DatabaseSync, caseId: string) =>
    (db.prepare('SELECT juror_account_id FROM court_jury_pool WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{ juror_account_id: string }>).map(
      (r) => r.juror_account_id,
    );
  const escrowOf = (db: DatabaseSync, accountId: string) => {
    const r = db.prepare('SELECT stake, amount FROM court_juror_escrow WHERE account_id = ?').get(accountId) as
      | { stake: string; amount: string }
      | undefined;
    return r ? { stake: r.stake, amount: r.amount } : undefined;
  };
  /** File both cases in one block, then move both to trial in the next (the sock case first). */
  function sockAndReal(net: CourtNetwork, db: DatabaseSync): { real: string; sock: string } {
    const fa = fileOp(net, db, 'alice', 'bob');
    const fs = fileOp(net, db, 'juror-8', 'dave');
    commitCourt([db], { court: [fa, fs] });
    const b = chainBinding(db);
    const real = deriveCaseId(fa, b);
    const sock = deriveCaseId(fs, b);
    commitCourt([db], {
      court: [net.sign(db, 'dave', { type: 'court_demand_trial', caseId: sock }), net.sign(db, 'bob', { type: 'court_demand_trial', caseId: real })],
    });
    return { real, sock };
  }
  const drainParams = { 'court.min_juror_stake_points': 100, 'court.min_challenge_stake_points': 100 };

  it('a sock case moved to trial in the same block leaves every miner in the real case pool, with one escrow each, and both cases are heard', () => {
    // Before: every pool escrowed every member separately. Miners holding 150
    // with a floor of 100 had 50 left once the sock case fixed its pool, so the
    // real case found no one to draw and was dismissed.
    const net = makeCourtNetwork({ jurors: 8, earned: 150, extra: ['dave'], protocolParams: drainParams });
    const db = openCourtNode(net);
    const s0 = totalSupply(db) + getFeePool(db).currentBalance;
    const before = new Map(['juror-1', 'juror-7'].map((n) => [n, balances(db, net.actor(n).accountId)]));
    const { real, sock } = sockAndReal(net, db);
    const honest = ids(net, ['juror-1', 'juror-2', 'juror-3', 'juror-4', 'juror-5', 'juror-6', 'juror-7']).sort();
    assert.deepEqual(poolOf(db, sock), honest, 'the sock pool (its challenger juror-8 is a party)');
    assert.deepEqual(poolOf(db, real), honest, 'the real pool: nobody squeezed out (juror-8 spent its savings on its filing)');
    for (const n of ['juror-1', 'juror-7']) {
      const id = net.actor(n).accountId;
      assert.deepEqual(escrowOf(db, id), { stake: pts(100).toString(), amount: pts(100).toString() }, `${n}: one escrow`);
      assert.equal(balances(db, id).locked - before.get(n)!.locked, pts(100), `${n}: locked once for both pools`);
    }
    for (let i = 0; i < 24 && [real, sock].some((c) => caseRow(db, c).status === 'jury_pending'); i++) commitCourt([db]);
    assert.equal(caseRow(db, real).status, 'voting', 'the real case is heard');
    assert.equal(caseRow(db, sock).status, 'voting');
    assert.equal(totalSupply(db) + getFeePool(db).currentBalance, s0, 'nothing created or lost');
  });

  it('rich accomplices cannot become the whole jury by draining honest miners with a sock case', () => {
    const net = makeCourtNetwork({ jurors: 8, earned: 150, extra: ['dave'], protocolParams: { ...drainParams, 'court.max_appeals': 0 } });
    for (const n of ['juror-6', 'juror-7', 'juror-8']) {
      const pk = net.actor(n).publicKey;
      net.set.spec.accounts.find((a) => a.publicKey === pk)!.earnedBalance = pts(100_000).toString();
    }
    const db = openCourtNode(net);
    const { real } = sockAndReal(net, db);
    const pool = poolOf(db, real);
    assert.equal(pool.length, 8);
    for (const id of ids(net, ['juror-1', 'juror-2', 'juror-3', 'juror-4', 'juror-5'])) assert.ok(pool.includes(id), 'honest miners stay in');
  });

  it('a miner drawn while it holds another open seat has another stake locked from its earned: every seat it loses is paid in full', () => {
    const net = makeCourtNetwork({ jurors: 3, extra: ['carol'], protocolParams: { 'court.max_appeals': 0 } });
    const db = openCourtNode(net);
    const nodes = [db];
    const fx = fileOp(net, db, 'alice', 'bob');
    const fy = fileOp(net, db, 'alice', 'carol');
    commitCourt(nodes, { court: [fx, fy] });
    const b = chainBinding(db);
    const cases = [deriveCaseId(fx, b), deriveCaseId(fy, b)];
    const members = ['juror-1', 'juror-2', 'juror-3'];
    const total = (n: string) => balances(db, net.actor(n).accountId).earned + balances(db, net.actor(n).accountId).locked;
    const start = new Map(members.map((n) => [n, total(n)]));
    commitCourt(nodes, {
      court: [net.sign(db, 'bob', { type: 'court_demand_trial', caseId: cases[0] }), net.sign(db, 'carol', { type: 'court_demand_trial', caseId: cases[1] })],
    });
    for (let i = 0; i < 24 && cases.some((c) => caseRow(db, c).status === 'jury_pending'); i++) commitCourt(nodes);
    const shortOf = (c: string) =>
      (db.prepare('SELECT stake_short FROM court_jurors WHERE case_id = ?').all(c) as Array<{ stake_short: number }>).map((r) => r.stake_short);
    for (const c of cases) assert.deepEqual(shortOf(c), [0, 0, 0], 'both juries are all three miners, every seat backed');
    const stake = BigInt(escrowOf(db, net.actor('juror-1').accountId)!.stake);
    for (const n of members) assert.equal(escrowOf(db, net.actor(n).accountId)!.amount, (2n * stake).toString(), `${n}: a stake behind each seat`);
    // juror-1 loses both; juror-2 and juror-3 win both.
    for (const c of cases) vote(net, nodes, c, { 'juror-1': 'not_human', 'juror-2': 'human', 'juror-3': 'human' });
    for (let i = 0; i < 5 && cases.some((c) => caseRow(db, c).status !== 'settled'); i++) commitCourt(nodes, { advance: 120 });
    for (const c of cases) assert.equal(caseRow(db, c).final_verdict, 'innocent');
    assert.equal(total('juror-1'), start.get('juror-1')! - 2n * stake, 'juror-1 forfeits a full stake for each seat');
    for (const n of ['juror-2', 'juror-3']) {
      assert.equal(total(n), start.get(n)! + stake, `${n}: half of each forfeit`);
      assert.equal(escrowOf(db, net.actor(n).accountId), undefined, `${n}: escrow back once nothing needs it`);
    }
  });

  /** Four cases against c1..c4, all three miners on every jury; returns the cases once the juries sit. */
  function fourJuries(net: CourtNetwork, db: DatabaseSync, beforeDraw?: () => void): string[] {
    const defs = ['c1', 'c2', 'c3', 'c4'];
    const files = defs.map((d) => fileOp(net, db, 'alice', d));
    commitCourt([db], { court: files });
    const b = chainBinding(db);
    const cases = files.map((f) => deriveCaseId(f, b));
    commitCourt([db], { court: defs.map((d, i) => net.sign(db, d, { type: 'court_demand_trial', caseId: cases[i] })) });
    beforeDraw?.();
    for (let i = 0; i < 30 && cases.some((c) => caseRow(db, c).status === 'jury_pending'); i++) commitCourt([db]);
    for (const c of cases) assert.equal(caseRow(db, c).status, 'voting');
    return cases;
  }
  const fourCases = { jurors: 3, extra: ['c1', 'c2', 'c3', 'c4', 'erin'], protocolParams: { 'court.max_appeals': 0 } };

  it('four seats and savings moved into a vouch after the draw: losing all four still costs four stakes (fourth review S1)', () => {
    // Before, one escrow backed every seat: juror-1 parked its earned in a vouch
    // once seated, lost all four, and paid one stake.
    const net = makeCourtNetwork(fourCases);
    const db = openCourtNode(net);
    const j1 = net.actor('juror-1').accountId;
    const total = () => balances(db, j1).earned + balances(db, j1).locked;
    const start = total();
    const cases = fourJuries(net, db);
    const stake = BigInt(escrowOf(db, j1)!.stake);
    assert.equal(escrowOf(db, j1)!.amount, (4n * stake).toString(), 'a stake locked behind each seat at the draw');
    const shorts = (db.prepare('SELECT stake_short FROM court_jurors WHERE juror_account_id = ?').all(j1) as Array<{ stake_short: number }>).map((r) => r.stake_short);
    assert.deepEqual(shorts, [0, 0, 0, 0], 'so no seat sits short');
    const bal = balances(db, j1);
    const park = createVouch(db, j1, net.actor('erin').accountId, Number((bal.earned * 100n) / (bal.earned + bal.locked)), { id: 'park', now: getLatestBlock(db)!.timestamp });
    for (const c of cases) vote(net, [db], c, { 'juror-1': 'not_human', 'juror-2': 'human', 'juror-3': 'human' });
    for (let i = 0; i < 5 && cases.some((c) => caseRow(db, c).status !== 'settled'); i++) commitCourt([db], { advance: 120 });
    withdrawVouch(db, park.id, getLatestBlock(db)!.timestamp);
    assert.equal(start - total(), 4n * stake);
  });

  it('savings parked in a vouch before the draw: the extra seats sit short, each forfeits only what backs it (never the backing of another seat), and its savings stay free (fifth review D1)', () => {
    // Before, what the seats lacked froze all its savings from the draw on,
    // and a lost short seat left a debt paid out of anything it received.
    const net = makeCourtNetwork(fourCases);
    const db = openCourtNode(net);
    const j1 = net.actor('juror-1').accountId;
    const total = () => balances(db, j1).earned + balances(db, j1).locked;
    let park = '';
    const cases = fourJuries(net, db, () => {
      // The pools are fixed; the seed is not known yet. juror-1 keeps half a stake of earned.
      const stake = BigInt(escrowOf(db, j1)!.stake);
      const bal = balances(db, j1);
      const pct = Number(((bal.earned - stake / 2n) * 100n) / (bal.earned + bal.locked));
      park = createVouch(db, j1, net.actor('erin').accountId, pct, { id: 'park', now: getLatestBlock(db)!.timestamp }).id;
    });
    const stake = BigInt(escrowOf(db, j1)!.stake);
    const seats = (db.prepare('SELECT case_id, stake, stake_short FROM court_jurors WHERE juror_account_id = ?').all(j1) as Array<{ case_id: string; stake: string; stake_short: number }>)
      .map((r) => ({ caseId: r.case_id, backing: BigInt(r.stake), short: r.stake_short }))
      .sort((x, y) => (x.backing < y.backing ? 1 : x.backing > y.backing ? -1 : 0));
    assert.deepEqual(seats.map((s) => s.short), [0, 1, 1, 1], 'its escrow backs one seat in full; the other three sit short');
    assert.equal(seats[0].backing, stake);
    assert.ok(seats[1].backing > 0n && seats[1].backing < stake, 'the earned it kept went behind the second seat');
    assert.deepEqual([seats[2].backing, seats[3].backing], [0n, 0n], 'nothing was left for the last two');
    const backed = seats.reduce((s, x) => s + x.backing, 0n);
    assert.equal(escrowOf(db, j1)!.amount, backed.toString(), 'its escrow holds exactly what backs its seats');
    assert.equal(balances(db, j1).earned, 0n);
    assert.equal(frozenProblem(db, j1), null, 'its savings are not held');
    const start = total();
    // It wins the case of its fully backed seat (sharing juror-3's forfeit with
    // juror-2) and loses the three short ones.
    const covered = seats[0].caseId;
    for (const c of cases) {
      vote(net, [db], c, c === covered ? { 'juror-1': 'human', 'juror-2': 'human', 'juror-3': 'not_human' } : { 'juror-1': 'not_human', 'juror-2': 'human', 'juror-3': 'human' });
    }
    for (let i = 0; i < 5 && cases.some((c) => caseRow(db, c).status !== 'settled'); i++) commitCourt([db], { advance: 120 });
    for (const c of cases) assert.equal(caseRow(db, c).final_verdict, 'innocent');
    const j3Seat = BigInt((db.prepare('SELECT stake FROM court_jurors WHERE case_id = ? AND juror_account_id = ?').get(covered, net.actor('juror-3').accountId) as { stake: string }).stake);
    assert.equal(total() - start, j3Seat / 2n - seats[1].backing, 'the short seats cost exactly their backing; the backed seat kept its stake and won its share');
    assert.equal(escrowOf(db, j1), undefined, 'no record is left behind');
    // Its parked savings come back and can go anywhere.
    withdrawVouch(db, park, getLatestBlock(db)!.timestamp);
    assert.ok(balances(db, j1).earned > 0n);
    assert.doesNotThrow(() => createVouch(db, j1, net.actor('c1').accountId, 5, { id: 'more', now: getLatestBlock(db)!.timestamp }));
  });

  it('a miner pinned into many seats by a flood of filings, never voting, loses at most what was locked behind them: no debt, nothing held (fifth review D1)', () => {
    // Before: an absent juror-1 holding 10,000 lost all of it, owed 3,000 more,
    // and its savings were frozen from the draw on.
    const N = 12;
    const defs = Array.from({ length: N }, (_, i) => `s${i}`);
    const net = makeCourtNetwork({ jurors: 3, extra: defs, protocolParams: { 'court.max_appeals': 0, 'court.juror_stake_percent': 10, 'court.court_voting_days': 3000 / 86_400, 'court.vote_reveal_days': 3000 / 86_400 } });
    const db = openCourtNode(net);
    const nodes = [db];
    const j1 = net.actor('juror-1').accountId;
    const total = () => balances(db, j1).earned + balances(db, j1).locked;
    const files = defs.map((d) => fileOp(net, db, 'alice', d));
    commitCourt(nodes, { court: files });
    const b = chainBinding(db);
    const cases = files.map((f) => deriveCaseId(f, b));
    commitCourt(nodes, { court: defs.map((d, i) => net.sign(db, d, { type: 'court_demand_trial', caseId: cases[i] })) });
    for (let i = 0; i < 40 && cases.some((c) => caseRow(db, c).status === 'jury_pending'); i++) commitCourt(nodes);
    for (const c of cases) assert.equal(caseRow(db, c).status, 'voting');
    const seats = db.prepare('SELECT stake, stake_short FROM court_jurors WHERE juror_account_id = ?').all(j1) as Array<{ stake: string; stake_short: number }>;
    assert.equal(seats.length, N, 'juror-1 sits on every jury');
    const backed = seats.reduce((s, r) => s + BigInt(r.stake), 0n);
    const stake = BigInt(escrowOf(db, j1)!.stake);
    assert.ok(backed < stake * BigInt(N), 'its savings could not back every seat');
    assert.ok(seats.some((r) => r.stake_short === 1));
    assert.equal(balances(db, j1).earned, 0n, 'it backed what it could at the draw');
    assert.equal(frozenProblem(db, j1), null, 'nothing is held');
    const start = total();
    commitCourt(nodes, { court: cases.flatMap((c) => ['juror-2', 'juror-3'].map((n) => commitOp(net, db, n, c, 1, 'not_human'))) });
    for (let i = 0; i < 3 && cases.some((c) => caseRow(db, c).status === 'voting'); i++) commitCourt(nodes, { advance: 1600 });
    commitCourt(nodes, { court: cases.flatMap((c) => ['juror-2', 'juror-3'].map((n) => revealOp(net, db, n, c, 1, 'not_human'))) });
    for (let i = 0; i < 4 && cases.some((c) => caseRow(db, c).status === 'revealing'); i++) commitCourt(nodes, { advance: 1600 });
    for (let i = 0; i < 8 && cases.some((c) => caseRow(db, c).status !== 'settled'); i++) commitCourt(nodes, { advance: 120 });
    for (const c of cases) assert.equal(caseRow(db, c).final_verdict, 'guilty');
    assert.equal(start - total(), backed, 'it loses what was locked behind its seats, and nothing more');
    assert.equal(escrowOf(db, j1), undefined, 'no debt is left');
    assert.equal(frozenProblem(db, j1), null);
    const cols = (db.prepare('PRAGMA table_info(court_juror_escrow)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.deepEqual(cols, ['account_id', 'stake', 'amount'], 'there is no debt column');
  });

  it('as a flood of cases closes, the escrow gives back all it holds beyond what open seats and pending pools need (final review E1)', () => {
    // Before, the escrow went back only once its miner was in no pool and held
    // no seat: one more filing kept all ten stakes locked, and a steady trickle
    // of overlapping filings kept them locked for good.
    const N = 10;
    const defs = Array.from({ length: N + 1 }, (_, i) => `s${i}`);
    const net = makeCourtNetwork({ jurors: 3, extra: defs, protocolParams: { 'court.max_appeals': 0, 'court.court_voting_days': 3000 / 86_400, 'court.vote_reveal_days': 3000 / 86_400 } });
    const db = openCourtNode(net);
    const nodes = [db];
    const j1 = net.actor('juror-1').accountId;
    const files = defs.slice(0, N).map((d) => fileOp(net, db, 'alice', d));
    commitCourt(nodes, { court: files });
    const b = chainBinding(db);
    const cases = files.map((f) => deriveCaseId(f, b));
    commitCourt(nodes, { court: defs.slice(0, N).map((d, i) => net.sign(db, d, { type: 'court_demand_trial', caseId: cases[i] })) });
    for (let i = 0; i < 40 && cases.some((c) => caseRow(db, c).status === 'jury_pending'); i++) commitCourt(nodes);
    const stake = BigInt(escrowOf(db, j1)!.stake);
    assert.equal(escrowOf(db, j1)!.amount, (BigInt(N) * stake).toString(), 'a stake behind each of its ten seats');
    // One more case, whose pool holds juror-1 while the flood is decided.
    const fx = fileOp(net, db, 'alice', defs[N]);
    commitCourt(nodes, { court: [fx] });
    const cx = deriveCaseId(fx, chainBinding(db));
    commitCourt(nodes, { court: [net.sign(db, defs[N], { type: 'court_demand_trial', caseId: cx })] });
    const lockedBefore = balances(db, j1).locked;
    const J = ['juror-1', 'juror-2', 'juror-3'];
    commitCourt(nodes, { court: cases.flatMap((c) => J.map((n) => commitOp(net, db, n, c, 1, 'not_human'))) });
    for (let i = 0; i < 3 && cases.some((c) => caseRow(db, c).status === 'voting'); i++) commitCourt(nodes, { advance: 10 });
    commitCourt(nodes, { court: cases.flatMap((c) => J.map((n) => revealOp(net, db, n, c, 1, 'not_human'))) });
    for (let i = 0; i < 6 && cases.some((c) => caseRow(db, c).status !== 'settled'); i++) commitCourt(nodes, { advance: 10 });
    for (const c of cases) assert.equal(caseRow(db, c).final_verdict, 'guilty', 'juror-1 won every seat');
    assert.equal(caseRow(db, cx).status, 'jury_pending');
    assert.ok(db.prepare('SELECT 1 FROM court_jury_pool WHERE case_id = ? AND juror_account_id = ?').get(cx, j1), 'still in the pending pool');
    assert.equal(escrowOf(db, j1)!.amount, stake.toString(), 'one stake stays for that pool');
    assert.equal(lockedBefore - balances(db, j1).locked, BigInt(N - 1) * stake, 'the other nine went back to earned');
  });

  it("a frozen juror's forfeit goes to the fee pool, not to the jurors who outvoted it", () => {
    // Before, a juror frozen by a case against it (which may take everything it
    // holds) could pass its stake to friends on a jury by voting against them.
    const net = makeCourtNetwork({ jurors: 3, protocolParams: { 'court.max_appeals': 0 } });
    const db = openCourtNode(net);
    const nodes = [db];
    const caseId = openOn(net, nodes);
    const jury = seatJury(net, nodes, caseId);
    assert.deepEqual([...jury].sort(), ['juror-1', 'juror-2', 'juror-3']);
    // juror-1 becomes a defendant elsewhere (written straight into court_cases, as in section 3).
    const template = db.prepare('SELECT * FROM court_cases WHERE id = ?').get(caseId) as Record<string, unknown>;
    const cols = Object.keys(template);
    const row = { ...template, id: 'freeze-juror-1', defendant_id: net.actor('juror-1').accountId, status: 'arbitration', challenger_stake: '0', arbitration_deadline: 2 ** 40 };
    db.prepare(`INSERT INTO court_cases (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
      ...(cols.map((c) => row[c as keyof typeof row]) as Array<string | number | null>),
    );
    const total = (n: string) => balances(db, net.actor(n).accountId).earned + balances(db, net.actor(n).accountId).locked;
    const mid = new Map(['juror-1', 'juror-2', 'juror-3'].map((n) => [n, total(n)]));
    const stake = BigInt((db.prepare('SELECT stake FROM court_jurors WHERE case_id = ? AND juror_account_id = ?').get(caseId, net.actor('juror-1').accountId) as { stake: string }).stake);
    const feeBefore = getFeePool(db).totalAccumulated;
    vote(net, nodes, caseId, { 'juror-1': 'not_human', 'juror-2': 'human', 'juror-3': 'human' });
    for (let i = 0; i < 5 && caseRow(db, caseId).status !== 'settled'; i++) commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(db, caseId).final_verdict, 'innocent');
    assert.equal(caseRow(db, 'freeze-juror-1').status, 'arbitration', 'juror-1 was still frozen at settlement');
    assert.equal(getFeePool(db).totalAccumulated - feeBefore, stake, 'into the fee pool');
    const paid = db.prepare('SELECT juror_account_id, paid FROM court_juror_duty WHERE case_id = ?').all(caseId) as Array<{ juror_account_id: string; paid: string }>;
    assert.equal(paid.length, 3);
    for (const p of paid) assert.equal(p.paid, '0', 'no juror is paid a share of it');
    // The fee pool pays every miner alike (these three included): juror-1 ends
    // exactly one stake behind the others.
    const gain = (n: string) => total(n) - mid.get(n)!;
    for (const n of ['juror-2', 'juror-3']) assert.equal(gain(n) - gain('juror-1'), stake, n);
  });

  it("a frozen applicant's open review panel takes no more scores (third review C4)", () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const db = openCourtNode(net);
    const bob = net.actor('bob').accountId;
    const panelId = 'ab'.repeat(20);
    db.prepare("INSERT INTO verification_panels (id, account_id, status, created_at, target_reviews) VALUES (?, ?, 'pending', 1, 3)").run(panelId, bob);
    const reviewer = net.actor('juror-1');
    const score = () =>
      signPanelScore({ domain: chainDomain(db), accountId: reviewer.accountId, panelId, score: 10, timestamp: getLatestBlock(db)!.timestamp, accountPrivateKey: reviewer.privateKey });
    assert.equal(validatePanelOperationApplicable(db, score(), getLatestBlock(db)!.timestamp), null, 'open to scores before the case');
    openOn(net, [db]);
    assert.match(String(validatePanelOperationApplicable(db, score(), getLatestBlock(db)!.timestamp)), /frozen by court case/);
  });
});

describe('14. pulling a vouch cannot strike a chosen miner from a case already filed (fourth review S3)', () => {
  it('a party or an ally pulling a vouch after the filing leaves the miner in the pool; one pulled before the filing does not', () => {
    const net = makeCourtNetwork({ jurors: 6, extra: ['erin'] });
    const db = openCourtNode(net);
    const id = (n: string) => net.actor(n).accountId;
    const t0 = getLatestBlock(db)!.timestamp;
    // Vouches that helped set each miner's score (older than its last panel).
    const vouches: Array<[string, string, string]> = [['bob', 'juror-1', 'v1'], ['erin', 'juror-2', 'v2'], ['erin', 'juror-3', 'v3']];
    for (const [from, to, vid] of vouches) createVouch(db, id(from), id(to), 15, { id: vid, now: t0 - 100 });
    for (const n of ['juror-1', 'juror-2', 'juror-3']) {
      db.prepare("INSERT INTO verification_panels (id, account_id, status, created_at, completed_at, median_score, target_reviews) VALUES (?, ?, 'complete', ?, ?, 100, 3)").run(
        n.replace('juror-', 'c').repeat(20).slice(0, 40), id(n), t0 - 90, t0 - 50,
      );
    }
    const withdraw = (from: string, vid: string) =>
      applyVouchOperation(db, { type: 'vouch_withdraw', voucherId: id(from), vouchId: vid, timestamp: 1, signature: 'ab'.repeat(32) } as never as VouchOperation, getLatestBlock(db)!.timestamp, getLatestBlock(db)!.number + 1);
    const caseId = (() => {
      const other = openOn(net, [db], 'juror-6', 'juror-5'); // a case already open: drops are recorded from now on
      withdraw('erin', 'v3'); // before alice's filing
      commitCourt([db]);
      const fa = fileOp(net, db, 'alice', 'bob');
      commitCourt([db], { court: [fa] });
      void other;
      return deriveCaseId(fa, chainBinding(db));
    })();
    withdraw('bob', 'v1'); // the defendant, frozen, may pull out
    withdraw('erin', 'v2'); // an ally
    const ph = (n: string) => (db.prepare('SELECT percent_human AS p FROM accounts WHERE id = ?').get(id(n)) as { p: number }).p;
    for (const n of ['juror-1', 'juror-2', 'juror-3']) assert.equal(ph(n), 85, `${n} fell below the minimum of 90`);
    commitCourt([db], { court: [net.sign(db, 'bob', { type: 'court_demand_trial', caseId })] });
    const pool = (db.prepare('SELECT juror_account_id AS a FROM court_jury_pool WHERE case_id = ?').all(caseId) as Array<{ a: string }>).map((r) => r.a);
    assert.ok(pool.includes(id('juror-1')), 'the defendant cannot strike juror-1');
    assert.ok(pool.includes(id('juror-2')), 'nor can an ally strike juror-2');
    assert.ok(!pool.includes(id('juror-3')), 'a drop before the filing counts');
    const drops = () => (db.prepare('SELECT COUNT(*) AS n FROM court_score_history').get() as { n: number }).n;
    assert.equal(drops(), 3);
    // Once no case filed at or before a drop is open, the drop goes.
    db.prepare("UPDATE court_cases SET status = 'settled' WHERE status <> 'settled'").run();
    commitCourt([db]);
    assert.equal(drops(), 0);
  });

  it('a score raised after the filing and lowered again counts as it stood at the filing, not at its peak (fifth review D4)', () => {
    // Before, only drops were recorded, each at the score just before it: a
    // review panel that raised juror-4 after the filing, then a vouch pulled,
    // left it in the pool at the raised score, below the minimum both at the
    // filing and after.
    const net = makeCourtNetwork({ jurors: 6, extra: ['erin'] });
    const db = openCourtNode(net);
    const id = (n: string) => net.actor(n).accountId;
    const ph = (n: string) => (db.prepare('SELECT percent_human AS p FROM accounts WHERE id = ?').get(id(n)) as { p: number }).p;
    const t0 = getLatestBlock(db)!.timestamp;
    createVouch(db, id('erin'), id('juror-4'), 15, { id: 'v4', now: t0 - 100 });
    db.prepare('UPDATE accounts SET percent_human = 85 WHERE id = ?').run(id('juror-4'));
    const fa = fileOp(net, db, 'alice', 'bob');
    commitCourt([db], { court: [fa] });
    const caseId = deriveCaseId(fa, chainBinding(db));
    // A review panel raises juror-4 to 100 after the filing (applied as the lane applies it).
    const panelId = 'dd'.repeat(20);
    db.prepare("INSERT INTO verification_panels (id, account_id, status, created_at, target_reviews) VALUES (?, ?, 'pending', ?, 1)").run(panelId, id('juror-4'), t0);
    const reviewer = net.actor('juror-5');
    const ts = getLatestBlock(db)!.timestamp;
    const score = signPanelScore({ domain: chainDomain(db), accountId: reviewer.accountId, panelId, score: 100, timestamp: ts, accountPrivateKey: reviewer.privateKey });
    applyPanelOperation(db, score, ts, getLatestBlock(db)!.number + 1);
    assert.equal(ph('juror-4'), 100, 'raised after the filing');
    commitCourt([db]);
    // Then its voucher pulls out.
    applyVouchOperation(
      db,
      { type: 'vouch_withdraw', voucherId: id('erin'), vouchId: 'v4', timestamp: 1, signature: 'ab'.repeat(32) } as never as VouchOperation,
      getLatestBlock(db)!.timestamp,
      getLatestBlock(db)!.number + 1,
    );
    assert.equal(ph('juror-4'), 85, 'lowered again');
    commitCourt([db], { court: [net.sign(db, 'bob', { type: 'court_demand_trial', caseId })] });
    const pool = (db.prepare('SELECT juror_account_id AS a FROM court_jury_pool WHERE case_id = ?').all(caseId) as Array<{ a: string }>).map((r) => r.a);
    assert.ok(!pool.includes(id('juror-4')), '85 at the filing and 85 now: below the minimum of 90');
    assert.ok(pool.includes(id('juror-1')));
  });
});
