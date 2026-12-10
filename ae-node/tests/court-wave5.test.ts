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
import { createVouch } from '../src/verification/vouching.js';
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
import { getCourtCase, MAX_TEXT_CHARS_PER_PARTY, validateCourtOperationApplicable } from '../src/court/case-apply.js';
import { eligibleJurors } from '../src/court/jury.js';
import { percentOf } from '../src/court/stakes.js';
import { removeConvictedValidators } from '../src/court/settlement.js';
import { MAX_TRIAL_MOVES_PER_BLOCK } from '../src/court/sweep.js';
import { seatJury, vote } from './helpers/court-case.js';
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
  for (let i = 0; i < 5 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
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
  it('a pool member who empties their savings or closes their miner after the pool is fixed is still seated; the short one stakes nothing and shares nothing', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseId = openOn(net, nodes);
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending');
    // After the pool is fixed: juror-1 spends all its savings, juror-2 stops mining.
    for (const db of nodes) {
      updateBalance(db, net.actor('juror-1').accountId, 'earned_balance', 0n);
      db.prepare("UPDATE miners SET is_active = 0 WHERE id = 'miner-juror-2'").run();
    }
    for (let i = 0; i < 5 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
    assert.equal(caseRow(nodes[0], caseId).status, 'voting', 'the jury is seated, not shrunk away');
    const seated = nodes[0].prepare('SELECT juror_account_id, stake, stake_short FROM court_jurors WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{
      juror_account_id: string;
      stake: string;
      stake_short: number;
    }>;
    assert.deepEqual(seated.map((s) => s.juror_account_id), ids(net, ['juror-1', 'juror-2', 'juror-3']).sort());
    const row = (name: string) => seated.find((s) => s.juror_account_id === net.actor(name).accountId)!;
    assert.deepEqual([row('juror-1').stake, row('juror-1').stake_short], ['0', 1]);
    assert.equal(row('juror-2').stake_short, 0);
    // juror-1 (short) and juror-2 vote with the verdict; juror-3 does not.
    const before = { j1: balances(nodes[0], net.actor('juror-1').accountId), j2: balances(nodes[0], net.actor('juror-2').accountId) };
    vote(net, nodes, caseId, { 'juror-1': 'human', 'juror-2': 'human', 'juror-3': 'not_human' });
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).final_verdict, 'innocent');
    const j3Stake = BigInt(seated.find((s) => s.juror_account_id === net.actor('juror-3').accountId)!.stake);
    assert.equal(balances(nodes[0], net.actor('juror-1').accountId).earned, before.j1.earned, 'nothing at risk, nothing earned');
    assert.equal(
      balances(nodes[0], net.actor('juror-2').accountId).earned,
      before.j2.earned + BigInt(row('juror-2').stake) + j3Stake,
      'the one full-stake winner takes the whole forfeit',
    );
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('a juror frozen after the pool is fixed keeps the seat and stakes nothing (so filing against a juror cannot knock it off)', () => {
    const net = makeCourtNetwork({ jurors: 4 });
    const nodes = [openCourtNode(net)];
    const caseId = openOn(net, nodes);
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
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
    for (let i = 0; i < 5 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
    assert.equal(caseRow(nodes[0], caseId).status, 'voting');
    const seated = nodes[0].prepare('SELECT stake, stake_short FROM court_jurors WHERE case_id = ?').all(caseId) as Array<{ stake: string; stake_short: number }>;
    assert.equal(seated.length, 3);
    for (const s of seated) assert.deepEqual([s.stake, s.stake_short], ['0', 1]);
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
    advanceBlocks(nodes, 4);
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

  it('the schema v33 migration fills the length of posts already stored', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    db.exec(`
      ALTER TABLE court_arguments DROP COLUMN text_chars;
      ALTER TABLE court_jurors DROP COLUMN stake_short;
      DROP TABLE court_validator_removals;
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
    assert.ok(cols('court_validator_removals').length > 0);
    assert.ok(cols('blocks').includes('proposer_id') && cols('blocks').includes('vrf_proof'), 'blocks gain the proposer and its VRF proof');
  });
});
