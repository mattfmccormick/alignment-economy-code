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
import { MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL } from '../core/consensus/validator-liveness.js';
import type { CommitCertificate } from '../core/consensus/commit-certificate.js';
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
import { frozenProblem, openCaseAgainst, OPEN_CASE_STATUSES } from './freeze.js';
import { addJurorDebt, takeFromEscrow } from './jury.js';
import {
  challengeFloor,
  creditEarned,
  lockStake,
  percentOf,
  recordCourtBurn,
  sendCourtFeeToFeePool,
  stakeFor,
  takeEarned,
  takeLocked,
  unlockStake,
  courtTakeable,
} from './stakes.js';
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
  toFeePool = 0n;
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
  /** A court fee taken out of `accountId`'s balance into the fee pool. */
  fee(accountId: string, amount: bigint, ref: string, now: number): void {
    if (amount <= 0n) return;
    this.toFeePool += amount;
    sendCourtFeeToFeePool(this.db, accountId, amount, ref, now);
  }
  check(caseId: string): void {
    let before = 0n;
    let after = 0n;
    for (const [id, b] of this.before) {
      before += b;
      const a = getAccount(this.db, id);
      after += a ? a.earnedBalance + a.lockedBalance : 0n;
    }
    if (before !== after + this.burned + this.toFeePool) {
      throw new Error(
        `court conservation check failed for case ${caseId}: before ${before}, after ${after}, burned ${this.burned}, to fee pool ${this.toFeePool}`,
      );
    }
  }
}

// ─── Jurors ────────────────────────────────────────────────────────────────

/**
 * Every juror of every round settles against the FINAL verdict. A seat's stake
 * sits in its juror's one escrow (jury.ts), which stays locked while the juror
 * has other pools or seats and goes back when nothing needs it (closeCase). A
 * juror whose revealed vote matches the verdict keeps its stake and gets an
 * equal share of what the others forfeit (a short seat gets no share). A juror
 * who voted the other way, or never revealed a vote, forfeits the seat's
 * stake: out of what is left of its escrow, then out of its earned (a short
 * seat may find the escrow already taken), and whatever is still missing
 * becomes its juror debt, paid into the fee pool out of what it receives later
 * (jury.ts); a no-show also sits out court.no_show_suspension_days. What a
 * juror frozen by a case against it forfeits goes to the fee pool instead of
 * the winners: otherwise a frozen juror could pass its points to friends on
 * the jury by voting against them, out of reach of the verdict that may take
 * everything it holds. Shares are rounded down; the leftover base units (and
 * the whole pot when nobody matched) are burned.
 */
function settleJurors(db: DatabaseSync, c: CourtCaseRow, final: 'guilty' | 'innocent', ledger: Ledger, now: number): void {
  const matchVote = final === 'guilty' ? 'not_human' : 'human';
  type Seat = {
    round: number;
    accountId: string;
    minerId: string;
    stake: bigint;
    seatedAt: number;
    committed: boolean;
    vote: string | null;
    short: boolean;
  };
  const seats: Seat[] = [];
  for (const round of [1, 2]) {
    const votes = new Map(roundVotes(db, c.id, round).map((v) => [v.jurorAccountId, v]));
    for (const j of seatedJurors(db, c.id, round)) {
      const v = votes.get(j.jurorAccountId);
      seats.push({
        round,
        accountId: j.jurorAccountId,
        minerId: j.minerId,
        stake: j.stake,
        seatedAt: j.seatedAt,
        committed: Boolean(v),
        vote: v?.vote ?? null,
        short: j.stakeShort,
      });
    }
  }
  for (const s of seats) ledger.touch(s.accountId);
  const winners = seats.filter((s) => s.vote === matchVote);
  let pot = 0n;
  for (const s of seats) {
    if (s.vote === matchVote) continue;
    const fromEscrow = takeFromEscrow(db, s.accountId, s.stake);
    const forfeit = fromEscrow + takeEarned(db, s.accountId, s.stake - fromEscrow);
    addJurorDebt(db, s.accountId, s.stake - forfeit);
    if (openCaseAgainst(db, s.accountId) !== null) ledger.fee(s.accountId, forfeit, `court:${c.id}:frozen-juror-forfeit:${s.round}`, now);
    else pot += forfeit;
  }
  const sharers = winners.filter((w) => !w.short);
  const share = sharers.length > 0 ? pot / BigInt(sharers.length) : 0n;
  for (const w of sharers) creditEarned(db, w.accountId, share, 'jury_reward', `court:${c.id}:juror-reward:${w.round}`, now);
  const leftover = pot - share * BigInt(sharers.length);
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
    duty.run(c.id, s.round, s.accountId, s.minerId, s.committed ? 1 : 0, noShow ? 0 : 1, s.vote, matched ? 1 : 0, noShow ? 1 : 0, s.stake.toString(), matched && !s.short ? share.toString() : '0', now);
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
 * A guilty verdict took everything the defendant held, including the stakes
 * it had posted in its other open cases. Settle those records by the guilty
 * rules: its challenger and appeal stakes, its seats' juror stakes (the seats
 * stay, with nothing at risk and no share; a closed account cannot vote), its
 * juror escrow, and voucher stakes of its own held by other cases all go to
 * zero. Those cases then go on as if it had posted nothing.
 */
