// Verdicts, the one appeal, and the single settlement of the on-chain court.
//
// Nothing moves when a verdict is reached. The case waits out
// court.appeal_window_days (verdict_pending); then, or after the appeal's
// verdict, ONE settlement moves every point of the case at once, inside one
// savepoint, with a conservation check: what the involved accounts held before
// equals what they hold after plus what was burned, to the base unit. If that
// ever fails the settlement throws, the savepoint rolls back, and the case is
// left for the next block (on every node alike) instead of moving wrong numbers.
//
// The appeal: only the losing side, once, within the window. The challenger
// posts a fresh stake; the defendant appeals free. The appeal jury is the same
// size as the first and shares nobody with it. If it cannot be seated the
// appeal is dismissed (its stake returned) and the first verdict stands.

import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../core/crypto.js';
import { getAccount, deactivateAccount, updateBalance } from '../core/account.js';
import { getMinerByAccount, deactivateMiner } from '../mining/registration.js';
import { SqliteValidatorSet } from '../core/consensus/SqliteValidatorSet.js';
import { getNumberParam } from '../config/params.js';
import type { CourtOpAppeal } from './court-operation.js';
import {
  type CourtCaseRow,
  closeCase,
  daysToSec,
  deferredPayoutsHeldBy,
  endDeferredPayouts,
  getCourtCase,
  heldStakes,
  moveToJury,
  payFromStake,
  releaseHeldStakes,
} from './case-apply.js';
import { frozenProblem } from './freeze.js';
import { challengeFloor, creditEarned, lockStake, percentOf, recordCourtBurn, stakeFor, takeLocked, unlockStake } from './stakes.js';
import { roundVotes, seatedJurors, tallyRound } from './votes.js';

// ─── Appeal ────────────────────────────────────────────────────────────────

function losingParty(c: CourtCaseRow): string | null {
  if (c.firstVerdict === 'guilty') return c.defendantId;
  if (c.firstVerdict === 'innocent') return c.challengerId;
  return null;
}

export function appealProblem(db: DatabaseSync, op: CourtOpAppeal, now: number): string | null {
  const c = getCourtCase(db, op.caseId);
  if (!c) return 'case not found';
  if (c.status !== 'verdict_pending' || c.round !== 1) return 'this case has no verdict open to appeal';
  if (getNumberParam(db, 'court.max_appeals') < 1) return 'appeals are turned off on this network';
  if (c.appealDeadline === null || now > c.appealDeadline) return 'the appeal window has closed';
  if (losingParty(c) !== op.accountId) return 'only the side that lost can appeal';
  if (op.accountId === c.defendantId) {
    if (op.stakePercent !== 0) return 'the defendant appeals free (stakePercent must be 0)';
    return null;
  }
  const frozen = frozenProblem(db, op.accountId);
  if (frozen) return frozen;
  const acct = getAccount(db, op.accountId);
  if (!acct || !acct.isActive) return 'the challenger account is closed';
  if (stakeFor(acct.earnedBalance, op.stakePercent, challengeFloor(db)) === null) {
    return 'not enough earned points for the appeal stake (the minimum stake applies)';
  }
  return null;
}

export function applyAppeal(db: DatabaseSync, op: CourtOpAppeal, now: number, height: number): void {
  const c = getCourtCase(db, op.caseId)!;
  let stake = 0n;
  if (op.accountId === c.challengerId) {
    stake = stakeFor(getAccount(db, op.accountId)!.earnedBalance, op.stakePercent, challengeFloor(db))!;
    lockStake(db, op.accountId, stake, `court:${c.id}:appeal-stake`, now);
  }
  db.prepare('UPDATE court_cases SET appealed_by = ?, appeal_stake = ?, appeal_stake_percent = ?, round = 2 WHERE id = ?').run(
    op.accountId,
    stake.toString(),
    op.stakePercent,
    c.id,
  );
  moveToJury(db, c.id, height, now);
}

// ─── Round end ─────────────────────────────────────────────────────────────

