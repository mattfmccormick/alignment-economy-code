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
// timestamp is strictly later. It must also have been signed recently
// (txTimestampProblem: within the last hour of the block's time, at most five
// minutes ahead), so a signed change cannot sit unused for months either.
//
// Both inputs (the stored timestamp and the block's) are chain state, so every
// node decides the same way.

import type { DatabaseSync } from 'node:sqlite';
import { txTimestampProblem } from '../tx-expiry.js';

export type SignedOpLane = 'validator' | 'miner';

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
  const timeProblem = txTimestampProblem(timestamp, nowSec);
  if (timeProblem) return timeProblem.replace('transaction', 'signed change');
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