function clearConvictedStakeRecords(db: DatabaseSync, accountId: string, caseId: string): void {
  const open = OPEN_CASE_STATUSES.map((s) => `'${s}'`).join(', ');
  db.prepare(
    `UPDATE court_cases SET challenger_stake = '0', appeal_stake = '0' WHERE challenger_id = ? AND id <> ? AND status IN (${open})`,
  ).run(accountId, caseId);
  db.prepare(
    `UPDATE court_jurors SET stake = '0', stake_short = 1
      WHERE juror_account_id = ? AND case_id <> ? AND case_id IN (SELECT id FROM court_cases WHERE status IN (${open}))`,
  ).run(accountId, caseId);
  db.prepare('DELETE FROM court_juror_escrow WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM court_held_stakes WHERE account_id = ?').run(accountId);
}

/**
 * Guilty: payouts the defendant owes from its own earlier cases (held while it
 * was frozen) go to their recipients first, since another verdict awarded them;
 * then the defendant's account closes; its miner role ends, and a validator
 * seat ends through removeConvictedValidators (which takes the bonded stake),
 * at once unless that would shrink the set below the liveness floor;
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
    // Payouts held from the defendant's own stakes were awarded by other
    // verdicts: pay them first, then take what is left.
    endDeferredPayouts(db, c.defendantId, true, now);
    const d = getAccount(db, c.defendantId)!;
    // An active validator's seat is not ended here. Its bonded stake stays
    // locked with it (the validator row and the balance keep agreeing), and it
    // is written to court_validator_removals: removeConvictedValidators, run
    // later in the same block, removes it and takes the bonded stake as soon
    // as that leaves the set no smaller than the liveness rule's floor (and,
    // when the block seals a certificate, still able to reach a quorum),
    // often in this very block. Until then it keeps signing and may not
    // deregister (registration.ts). Everything else it holds is taken now.
    const validator = new SqliteValidatorSet(db).findByAccountId(c.defendantId);
    const bonded = validator?.isActive ? (validator.stake < d.lockedBalance ? validator.stake : d.lockedBalance) : 0n;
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
    // So did every court stake it had posted elsewhere: zero their records, or
    // its other cases would later pay out of (or unlock) points that are gone,
    // reaching into a still-seated validator's bond.
    clearConvictedStakeRecords(db, c.defendantId, c.id);
    deactivateAccount(db, c.defendantId);
    const miner = getMinerByAccount(db, c.defendantId);
    if (miner?.isActive) deactivateMiner(db, miner.id, 'court: found not human', now);
    if (validator?.isActive) {
      db.prepare('INSERT OR REPLACE INTO court_validator_removals (account_id, case_id, found_at) VALUES (?, ?, ?)').run(c.defendantId, c.id, now);
    }
  } else {
    const locked = courtTakeable(db, c.challengerId);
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
 * challenger: like a withdrawal, the minimum stake goes into the fee pool, the
 * rest comes back, and the same challenger may not refile against the same
 * defendant for court.refile_cooldown_days (case-apply.ts). Otherwise anyone
 * could freeze an account again and again on a network too small to seat a
 * jury. The fee goes to the fee pool, not the defendant: a dismissal is nobody's
 * win, and a defendant paid for it would gain from shrinking the pool.
 * Jurors' and vouchers' stakes come back.
 */
