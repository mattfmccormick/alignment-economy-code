// Stop old signed validator and miner sign-ups from being replayed.
//
// A signed "register as validator" or "register as miner" carries no nonce,
// and its effect can be undone (deregister, offline removal) and done again
// (reactivation). So anyone who copied an old signed change out of block data
// could submit it again: force an ex-validator back into the set (locking
// their funds and seating a machine that may be long gone, which can stall the
// chain), or kick a returning validator out with their old deregister.
//
// The rule: for each account and kind of change, the chain remembers the
// timestamp of the last one it applied, and a change applies only if its
// timestamp is strictly later. It must also have been signed recently (within
// a day before the block's time, at most five minutes ahead), so a signed
// change cannot sit unused for months either. A day, not the hour payments
// get: validator changes are not gossiped, they ride only when the node that
// took them proposes, which on a big or uneven network can take a while.
//
// Tag submissions use the same table for ordering only (see
// tagging-operation.ts): an older submission must never overwrite a newer one.
//
// Both inputs (the stored timestamp and the block's) are chain state, so every
// node decides the same way.

import type { DatabaseSync } from 'node:sqlite';
export type SignedOpLane = 'validator' | 'miner' | 'tag_supportive' | 'tag_ambient';

/** How long a signed validator or miner change stays usable. */
export const SIGNED_OP_MAX_AGE_SEC = 86_400;
/** How far ahead of the block's time it may be signed (clock skew). */
export const SIGNED_OP_MAX_FUTURE_SEC = 300;

export function lastAppliedSignedOp(db: DatabaseSync, lane: SignedOpLane, accountId: string): number | null {
  const row = db
    .prepare('SELECT last_timestamp FROM signed_op_sequence WHERE lane = ? AND account_id = ?')
    .get(lane, accountId) as { last_timestamp: number } | undefined;
  return row ? row.last_timestamp : null;
}

/** Why this signed change cannot apply at `nowSec`, or null. */
export function signedOpSequenceProblem(
  db: DatabaseSync,
  lane: SignedOpLane,
  accountId: string,
  timestamp: number,
  nowSec: number,
): string | null {
  if (!Number.isSafeInteger(timestamp)) return 'signed change has no valid timestamp';
  if (timestamp > nowSec + SIGNED_OP_MAX_FUTURE_SEC) {
    return `signed change is dated ${timestamp - nowSec}s in the future, the limit is ${SIGNED_OP_MAX_FUTURE_SEC}s`;
  }
  if (nowSec - timestamp > SIGNED_OP_MAX_AGE_SEC) {
    return `signed change expired: signed ${nowSec - timestamp}s before, the limit is ${SIGNED_OP_MAX_AGE_SEC}s`;
  }
  const last = lastAppliedSignedOp(db, lane, accountId);
  if (last !== null && timestamp <= last) {
    return `a newer ${lane} change from this account was already applied (signed at ${last}); this one is a replay or out of date`;
  }
  return null;
}

/** Record that a signed change from this account applied. */
export function recordSignedOp(db: DatabaseSync, lane: SignedOpLane, accountId: string, timestamp: number): void {
  db.prepare(
    `INSERT INTO signed_op_sequence (lane, account_id, last_timestamp) VALUES (?, ?, ?)
     ON CONFLICT(lane, account_id) DO UPDATE SET last_timestamp = excluded.last_timestamp`,
  ).run(lane, accountId, timestamp);
}
