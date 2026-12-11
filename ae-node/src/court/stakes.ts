// Point movements of the on-chain court. Every court effect on a balance goes
// through these few helpers, so the conservation check in settlement.ts can
// account for every base unit: a lock moves earned into locked inside one
// account, an unlock moves it back, a transfer moves value between accounts,
// and a burn is the only way value leaves.
//
// All of them run while a committed block applies, with the block timestamp as
// `now`, and read only chain state.

import type { DatabaseSync } from 'node:sqlite';
import { getAccount, updateBalance } from '../core/account.js';
import { recordLog } from '../core/transaction.js';
import { PRECISION } from '../core/constants.js';
import { getNumberParam } from '../config/params.js';
import { addToFeePool } from '../core/fee-pool.js';

/** Whole or fractional display points to base units. */
export function pointsToBase(points: number): bigint {
  if (!Number.isFinite(points) || points <= 0) return 0n;
  return (BigInt(Math.round(points * 100)) * PRECISION) / 100n;
}

/** `percent`% of `amount`, rounded down, in basis points so every node gets the same result. */
export function percentOf(amount: bigint, percent: number): bigint {
  if (amount <= 0n || !Number.isFinite(percent) || percent <= 0) return 0n;
  const bp = BigInt(Math.round(Math.min(100, percent) * 100));
  return (amount * bp) / 10_000n;
}

/** A court stake: `percent`% of earned, never below the floor. Null when the account cannot cover it. */
export function stakeFor(earned: bigint, percent: number, floor: bigint): bigint | null {
  const pct = percentOf(earned, percent);
  const stake = pct > floor ? pct : floor;
  if (stake <= 0n || stake > earned) return null;
  return stake;
}

export function challengeFloor(db: DatabaseSync): bigint {
  return pointsToBase(getNumberParam(db, 'court.min_challenge_stake_points'));
}

export function jurorFloor(db: DatabaseSync): bigint {
  return pointsToBase(getNumberParam(db, 'court.min_juror_stake_points'));
}

/** Earned to locked inside one account. Throws when the account cannot cover it (the caller checked first). */
export function lockStake(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): void {
  if (amount <= 0n) return;
  const a = getAccount(db, accountId);
  if (!a || a.earnedBalance < amount) throw new Error(`court lock: ${accountId} cannot cover ${amount}`);
  updateBalance(db, accountId, 'earned_balance', a.earnedBalance - amount);
  updateBalance(db, accountId, 'locked_balance', a.lockedBalance + amount);
  recordLog(db, accountId, 'vouch_lock', 'earned', amount, a.earnedBalance, a.earnedBalance - amount, ref, now);
}

/**
 * The part of a locked balance the court may move: all of it, except for a
 * validator found not human whose removal is still waiting
 * (court_validator_removals). Its bonded stake stays locked, matching its
 * validator record, until removeConvictedValidators takes it; no stake record
 * of another case may reach into it.
 */
export function courtTakeable(db: DatabaseSync, accountId: string): bigint {
  const a = getAccount(db, accountId);
  if (!a) return 0n;
  const pending = db
    .prepare(
      `SELECT v.stake FROM court_validator_removals r JOIN validators v ON v.account_id = r.account_id
        WHERE r.account_id = ? AND v.is_active = 1`,
    )
    .get(accountId) as { stake: string } | undefined;
  const bond = pending ? BigInt(pending.stake) : 0n;
  return a.lockedBalance > bond ? a.lockedBalance - bond : 0n;
}

/**
 * Take up to `amount` out of an account's locked balance (clamped to what the
 * court may move, courtTakeable; never negative). Returns what was taken.
 */
export function takeLocked(db: DatabaseSync, accountId: string, amount: bigint): bigint {
  if (amount <= 0n) return 0n;
  const a = getAccount(db, accountId);
  if (!a) return 0n;
  const available = courtTakeable(db, accountId);
  const take = amount > available ? available : amount;
  if (take > 0n) updateBalance(db, accountId, 'locked_balance', a.lockedBalance - take);
  return take;
}

/** Take up to `amount` out of an account's earned balance (never below zero). Returns what was taken. */
export function takeEarned(db: DatabaseSync, accountId: string, amount: bigint): bigint {
  if (amount <= 0n) return 0n;
  const a = getAccount(db, accountId);
  if (!a) return 0n;
  const take = amount > a.earnedBalance ? a.earnedBalance : amount;
  if (take > 0n) updateBalance(db, accountId, 'earned_balance', a.earnedBalance - take);
  return take;
}

/** Add to an account's earned balance. */
export function creditEarned(
  db: DatabaseSync,
  accountId: string,
  amount: bigint,
  changeType: 'vouch_unlock' | 'bounty' | 'court_compensation' | 'jury_reward',
  ref: string,
  now: number,
): void {
  if (amount <= 0n) return;
  const a = getAccount(db, accountId);
  if (!a) throw new Error(`court credit: account ${accountId} not found`);
  updateBalance(db, accountId, 'earned_balance', a.earnedBalance + amount);
  recordLog(db, accountId, changeType, 'earned', amount, a.earnedBalance, a.earnedBalance + amount, ref, now);
}

