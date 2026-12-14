// Vouching business logic (WP v2: percentage-based).
//
// A vouch locks a percentage of the voucher's total holdings (earned + locked),
// not a fixed amount. The locked amount scales dynamically: if the voucher's
// balance grows, the lock grows proportionally. rebalanceVouchLocks() is called
// during the daily cycle to recalculate all active locks.
//
// All vouch table operations go through IVerificationStore. Account balance
// changes (locking/unlocking) go through IAccountStore via updateBalance.

import { DatabaseSync } from 'node:sqlite';
import { v4 as uuid } from 'uuid';
import { getAccount, updateBalance, updatePercentHuman } from '../core/account.js';
import { recordLog } from '../core/transaction.js';
import { runTransaction } from '../db/connection.js';
import { NotFoundError, ValidationError, InsufficientBalanceError } from '../core/errors.js';
import { getPolicy } from './policy.js';
import { verificationStore } from './panel.js';
import type { Vouch } from './types.js';
import { isFrozen } from '../court/freeze.js';

export function getActiveVouchesForAccount(db: DatabaseSync, accountId: string): Vouch[] {
  return verificationStore(db).findActiveVouchesForAccount(accountId);
}

export function getVouchesGivenBy(db: DatabaseSync, accountId: string): Vouch[] {
  return verificationStore(db).findActiveVouchesGivenBy(accountId);
}

function computeStakeFromPercent(totalHoldings: bigint, percent: number): bigint {
  return (totalHoldings * BigInt(Math.round(percent * 100))) / 10000n;
}

/**
 * The percent-human score it takes to vouch for someone (the white paper: "other
 * verified humans"). Without it, throwaway accounts could each put most of their
 * few points on a newcomer unasked, and by taking that back later drop the score
 * of many people at once. The same floor as a miner's (mining/tiers.ts).
 */
export const VOUCHER_MIN_PERCENT_HUMAN = 50;

/** Why this account may not vouch, or null. */
export function voucherScoreProblem(voucher: { percentHuman: number }): string | null {
  if (voucher.percentHuman >= VOUCHER_MIN_PERCENT_HUMAN) return null;
  return `only someone who is verified as human can vouch: this account's percent-human score is ${voucher.percentHuman}, and vouching takes ${VOUCHER_MIN_PERCENT_HUMAN}`;
}

export function createVouch(
  db: DatabaseSync,
  voucherId: string,
  vouchedId: string,
  stakePercent: number,
  // Deterministic overrides for the chain-ordered path (audit #4/#16). When a
  // vouch rides a block, every node must store it with the SAME id and the SAME
  // timestamp, or the vouches table (and every state root after it) diverges.
  // The block supplies both. Omitted on the legacy direct path, which keeps its
  // uuid()/Date.now() behaviour so existing callers and tests are unaffected.
  opts?: { id?: string; now?: number },
): Vouch {
  const voucher = getAccount(db, voucherId);
  if (!voucher) throw new NotFoundError(`Voucher account not found: ${voucherId}`);
  if (!voucher.isActive) throw new ValidationError('Voucher account is inactive', 'ACCOUNT_INACTIVE');
  const unverified = voucherScoreProblem(voucher);
  if (unverified) throw new ValidationError(unverified, 'VOUCHER_NOT_VERIFIED');

  const vouched = getAccount(db, vouchedId);
  if (!vouched) throw new NotFoundError(`Vouched account not found: ${vouchedId}`);

  if (voucherId === vouchedId) throw new ValidationError('Cannot vouch for yourself', 'SELF_VOUCH');
  if (isFrozen(db, voucherId)) {
    throw new ValidationError('Cannot create vouches while the account is escrowed (frozen by a court case)', 'ACCOUNT_ESCROWED');
  }

  if (stakePercent <= 0 || stakePercent > 100) {
    throw new ValidationError(`stakePercent must be between 0 (exclusive) and 100 (inclusive), got ${stakePercent}`, 'INVALID_STAKE_PERCENT');
  }

  const policy = getPolicy(db);
  const vouchType = policy.evidenceTypes.find((t) => t.id === 'vouch');
  const minStakePercent = vouchType?.minStakePercent ?? 5;

  if (stakePercent < minStakePercent) {
    throw new ValidationError(`stakePercent ${stakePercent}% below minimum ${minStakePercent}%`, 'STAKE_TOO_SMALL');
  }

  const totalHoldings = voucher.earnedBalance + voucher.lockedBalance;
  const stakeAmount = computeStakeFromPercent(totalHoldings, stakePercent);

  if (stakeAmount > voucher.earnedBalance) {
    throw new InsufficientBalanceError(`Insufficient earned balance to stake ${stakePercent}%: needs ${stakeAmount}, has ${voucher.earnedBalance}`);
  }
  if (stakeAmount === 0n) {
    throw new ValidationError('Stake amount rounds to zero — balance too small', 'STAKE_ROUNDS_TO_ZERO');
  }

  const id = opts?.id ?? uuid();
  const now = opts?.now ?? Math.floor(Date.now() / 1000);

  runTransaction(db, () => {
    const newEarned = voucher.earnedBalance - stakeAmount;
    const newLocked = voucher.lockedBalance + stakeAmount;
    updateBalance(db, voucherId, 'earned_balance', newEarned);
    updateBalance(db, voucherId, 'locked_balance', newLocked);
    recordLog(db, voucherId, 'vouch_lock', 'earned', stakeAmount, voucher.earnedBalance, newEarned, id, now);

    verificationStore(db).insertVouch({
      id,
      voucherId,
      vouchedId,
      stakeAmount,
      stakedPercentage: stakePercent,
      createdAt: now,
    });
  });

  return {
    id, voucherId, vouchedId, stakeAmount, stakedPercentage: stakePercent,
    isActive: true, createdAt: now, withdrawnAt: null,
  };
}