/** Tally the current round. Round 1 opens the appeal window (or settles at once when appeals are off); round 2 settles. */
export function finishRound(db: DatabaseSync, c: CourtCaseRow, now: number, height: number): void {
  const tally = tallyRound(db, c.id, c.round);
  if (c.round === 1) {
    db.prepare("UPDATE court_cases SET first_verdict = ?, first_verdict_at = ?, status = 'verdict_pending', appeal_deadline = ? WHERE id = ?").run(
      tally.verdict,
      now,
      now + daysToSec(db, 'court.appeal_window_days'),
      c.id,
    );
    if (getNumberParam(db, 'court.max_appeals') < 1) settleCase(db, getCourtCase(db, c.id)!, tally.verdict, 'the jury reached a verdict', now, height);
    return;
  }
  settleCase(db, c, tally.verdict, 'the appeal jury reached a verdict', now, height);
}

/** An appeal jury could not be seated: the appeal is dismissed, its stake returned, and the first verdict stands. */
export function appealCannotSeat(db: DatabaseSync, c: CourtCaseRow, now: number, height: number): void {
  if (c.appealStake > 0n) {
    unlockStake(db, c.challengerId, c.appealStake, `court:${c.id}:appeal-dismissed`, now);
    db.prepare("UPDATE court_cases SET appeal_stake = '0' WHERE id = ?").run(c.id);
  }
  const fresh = getCourtCase(db, c.id)!;
  settleCase(db, fresh, fresh.firstVerdict ?? 'innocent', 'the appeal could not seat a jury of the same size; the first verdict stands', now, height);
}

// ─── Conservation ──────────────────────────────────────────────────────────

class Ledger {
  burned = 0n;
  private readonly before = new Map<string, bigint>();
  constructor(private readonly db: DatabaseSync) {}
  touch(accountId: string): void {
    if (this.before.has(accountId)) return;
    const a = getAccount(this.db, accountId);
    this.before.set(accountId, a ? a.earnedBalance + a.lockedBalance : 0n);
  }
  burn(accountId: string, amount: bigint, ref: string, now: number): void {
    if (amount <= 0n) return;
    this.burned += amount;
    recordCourtBurn(this.db, accountId, amount, ref, now);
  }
  check(caseId: string): void {
    let before = 0n;
    let after = 0n;
    for (const [id, b] of this.before) {
      before += b;
      const a = getAccount(this.db, id);
      after += a ? a.earnedBalance + a.lockedBalance : 0n;
    }
    if (before !== after + this.burned) {
      throw new Error(`court conservation check failed for case ${caseId}: before ${before}, after ${after}, burned ${this.burned}`);
    }
  }
}

// ─── Jurors ────────────────────────────────────────────────────────────────

/**
 * Every juror of every round settles against the FINAL verdict: a juror whose
 * revealed vote matches it gets the stake back plus an equal share of what the
 * others forfeit; a juror who voted the other way, or never revealed a vote,
 * forfeits the stake, and a no-show also sits out court.no_show_suspension_days.
 * Shares are rounded down; the leftover base units (and the whole pot when
 * nobody matched) are burned.
 */
