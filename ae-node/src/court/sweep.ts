// The court's clock. Runs at the end of every committed block's operations,
// with the block's timestamp and height, on the live commit path and on
// catch-up sync alike, so every deadline passes at the same block on every
// node. At most one step per case per block, in filing order, at most
// MAX_JURY_DRAWS_PER_BLOCK jury draws and MAX_TRIAL_MOVES_PER_BLOCK moves to
// trial per block (each reads every miner; the rest wait a block: a draw's
// seed is fixed, so waiting changes no jury, and a move only starts later).

import type { DatabaseSync } from 'node:sqlite';
import { getCourtCase, moveToJury, type CourtCaseRow } from './case-apply.js';
import { drawJury, jurySeedEnd, MAX_JURY_DRAWS_PER_BLOCK } from './jury.js';
import { appealCannotSeat, dismissCase, finishRound, settleCase } from './settlement.js';
import { roundVotes, seatedJurors } from './votes.js';
import { OPEN_CASE_STATUSES } from './freeze.js';
import { daysToSec } from './case-apply.js';

/** Cases whose response window closes that one block moves to trial; the rest move in the next block. */
export const MAX_TRIAL_MOVES_PER_BLOCK = 10;

/** Work one block's sweep may still do. Made fresh for every block apply (apply-operations.ts). */
export interface CourtSweepBudget {
  draws: number;
  moves: number;
}

export function newCourtSweepBudget(): CourtSweepBudget {
  return { draws: MAX_JURY_DRAWS_PER_BLOCK, moves: MAX_TRIAL_MOVES_PER_BLOCK };
}

function stepCase(db: DatabaseSync, c: CourtCaseRow, now: number, height: number, budget: CourtSweepBudget): void {
  switch (c.status) {
    case 'arbitration':
      if (now < c.arbitrationDeadline || budget.moves <= 0) return;
      budget.moves--;
      moveToJury(db, c.id, height, now);
      return;
    case 'jury_pending': {
      const lastSeedBlock = jurySeedEnd(db, c);
      if (lastSeedBlock === null || height <= lastSeedBlock) return;
      if (budget.draws <= 0) return;
      budget.draws--;
      if (c.round === 1) {
        if (drawJury(db, c, now) === 0) dismissCase(db, c, 'too few eligible jurors to hear the case', now, height);
      } else {
        const firstSize = seatedJurors(db, c.id, 1).length;
        if (drawJury(db, c, now, firstSize) === 0) appealCannotSeat(db, c, now, height);
      }
      return;
    }
    case 'voting': {
      const seated = seatedJurors(db, c.id, c.round).length;
      const committed = roundVotes(db, c.id, c.round).length;
      if (c.commitDeadline !== null && now <= c.commitDeadline && committed < seated) return;
      if (committed === 0) {
        finishRound(db, c, now, height);
        return;
      }
      db.prepare("UPDATE court_cases SET status = 'revealing', reveal_deadline = ? WHERE id = ?").run(
        now + daysToSec(db, 'court.vote_reveal_days'),
        c.id,
      );
      return;
    }
    case 'revealing': {
      const votes = roundVotes(db, c.id, c.round);
      const allRevealed = votes.every((v) => v.vote !== null);
      if (!allRevealed && c.revealDeadline !== null && now <= c.revealDeadline) return;
      finishRound(db, c, now, height);
      return;
    }
    case 'verdict_pending':
      if (c.appealDeadline !== null && now > c.appealDeadline) {
        settleCase(db, c, c.firstVerdict ?? 'innocent', 'the appeal window closed', now, height);
      }
      return;
    default:
      return;
  }
}

/** Open cases in the order the sweep visits them (filing order). */
export function openCaseIdsInOrder(db: DatabaseSync): string[] {
  const list = OPEN_CASE_STATUSES.map((s) => `'${s}'`).join(', ');
  return (
    db.prepare(`SELECT id FROM court_cases WHERE status IN (${list}) ORDER BY filed_height, id`).all() as Array<{ id: string }>
  ).map((r) => r.id);
}

/**
 * Take this case's next step if this block passes its deadline. The caller
 * (core/consensus/apply-operations.ts) runs each case in its own savepoint and
 * skips a case that throws (the conservation check, for one): chain state
 * only, so every node skips the same case, and it is retried next block.
 */
export function stepCourtCase(
  db: DatabaseSync,
  caseId: string,
  blockTimestampSec: number,
  height: number,
  budget: CourtSweepBudget = newCourtSweepBudget(),
): void {
  const c = getCourtCase(db, caseId);
  if (c) stepCase(db, c, blockTimestampSec, height, budget);
}
