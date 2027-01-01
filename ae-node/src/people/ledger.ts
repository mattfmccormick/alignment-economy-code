// Moving points for the add chain. Every move is logged (transaction_log) and
// keeps earned + locked in balance: a flag's deposit moves from the flagger's
// earned to its locked, and from there back or to the flagged account; a fake's
// savings burn, and the next rebase spreads what burned over everyone. Points
// from a pot (the node bonus, the drawing, a bounty) enter an earned balance.

import type { DatabaseSync } from 'node:sqlite';
import { getAccount, updateBalance } from '../core/account.js';
import { recordLog } from '../core/transaction.js';
import type { ChangeType } from '../core/types.js';

function move(db: DatabaseSync, accountId: string, column: 'earned_balance' | 'locked_balance', delta: bigint, type: ChangeType, ref: string, now: number): void {
  if (delta === 0n) return;
  const a = getAccount(db, accountId);
  if (!a) throw new Error(`account not found: ${accountId}`);
  const before = column === 'earned_balance' ? a.earnedBalance : a.lockedBalance;
  const after = before + delta;
  if (after < 0n) throw new Error(`${accountId} has ${before} in ${column}, less than ${-delta}`);
  updateBalance(db, accountId, column, after);
  if (column === 'earned_balance') recordLog(db, accountId, type, 'earned', delta, before, after, ref, now);
}

/** Earned to locked: a flag's deposit. */
export function lockDeposit(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): void {
  move(db, accountId, 'earned_balance', -amount, 'flag_deposit_lock', ref, now);
  move(db, accountId, 'locked_balance', amount, 'flag_deposit_lock', ref, now);
}

/** Locked back to the same account's earned. Never more than it has locked. */
export function returnDeposit(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): bigint {
  const a = getAccount(db, accountId);
  const take = a ? (amount < a.lockedBalance ? amount : a.lockedBalance) : 0n;
  move(db, accountId, 'locked_balance', -take, 'flag_deposit_return', ref, now);
  move(db, accountId, 'earned_balance', take, 'flag_deposit_return', ref, now);
  return take;
}

/** Out of `from`'s locked into `to`'s earned. Never more than `from` has locked. */
export function awardDeposit(db: DatabaseSync, from: string, to: string, amount: bigint, ref: string, now: number): bigint {
  const a = getAccount(db, from);
  const take = a ? (amount < a.lockedBalance ? amount : a.lockedBalance) : 0n;
  move(db, from, 'locked_balance', -take, 'flag_deposit_award', ref, now);
  move(db, to, 'earned_balance', take, 'flag_deposit_award', ref, now);
  return take;
}

/** Out of `from`'s earned into `to`'s earned, never more than `from` has: a deposit a fake was awarded, given back. */
export function refundAward(db: DatabaseSync, from: string, to: string, amount: bigint, ref: string, now: number): bigint {
  const a = getAccount(db, from);
  const take = a ? (amount < a.earnedBalance ? amount : a.earnedBalance) : 0n;
  move(db, from, 'earned_balance', -take, 'flag_deposit_return', ref, now);
  move(db, to, 'earned_balance', take, 'flag_deposit_return', ref, now);
  return take;
}

/** Into an account's earned from a pot or the node bonus. */
export function creditEarned(db: DatabaseSync, accountId: string, amount: bigint, type: ChangeType, ref: string, now: number): void {
  move(db, accountId, 'earned_balance', amount, type, ref, now);
}

/** Everything an account holds, gone for good (a fake, or one nobody added back). Returns what burned. */
export function burnAll(db: DatabaseSync, accountId: string, ref: string, now: number): bigint {
  const a = getAccount(db, accountId);
  if (!a) return 0n;
  move(db, accountId, 'earned_balance', -a.earnedBalance, 'fake_burn', ref, now);
  move(db, accountId, 'locked_balance', -a.lockedBalance, 'fake_burn', ref, now);
  for (const col of ['active_balance', 'supportive_balance', 'ambient_balance'] as const) updateBalance(db, accountId, col, 0n);
  return a.earnedBalance + a.lockedBalance;
}