export function dismissCase(db: DatabaseSync, c: CourtCaseRow, reason: string, now: number, height: number): void {
  const ledger = new Ledger(db);
  ledger.touch(c.challengerId);
  ledger.touch(c.defendantId);
  const stakes = c.challengerStake + c.appealStake;
  const floor = challengeFloor(db);
  const fee = takeLocked(db, c.challengerId, floor < stakes ? floor : stakes);
  ledger.fee(c.challengerId, fee, `court:${c.id}:dismissal-fee`, now);
  unlockStake(db, c.challengerId, stakes - fee, `court:${c.id}:dismissed`, now);
  // Jurors keep their stakes: their escrow goes back in closeCase once
  // nothing else needs it.
  for (const round of [1, 2]) for (const j of seatedJurors(db, c.id, round)) ledger.touch(j.jurorAccountId);
  for (const h of heldStakes(db, c.id)) ledger.touch(h.accountId);
  releaseHeldStakes(db, c.id, now);
  for (const p of deferredPayoutsHeldBy(db, c.defendantId)) ledger.touch(p.recipientId);
  endDeferredPayouts(db, c.defendantId, true, now);
  closeCase(db, c.id, 'dismissed', 'dismissed', reason, now, height);
  ledger.check(c.id);
}

// ─── A validator found not human ───────────────────────────────────────────

/**
 * May a validator found not human leave the active set in this block?
 * Removal must never cost the chain its ability to make blocks, so two rules,
 * both read from chain data only:
 *  - the set keeps at least MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL validators,
 *    the floor the liveness rule (validator-liveness.ts) keeps for offline
 *    removal, so a court case cannot shrink the set further than going
 *    offline can; and
 *  - when the block seals its parent's certificate, the validators who signed
 *    it, the convicted one left out, still make a quorum of the smaller set.
 *    Unlike an offline validator, a convicted one may be signing every block:
 *    with another validator offline, taking it out could leave too few
 *    signers, and the chain would stop.
 */
function convictedRemovalIsSafe(vs: SqliteValidatorSet, accountId: string, parentCertificate: CommitCertificate | null | undefined): boolean {
  const remaining = vs.activeCount() - 1;
  if (remaining < MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL) return false;
  if (!parentCertificate) return true;
  const active = new Set(vs.listActive().map((v) => v.accountId));
  const signers = new Set<string>();
  for (const vote of parentCertificate.precommits ?? []) {
    const id = vote?.validatorAccountId;
    if (vote?.blockHash === parentCertificate.blockHash && typeof id === 'string' && id !== accountId && active.has(id)) signers.add(id);
  }
  return signers.size >= Math.floor((2 * remaining) / 3) + 1;
}

/**
 * Finish the verdict on every validator the court found not human
 * (court_validator_removals), as soon as convictedRemovalIsSafe allows it, or
 * once it has left the active set some other way (offline or slashed). Its
 * account is already closed, so everything still in it (the bonded stake,
 * locked or unbonding, and anything paid in since) is taken by the guilty
 * rules: court.bounty_percent to the case's challenger, the rest burned. Runs
 * every block after the court sweep (so usually in the verdict's own block),
 * on every node alike. Returns how many were finished.
 */
export function removeConvictedValidators(db: DatabaseSync, now: number, parentCertificate?: CommitCertificate | null): number {
  const rows = db.prepare('SELECT account_id, case_id FROM court_validator_removals ORDER BY account_id').all() as Array<{
    account_id: string;
    case_id: string;
  }>;
  if (rows.length === 0) return 0;
  const vs = new SqliteValidatorSet(db);
  let removed = 0;
  for (const row of rows) {
    const v = vs.findByAccountId(row.account_id);
    if (v?.isActive && !convictedRemovalIsSafe(vs, row.account_id, parentCertificate)) continue; // keeps its seat for now
    const ledger = new Ledger(db);
    ledger.touch(row.account_id);
    const c = getCourtCase(db, row.case_id);
    if (c) ledger.touch(c.challengerId);
    const acct = getAccount(db, row.account_id);
    const taken = (acct?.earnedBalance ?? 0n) + (acct?.lockedBalance ?? 0n);
    if (acct) {
      updateBalance(db, row.account_id, 'earned_balance', 0n);
      updateBalance(db, row.account_id, 'locked_balance', 0n);
    }
    // Unbonding records are claims on the locked balance just taken.
    db.prepare('DELETE FROM validator_unbonding WHERE account_id = ?').run(row.account_id);
    const bounty = c ? percentOf(taken, getNumberParam(db, 'court.bounty_percent')) : 0n;
    if (c) creditEarned(db, c.challengerId, bounty, 'bounty', `court:${row.case_id}:validator-stake-bounty`, now);
    ledger.burn(row.account_id, taken - bounty, `court:${row.case_id}:validator-stake-burn`, now);
    if (v?.isActive) {
      vs.markInactive(row.account_id, now);
      db.prepare('DELETE FROM validator_liveness WHERE account_id = ?').run(row.account_id);
    }
    db.prepare('DELETE FROM court_validator_removals WHERE account_id = ?').run(row.account_id);
    ledger.check(row.case_id);
    removed++;
  }
  return removed;
}
