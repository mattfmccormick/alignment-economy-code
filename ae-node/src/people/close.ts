// Closing an account on the add chain (docs/add-chain-plan.md): a fake found
// by a case, or a paused account nobody added back in time.
//
// Its savings burn (the next rebase spreads them over everyone), its invites,
// unpaid bounties and the daily points it owed go, a case against it ends with
// no decision and a case it opened ends with its deposit burned, cases it was
// deciding go one step up, its computer goes off duty (a closed account is
// unfit), and the accounts it added pause, each with its own window to be
// added again.

import type { DatabaseSync } from 'node:sqlite';
import { deactivateAccount, getAccount } from '../core/account.js';
import { deactivateMiner, getMinerByAccount } from '../mining/registration.js';
import { getAdd, MAX_CLOSES_PER_BLOCK, pauseAddsOf } from './adds.js';
import { passCasesOf, setOwed, voidCasesOf } from './cases.js';
import { cancelInvitesOf } from './invites.js';
import { burnAll } from './ledger.js';
import { capBountiesOf, voidBountiesOf } from './pots.js';

export function closeAccount(db: DatabaseSync, accountId: string, reason: string, ref: string, ts: number, height: number): boolean {
  const add = getAdd(db, accountId);
  const account = getAccount(db, accountId);
  if (!add || !account || add.status === 'closed') return false;
  voidCasesOf(db, accountId, ts, height);
  passCasesOf(db, accountId, ts);
  voidBountiesOf(db, accountId);
  capBountiesOf(db, accountId);
  cancelInvitesOf(db, accountId);
  setOwed(db, accountId, 0n);
  burnAll(db, accountId, ref, ts);
  deactivateAccount(db, accountId);
  const miner = getMinerByAccount(db, accountId);
  if (miner?.isActive) deactivateMiner(db, miner.id, reason, ts);
  db.prepare(
    "UPDATE adds SET status = 'closed', closed_at = ?, close_reason = ?, waiting_since = NULL, waiting_until = NULL WHERE account_id = ?",
  ).run(ts, reason, accountId);
  // Every account it added pauses, however many (one statement), and the
  // cases any of them was deciding go one step up.
  const paused = pauseAddsOf(db, accountId, `the account that added it (${accountId}) closed: ${reason}`, ts);
  if (paused.length > 0) {
    const deciders = db
      .prepare(
        `SELECT DISTINCT decider_id AS id FROM people_cases WHERE status = 'open' AND decider_id IN
           (SELECT account_id FROM adds WHERE added_by = ? AND status = 'waiting' AND waiting_since = ?) ORDER BY decider_id`,
      )
      .all(accountId, ts) as Array<{ id: string }>;
    for (const d of deciders) passCasesOf(db, d.id, ts);
  }
  return true;
}

/** Every block: paused accounts whose window to be added again has run out close, at most MAX_CLOSES_PER_BLOCK a block. */
export function sweepWaiting(db: DatabaseSync, ts: number, height: number): void {
  const due = db
    .prepare(
      "SELECT account_id FROM adds WHERE status = 'waiting' AND waiting_until IS NOT NULL AND waiting_until < ? ORDER BY waiting_until, account_id LIMIT ?",
    )
    .all(ts, MAX_CLOSES_PER_BLOCK) as Array<{ account_id: string }>;
  for (const r of due) closeAccount(db, r.account_id, 'nobody added it back in time', `not-readded-${r.account_id}`, ts, height);
}
