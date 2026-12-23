// Score hold and fade (rules 2026-12-23.1, package 7).
//
// A percent-human score holds for decay.hold_days after it was last set by a
// completed review (or, for a score set before these rules, after the switch).
// Then, at each day boundary, by block time: every 30 days it drops by
// decay.monthly_decay_percent points, until a new review completes, which sets
// a fresh score and starts a fresh hold. In-person payments do not slow the
// fade yet (decision 3).
//
// The owner of a computer that keeps the record never fades below
// STAY_PERCENT_HUMAN (50): the score that keeps it on duty and keeps it in the
// reviewer draw. Every score set before the switch starts its hold at the same
// moment, so without this floor every computer would drop below it at the same
// day boundary and leave the chain with nobody to make blocks, and nobody left
// to review anyone back in. It covers every computer on duty in the last 30
// days (ELECTORATE_WINDOW_BLOCKS), not only those on duty at that boundary: one
// being restarted or updated then, or a laptop asleep, would otherwise fade
// out of the record for good. Not a miner without a working computer: signing
// up as a miner is free, so that would let anyone skip renewing. The owner
// still renews to get back above 50; one who never does spends daily points at
// half value, and a flag takes one that is not a real person out.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { updatePercentHuman } from '../core/account.js';
import { ELECTORATE_WINDOW_BLOCKS, STAY_PERCENT_HUMAN } from '../core/consensus/seats.js';
import { humanRulesSince, DAY_SEC } from './rules.js';

export const FADE_EVERY_SEC = 30 * DAY_SEC;

/** When the score's hold started: its last completed review, or the switch, whichever is later. Null before the switch. */
export function holdStart(db: DatabaseSync, accountId: string): number | null {
  const since = humanRulesSince(db);
  if (since === null) return null;
  const r = db
    .prepare("SELECT MAX(completed_at) AS t FROM verification_panels WHERE account_id = ? AND status = 'complete'")
    .get(accountId) as { t: number | null };
  return Math.max(since, r.t === null ? 0 : Number(r.t));
}

/** The day the score starts to fade (for the wallet's "renew by"), or null before the switch. */
export function renewBy(db: DatabaseSync, accountId: string): number | null {
  const start = holdStart(db, accountId);
  return start === null ? null : start + Math.round(getNumberParam(db, 'decay.hold_days')) * DAY_SEC;
}

/** When the next fade is due, or null before the switch. */
export function nextFadeAt(db: DatabaseSync, accountId: string): number | null {
  const start = holdStart(db, accountId);
  const end = renewBy(db, accountId);
  if (start === null || end === null) return null;
  const last = db.prepare('SELECT faded_at FROM score_fades WHERE account_id = ?').get(accountId) as { faded_at: number } | undefined;
  return last && Number(last.faded_at) >= end ? Number(last.faded_at) + FADE_EVERY_SEC : end;
}

/**
 * At a day boundary of block `height`: fade every score whose time has come.
 * One step per score per boundary.
 */
export function runScoreFade(db: DatabaseSync, nowSec: number, height: number): number {
  if (humanRulesSince(db) === null) return 0;
  const step = Math.round(getNumberParam(db, 'decay.monthly_decay_percent'));
  const rows = db
    .prepare(
      `SELECT a.id, a.percent_human,
              EXISTS (SELECT 1 FROM validators v WHERE v.account_id = a.id
                       AND (v.present_since IS NOT NULL OR (v.off_height > 0 AND v.off_height >= ?))) AS miner
         FROM accounts a WHERE a.is_active = 1 AND a.type = 'individual' AND a.percent_human > 0 ORDER BY a.id`,
    )
    .all(height - ELECTORATE_WINDOW_BLOCKS) as Array<{ id: string; percent_human: number; miner: number }>;
  let faded = 0;
  const mark = db.prepare(
    `INSERT INTO score_fades (account_id, faded_at, score_after) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET faded_at = excluded.faded_at, score_after = excluded.score_after`,
  );
  for (const r of rows) {
    const due = nextFadeAt(db, r.id);
    if (due === null || nowSec < due) continue;
    const floor = Number(r.miner) === 1 ? Math.min(STAY_PERCENT_HUMAN, Number(r.percent_human)) : 0;
    const after = Math.max(floor, Number(r.percent_human) - step);
    if (after !== Number(r.percent_human)) updatePercentHuman(db, r.id, after);
    mark.run(r.id, due, after);
    faded++;
  }
  return faded;
}
