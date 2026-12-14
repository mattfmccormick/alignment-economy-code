// Stage 5 of the on-chain court: verdict by majority of the seated jury (a tie
// or no-shows go to the defendant), nothing moves during the appeal window,
// one appeal with a fresh jury of the same size and no overlap, then ONE
// settlement with a conservation check (court/settlement.ts).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { PRECISION } from '../src/core/constants.js';
import { createVouch } from '../src/verification/vouching.js';
import { applyVouchOperation, type VouchOperation } from '../src/verification/vouch-operation.js';
import { validateCourtOperationApplicable } from '../src/court/case-apply.js';
import { isFrozen } from '../src/court/freeze.js';
import { getLatestBlock } from '../src/core/block.js';
import { dutyState, getSeat } from '../src/core/consensus/seats.js';
import { makeCourtNetwork, openCourtNode, commitCourt, courtState, caseRow, balances, totalSupply, seatComputer, votingNames, type CourtNetwork } from './helpers/court-chain.js';
import { fileCase, seatJury, jurorNames, vote } from './helpers/court-case.js';

const pts = (n: number) => BigInt(n) * PRECISION;

function burnedFor(db: DatabaseSync, caseId: string): bigint {
  let sum = 0n;
  for (const r of db.prepare("SELECT amount FROM transaction_log WHERE change_type = 'court_burn' AND reference_id LIKE ?").all(`court:${caseId}:%`) as Array<{ amount: string }>) {
    sum += BigInt(r.amount);
  }
  return sum;
}

function holdings(db: DatabaseSync, id: string): bigint {
  const b = balances(db, id);
  return b.earned + b.locked;
}

function allVote(jury: string[], v: 'human' | 'not_human'): Record<string, 'human' | 'not_human'> {
  return Object.fromEntries(jury.map((n) => [n, v]));
}

function appeal(net: CourtNetwork, nodes: DatabaseSync[], by: string, caseId: string, stakePercent: number): void {
  commitCourt(nodes, { court: [net.sign(nodes[0], by, { type: 'court_appeal', caseId, stakePercent })] });
}

