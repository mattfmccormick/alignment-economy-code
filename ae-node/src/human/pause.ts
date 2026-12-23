// The flag pause (rules 2026-12-23.1, human/flags.ts): an open or failed flag
// stops an account's daily points (daily, supportive, ambient). Earned points
// are never frozen. Chain state only, and empty before the switch, so every
// block made before it replays as it did. Kept apart (SQL only) so the payment
// and tag code can ask without loading the rest of proof of human.

import type { DatabaseSync } from 'node:sqlite';

/** The id of the open or failed flag that pauses `accountId`, or null. */
export function pausingFlagId(db: DatabaseSync, accountId: string): string | null {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'flags'").get();
  if (!table) return null;
  const r = db
    .prepare("SELECT id FROM flags WHERE target_id = ? AND status IN ('open', 'failed') ORDER BY opened_height, id LIMIT 1")
    .get(accountId) as { id: string } | undefined;
  return r?.id ?? null;
}

/** Why `accountId` cannot spend daily points now, or null. */
export function pausedProblem(db: DatabaseSync, accountId: string): string | null {
  const id = pausingFlagId(db, accountId);
  return id === null ? null : `account ${accountId} is paused by flag ${id}: its daily points cannot be spent until a re-check passes`;
}
