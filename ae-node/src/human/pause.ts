// The flag pause (rules 2026-12-23.1, human/flags.ts): an open or failed flag
// stops the daily points (daily, supportive, ambient) of the account or
// accounts it pauses. Earned points are never frozen. Chain state only, and
// empty before the switch, so every block made before it replays as it did.
// Kept apart (SQL only) so the payment and tag code can ask without loading
// the rest of proof of human.

import type { DatabaseSync } from 'node:sqlite';

/**
 * The id of the open or failed flag that pauses `accountId` (the one flagged,
 * or a side of a same-person flag that the flag now pauses), or null.
 */
export function pausingFlagId(db: DatabaseSync, accountId: string): string | null {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'flags'").get();
  if (!table) return null;
  // Two halves, each on its own index (an OR across the two columns would
  // scan every open and failed flag, once for each payment).
  const r = db
    .prepare(
      `SELECT id, opened_height FROM flags WHERE target_id = ? AND status IN ('open', 'failed') AND target_paused = 1
       UNION ALL
       SELECT id, opened_height FROM flags WHERE other_id = ? AND status IN ('open', 'failed') AND other_paused = 1
       ORDER BY opened_height, id LIMIT 1`,
    )
    .get(accountId, accountId) as { id: string } | undefined;
  return r?.id ?? null;
}

/** Why `accountId` cannot spend daily points now, or null. */
export function pausedProblem(db: DatabaseSync, accountId: string): string | null {
  const id = pausingFlagId(db, accountId);
  return id === null ? null : `account ${accountId} is paused by flag ${id}: its daily points cannot be spent until a re-check passes`;
}
