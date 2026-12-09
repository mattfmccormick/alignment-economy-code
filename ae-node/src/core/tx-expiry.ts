// How long a signed payment stays valid.
//
// A payment carries the time its sender signed it. It may go into a block only
// while that time is within TX_MAX_AGE_SEC before the block's timestamp (and
// not more than TX_MAX_FUTURE_SEC after it, to absorb clock skew).
//
// Why: before this a payment never expired. One that could never apply (the
// sender spent the points elsewhere first) stayed pending forever, was
// re-checked every round, and kept counting against the sender's spendable
// balance, so the wallet showed less than the person actually had with no way
// to clear it. And a captured signed payment stayed usable indefinitely.
//
// The block rule (isTxTimestampValidForBlock) is a consensus rule: it compares
// two timestamps that are both part of the block, so every node gets the same
// answer, and validators vote NIL on a block that breaks it. The intake rule
// (wall clock at the moment a node first sees the payment) and the pending
// sweep are node-local hygiene and never decide consensus.

import type { DatabaseSync } from 'node:sqlite';

/** A signed payment is good for one hour. */
export const TX_MAX_AGE_SEC = 60 * 60;

/** Allowed clock skew into the future (same as the block timestamp drift). */
export const TX_MAX_FUTURE_SEC = 5 * 60;

/**
 * Why a payment signed at `txTimestamp` cannot be accepted at `refTimestamp`,
 * or null when it can. `refTimestamp` is the block's timestamp for the
 * consensus rule, or the node's clock at intake.
 */
export function txTimestampProblem(txTimestamp: number, refTimestamp: number): string | null {
  if (!Number.isInteger(txTimestamp)) return 'transaction timestamp must be a whole number of seconds';
  if (txTimestamp < refTimestamp - TX_MAX_AGE_SEC) {
    return `transaction expired: signed ${refTimestamp - txTimestamp}s before, the limit is ${TX_MAX_AGE_SEC}s`;
  }
  if (txTimestamp > refTimestamp + TX_MAX_FUTURE_SEC) {
    return `transaction is dated ${txTimestamp - refTimestamp}s in the future, the limit is ${TX_MAX_FUTURE_SEC}s`;
  }
  return null;
}

export function isTxTimestampValidForBlock(txTimestamp: number, blockTimestamp: number): boolean {
  return txTimestampProblem(txTimestamp, blockTimestamp) === null;
}

/**
 * Drop this node's pending payments that are too old to ever go into a block.
 *
 * Only unapplied, unblocked rows (commit-time execution's pending set): their
 * effect never touched any balance, so removing them changes nothing but the
 * pending pool and the "already in flight" total that new spends are checked
 * against. Rows that are applied or in a block are history and stay.
 * Returns how many were dropped.
 */
export function dropExpiredPendingTransactions(db: DatabaseSync, nowSec: number): number {
  const cutoff = nowSec - TX_MAX_AGE_SEC;
  const stale = `SELECT id FROM transactions WHERE block_number IS NULL AND applied = 0 AND timestamp < ?`;
  // human_tags rows point at their transaction; clear any that belong to a
  // payment being dropped so the foreign key does not block the delete.
  db.prepare(`DELETE FROM human_tags WHERE transaction_id IN (${stale})`).run(cutoff);
  const res = db.prepare(`DELETE FROM transactions WHERE id IN (${stale})`).run(cutoff);
  return Number(res.changes ?? 0);
}