describe('verdict and settlement', () => {
  it('guilty: nothing moves in the appeal window; then the account closes, its computer goes off duty, the challenger gets 20% plus its stake, the rest burns, supply is conserved', () => {
    const net = makeCourtNetwork({ jurors: 5 });
    const nodes = [openCourtNode(net), openCourtNode(net), openCourtNode(net)];
    const v3 = seatComputer(net, nodes, 'juror-5');
    for (const n of ['juror-1', 'juror-2', 'juror-3']) seatComputer(net, nodes, n);
    const alice = net.actor('alice').accountId;
    const supplyBefore = totalSupply(nodes[0]);
    const v3Total = holdings(nodes[0], v3);
    const aliceBefore = holdings(nodes[0], alice);
    const op = net.sign(nodes[0], 'alice', {
      type: 'court_file', defendantId: v3, caseType: 'not_human', counterpartId: '', stakePercent: 10, text: '', attachments: [],
    });
    commitCourt(nodes, { court: [op] });
    const caseId = (nodes[0].prepare('SELECT id FROM court_cases').get() as { id: string }).id;
    commitCourt(nodes, { advance: 120 }); // response window closes, to the jury
    const jury = seatJury(net, nodes, caseId);
    vote(net, nodes, caseId, allVote(jury, 'not_human'));
    assert.equal(caseRow(nodes[0], caseId).first_verdict, 'guilty');
    assert.equal(caseRow(nodes[0], caseId).status, 'verdict_pending');
    const during = courtState(nodes[0]);
    commitCourt(nodes, { advance: 30 });
    assert.deepEqual(courtState(nodes[0]), during, 'nothing moves inside the appeal window');
    assert.equal(isFrozen(nodes[0], v3), true);
    commitCourt(nodes, { advance: 120 });
    for (const db of nodes) {
      const row = caseRow(db, caseId);
      assert.equal(row.status, 'settled');
      assert.equal(row.final_verdict, 'guilty');
      const acct = db.prepare('SELECT is_active, earned_balance, locked_balance FROM accounts WHERE id = ?').get(v3) as Record<string, unknown>;
      assert.equal(acct.is_active, 0);
      assert.equal(acct.earned_balance, '0');
      assert.equal(acct.locked_balance, '0');
      assert.deepEqual(votingNames(net, db), ['juror-1', 'juror-2', 'juror-3']);
      assert.equal(dutyState(getSeat(db, v3)), 'off');
    }
    // Bounty: 20% of everything the defendant held, stake included.
    assert.equal(holdings(nodes[0], alice) - aliceBefore, (v3Total * 2000n) / 10_000n);
    const burned = burnedFor(nodes[0], caseId);
    assert.ok(burned > 0n);
    assert.equal(supplyBefore - totalSupply(nodes[0]), burned, 'every point accounted for: held = held after + burned');
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
    assert.deepEqual(courtState(nodes[2]), courtState(nodes[0]));
  });

  it('the "steal 20%" attack fails: one friendly juror cannot convict, a tie or no-shows go to the defendant, and the challenger pays', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const [alice, bob] = ['alice', 'bob'].map((n) => net.actor(n).accountId);
    const bobBefore = holdings(nodes[0], bob);
    const aliceBefore = holdings(nodes[0], alice);
    const supplyBefore = totalSupply(nodes[0]);
    const caseId = fileCase(net, nodes, 10);
    const stake = BigInt(caseRow(nodes[0], caseId).challenger_stake as string);
    const jury = seatJury(net, nodes, caseId);
    // The challenger's friend votes not human; the other two never show.
    vote(net, nodes, caseId, { [jury[0]]: 'not_human' });
    assert.equal(caseRow(nodes[0], caseId).first_verdict, 'innocent', '1 of 3 is not a majority of the seated jury');
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).status, 'settled');
    assert.equal(isFrozen(nodes[0], bob), false);
    // Challenger forfeits the stake: half to the defendant, half burned.
    assert.equal(aliceBefore - holdings(nodes[0], alice), stake);
    assert.equal(holdings(nodes[0], bob) - bobBefore, stake / 2n);
    assert.equal(supplyBefore - totalSupply(nodes[0]), burnedFor(nodes[0], caseId));
    // And the defendant is protected from a quick refile by anyone.
    const again = net.sign(nodes[0], 'juror-1', {
      type: 'court_file', defendantId: bob, caseType: 'not_human', counterpartId: '', stakePercent: 10, text: '', attachments: [],
    });
    assert.match(String(validateCourtOperationApplicable(nodes[0], again, again.timestamp)), /protected from new challenges/);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('an overturned verdict leaves the defendant exactly whole (plus the compensation share); the appeal jury is the same size with nobody from the first', () => {
    const net = makeCourtNetwork({ jurors: 7 });
    const nodes = [openCourtNode(net), openCourtNode(net), openCourtNode(net)];
    const [alice, bob] = ['alice', 'bob'].map((n) => net.actor(n).accountId);
    const bobBefore = balances(nodes[0], bob);
    const supplyBefore = totalSupply(nodes[0]);
    const caseId = fileCase(net, nodes, 10);
    const stake = BigInt(caseRow(nodes[0], caseId).challenger_stake as string);
    const first = seatJury(net, nodes, caseId);
    vote(net, nodes, caseId, allVote(first, 'not_human'));
    assert.equal(caseRow(nodes[0], caseId).first_verdict, 'guilty');

    // Only the losing side appeals; the defendant appeals free.
    const byAlice = net.sign(nodes[0], 'alice', { type: 'court_appeal', caseId, stakePercent: 10 });
    assert.match(String(validateCourtOperationApplicable(nodes[0], byAlice, byAlice.timestamp)), /only the side that lost/);
    const paid = net.sign(nodes[0], 'bob', { type: 'court_appeal', caseId, stakePercent: 5 });
    assert.match(String(validateCourtOperationApplicable(nodes[0], paid, paid.timestamp)), /appeals free/);
    appeal(net, nodes, 'bob', caseId, 0);
    assert.equal(caseRow(nodes[0], caseId).round, 2);
    const second = seatJury(net, nodes, caseId);
    assert.equal(second.length, first.length);
    assert.ok(second.every((n) => !first.includes(n)), 'no overlap');
    vote(net, nodes, caseId, allVote(second, 'human'));
    for (const db of nodes) {
      const row = caseRow(db, caseId);
      assert.equal(row.status, 'settled');
      assert.equal(row.final_verdict, 'innocent');
    }
    const bobAfter = balances(nodes[0], bob);
    assert.equal(bobAfter.locked, bobBefore.locked);
    assert.equal(bobAfter.earned, bobBefore.earned + stake / 2n, 'whole, plus half the forfeited stake');
    assert.equal(holdings(nodes[0], alice) < holdings(nodes[0], net.actor(second[0]).accountId), true);
    // First-round jurors voted against the final verdict and lost their stakes to the appeal jury.
    const duty = nodes[0].prepare('SELECT round, matched_final FROM court_juror_duty WHERE case_id = ? ORDER BY round').all(caseId) as Array<{ round: number; matched_final: number }>;
    assert.deepEqual([...new Set(duty.filter((d) => d.round === 1).map((d) => d.matched_final))], [0]);
    assert.deepEqual([...new Set(duty.filter((d) => d.round === 2).map((d) => d.matched_final))], [1]);
    assert.equal(supplyBefore - totalSupply(nodes[0]), burnedFor(nodes[0], caseId));
    // One appeal only.
    const twice = net.sign(nodes[0], 'alice', { type: 'court_appeal', caseId, stakePercent: 10 });
    assert.notEqual(validateCourtOperationApplicable(nodes[0], twice, twice.timestamp), null);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
    assert.deepEqual(courtState(nodes[2]), courtState(nodes[0]));
  });

  it('a challenger appeal posts a fresh stake; if no fresh jury of the same size exists, the appeal is dismissed, the stake returned, the first verdict stands', () => {
    const net = makeCourtNetwork({ jurors: 4 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const alice = net.actor('alice').accountId;
    const caseId = fileCase(net, nodes, 10);
    const first = seatJury(net, nodes, caseId);
    vote(net, nodes, caseId, allVote(first, 'human'));
    assert.equal(caseRow(nodes[0], caseId).first_verdict, 'innocent');
    const beforeAppeal = balances(nodes[0], alice);
    appeal(net, nodes, 'alice', caseId, 10);
    const appealStake = BigInt(caseRow(nodes[0], caseId).appeal_stake as string);
    assert.ok(appealStake > 0n);
    assert.equal(balances(nodes[0], alice).locked - beforeAppeal.locked, appealStake);
    // 4 jurors, 3 already sat: no fresh jury of 3.
    for (let i = 0; i < 24 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
    const row = caseRow(nodes[0], caseId);
    assert.equal(row.status, 'settled');
    assert.equal(row.final_verdict, 'innocent');
    assert.match(String(row.outcome_reason), /first verdict stands/);
    assert.equal(jurorNames(net, nodes[0], caseId, 2).length, 0);
    // The appeal stake came back; the original stake was forfeited with the verdict.
    const original = BigInt(row.challenger_stake as string);
    assert.equal(beforeAppeal.earned + beforeAppeal.locked - holdings(nodes[0], alice), original);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('a guilty verdict burns the stakes of everyone who vouched for the account, held stakes included', () => {
    const net = makeCourtNetwork({ jurors: 4, extra: ['carol', 'dave'] });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const [carol, dave, bob] = ['carol', 'dave', 'bob'].map((n) => net.actor(n).accountId);
    for (const db of nodes) {
      createVouch(db, carol, bob, 10, { id: 'v-carol', now: 1 });
      createVouch(db, dave, bob, 10, { id: 'v-dave', now: 1 });
    }
    const carolBefore = balances(nodes[0], carol);
    const daveBefore = balances(nodes[0], dave);
    const caseId = fileCase(net, nodes, 10);
    // dave pulls out after the filing: held with the case.
    for (const db of nodes) {
      applyVouchOperation(db, { type: 'vouch_withdraw', voucherId: dave, vouchId: 'v-dave', timestamp: 1, signature: 'ab'.repeat(32) } as never as VouchOperation, getLatestBlock(db)!.timestamp, getLatestBlock(db)!.number + 1);
    }
    const jury = seatJury(net, nodes, caseId);
    vote(net, nodes, caseId, allVote(jury, 'not_human'));
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).final_verdict, 'guilty');
    assert.equal(balances(nodes[0], carol).locked, carolBefore.locked - carolBefore.locked, 'carol stake burned');
    assert.equal(balances(nodes[0], carol).earned, carolBefore.earned);
    assert.equal(balances(nodes[0], dave).locked, 0n, 'held stake burned');
    assert.equal(balances(nodes[0], dave).earned, daveBefore.earned);
    assert.equal((nodes[0].prepare('SELECT COUNT(*) AS n FROM court_held_stakes').get() as { n: number }).n, 0);
    assert.ok(burnedFor(nodes[0], caseId) >= carolBefore.locked + daveBefore.locked);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('an innocent verdict returns held voucher stakes', () => {
    const net = makeCourtNetwork({ jurors: 3, extra: ['dave'] });
    const nodes = [openCourtNode(net)];
    const [dave, bob] = ['dave', 'bob'].map((n) => net.actor(n).accountId);
    createVouch(nodes[0], dave, bob, 10, { id: 'v-dave', now: 1 });
    const daveBefore = balances(nodes[0], dave);
    const caseId = fileCase(net, nodes, 10);
    applyVouchOperation(nodes[0], { type: 'vouch_withdraw', voucherId: dave, vouchId: 'v-dave', timestamp: 1, signature: 'ab'.repeat(32) } as never as VouchOperation, getLatestBlock(nodes[0])!.timestamp, getLatestBlock(nodes[0])!.number + 1);
    const jury = seatJury(net, nodes, caseId);
    vote(net, nodes, caseId, allVote(jury, 'human'));
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).final_verdict, 'innocent');
    assert.equal(balances(nodes[0], dave).earned, daveBefore.earned + daveBefore.locked);
    assert.equal(balances(nodes[0], dave).locked, 0n);
    assert.equal(pts(0), 0n);
  });
});
