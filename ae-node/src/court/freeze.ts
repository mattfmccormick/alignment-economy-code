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
// The same lanes hold a miner's savings while its juror stakes fall short
// (court/jury.ts): its open seats lack the stakes behind them, or a losing
// seat left a debt. Every block then takes the earned it holds for what is
// missing, so a short seat cannot be turned into a free vote by moving the
// savings out after the draw.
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
// The rule reads chain tables only (court_cases, court_juror_escrow,
// court_jurors), so every node gives the same answer for the same block.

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

/**
 * What a miner's juror stakes lack: the stakes its open seats need beyond what
 * its escrow holds, plus what losing seats left it owing (court/jury.ts).
 * Zero for anyone else.
 */
export function jurorShortfall(db: DatabaseSync, accountId: string): bigint {
  const e = db.prepare('SELECT stake, amount, owed FROM court_juror_escrow WHERE account_id = ?').get(accountId) as
    | { stake: string; amount: string; owed: string }
    | undefined;
  if (!e) return 0n;
  const seats = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM court_jurors j JOIN court_cases c ON c.id = j.case_id
          WHERE j.juror_account_id = ? AND c.status IN (${OPEN_LIST})`,
      )
      .get(accountId) as { n: number }
  ).n;
  const lacking = BigInt(e.stake) * BigInt(seats) - BigInt(e.amount);
  return (lacking > 0n ? lacking : 0n) + BigInt(e.owed);
}

/**
 * The reason an outflow of savings from this account is refused, or null:
 * frozen by a case against it, or holding juror seats whose stakes fall short.
 */
export function frozenProblem(db: DatabaseSync, accountId: string): string | null {
  const caseId = openCaseAgainst(db, accountId);
  if (caseId !== null) return `account ${accountId} is frozen by court case ${caseId}: its savings cannot leave until the case closes`;
  if (jurorShortfall(db, accountId) > 0n) {
    return `account ${accountId} owes juror stakes: its savings cannot leave until they are covered (each block takes what it receives for them)`;
  }
  return null;
}
