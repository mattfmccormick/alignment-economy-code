// Unbonding: a validator's stake stays locked, and slashable, for a while
// after the validator leaves the active set.
//
// The problem
// -----------
// Double-sign evidence can land in a block up to
// `consensus.evidence_max_age_blocks` after the offense. Stake used to come
// back to the earned balance the moment a validator left (deregistered, or was
// removed for being offline), and slashing took nothing from a validator that
// was no longer active. So a validator could deregister in block H, sign two
// conflicting votes during H, and walk away with its whole stake: by the time
// the evidence landed there was nothing locked to take.
//
// The rule
// --------
// Whenever a validator leaves the active set, the stake it had at risk stays in
// its locked balance and an unbonding record is written: account, amount, the
// height it left at (started_height), the height of the block that seated it
// for that stake (bonded_height), and why. The record is chain state, written
// and released only while applying blocks, so every node holds the same rows.
//
//   - Released by block apply once more than consensus.evidence_max_age_blocks
//     blocks have passed since it started (releaseMaturedUnbonding). The amount
//     moves from locked back to earned.
//   - Evidence of a double-sign at height h slashes every record whose seat
//     signed height h: bonded_height < h <= started_height (the seat signs from
//     the block after the one that seated it, through the block that removed
//     it). A stake bonded after the offense is not touched, so a validator that
//     left, came back with new stake and left again loses only the stake that
//     was at risk then. The same percentage is taken as from an active
//     validator (slashing.ts).
//   - Stake is slashed for double-signing once. What a slash leaves of a
//     record (or of an active stake) unbonds as a 'slashed' record, which
//     further double-sign evidence does not touch. One leaked key, or one
//     misconfigured pair of nodes, signs many conflicting votes at once; with
//     the slash share governed below 100%, compounding a slash per vote would
//     take everything for what is one fault. (Cosmos calls this tombstoning.)
//
// Why the release test can never race the evidence: evidence for height h is
// accepted in a block at height B only while B - h <= maxAge, and a record that
// started at L >= h is released only once B - L > maxAge, which needs
// B - h > maxAge too. Both read the same param value within one block (param
// changes apply after every lane), and the release compares against the
// current value rather than a height stamped at the start, so changing the
// window later can never open a gap either.
//
// The amount is rebased with every other locked amount (rebaseValidatorStakes
// in registration.ts), and every release is capped at what is actually
// locked, so it can never push a balance negative.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../../config/params.js';
import { getAccount, updateBalance } from '../account.js';
import { recordLog } from '../transaction.js';

/**
 * Why a validator's stake is unbonding:
 *   - deregister: it left the set itself;
 *   - offline:    it was removed for not signing (validator-liveness.ts);
 *   - removed:    double-sign evidence of an offense from before its current
 *                 seat removed it; this stake was not slashed and still can be;
 *   - slashed:    what a double-sign slash left; not slashed again.
 */
export type UnbondingReason = 'deregister' | 'offline' | 'removed' | 'slashed';

export interface UnbondingRecord {
  accountId: string;
  amount: bigint;
  /** The block height the validator left the active set at. */
  startedHeight: number;
  reason: UnbondingReason;
  /** The height of the block that seated the validator for this stake; the seat signed bondedHeight+1 to startedHeight. */
  bondedHeight: number;
}

/** How many blocks a departed validator's stake stays locked: the double-sign evidence window. */
export function unbondingWindowBlocks(db: DatabaseSync): number {
  return getNumberParam(db, 'consensus.evidence_max_age_blocks');
}

/** First block height at which a record that started at `startedHeight` is released, with the window in force now. */
export function unbondingReleaseHeight(db: DatabaseSync, startedHeight: number): number {
  return startedHeight + unbondingWindowBlocks(db) + 1;
}

interface Row {
  account_id: string;
  amount: string;
  started_height: number;
  reason: UnbondingReason;
  bonded_height: number;
}

function toRecord(r: Row): UnbondingRecord {
  return {
    accountId: r.account_id,
    amount: BigInt(r.amount),
    startedHeight: r.started_height,
    reason: r.reason,
    bondedHeight: Number(r.bonded_height),
  };
}

/**
 * Start (or add to) an unbonding record. The stake is already in the locked
 * balance; nothing moves. One record per account, height and reason: a second
 * one in the same block adds to it (one seat ends once, so both parts belong
 * to the seat already on record, whose bondedHeight is kept).
 *
 * `bondedHeight`: the height of the block that seated the validator for this
 * stake (validators.bonded_height when the seat ends).
 */
export function startUnbonding(
  db: DatabaseSync,
  accountId: string,
  amount: bigint,
  height: number,
  reason: UnbondingReason,
  bondedHeight = 0,
): void {
  if (amount <= 0n) return;
  const existing = db
    .prepare('SELECT amount FROM validator_unbonding WHERE account_id = ? AND started_height = ? AND reason = ?')
    .get(accountId, height, reason) as { amount: string } | undefined;
  if (existing) {
    db.prepare('UPDATE validator_unbonding SET amount = ? WHERE account_id = ? AND started_height = ? AND reason = ?').run(
      (BigInt(existing.amount) + amount).toString(),
      accountId,
      height,
      reason,
    );
    return;
  }
  db.prepare(
    'INSERT INTO validator_unbonding (account_id, amount, started_height, reason, bonded_height) VALUES (?, ?, ?, ?, ?)',
  ).run(accountId, amount.toString(), height, reason, bondedHeight);
}

