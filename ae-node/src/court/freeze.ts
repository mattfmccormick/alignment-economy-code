// The court freeze: ONE rule, in one place.
//
// From the block that files a case against an account until that case closes,
// the account is frozen: none of its savings (earned points, and anything it
// could turn into a new lock) may leave it. Every lane that could move savings
// out asks this module, and nothing else:
//
//   - payments          core/transaction.ts (accept, replay, process): earned
//                       payments from a frozen sender do not apply, so a
//                       proposer leaves them out and a block carrying one fails
//                       the dry run every validator runs before voting
//   - same block        network/block-validator.ts: a block may not carry both a
//                       filing against an account and an earned payment from it
//                       (payments apply before court operations in a block)
//   - validator stake   core/consensus/registration.ts (route and chain lane)
//   - vouches           verification/vouch-operation.ts and vouching.ts
//   - court stakes      court/case-apply.ts: a frozen account cannot file or
//                       post an appeal stake
//   - inheritance       core/inheritance.ts
//   - panels            verification/panel-operation.ts: no new review request,
//                       and an open one takes no more scores (the case judges
//                       the score as it stood at filing)
//
// Juror seats never freeze savings. A miner seated more times than its
// escrow backs has the rest locked from its earned at the draw, as far as it
// goes, and a seat short of a full stake risks only what backs it
// (court/jury.ts). A miner that parks its savings before it is drawn so risks
// less on extra seats (about one stake less per such juror in a colluding
// jury), which nobody can do to someone else. Freezing savings for what
// extra seats lacked was tried and removed: a flood of cheap filings could
// seat every miner many times and so freeze everyone's savings.
//
// What stays allowed, because the value stays in the account: deregistering as
// a validator and pulling back vouches the account itself gave (both unlock
// into earned, which is frozen). Points the account RECEIVES are never blocked.
// A frozen miner also stays in jury pools (court/jury.ts): its juror stake goes
// into escrow like anyone's, and what it forfeits as a losing juror goes to the
// fee pool (court/settlement.ts), never to jurors it could pick by voting
// against them. Leaving frozen miners out let an ally strike honest jurors with
// cheap filings.
//
// The rule reads chain tables only (court_cases), so every node gives the same
// answer for the same block.

import type { DatabaseSync } from 'node:sqlite';

/** Case statuses that hold the defendant frozen. */
export const OPEN_CASE_STATUSES = ['arbitration', 'jury_pending', 'voting', 'revealing', 'verdict_pending'] as const;

const OPEN_LIST = OPEN_CASE_STATUSES.map((s) => `'${s}'`).join(', ');

/** The open case filed against this account, if any (at most one: one open case per defendant). */
export function openCaseAgainst(db: DatabaseSync, accountId: string): string | null {
  const row = db
    .prepare(`SELECT id FROM court_cases WHERE defendant_id = ? AND status IN (${OPEN_LIST}) ORDER BY filed_height, id LIMIT 1`)
    .get(accountId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Is this account frozen by a court case? */
export function isFrozen(db: DatabaseSync, accountId: string): boolean {
  return openCaseAgainst(db, accountId) !== null;
}

/** The reason an outflow from this account is refused, or null when it is not frozen. */
export function frozenProblem(db: DatabaseSync, accountId: string): string | null {
  const caseId = openCaseAgainst(db, accountId);
  return caseId === null
    ? null
    : `account ${accountId} is frozen by court case ${caseId}: its savings cannot leave until the case closes`;
}