export function withdrawVouch(
  db: DatabaseSync,
  vouchId: string,
  nowOverride?: number,
  // keepLocked: end the vouch (and its score effect) but leave the stake
  // locked; the court holds it with an open case against the vouched account
  // (verification/vouch-operation.ts, court/case-apply.ts holdVouchStake).
  opts: { keepLocked?: boolean } = {},
): void {
  const verif = verificationStore(db);
  const vouch = verif.findActiveVouchById(vouchId);
  if (!vouch) throw new NotFoundError(`Active vouch not found: ${vouchId}`);

  const voucher = getAccount(db, vouch.voucherId);
  if (!voucher) throw new NotFoundError(`Voucher account not found`);

  // Block timestamp on the chain-ordered path, wall clock on the legacy path.
  const now = nowOverride ?? Math.floor(Date.now() / 1000);

  // Use the current stakeAmount (which may have been rebalanced)
  const unlockAmount = vouch.stakeAmount;

  // WP §7.2: "Vouchers may withdraw at any time, but doing so immediately
  // reduces the vouched account's percent-human score by the corresponding
  // amount."
  //
  // The drop applies ONLY if this vouch could actually have contributed to the
  // score being reduced — meaning it already existed when the panel that set
  // that score completed.
  //
  // Subtracting unconditionally is a free, non-consensual ratchet, and it was
  // live in this file for part of a day. createVouch never raises
  // percentHuman (only a completed panel writes it, panel.ts), and vouching
  // needs no consent from the vouched account, so "vouch then immediately
  // withdraw" was pure subtraction at zero cost: an attacker with any balance
  // could take a victim 100 → 75 → 50 → 25 → 0 in four round trips and get
  // their whole stake back each time. At 0 the victim burns 100% of every
  // daily-point spend. Verified as a working attack against the real modules.
  //
  // Keying on the panel timestamp closes it: an attacker's vouch is always
  // newer than the victim's last panel, so it cannot have been counted and
  // cannot be cashed in for a reduction. A voucher whose stake predates the
  // panel — someone whose backing genuinely helped the miners reach that
  // number — still costs the account when they pull out, which is the
  // behaviour the white paper asks for.
  const vouched = getAccount(db, vouch.vouchedId);
  const lastPanel = verif
    .findPanelsByAccount(vouch.vouchedId)
    .filter((p) => p.status === 'complete' && p.completedAt !== null)
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))[0];

  // No completed panel means percentHuman was never set by verification at
  // all (a fresh account, or a dev-seeded one), so nothing here earned it and
  // nothing here can take it away.
  const vouchPredatesScore =
    lastPanel !== undefined && vouch.createdAt <= (lastPanel.completedAt ?? 0);

  const scoreDrop = vouchPredatesScore ? Math.round(vouch.stakedPercentage) : 0;
  const newPercentHuman = vouched ? Math.max(0, vouched.percentHuman - scoreDrop) : 0;

  runTransaction(db, () => {
    if (!opts.keepLocked) {
      const newEarned = voucher.earnedBalance + unlockAmount;
      const newLocked = voucher.lockedBalance - unlockAmount;
      updateBalance(db, vouch.voucherId, 'earned_balance', newEarned);
      updateBalance(db, vouch.voucherId, 'locked_balance', newLocked);
      recordLog(db, vouch.voucherId, 'vouch_unlock', 'earned', unlockAmount, voucher.earnedBalance, newEarned, vouchId, now);
    }

    // Clamped at 0 rather than allowed to go negative: percentHuman is a
    // 0-100 multiplier on spending, and a negative one has no meaning.
    if (vouched && scoreDrop > 0) {
      updatePercentHuman(db, vouch.vouchedId, newPercentHuman);
    }

    verif.markVouchInactive(vouchId, now);
  });
}

