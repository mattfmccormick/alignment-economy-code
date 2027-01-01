// The pause (docs/add-chain-plan.md): an account waiting for someone to add it
// again gets no daily points (daily, supportive, ambient) and cannot spend or
// tag with any it still holds. Earned points are never frozen. Chain state only.
// Kept apart (SQL only) so the payment and tag code can ask without loading the
// rest of the add chain.

import type { DatabaseSync } from 'node:sqlite';

/** Why `accountId` cannot spend daily points now, or null. */
export function pausedProblem(db: DatabaseSync, accountId: string): string | null {
  const r = db.prepare('SELECT status FROM adds WHERE account_id = ?').get(accountId) as { status: string } | undefined;
  return r?.status === 'waiting'
    ? `account ${accountId} is paused until someone on the network adds it again: its daily points cannot be spent`
    : null;
}
