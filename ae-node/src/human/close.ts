// Closing an account for good: a proven second account (human/same-owner.ts)
// or a test account once its test case is revealed (human/canary.ts).
//
// Open flags it filed end without a verdict and their deposits burn (it was a
// second account or a test: what it locked is not its to give away); flags it
// filed that already failed stay as they are (their deposit went back when they
// failed, and closing the flagger must not lift the pause on an account that
// failed its check). Flags on it end as failed, the deposit back to the flagger
// with no finder share (nobody earns from an account its own owner closed, or
// from a test), and a same-person flag stops pausing the other account; a
// same-person flag naming it as the other account ends without a verdict, the
// deposit back to the flagger (that question can no longer be asked). Its reviews and draws close, its seats pass to
// alternates, vouches to and from it end (a voucher's stake comes back), and
// its earned and locked points burn, so the next rebase spreads them over
// everyone. Then the account and its miner close.

import type { DatabaseSync } from 'node:sqlite';
import { deactivateAccount, getAccount } from '../core/account.js';
import { getMinerByAccount, deactivateMiner } from '../mining/registration.js';
import { withdrawVouch } from '../verification/vouching.js';
import { burnEarned, burnLocked } from './ledger.js';
import { closeDraw, SEAT_GRACE_SEC } from './seats.js';
import { listFlags, settleFlag, withdrawFlag } from './flags.js';

/** Court case states that still hold stakes (court/stakes.ts rebaseCourtStakes). */
const OPEN_CASE = "('arbitration', 'jury_pending', 'voting', 'revealing', 'verdict_pending')";

/**
 * Why `accountId` cannot be closed yet: it is in a court case filed before the
 * switch that has not ended (a party, a juror, in a jury pool, a voucher whose
 * stake the case holds) or holds a juror escrow. Closing it would burn locked
 * points the court will still move. No new cases are filed after the switch,
 * so this only lasts until those end.
 */
export function courtHoldProblem(db: DatabaseSync, accountId: string): string | null {
  const busy = db
    .prepare(
      `SELECT 1 FROM court_cases c WHERE c.status IN ${OPEN_CASE}
          AND (c.challenger_id = ? OR c.defendant_id = ? OR c.counterpart_id = ?
            OR EXISTS (SELECT 1 FROM court_case_parties p WHERE p.case_id = c.id AND p.account_id = ?)
            OR EXISTS (SELECT 1 FROM court_jurors j WHERE j.case_id = c.id AND j.juror_account_id = ?)
            OR EXISTS (SELECT 1 FROM court_jury_pool jp WHERE jp.case_id = c.id AND jp.juror_account_id = ?)
            OR EXISTS (SELECT 1 FROM court_held_stakes h WHERE h.case_id = c.id AND h.account_id = ?))
        UNION ALL SELECT 1 FROM court_juror_escrow WHERE account_id = ? AND amount <> '0'
        LIMIT 1`,
    )
    .get(accountId, accountId, accountId, accountId, accountId, accountId, accountId, accountId);
  return busy ? `account ${accountId} is in a court case that has not ended; try again after it ends` : null;
}

/**
 * End what a closing account leaves open in proof of human: its flags (as
 * flagger, flagged account or the other of a pair), its reviews and checks,
 * its seats as a miner, and its finder shares. closeForGood calls it, and so
 * does a court's guilty verdict (court/settlement.ts), which closes an account
 * its own way. Returns the review panels this closed.
 */
export function endHumanDuties(db: DatabaseSync, accountId: string, reason: string, ts: number, height: number): string[] {
  const closed: string[] = [];
  for (const f of listFlags(db, { accountId }, 1000)) {
    if (f.status !== 'open' && f.status !== 'failed') continue;
    if (f.flaggerId === accountId) {
      if (f.status === 'open') closed.push(...withdrawFlag(db, f, 'the flagging account closed', ts, height, 'burn'));
    } else if (f.targetId === accountId) {
      // No check found this, so no new finder share (a flag opened during a
      // court case would otherwise be paid for the court's work). A share a
      // check already earned keeps paying.
      closed.push(...settleFlag(db, f.id, 'failed', reason, true, ts, height, false));
      db.prepare('UPDATE flags SET other_paused = 0 WHERE id = ?').run(f.id);
    } else if (f.otherId === accountId) closed.push(...withdrawFlag(db, f, 'the other account closed', ts, height, 'return', true));
  }
  for (const r of db
    .prepare("SELECT id FROM verification_panels WHERE account_id = ? AND status IN ('pending', 'in_progress') ORDER BY id")
    .all(accountId) as Array<{ id: string }>) {
    db.prepare("UPDATE verification_panels SET status = 'expired', completed_at = ? WHERE id = ?").run(ts, r.id);
    closed.push(r.id);
  }
  for (const r of db.prepare("SELECT subject FROM review_draws WHERE account_id = ? AND status <> 'closed' ORDER BY subject").all(accountId) as Array<{
    subject: string;
  }>) {
    closeDraw(db, r.subject, ts);
  }
  // Its seats as a miner: waiting ones go, seated ones pass to an alternate in this block's sweep.
  db.prepare("UPDATE review_seats SET status = 'released', closed_at = ? WHERE account_id = ? AND status = 'waiting'").run(ts, accountId);
  db.prepare("UPDATE review_seats SET deadline = ? WHERE account_id = ? AND status = 'seated'").run(ts - 1 - SEAT_GRACE_SEC, accountId);
  db.prepare('UPDATE findings SET cap = paid WHERE finder_id = ?').run(accountId);
  return closed;
}

/** Close `accountId` for good. Returns the review panels this closed (their evidence files can go). */
export function closeForGood(db: DatabaseSync, accountId: string, reason: string, ref: string, ts: number, height: number): string[] {
  const closed = endHumanDuties(db, accountId, reason, ts, height);
  for (const v of db
    .prepare('SELECT id FROM vouches WHERE is_active = 1 AND (voucher_id = ? OR vouched_id = ?) ORDER BY id')
    .all(accountId, accountId) as Array<{ id: string }>) {
    withdrawVouch(db, v.id, ts);
  }
  const a = getAccount(db, accountId);
  if (a) {
    burnEarned(db, accountId, a.earnedBalance, ref, ts);
    burnLocked(db, accountId, getAccount(db, accountId)!.lockedBalance, ref, ts);
  }
  deactivateAccount(db, accountId);
  const miner = getMinerByAccount(db, accountId);
  if (miner?.isActive) deactivateMiner(db, miner.id, reason, ts);
  return closed;
}