export function burnVouch(db: DatabaseSync, vouchId: string): void {
  const verif = verificationStore(db);
  const vouch = verif.findActiveVouchById(vouchId);
  if (!vouch) throw new NotFoundError(`Active vouch not found: ${vouchId}`);

  const voucher = getAccount(db, vouch.voucherId);
  if (!voucher) throw new NotFoundError(`Voucher account not found`);

  const now = Math.floor(Date.now() / 1000);
  const burnAmount = vouch.stakeAmount;

  runTransaction(db, () => {
    const newLocked = voucher.lockedBalance - burnAmount;
    updateBalance(db, vouch.voucherId, 'locked_balance', newLocked);
    recordLog(db, vouch.voucherId, 'vouch_burn', 'earned', burnAmount, voucher.lockedBalance, newLocked, vouchId, now);

    // Deliberately a TRUE burn: the stake leaves the voucher and is destroyed,
    // not routed to the fee pool. WP v2 made every court burn a true burn, and
    // phase64.test.ts pins it ("fee pool unchanged", "supply decreases").
    //
    // Do not "fix" this into addToFeePool. An earlier note in the legacy
    // folder's CLAUDE.md describes Phase 62 routing voucher stakes into the
    // pool; Phase 64 superseded that. Backing a fraudulent account has to cost
    // the voucher something the network does not hand straight back.
    verif.markVouchInactive(vouchId, now);
  });
}

/**
 * Rescale every active vouch's recorded stake by the daily rebase multiplier.
 *
 * The rebase multiplies each voucher's `locked_balance` by
 * `targetTotal / preRebaseTotal`, but `vouches.stake_amount` used to stay at
 * its pre-rebase figure. rebalanceVouchLocks then computed its delta against
 * that stale figure and took the shrink out of locked a SECOND time. After one
 * cycle with a multiplier m < 1 (the steady state once anyone spends), a
 * vouch-only voucher held locked = s(2m - 1) against a recorded stake of s*m,
 * so burnVouch and withdrawVouch both tried to write a negative locked
 * balance and threw. That made any guilty verdict on a vouched defendant roll
 * back forever, and once the drift passed the whole lock it stopped the
 * daily cycle.
 *
 * Same treatment rebaseCourtStakes gives court stakes, and called from the
 * same place, inside the rebase transaction, so the stake and the balance it
 * sits in move together. Every vouch scales independently, so this stays
 * parallelizable per account.
 */
export function rebaseVouchStakes(
  db: DatabaseSync,
  targetTotal: bigint,
  preRebaseTotal: bigint,
): void {
  if (preRebaseTotal <= 0n || targetTotal < 0n) return;
  const verif = verificationStore(db);
  for (const v of verif.findAllActiveVouches()) {
    verif.updateVouchStakeAmount(v.id, (v.stakeAmount * targetTotal) / preRebaseTotal);
  }
}

// WP v2: percentage-based locks scale with balance. After rebase or at the
// start of each daily cycle, recalculate every active vouch's locked amount
// to match its stored stakedPercentage against the voucher's current total
// holdings. This keeps the lock proportional as balances grow or shrink.
export function rebalanceVouchLocks(db: DatabaseSync): void {
  const verif = verificationStore(db);

  // Group all active vouches by voucher
  const allVouches = verif.findAllActiveVouches();
  const byVoucher = new Map<string, Vouch[]>();
  for (const v of allVouches) {
    const list = byVoucher.get(v.voucherId) || [];
    list.push(v);
    byVoucher.set(v.voucherId, list);
  }

  runTransaction(db, () => {
    for (const [voucherId, vouches] of byVoucher) {
      const voucher = getAccount(db, voucherId);
      if (!voucher) continue;

      const totalHoldings = voucher.earnedBalance + voucher.lockedBalance;
      if (totalHoldings === 0n) continue;

      // Calculate the new target lock for each vouch
      let newTotalLocked = 0n;
      const updates: Array<{ vouchId: string; newAmount: bigint }> = [];
      for (const v of vouches) {
        const target = computeStakeFromPercent(totalHoldings, v.stakedPercentage);
        updates.push({ vouchId: v.id, newAmount: target });
        newTotalLocked += target;
      }

      // Safety: can't lock more than total holdings
      if (newTotalLocked > totalHoldings) continue;

      // Apply the changes as a DELTA against the portion of locked_balance
      // that vouching actually owns — never as an absolute write over the
      // column.
      //
      // locked_balance is shared. Validator stake (consensus/registration.ts),
      // court challenger and juror stakes (court/court.ts), and slashing all
      // park value in the same column. Writing newTotalLocked (a vouch-only
      // figure) over the whole column silently released every other
      // subsystem's stake back into spendable earned_balance, once per day
      // cycle. A validator who also vouched would keep their validators-table
      // stake while the points backing it quietly returned to their wallet,
      // and deregisterValidator would then underflow trying to unlock stake
      // that was no longer there.
      const vouchLockedBefore = vouches.reduce((sum, v) => sum + v.stakeAmount, 0n);
      const delta = newTotalLocked - vouchLockedBefore;
      if (delta === 0n) continue;

      // Locking more than the voucher can cover would push earned negative.
      // Skip rather than clamp: the stored percentages stay authoritative and
      // the next cycle retries once the balance supports it.
      if (delta > voucher.earnedBalance) continue;

      updateBalance(db, voucherId, 'locked_balance', voucher.lockedBalance + delta);
      updateBalance(db, voucherId, 'earned_balance', voucher.earnedBalance - delta);

      // Update each vouch's stakeAmount in the store
      for (const u of updates) {
        verif.updateVouchStakeAmount(u.vouchId, u.newAmount);
      }
    }
  });
}
