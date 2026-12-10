// Stage 4 of the on-chain court: sealed voting (court/votes.ts,
// court/vote-commitment.ts). Commit a hash of the vote and a secret salt, then
// reveal; no node can read a vote before the reveal; no-shows lose their stake
// and sit out later draws.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chainBinding } from '../src/court/court-operation.js';
import { computeVoteCommitment, deriveVoteSalt } from '../src/court/vote-commitment.js';
import { validateCourtOperationApplicable, getCourtCase } from '../src/court/case-apply.js';
import { eligibleJurors } from '../src/court/jury.js';
import { getLatestBlock } from '../src/core/block.js';
import { makeCourtNetwork, openCourtNode, commitCourt, courtState, caseRow, balances } from './helpers/court-chain.js';
import { fileCase, seatJury, commitOp, revealOp, vote } from './helpers/court-case.js';

describe('sealed voting', () => {
  it('nobody can read a vote before the reveal: the chain holds only a salted hash, and an early reveal is refused', () => {
    const net = makeCourtNetwork({ jurors: 4 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseId = fileCase(net, nodes);
    const [j1, j2] = seatJury(net, nodes, caseId);
    const op = commitOp(net, nodes[0], j1, caseId, 1, 'not_human');
    // The signed operation and the block carry no vote, only the commitment.
    assert.ok(!('vote' in op) && !JSON.stringify(op).includes('not_human'));
    const p = commitCourt(nodes, { court: [op] });
    assert.ok(!JSON.stringify(p).includes('"vote"'));
    const row = nodes[0].prepare('SELECT commitment, vote, salt FROM court_votes WHERE case_id = ?').get(caseId) as { commitment: string; vote: null; salt: null };
    assert.equal(row.vote, null);
    assert.equal(row.salt, null);
    // Guessing does not work without the juror's key: the commitment matches
    // neither vote under any salt a node could know.
    const b = chainBinding(nodes[0]);
    const id = net.actor(j1).accountId;
    for (const guess of ['human', 'not_human'] as const) {
      for (const salt of ['', '00'.repeat(32), deriveVoteSalt(net.actor(j2).privateKey, b, caseId, 1)]) {
        assert.notEqual(computeVoteCommitment(b, caseId, 1, id, guess, salt), row.commitment);
      }
    }
    // Revealing while others are still voting is refused (it would let jurors copy).
    const early = revealOp(net, nodes[0], j1, caseId, 1, 'not_human');
    assert.match(String(validateCourtOperationApplicable(nodes[0], early, early.timestamp)), /not being revealed now/);
  });

  it('a reveal must match the sealed vote; the vote cannot change after the commit', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net)];
    const caseId = fileCase(net, nodes);
    const jury = seatJury(net, nodes, caseId);
    commitCourt(nodes, { court: jury.map((n) => commitOp(net, nodes[0], n, caseId, 1, 'human')) });
    assert.equal(caseRow(nodes[0], caseId).status, 'revealing', 'everyone committed: voting closes early');
    const flipped = revealOp(net, nodes[0], jury[0], caseId, 1, 'not_human');
    assert.match(String(validateCourtOperationApplicable(nodes[0], flipped, flipped.timestamp)), /do not match the sealed vote/);
    const wrongSalt = net.sign(nodes[0], jury[0], { type: 'court_vote_reveal', caseId, round: 1, vote: 'human', salt: 'ab'.repeat(32) });
    assert.match(String(validateCourtOperationApplicable(nodes[0], wrongSalt, wrongSalt.timestamp)), /do not match/);
    const good = revealOp(net, nodes[0], jury[0], caseId, 1, 'human');
    assert.equal(validateCourtOperationApplicable(nodes[0], good, good.timestamp), null);
  });

  it('only seated jurors vote, once each, inside the window', () => {
    const net = makeCourtNetwork({ jurors: 5 });
    const nodes = [openCourtNode(net)];
    const caseId = fileCase(net, nodes);
    const jury = seatJury(net, nodes, caseId);
    const outsider = net.miners.find((n) => n !== 'alice' && !jury.includes(n))!;
    const byOutsider = commitOp(net, nodes[0], outsider, caseId, 1, 'human');
    assert.match(String(validateCourtOperationApplicable(nodes[0], byOutsider, byOutsider.timestamp)), /only a seated juror/);
    const byParty = commitOp(net, nodes[0], 'bob', caseId, 1, 'human');
    assert.match(String(validateCourtOperationApplicable(nodes[0], byParty, byParty.timestamp)), /only a seated juror/);
    commitCourt(nodes, { court: [commitOp(net, nodes[0], jury[0], caseId, 1, 'human')] });
    const twice = commitOp(net, nodes[0], jury[0], caseId, 1, 'not_human');
    assert.match(String(validateCourtOperationApplicable(nodes[0], twice, twice.timestamp)), /already voted/);
    // After the window the case moves to reveals and late commits are refused.
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).status, 'revealing');
    const late = commitOp(net, nodes[0], jury[1], caseId, 1, 'human');
    assert.match(String(validateCourtOperationApplicable(nodes[0], late, late.timestamp)), /not taking votes/);
  });

  it('no-shows forfeit their stake to the majority and sit out later juries; every node agrees', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const nodes = [openCourtNode(net), openCourtNode(net), openCourtNode(net)];
    const caseId = fileCase(net, nodes);
    const jury = seatJury(net, nodes, caseId);
    const stakes = new Map(jury.map((n) => [n, BigInt((nodes[0].prepare('SELECT stake FROM court_jurors WHERE juror_account_id = ?').get(net.actor(n).accountId) as { stake: string }).stake)]));
    const before = new Map(jury.map((n) => [n, balances(nodes[0], net.actor(n).accountId)]));
    // Two vote human (one commits but never reveals), one never shows at all.
    vote(net, nodes, caseId, { [jury[0]]: 'human', [jury[1]]: 'human' }, { reveal: [jury[0]] });
    assert.equal(caseRow(nodes[0], caseId).status, 'verdict_pending');
    assert.equal(caseRow(nodes[0], caseId).first_verdict, 'innocent');
    // Run out the appeal window: one settlement.
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).status, 'settled');

    const after = (n: string) => balances(nodes[0], net.actor(n).accountId);
    // The revealed majority voter: stake back plus both forfeited stakes.
    // (`before` is taken after seating, with the stakes already locked.)
    assert.equal(before.get(jury[0])!.locked - after(jury[0]).locked, stakes.get(jury[0])!);
    assert.equal(after(jury[0]).earned - before.get(jury[0])!.earned, stakes.get(jury[0])! + stakes.get(jury[1])! + stakes.get(jury[2])!);
    // Committed but never revealed, and never voted: both lose the stake.
    for (const n of [jury[1], jury[2]]) {
      assert.equal(after(n).earned, before.get(n)!.earned);
      assert.equal(before.get(n)!.locked - after(n).locked, stakes.get(n)!);
    }
    const duty = nodes[0].prepare('SELECT juror_account_id, committed, revealed, no_show FROM court_juror_duty WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{ juror_account_id: string; committed: number; revealed: number; no_show: number }>;
    const byId = new Map(duty.map((d) => [d.juror_account_id, d]));
    assert.equal(byId.get(net.actor(jury[0]).accountId)!.no_show, 0);
    assert.equal(byId.get(net.actor(jury[1]).accountId)!.no_show, 1);
    assert.equal(byId.get(net.actor(jury[1]).accountId)!.committed, 1);
    assert.equal(byId.get(net.actor(jury[2]).accountId)!.no_show, 1);

    // The no-shows sit out the next draw.
    const next = fileCase(net, nodes, 10, 'alice', jury[0]);
    const pool = eligibleJurors(nodes[0], getCourtCase(nodes[0], next)!, getLatestBlock(nodes[0])!.timestamp).map((j) => j.accountId);
    assert.ok(!pool.includes(net.actor(jury[1]).accountId));
    assert.ok(!pool.includes(net.actor(jury[2]).accountId));
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
    assert.deepEqual(courtState(nodes[2]), courtState(nodes[0]));
  });
});