function settleJurors(db: DatabaseSync, c: CourtCaseRow, final: 'guilty' | 'innocent', ledger: Ledger, now: number): void {
  const matchVote = final === 'guilty' ? 'not_human' : 'human';
  type Seat = { round: number; accountId: string; minerId: string; stake: bigint; seatedAt: number; committed: boolean; vote: string | null };
  const seats: Seat[] = [];
  for (const round of [1, 2]) {
    const votes = new Map(roundVotes(db, c.id, round).map((v) => [v.jurorAccountId, v]));
    for (const j of seatedJurors(db, c.id, round)) {
      const v = votes.get(j.jurorAccountId);
      seats.push({ round, accountId: j.jurorAccountId, minerId: j.minerId, stake: j.stake, seatedAt: j.seatedAt, committed: Boolean(v), vote: v?.vote ?? null });
    }
  }
  for (const s of seats) ledger.touch(s.accountId);
  const winners = seats.filter((s) => s.vote === matchVote);
  let pot = 0n;
  for (const s of seats) {
    if (s.vote === matchVote) continue;
    pot += takeLocked(db, s.accountId, s.stake);
  }
  const share = winners.length > 0 ? pot / BigInt(winners.length) : 0n;
  for (const w of winners) {
    unlockStake(db, w.accountId, w.stake, `court:${c.id}:juror-stake-return:${w.round}`, now);
    creditEarned(db, w.accountId, share, 'jury_reward', `court:${c.id}:juror-reward:${w.round}`, now);
  }
  const leftover = pot - share * BigInt(winners.length);
  if (leftover > 0n) ledger.burn(c.defendantId, leftover, `court:${c.id}:juror-pot-burn`, now);

  const duty = db.prepare(
    `INSERT INTO court_juror_duty (case_id, round, juror_account_id, miner_id, committed, revealed, vote, matched_final, no_show, stake, paid, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const service = db.prepare(
    'INSERT OR IGNORE INTO miner_jury_service (id, miner_id, case_id, called_at, voted, vote_matched_verdict) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const s of seats) {
    const matched = s.vote === matchVote;
    const noShow = s.vote === null;
    duty.run(c.id, s.round, s.accountId, s.minerId, s.committed ? 1 : 0, noShow ? 0 : 1, s.vote, matched ? 1 : 0, noShow ? 1 : 0, s.stake.toString(), matched ? share.toString() : '0', now);
    service.run(
      sha256(`court.jury-service.v1|${c.id}|${s.round}|${s.minerId}`).slice(0, 40),
      s.minerId,
      c.id,
      s.seatedAt,
      noShow ? 0 : 1,
      noShow ? null : matched ? 1 : 0,
    );
  }
}

// ─── Settlement ────────────────────────────────────────────────────────────

/**
 * Guilty: the defendant's account closes; its miner and validator roles end
 * (the last active validator excepted: it stays, its bonded stake locked);
 * every other point it holds (earned and locked, stakes included) is taken: the
 * challenger gets court.bounty_percent of it plus its own stakes back, the rest
 * is burned, and so are the stakes of everyone who vouched for it (held ones
 * included). Innocent: the freeze lifts, the defendant is protected from new
 * challenges for court.protection_window_days, and the challenger's stakes are
 * forfeited: court.forfeited_challenger_def_share to the defendant, the rest
 * burned; held voucher stakes go back to the vouchers.
 */
export function settleCase(db: DatabaseSync, c: CourtCaseRow, final: 'guilty' | 'innocent', reason: string, now: number, height: number): void {
  const ledger = new Ledger(db);
  ledger.touch(c.defendantId);
  ledger.touch(c.challengerId);
  const held = heldStakes(db, c.id);
  for (const h of held) ledger.touch(h.accountId);
  const vouchesOn = db
    .prepare('SELECT id, voucher_id, stake_amount FROM vouches WHERE vouched_id = ? AND is_active = 1 ORDER BY id')
    .all(c.defendantId) as Array<{ id: string; voucher_id: string; stake_amount: string }>;
  for (const v of vouchesOn) ledger.touch(v.voucher_id);
  const deferred = deferredPayoutsHeldBy(db, c.defendantId);
  for (const p of deferred) ledger.touch(p.recipientId);
  const challengerStakes = c.challengerStake + c.appealStake;

  if (final === 'guilty') {
    // Payouts held from the defendant's own stakes are in its locked balance,
    // taken below with everything else.
    endDeferredPayouts(db, c.defendantId, false, now);
    const d = getAccount(db, c.defendantId)!;
    // The last active validator cannot be removed (nobody would be left to
    // sign blocks), so it stays in the set, and its bonded stake stays locked
    // with it: the validator row and the balance keep agreeing, and once
    // another validator joins it can leave through the normal deregistration
    // and unbonding. Everything else it holds is taken.
    const vs = new SqliteValidatorSet(db);
    const validator = vs.findByAccountId(c.defendantId);
    const removable = Boolean(validator?.isActive) && vs.activeCount() > 1;
    const bonded = validator?.isActive && !removable ? (validator.stake < d.lockedBalance ? validator.stake : d.lockedBalance) : 0n;
    const total = d.earnedBalance + d.lockedBalance - bonded;
    updateBalance(db, c.defendantId, 'earned_balance', 0n);
    updateBalance(db, c.defendantId, 'locked_balance', bonded);
    const bounty = percentOf(total, getNumberParam(db, 'court.bounty_percent'));
    creditEarned(db, c.challengerId, bounty, 'bounty', `court:${c.id}:bounty`, now);
    ledger.burn(c.defendantId, total - bounty, `court:${c.id}:defendant-burn`, now);
    unlockStake(db, c.challengerId, challengerStakes, `court:${c.id}:challenger-stake-return`, now);
    for (const v of vouchesOn) {
      ledger.burn(v.voucher_id, takeLocked(db, v.voucher_id, BigInt(v.stake_amount)), `court:${c.id}:voucher-burn:${v.id}`, now);
      db.prepare('UPDATE vouches SET is_active = 0, withdrawn_at = ? WHERE id = ?').run(now, v.id);
    }
    for (const h of held) ledger.burn(h.accountId, takeLocked(db, h.accountId, h.amount), `court:${c.id}:held-burn:${h.vouchId}`, now);
    db.prepare('DELETE FROM court_held_stakes WHERE case_id = ?').run(c.id);
    // Vouches the defendant gave end with it (their stakes were in its locked balance, taken above).
    db.prepare('UPDATE vouches SET is_active = 0, withdrawn_at = ? WHERE voucher_id = ? AND is_active = 1').run(now, c.defendantId);
    deactivateAccount(db, c.defendantId);
    const miner = getMinerByAccount(db, c.defendantId);
    if (miner?.isActive) deactivateMiner(db, miner.id, 'court: found not human', now);
    if (removable) {
      vs.markInactive(c.defendantId, now);
      db.prepare('DELETE FROM validator_liveness WHERE account_id = ?').run(c.defendantId);
    }
  } else {
    const locked = getAccount(db, c.challengerId)?.lockedBalance ?? 0n;
    const forfeited = challengerStakes < locked ? challengerStakes : locked;
    const share = getNumberParam(db, 'court.forfeited_challenger_def_share');
    // Paid now, or held while the challenger is frozen (case-apply.ts payFromStake).
    const toDefendant = payFromStake(db, c.id, 'compensation', c.challengerId, c.defendantId, percentOf(forfeited, share * 100), now);
    ledger.burn(c.challengerId, takeLocked(db, c.challengerId, forfeited - toDefendant), `court:${c.id}:challenger-burn`, now);
    releaseHeldStakes(db, c.id, now);
    // The defendant's freeze ends: payouts held from its own stakes go out.
    endDeferredPayouts(db, c.defendantId, true, now);
  }

  settleJurors(db, c, final, ledger, now);
  db.prepare('UPDATE court_cases SET final_verdict = ? WHERE id = ?').run(final, c.id);
  closeCase(db, c.id, 'settled', final, reason, now, height);
  ledger.check(c.id);
}

/**
 * Dismiss a case whose first jury could not be seated. Not free for the
 * challenger: like a withdrawal, the minimum stake goes to the defendant for
 * the freeze, the rest comes back, and the same challenger may not refile
 * against the same defendant for court.refile_cooldown_days (case-apply.ts).
 * Otherwise anyone could freeze an account again and again on a network too
 * small to seat a jury. Jurors' and vouchers' stakes come back.
 */
export function dismissCase(db: DatabaseSync, c: CourtCaseRow, reason: string, now: number, height: number): void {
  const ledger = new Ledger(db);
  ledger.touch(c.challengerId);
  ledger.touch(c.defendantId);
  const stakes = c.challengerStake + c.appealStake;
  const floor = challengeFloor(db);
  const fee = payFromStake(db, c.id, 'dismissal-fee', c.challengerId, c.defendantId, floor < stakes ? floor : stakes, now);
  unlockStake(db, c.challengerId, stakes - fee, `court:${c.id}:dismissed`, now);
  for (const round of [1, 2]) {
    for (const j of seatedJurors(db, c.id, round)) {
      ledger.touch(j.jurorAccountId);
      unlockStake(db, j.jurorAccountId, j.stake, `court:${c.id}:dismissed-juror:${round}`, now);
    }
  }
  for (const h of heldStakes(db, c.id)) ledger.touch(h.accountId);
  releaseHeldStakes(db, c.id, now);
  for (const p of deferredPayoutsHeldBy(db, c.defendantId)) ledger.touch(p.recipientId);
  endDeferredPayouts(db, c.defendantId, true, now);
  closeCase(db, c.id, 'dismissed', 'dismissed', reason, now, height);
  ledger.check(c.id);
}
