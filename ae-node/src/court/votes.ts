// Sealed voting: commit within court.court_voting_days of the jury being
// seated, reveal within court.vote_reveal_days after voting closes
// (court/sweep.ts moves the case between the two). Only seated jurors of the
// current round vote, once each.

import type { DatabaseSync } from 'node:sqlite';
import type { CourtOpVoteCommit, CourtOpVoteReveal, JuryVote } from './court-operation.js';
import { chainBinding } from './court-operation.js';
import { getCourtCase } from './case-apply.js';
import { computeVoteCommitment } from './vote-commitment.js';
import { getAccount } from '../core/account.js';

export interface SeatedJuror {
  jurorAccountId: string;
  minerId: string;
  seat: number;
  stake: bigint;
  seatedAt: number;
  /** Could not post the full juror stake at seating (jury.ts). */
  stakeShort: boolean;
}

export function seatedJurors(db: DatabaseSync, caseId: string, round: number): SeatedJuror[] {
  return (
    db
      .prepare('SELECT juror_account_id, miner_id, seat, stake, seated_at, stake_short FROM court_jurors WHERE case_id = ? AND round = ? ORDER BY seat')
      .all(caseId, round) as Array<{ juror_account_id: string; miner_id: string; seat: number; stake: string; seated_at: number; stake_short: number }>
  ).map((r) => ({
    jurorAccountId: r.juror_account_id,
    minerId: r.miner_id,
    seat: r.seat,
    stake: BigInt(r.stake),
    seatedAt: r.seated_at,
    stakeShort: r.stake_short === 1,
  }));
}

export interface VoteRow {
  jurorAccountId: string;
  commitment: string;
  committedAt: number;
  vote: JuryVote | null;
  revealedAt: number | null;
}

export function roundVotes(db: DatabaseSync, caseId: string, round: number): VoteRow[] {
  return (
    db
      .prepare('SELECT juror_account_id, commitment, committed_at, vote, revealed_at FROM court_votes WHERE case_id = ? AND round = ? ORDER BY juror_account_id')
      .all(caseId, round) as Array<{ juror_account_id: string; commitment: string; committed_at: number; vote: JuryVote | null; revealed_at: number | null }>
  ).map((r) => ({
    jurorAccountId: r.juror_account_id,
    commitment: r.commitment,
    committedAt: r.committed_at,
    vote: r.vote ?? null,
    revealedAt: r.revealed_at ?? null,
  }));
}

function isSeated(db: DatabaseSync, caseId: string, round: number, accountId: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM court_jurors WHERE case_id = ? AND round = ? AND juror_account_id = ?').get(caseId, round, accountId));
}

/** A closed account (found not human, say) has no say in another case, whatever seat it held. */
function closedAccountProblem(db: DatabaseSync, accountId: string): string | null {
  return getAccount(db, accountId)?.isActive === true ? null : 'a closed account cannot vote';
}

export function voteCommitProblem(db: DatabaseSync, op: CourtOpVoteCommit, now: number): string | null {
  const c = getCourtCase(db, op.caseId);
  if (!c) return 'case not found';
  const closed = closedAccountProblem(db, op.accountId);
  if (closed) return closed;
  if (c.status !== 'voting' || c.round !== op.round) return 'this case is not taking votes for that round';
  if (!isSeated(db, op.caseId, op.round, op.accountId)) return 'only a seated juror can vote';
  if (c.commitDeadline === null || now > c.commitDeadline) return 'the voting window has closed';
  if (db.prepare('SELECT 1 FROM court_votes WHERE case_id = ? AND round = ? AND juror_account_id = ?').get(op.caseId, op.round, op.accountId)) {
    return 'this juror already voted';
  }
  return null;
}

export function applyVoteCommit(db: DatabaseSync, op: CourtOpVoteCommit, now: number): void {
  db.prepare('INSERT INTO court_votes (case_id, round, juror_account_id, commitment, committed_at) VALUES (?, ?, ?, ?, ?)').run(
    op.caseId,
    op.round,
    op.accountId,
    op.commitment,
    now,
  );
}

export function voteRevealProblem(db: DatabaseSync, op: CourtOpVoteReveal, now: number): string | null {
  const c = getCourtCase(db, op.caseId);
  if (!c) return 'case not found';
  const closed = closedAccountProblem(db, op.accountId);
  if (closed) return closed;
  if (c.status !== 'revealing' || c.round !== op.round) return 'votes for that round are not being revealed now';
  if (c.revealDeadline === null || now > c.revealDeadline) return 'the reveal window has closed';
  const row = db
    .prepare('SELECT commitment, vote FROM court_votes WHERE case_id = ? AND round = ? AND juror_account_id = ?')
    .get(op.caseId, op.round, op.accountId) as { commitment: string; vote: string | null } | undefined;
  if (!row) return 'this juror posted no sealed vote';
  if (row.vote !== null) return 'this vote was already revealed';
  const expected = computeVoteCommitment(chainBinding(db), op.caseId, op.round, op.accountId, op.vote, op.salt);
  if (expected !== row.commitment) return 'the vote and salt do not match the sealed vote';
  return null;
}

export function applyVoteReveal(db: DatabaseSync, op: CourtOpVoteReveal, now: number): void {
  db.prepare('UPDATE court_votes SET vote = ?, salt = ?, revealed_at = ? WHERE case_id = ? AND round = ? AND juror_account_id = ?').run(
    op.vote,
    op.salt,
    now,
    op.caseId,
    op.round,
    op.accountId,
  );
}

export interface Tally {
  seated: number;
  human: number;
  notHuman: number;
  /** Guilty needs a majority of the SEATED jury; anything less (a tie, no-shows) goes to the defendant. */
  verdict: 'guilty' | 'innocent';
}

export function tallyRound(db: DatabaseSync, caseId: string, round: number): Tally {
  const seated = seatedJurors(db, caseId, round).length;
  let human = 0;
  let notHuman = 0;
  for (const v of roundVotes(db, caseId, round)) {
    if (v.vote === 'human') human++;
    else if (v.vote === 'not_human') notHuman++;
  }
  return { seated, human, notHuman, verdict: notHuman * 2 > seated ? 'guilty' : 'innocent' };
}
