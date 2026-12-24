// Proof of human across a continuation genesis (node/continuation.ts), as
// court/continuation.ts does for the court.
//
// Every table is carried as the old chain left it. Heights restart at 0 with
// the old head H as the new 0, so each carried height becomes height - H. A
// draw still waiting for its seed gets a fresh one from the new chain's first
// blocks (nobody can know them yet). The chain stood still before a
// continuation, so seated reviewers get a full seat time from the new start,
// and an open flag keeps at least a week to be answered. Deterministic: every
// operator imports the same rows with the same genesis timestamp.

import type { DatabaseSync } from 'node:sqlite';
import { JURY_SEED_BLOCKS } from '../court/case-apply.js';
import { DAY_SEC } from './rules.js';

export const CONTINUATION_ANSWER_DAYS = 7;

export function carryHumanIntoContinuation(db: DatabaseSync, previousHeight: number, genesisTimestamp: number): void {
  const h = previousHeight;
  const exists = (t: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !== undefined;
  if (!exists('review_draws')) return;
  db.prepare("UPDATE review_draws SET seed_height = ? WHERE status = 'drawing'").run(JURY_SEED_BLOCKS);
  db.prepare("UPDATE review_draws SET seed_height = seed_height - ?, drawn_height = drawn_height - ? WHERE status <> 'drawing'").run(h, h);
  db.prepare('UPDATE review_draws SET pool_height = pool_height - ?').run(h);
  db.prepare('UPDATE draw_pool SET pool_height = pool_height - ?').run(h);
  db.prepare('UPDATE review_seats SET done_height = done_height - ? WHERE done_height IS NOT NULL').run(h);
  db.prepare(
    `UPDATE review_seats SET seated_at = ?, deadline = ? + (SELECT d.seat_hours FROM review_draws d WHERE d.subject = review_seats.subject) * 3600
      WHERE status = 'seated'`,
  ).run(genesisTimestamp, genesisTimestamp);
  db.prepare('UPDATE flags SET opened_height = opened_height - ?, settled_height = settled_height - ?').run(h, h);
  db.prepare("UPDATE flags SET respond_by = MAX(respond_by, ?) WHERE status = 'open'").run(genesisTimestamp + CONTINUATION_ANSWER_DAYS * DAY_SEC);
  db.prepare('UPDATE meetings SET height = height - ?').run(h);
  db.prepare('UPDATE pair_clearances SET cleared_height = cleared_height - ?').run(h);
  db.prepare('UPDATE canaries SET committed_height = committed_height - ?, revealed_height = revealed_height - ?').run(h, h);
  db.prepare('UPDATE canary_grades SET graded_height = graded_height - ?').run(h);
  db.prepare('UPDATE findings SET settled_height = settled_height - ?').run(h);
  db.prepare('UPDATE same_owner_proofs SET height = height - ?').run(h);
  // Signed operations name the old chain; none waiting can go into the new one.
  db.exec('DELETE FROM pending_human_operations');
}
