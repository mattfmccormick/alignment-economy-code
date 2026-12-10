// Drive an on-chain court case through its steps on a set of nodes (tests only).

import type { DatabaseSync } from 'node:sqlite';
import { chainBinding, deriveCaseId, type CourtOperation, type JuryVote } from '../../src/court/court-operation.js';
import { computeVoteCommitment, deriveVoteSalt } from '../../src/court/vote-commitment.js';
import { commitCourt, caseRow, type CourtNetwork } from './court-chain.js';

export function fileCase(net: CourtNetwork, nodes: DatabaseSync[], stakePercent = 10, by = 'alice', against = 'bob'): string {
  const op = net.sign(nodes[0], by, {
    type: 'court_file', defendantId: net.actor(against).accountId, caseType: 'not_human', counterpartId: '', stakePercent, text: '', attachments: [],
  });
  commitCourt(nodes, { court: [op] });
  return deriveCaseId(op, chainBinding(nodes[0]));
}

/** Demand a trial and commit blocks until the jury of the case's current round is seated. Returns the jurors' names. */
export function seatJury(net: CourtNetwork, nodes: DatabaseSync[], caseId: string): string[] {
  const row = caseRow(nodes[0], caseId);
  if (row.status === 'arbitration') commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
  for (let i = 0; i < 24 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
  return jurorNames(net, nodes[0], caseId, caseRow(nodes[0], caseId).round as number);
}

export function jurorNames(net: CourtNetwork, db: DatabaseSync, caseId: string, round: number): string[] {
  const byId = new Map([...net.actors.values()].map((a) => [a.accountId, a.name]));
  return (db.prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ? AND round = ? ORDER BY seat').all(caseId, round) as Array<{ juror_account_id: string }>).map(
    (r) => byId.get(r.juror_account_id)!,
  );
}

export function commitOp(net: CourtNetwork, db: DatabaseSync, name: string, caseId: string, round: number, vote: JuryVote): CourtOperation {
  const b = chainBinding(db);
  const salt = deriveVoteSalt(net.actor(name).privateKey, b, caseId, round);
  const commitment = computeVoteCommitment(b, caseId, round, net.actor(name).accountId, vote, salt);
  return net.sign(db, name, { type: 'court_vote_commit', caseId, round, commitment });
}

export function revealOp(net: CourtNetwork, db: DatabaseSync, name: string, caseId: string, round: number, vote: JuryVote): CourtOperation {
  const salt = deriveVoteSalt(net.actor(name).privateKey, chainBinding(db), caseId, round);
  return net.sign(db, name, { type: 'court_vote_reveal', caseId, round, vote, salt });
}

/** Commit then reveal the given votes (jurors left out never vote), and run the clock to the verdict. */
export function vote(net: CourtNetwork, nodes: DatabaseSync[], caseId: string, votes: Record<string, JuryVote>, opts: { reveal?: string[] } = {}): void {
  const round = caseRow(nodes[0], caseId).round as number;
  const names = Object.keys(votes);
  if (names.length > 0) commitCourt(nodes, { court: names.map((n) => commitOp(net, nodes[0], n, caseId, round, votes[n])) });
  // Voting closes when everyone seated committed, or at the deadline.
  if (caseRow(nodes[0], caseId).status === 'voting') commitCourt(nodes, { advance: 120 });
  const revealers = opts.reveal ?? names;
  if (caseRow(nodes[0], caseId).status === 'revealing') {
    if (revealers.length > 0) commitCourt(nodes, { court: revealers.map((n) => revealOp(net, nodes[0], n, caseId, round, votes[n])) });
    if (caseRow(nodes[0], caseId).status === 'revealing') commitCourt(nodes, { advance: 120 });
  }
}
