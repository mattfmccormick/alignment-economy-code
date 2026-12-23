// Score hold and fade (rules 2026-12-23.1, package 7).
//
// A percent-human score holds for decay.hold_days after it was last set by a
// completed review (or, for a score set before these rules, after the switch).
// Then, at each day boundary, by block time: every 30 days it drops by
// decay.monthly_decay_percent points, until a new review completes, which sets
// a fresh score and starts a fresh hold. In-person payments do not slow the
// fade yet (decision 3).

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { updatePercentHuman } from '../core/account.js';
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

/** At a day boundary: fade every score whose time has come. One step per score per boundary. */
export function runScoreFade(db: DatabaseSync, nowSec: number): number {
  if (humanRulesSince(db) === null) return 0;
  const step = Math.round(getNumberParam(db, 'decay.monthly_decay_percent'));
  const rows = db
    .prepare("SELECT id, percent_human FROM accounts WHERE is_active = 1 AND type = 'individual' AND percent_human > 0 ORDER BY id")
    .all() as Array<{ id: string; percent_human: number }>;
  let faded = 0;
  const mark = db.prepare(
    `INSERT INTO score_fades (account_id, faded_at, score_after) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET faded_at = excluded.faded_at, score_after = excluded.score_after`,
  );
  for (const r of rows) {
    const due = nextFadeAt(db, r.id);
    if (due === null || nowSec < due) continue;
    const after = Math.max(0, Number(r.percent_human) - step);
    updatePercentHuman(db, r.id, after);
    mark.run(r.id, due, after);
    faded++;
  }
  return faded;
}