/** Unbonding records, oldest first; all of them, or one account's. */
export function listUnbonding(db: DatabaseSync, accountId?: string): UnbondingRecord[] {
  const rows = (
    accountId === undefined
      ? db
          .prepare(
            'SELECT account_id, amount, started_height, reason, bonded_height FROM validator_unbonding ORDER BY started_height, account_id, reason',
          )
          .all()
      : db
          .prepare(
            'SELECT account_id, amount, started_height, reason, bonded_height FROM validator_unbonding WHERE account_id = ? ORDER BY started_height, reason',
          )
          .all(accountId)
  ) as unknown as Row[];
  return rows.map(toRecord);
}

/**
 * Take `basisPoints` / 10,000 of every not-yet-slashed record of `accountId`
 * whose seat signed `offenseHeight` (bonded_height < offenseHeight <=
 * started_height: the stake that was bonded when the offense happened, and
 * no stake bonded later), never more than `maxTotal` in all. Returns the total
 * taken; the caller moves that amount out of the locked balance. What is left
 * of each record it touched keeps its heights and becomes a 'slashed' record
 * (see the header: stake is slashed once).
 */
export function slashUnbonding(
  db: DatabaseSync,
  accountId: string,
  offenseHeight: number,
  basisPoints: bigint,
  maxTotal: bigint,
): bigint {
  if (basisPoints <= 0n || maxTotal <= 0n) return 0n;
  const rows = db
    .prepare(
      `SELECT account_id, amount, started_height, reason, bonded_height FROM validator_unbonding
        WHERE account_id = ? AND started_height >= ? AND bonded_height < ? AND reason != 'slashed'
        ORDER BY started_height, reason`,
    )
    .all(accountId, offenseHeight, offenseHeight) as unknown as Row[];
  let taken = 0n;
  for (const r of rows) {
    if (taken >= maxTotal) break;
    const amount = BigInt(r.amount);
    let take = (amount * basisPoints) / 10_000n;
    if (take > maxTotal - taken) take = maxTotal - taken;
    if (take < 0n) take = 0n;
    taken += take;
    db.prepare('DELETE FROM validator_unbonding WHERE account_id = ? AND started_height = ? AND reason = ?').run(
      accountId,
      r.started_height,
      r.reason,
    );
    startUnbonding(db, accountId, amount - take, r.started_height, 'slashed', Number(r.bonded_height));
  }
  return taken;
}

/**
 * Release every record whose evidence window has passed at `blockHeight`:
 * move its amount (capped at what is actually locked) from locked back to
 * earned and delete it. Runs while applying every block, with the block's
 * height and timestamp, in (started height, account) order, so every node
 * writes the same rows. Returns how many records were released.
 */
export function releaseMaturedUnbonding(db: DatabaseSync, blockHeight: number, blockTimestampSec: number): number {
  const window = unbondingWindowBlocks(db);
  const rows = db
    .prepare(
      `SELECT account_id, amount, started_height, reason FROM validator_unbonding
        WHERE ? - started_height > ? ORDER BY started_height, account_id, reason`,
    )
    .all(blockHeight, window) as unknown as Row[];
  const del = db.prepare('DELETE FROM validator_unbonding WHERE account_id = ? AND started_height = ? AND reason = ?');
  for (const r of rows) {
    del.run(r.account_id, r.started_height, r.reason);
    const account = getAccount(db, r.account_id);
    if (!account) continue;
    const amount = BigInt(r.amount);
    const unlock = amount > account.lockedBalance ? account.lockedBalance : amount;
    if (unlock <= 0n) continue;
    const newEarned = account.earnedBalance + unlock;
    updateBalance(db, r.account_id, 'locked_balance', account.lockedBalance - unlock);
    updateBalance(db, r.account_id, 'earned_balance', newEarned);
    recordLog(
      db,
      r.account_id,
      'vouch_unlock',
      'earned',
      unlock,
      account.earnedBalance,
      newEarned,
      `validator-unbonded:${r.account_id}:${r.started_height}`,
      blockTimestampSec,
    );
  }
  return rows.length;
}

/** Scale every unbonding amount by the daily rebase ratio, rounding down like the locked balance itself. */
export function rebaseUnbonding(db: DatabaseSync, targetTotal: bigint, preRebaseTotal: bigint): void {
  if (preRebaseTotal <= 0n || targetTotal < 0n) return;
  const rows = db
    .prepare('SELECT account_id, amount, started_height, reason FROM validator_unbonding ORDER BY account_id, started_height, reason')
    .all() as Array<{ account_id: string; amount: string; started_height: number; reason: string }>;
  const update = db.prepare(
    'UPDATE validator_unbonding SET amount = ? WHERE account_id = ? AND started_height = ? AND reason = ?',
  );
  for (const r of rows) {
    update.run(((BigInt(r.amount) * targetTotal) / preRebaseTotal).toString(), r.account_id, r.started_height, r.reason);
  }
}