/** Locked back to earned in one account (clamped to what is locked). Returns what moved. */
export function unlockStake(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): bigint {
  const moved = takeLocked(db, accountId, amount);
  creditEarned(db, accountId, moved, 'vouch_unlock', ref, now);
  return moved;
}

/**
 * Value the court destroys. A true burn: it leaves the supply (the node-local
 * court did the same since Phase 64). One helper, so routing burns somewhere
 * else (for example the fee pool) is a one-line change. Only logs; the caller
 * has already taken the amount out of a balance.
 */
export function recordCourtBurn(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): void {
  if (amount <= 0n) return;
  recordLog(db, accountId, 'court_burn', 'earned', amount, 0n, 0n, ref, now);
}

/**
 * A court fee into the fee pool (the caller has already taken `amount` out of
 * a balance). The fee pool pays miners, so the points stay in supply and no
 * party (the defendant included) collects them: a friendly case filed and
 * withdrawn over and over costs its filer the fee every time.
 */
export function sendCourtFeeToFeePool(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): void {
  if (amount <= 0n) return;
  addToFeePool(db, amount);
  recordLog(db, accountId, 'court_fee_to_fee_pool', 'earned', amount, 0n, 0n, ref, now);
}

/**
 * Scale every open court stake by the daily rebase ratio. The stakes sit in
 * locked balances, which the rebase scales, so the records must move with them
 * or a later unlock would release more than is locked. Runs inside the rebase
 * transaction on every node.
 */
export function rebaseCourtStakes(db: DatabaseSync, targetTotal: bigint, preRebaseTotal: bigint): void {
  if (preRebaseTotal <= 0n || targetTotal < 0n) return;
  const scale = (v: string) => ((BigInt(v) * targetTotal) / preRebaseTotal).toString();
  const open = "status IN ('arbitration', 'jury_pending', 'voting', 'revealing', 'verdict_pending')";
  const cases = db.prepare(`SELECT id, challenger_stake, appeal_stake FROM court_cases WHERE ${open} ORDER BY id`).all() as Array<{
    id: string;
    challenger_stake: string;
    appeal_stake: string;
  }>;
  const updCase = db.prepare('UPDATE court_cases SET challenger_stake = ?, appeal_stake = ? WHERE id = ?');
  for (const c of cases) updCase.run(scale(c.challenger_stake), scale(c.appeal_stake), c.id);
  const jurors = db
    .prepare(
      `SELECT j.case_id, j.round, j.juror_account_id, j.stake FROM court_jurors j
         JOIN court_cases c ON c.id = j.case_id WHERE c.${open}
        ORDER BY j.case_id, j.round, j.juror_account_id`,
    )
    .all() as Array<{ case_id: string; round: number; juror_account_id: string; stake: string }>;
  const updJ = db.prepare('UPDATE court_jurors SET stake = ? WHERE case_id = ? AND round = ? AND juror_account_id = ?');
  for (const j of jurors) updJ.run(scale(j.stake), j.case_id, j.round, j.juror_account_id);
  const held = db.prepare('SELECT case_id, vouch_id, amount FROM court_held_stakes ORDER BY case_id, vouch_id').all() as Array<{
    case_id: string;
    vouch_id: string;
    amount: string;
  }>;
  const updH = db.prepare('UPDATE court_held_stakes SET amount = ? WHERE case_id = ? AND vouch_id = ?');
  for (const h of held) updH.run(scale(h.amount), h.case_id, h.vouch_id);
  // Payouts held back from a frozen challenger sit in the holder's locked
  // balance too: unscaled, a later release would take more (or less) than its
  // share of what is locked.
  const deferred = db.prepare('SELECT id, amount FROM court_deferred_payouts ORDER BY id').all() as Array<{ id: string; amount: string }>;
  const updD = db.prepare('UPDATE court_deferred_payouts SET amount = ? WHERE id = ?');
  for (const d of deferred) updD.run(scale(d.amount), d.id);
  // Juror escrow sits in the miners' locked balances the same way. One record
  // per miner, so the rounding left locked when it goes back is at most one
  // base unit per miner per rebase it was held through. A juror debt is in
  // points too, so it scales with them.
  const escrow = db.prepare('SELECT account_id, stake, amount, owed FROM court_juror_escrow ORDER BY account_id').all() as Array<{
    account_id: string;
    stake: string;
    amount: string;
    owed: string;
  }>;
  const updE = db.prepare('UPDATE court_juror_escrow SET stake = ?, amount = ?, owed = ? WHERE account_id = ?');
  for (const e of escrow) updE.run(scale(e.stake), scale(e.amount), scale(e.owed), e.account_id);
}
