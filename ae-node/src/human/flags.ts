// Flags and re-checks (rules 2026-12-23.1, package 6 of
// docs/proof-of-human-plan.md). They take the court's place for new cases.
//
// Anyone may flag an account by locking flag.deposit_points of its earned
// points and committing to a hash of what it saw. A flag pauses the account's
// daily points (daily, supportive and ambient; earned points are never frozen,
// spent points stay spent). A same-person flag names two accounts, both at or
// above the pass mark (one person with only one account the network counts is
// not two shares of anything), and pauses the newer to start with.
//
// The account answers by asking for a re-check: a review by drawn miners, or
// for a same-person flag a pair check (human/pair-check.ts: drawn miners each
// meet both accounts and say whether they are one person or two). At or above
// flag.pass_mark (or two people): the flag passes, the deposit goes to the
// account, the pause lifts and a protection window starts. Below it (or one
// person), or no answer by flag.respond_days: the flag fails, the deposit goes
// back to the flagger with a finder share (none if the account never answered
// and spent no daily points in the 30 days before the flag, none unless it held
// a passing score when flagged: flagging an account nobody counts as a person
// finds nothing, and on a same-person flag none unless a majority of the drawn
// miners said "one person"), and the account stays paused until a later
// re-check passes, which it may ask for flag.retry_wait_days after each
// failure. A pair check that ends without an answer can move the pause to the
// account that stayed away (human/pair-check.ts); only the account the flag
// pauses can ask for one.
//
// A new re-check of the same flag waits REVIEW_RETRY_WAIT_SEC, twice that
// after the second, and so on up to MAX_RETRY_WAIT_SEC; a re-check soon after
// a review waits too: nobody re-rolls their reviewers until friendly ones come
// up, or uses a friend's flag to skip the wait after a bad review. The waits
// count the flag's own checks (on a pair, those the paused account asked for
// itself): a flag cannot be taken back once a check of it is asked for, so
// nobody sees who was drawn and starts over, and a stranger's flags cannot
// lengthen an account's waits.
//
// The flagger may take an open flag back until a check of it is asked for: the
// deposit goes to the paused account (half of it on a same-person flag; the
// rest burns) and the pause lifts. A failed flag cannot be taken back. A flagger whose savings a court case froze
// cannot flag (the deposit would let it move them).

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { PRECISION } from '../core/constants.js';
import { frozenProblem } from '../court/freeze.js';
import { humanRulesActive, DAY_SEC } from './rules.js';
import { burnLocked, lockEarned, payLocked, unlockEarned } from './ledger.js';
import { humanOpId, type FlagOpen, type FlagWithdraw, type RecheckRequest } from './legacy-operations.js';
import { contained } from './contain.js';
import { closeDraw, getDraw, openDraw } from './seats.js';

export type FlagStatus = 'open' | 'passed' | 'failed' | 'cleared' | 'withdrawn';

export interface FlagRow {
  id: string;
  kind: 'single' | 'pair';
  flaggerId: string;
  targetId: string;
  otherId: string | null;
  /** Whether the flag pauses its target, and (a pair flag) the other account, while open or failed. */
  targetPaused: boolean;
  otherPaused: boolean;
  /** What of the deposit went to the target. */
  paidToTarget: bigint;
  paidToOther: bigint;
  evidenceHash: string;
  deposit: bigint;
  quiet: boolean;
  /** The flagged account's percent-human score when flagged. */
  targetScore: number;
  status: FlagStatus;
  openedAt: number;
  openedHeight: number;
  respondBy: number;
  settledAt: number | null;
  settledHeight: number | null;
  clearedAt: number | null;
  outcome: string | null;
}

/** Days before a flag whose daily-point spending makes an account not "quiet" (change 5). */
export const QUIET_DAYS = 30;
/** After a completed review, a new one waits this long (so nobody re-rolls reviewers until lenient ones come up). */
export const REVIEW_RETRY_WAIT_SEC = 7 * DAY_SEC;
/** The longest wait between two checks of one flag: the wait doubles with each check up to this. */
export const MAX_RETRY_WAIT_SEC = 112 * DAY_SEC;
/** (Switched off with the rest of this file.) The id of the open or failed flag that pauses `accountId`, or null. */
function pausingFlagId(db: DatabaseSync, accountId: string): string | null {
  const r = db
    .prepare(
      `SELECT id, opened_height FROM flags WHERE target_id = ? AND status IN ('open', 'failed') AND target_paused = 1
       UNION ALL
       SELECT id, opened_height FROM flags WHERE other_id = ? AND status IN ('open', 'failed') AND other_paused = 1
       ORDER BY opened_height, id LIMIT 1`,
    )
    .get(accountId, accountId) as { id: string } | undefined;
  return r?.id ?? null;
}

/**
 * On a same-person flag the waits stop growing at 28 days. Whoever asks picks
 * when the other must come, and an honest account caught out has its own
 * count one check ahead of the other's (it had to ask first), so a longer cap
 * would let a griefer keep it paused most of the time. The price: one person
 * with two accounts who moves the pause back and forth gets about two draws
 * every 28 days.
 */
export const PAIR_MAX_RETRY_WAIT_SEC = 28 * DAY_SEC;

function toFlag(r: Record<string, unknown>): FlagRow {
  return {
    id: r.id as string,
    kind: r.kind as FlagRow['kind'],
    flaggerId: r.flagger_id as string,
    targetId: r.target_id as string,
    otherId: (r.other_id as string | null) ?? null,
    targetPaused: Number(r.target_paused) === 1,
    otherPaused: Number(r.other_paused) === 1,
    paidToTarget: BigInt(r.paid_to_target as string),
    paidToOther: BigInt(r.paid_to_other as string),
    evidenceHash: r.evidence_hash as string,
    deposit: BigInt(r.deposit as string),
    quiet: Number(r.quiet) === 1,
    targetScore: Number(r.target_score),
    status: r.status as FlagStatus,
    openedAt: Number(r.opened_at),
    openedHeight: Number(r.opened_height),
    respondBy: Number(r.respond_by),
    settledAt: r.settled_at === null ? null : Number(r.settled_at),
    settledHeight: r.settled_height === null ? null : Number(r.settled_height),
    clearedAt: r.cleared_at === null ? null : Number(r.cleared_at),
    outcome: (r.outcome as string | null) ?? null,
  };
}

export function getFlag(db: DatabaseSync, id: string): FlagRow | null {
  const r = db.prepare('SELECT * FROM flags WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? toFlag(r) : null;
}

export function listFlags(db: DatabaseSync, filter: { accountId?: string; status?: FlagStatus } = {}, limit = 200): FlagRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.accountId) {
    where.push('(target_id = ? OR other_id = ? OR flagger_id = ?)');
    args.push(filter.accountId, filter.accountId, filter.accountId);
  }
  if (filter.status) {
    where.push('status = ?');
    args.push(filter.status);
  }
  const sql = `SELECT * FROM flags ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY opened_height DESC, id LIMIT ?`;
  return (db.prepare(sql).all(...args, limit) as Array<Record<string, unknown>>).map(toFlag);
}

/** The open or failed flag that pauses `accountId`, or null. */
export function pausingFlag(db: DatabaseSync, accountId: string): FlagRow | null {
  const id = pausingFlagId(db, accountId);
  return id === null ? null : getFlag(db, id);
}

export { pausedProblem } from './pause.js';

/** The flag deposit in base units. */
export function flagDeposit(db: DatabaseSync): bigint {
  return BigInt(Math.round(getNumberParam(db, 'flag.deposit_points'))) * PRECISION;
}

const days = (db: DatabaseSync, key: string): number => Math.round(getNumberParam(db, key)) * DAY_SEC;

/** The newer of two accounts: created later, or on a tie the higher number. */
export function newerOf(db: DatabaseSync, a: string, b: string): { newer: string; older: string } {
  const x = getAccount(db, a)!;
  const y = getAccount(db, b)!;
  const aNewer = x.createdAt > y.createdAt || (x.createdAt === y.createdAt && a > b);
  return aNewer ? { newer: a, older: b } : { newer: b, older: a };
}

/** Is the pair `a`, `b` cleared as two people at `atSec`? (change 4: for flag.pair_clear_days.) */
export function pairCleared(db: DatabaseSync, a: string, b: string, atSec: number): boolean {
  const [x, y] = a < b ? [a, b] : [b, a];
  const r = db.prepare('SELECT cleared_at FROM pair_clearances WHERE a_id = ? AND b_id = ?').get(x, y) as { cleared_at: number } | undefined;
  return r !== undefined && atSec < Number(r.cleared_at) + days(db, 'flag.pair_clear_days');
}

/**
 * Did `accountId` spend daily points since `since`, by a payment or a standing
 * order? Only what is in a block counts: the transactions table also holds
 * this computer's own payments still waiting for one (state-root.ts leaves it
 * out for that reason), and those differ from computer to computer.
 */
export function spentDailySince(db: DatabaseSync, accountId: string, since: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM transactions WHERE "from" = ? AND point_type = 'active' AND timestamp >= ? AND block_number IS NOT NULL AND applied = 1
         UNION ALL
         SELECT 1 FROM standing_payments WHERE from_id = ? AND point_type = 'active' AND timestamp >= ?
         LIMIT 1`,
      )
      .get(accountId, since, accountId, since) !== undefined
  );
}

/**
 * A flag an account answers to now: one that pauses it, or an open one that
 * names it (the free side of a same-person flag still has to come to its
 * checks; a second flag would put it in two at once). Not a failed flag that
 * names it without pausing it: that one is over for this account.
 */
function liveFlagOn(db: DatabaseSync, accountId: string): string | null {
  const paused = pausingFlagId(db, accountId);
  if (paused) return paused;
  const r = db
    .prepare(
      `SELECT id FROM flags WHERE target_id = ? AND status = 'open'
       UNION ALL SELECT id FROM flags WHERE other_id = ? AND status = 'open' LIMIT 1`,
    )
    .get(accountId, accountId) as { id: string } | undefined;
  return r?.id ?? null;
}

export function flagOpenProblem(db: DatabaseSync, op: FlagOpen, atSec: number): string | null {
  if (!humanRulesActive(db)) return 'flags start with the proof-of-human rules, which this chain has not switched to yet';
  const flagger = getAccount(db, op.accountId);
  if (!flagger?.isActive) return 'the flagging account is not an open account';
  const frozen = frozenProblem(db, op.accountId);
  if (frozen) return frozen;
  if (op.targetId === op.accountId || op.otherId === op.accountId) return 'an account cannot flag itself';
  const accounts = [op.targetId, ...(op.otherId ? [op.otherId] : [])];
  const mark = getNumberParam(db, 'flag.pass_mark');
  for (const id of accounts) {
    const a = getAccount(db, id);
    if (!a?.isActive) return `account ${id} is not an open account`;
    if (a.type !== 'individual') return 'only a person\'s account can be flagged';
    // An account below the pass mark adds little (its daily points mostly
    // burn when spent), and one the flagger made for the purpose would cost
    // nothing to pause: a same-person flag names two the network counts.
    if (op.otherId && a.percentHuman < mark) return `account ${id} is below the pass mark; a same-person flag names two accounts that hold a passing score`;
  }
  for (const id of accounts) if (liveFlagOn(db, id)) return `account ${id} is already flagged`;
  if (op.otherId && pairCleared(db, op.targetId, op.otherId, atSec)) {
    return 'these two accounts were found to be two people recently; they cannot be flagged as one again yet';
  }
  // The court's protection after an innocent verdict, and its refile wait.
  // - A flagger whose flag named an account (either account of a pair) and
  //   passed, cleared or ended early waits before naming it again in any flag,
  //   so one flagger cannot call the same person to check after check.
  // - A passed re-check protects its account from everyone's new single flags
  //   for a while. Not from same-person flags: a person check says nothing
  //   about a second account, so a staged flag must not shield one. A cleared
  //   pair protects only that pair (pair_clearances, above).
  const last = accounts.flatMap(
    (id) =>
      db
        .prepare(
          `SELECT kind, flagger_id, status, COALESCE(cleared_at, settled_at) AS ended FROM flags
            WHERE (target_id = ? OR other_id = ?) AND status IN ('passed', 'cleared', 'withdrawn') ORDER BY ended DESC, id LIMIT 20`,
        )
        .all(id, id) as Array<{ kind: string; flagger_id: string; status: string; ended: number }>,
  );
  for (const f of last) {
    const ended = Number(f.ended);
    const mine = f.flagger_id === op.accountId;
    if (f.status === 'withdrawn') {
      if (mine && atSec < ended + days(db, 'court.refile_cooldown_days')) return 'your flag on this account ended recently; you can flag it again later';
      continue;
    }
    if (mine && atSec < ended + days(db, 'court.protection_window_days')) return 'a check cleared this account of your earlier flag; you can flag it again later';
    if (!op.otherId && f.kind === 'single' && atSec < ended + days(db, 'court.protection_window_others_days')) {
      return 'this account passed a re-check recently and is protected from new flags for now';
    }
  }
  if (flagger.earnedBalance < flagDeposit(db)) return 'not enough earned points for the flag deposit';
  return null;
}

export function applyFlagOpen(db: DatabaseSync, op: FlagOpen, ts: number, height: number): boolean {
  if (flagOpenProblem(db, op, ts) !== null) return false;
  const id = humanOpId(op, chainDomain(db), 'human.flag.v1');
  if (getFlag(db, id)) return false;
  const pair = op.otherId !== null ? newerOf(db, op.targetId, op.otherId) : null;
  const target = pair ? pair.newer : op.targetId;
  const deposit = flagDeposit(db);
  lockEarned(db, op.accountId, deposit, `flag:${id}:deposit`, ts);
  db.prepare(
    `INSERT INTO flags (id, kind, flagger_id, target_id, other_id, target_paused, other_paused, paid_to_target, paid_to_other, evidence_hash, deposit,
                        quiet, target_score, status, opened_at, opened_height, respond_by, settled_at, settled_height, cleared_at, outcome)
     VALUES (?, ?, ?, ?, ?, 1, 0, '0', '0', ?, ?, ?, ?, 'open', ?, ?, ?, NULL, NULL, NULL, NULL)`,
  ).run(
    id,
    pair ? 'pair' : 'single',
    op.accountId,
    target,
    pair ? pair.older : null,
    op.evidenceHash,
    deposit.toString(),
    spentDailySince(db, target, ts - QUIET_DAYS * DAY_SEC) ? 0 : 1,
    Math.round(getAccount(db, target)!.percentHuman),
    ts,
    height,
    ts + days(db, 'flag.respond_days'),
  );
  return true;
}

export function flagWithdrawProblem(db: DatabaseSync, op: FlagWithdraw): string | null {
  if (!humanRulesActive(db)) return 'flags start with the proof-of-human rules';
  const f = getFlag(db, op.flagId);
  if (!f) return `flag not found: ${op.flagId}`;
  if (f.flaggerId !== op.accountId) return 'only the flagger can take a flag back';
  // A failed flag stands: a check upheld it, and taking it back would let a
  // friend who flagged one person's two accounts collect the finder share and
  // then free them. The account clears it by passing a later check.
  if (f.status === 'failed') return 'a check upheld this flag, so it cannot be taken back; the account clears it by passing a later check';
  if (f.status !== 'open') return 'this flag is already settled';
  // Taking it back after seeing who was drawn, then flagging again, would re-roll the miners.
  const asked = db.prepare("SELECT 1 FROM review_draws WHERE flag_id = ? AND (status = 'drawing' OR size > 0) LIMIT 1").get(f.id);
  if (asked) return 'a check of this flag has been asked for, so it can no longer be taken back; it ends by the check or at its deadline';
  return null;
}

/** End every check this flag has running. */
function closeFlagChecks(db: DatabaseSync, flagId: string, ts: number): string[] {
  const closedPanels: string[] = [];
  for (const r of db.prepare("SELECT subject, kind FROM review_draws WHERE flag_id = ? AND status <> 'closed' ORDER BY subject").all(flagId) as Array<{
    subject: string;
    kind: string;
  }>) {
    closeDraw(db, r.subject, ts);
    if (r.kind === 'recheck') {
      const res = db
        .prepare("UPDATE verification_panels SET status = 'expired', completed_at = ? WHERE id = ? AND status IN ('pending', 'in_progress')")
        .run(ts, r.subject);
      if (Number(res.changes) > 0) closedPanels.push(r.subject);
    }
  }
  return closedPanels;
}

export function applyFlagWithdraw(db: DatabaseSync, op: FlagWithdraw, ts: number, height: number): string[] | null {
  if (flagWithdrawProblem(db, op) !== null) return null;
  return withdrawFlag(db, getFlag(db, op.flagId)!, 'taken back by the flagger', ts, height);
}

/**
 * End a flag without a verdict. An open flag's deposit goes to the account it
 * paused ('pay', burned instead if that account is closed), burns ('burn': the
 * flagger was closed as a second account or a test), or goes back to the
 * flagger ('return': the question can no longer be asked). A failed flag's
 * finding stops paying.
 */
export function withdrawFlag(
  db: DatabaseSync,
  f: FlagRow,
  outcome: string,
  ts: number,
  height: number,
  deposit: 'pay' | 'burn' | 'return' = 'pay',
  /** A failed flag ended because its other account closed: the finding a check earned still pays. */
  keepFinding = false,
): string[] {
  if (f.status === 'open') {
    if (deposit === 'return') unlockEarned(db, f.flaggerId, f.deposit, `flag:${f.id}:returned`, ts);
    else if (deposit === 'burn') burnLocked(db, f.flaggerId, f.deposit, `flag:${f.id}:burned`, ts);
    else payDeposit(db, f, `flag:${f.id}:withdrawn`, ts);
  } else if (!keepFinding) db.prepare('UPDATE findings SET cap = paid WHERE id = ?').run(f.id);
  db.prepare("UPDATE flags SET status = 'withdrawn', settled_at = ?, settled_height = ?, outcome = ? WHERE id = ?").run(ts, height, outcome, f.id);
  return closeFlagChecks(db, f.id, ts);
}

/** The account a flag pauses now (on a pair the newer unless a pair check moved the pause). */
function pausedAccount(f: FlagRow): string {
  return f.kind === 'pair' && f.otherId !== null && f.otherPaused && !f.targetPaused ? f.otherId : f.targetId;
}

/**
 * The deposit goes to the paused account, for its trouble (burned if it has
 * closed). On a same-person flag only half does and half burns: whichever of
 * the two accounts is a friend's, the flagger loses at least half each time.
 * The two-key take-back counts what each account got like a payment.
 */
function payDeposit(db: DatabaseSync, f: FlagRow, ref: string, ts: number): void {
  const pausedId = pausedAccount(f);
  const share = f.kind === 'pair' ? f.deposit - f.deposit / 2n : f.deposit;
  const paid = getAccount(db, pausedId)?.isActive ? payLocked(db, f.flaggerId, pausedId, share, ref, ts) : 0n;
  if (f.deposit > paid) burnLocked(db, f.flaggerId, f.deposit - paid, `${ref}:burned`, ts);
  const toTarget = pausedId === f.targetId ? paid : 0n;
  db.prepare('UPDATE flags SET paid_to_target = ?, paid_to_other = ? WHERE id = ?').run(toTarget.toString(), (paid - toTarget).toString(), f.id);
}

/**
 * A flag's checks that are still running: drawing, or drawn with a seat still
 * to act. A drawn check whose every seat has acted or ended is over, even
 * before something closes its draw.
 */
export function runningChecks(db: DatabaseSync, flagId: string): number {
  const r = db
    .prepare(
      `SELECT COUNT(*) AS c FROM review_draws d WHERE d.flag_id = ? AND d.status <> 'closed'
          AND (d.status = 'drawing' OR EXISTS (SELECT 1 FROM review_seats s WHERE s.subject = d.subject AND s.status IN ('seated', 'waiting')))`,
    )
    .get(flagId) as { c: number };
  return Number(r.c);
}

/**
 * When the account's last review ended (scored, ran out, or taken back), or
 * null. A review nobody could be drawn for does not count: nothing was rolled.
 */
function lastReviewAt(db: DatabaseSync, accountId: string): number | null {
  const r = db
    .prepare(
      `SELECT MAX(p.completed_at) AS t FROM verification_panels p
        WHERE p.account_id = ? AND p.status IN ('complete', 'expired', 'withdrawn')
          AND NOT EXISTS (SELECT 1 FROM review_draws d WHERE d.subject = p.id AND d.size = 0)`,
    )
    .get(accountId) as { t: number | null };
  return r.t === null ? null : Number(r.t);
}

/** When the account may ask for a new review: a week after its last one ended, or null when it need not wait. */
export function nextReviewAt(db: DatabaseSync, accountId: string): number | null {
  const last = lastReviewAt(db, accountId);
  return last === null ? null : last + REVIEW_RETRY_WAIT_SEC;
}

/**
 * The checks a flag's waits count (one nobody could be drawn for does not):
 * its own, and on a same-person flag only those the account it pauses now
 * asked for itself. Only the paused account can ask, so the other cannot fish
 * for a window it misses and then leave it a long wait. Once miners are drawn
 * a flag cannot be taken back, so nobody starts over after seeing who was
 * drawn, and a stranger's flags naming the account cannot lengthen its waits.
 */
function countedChecks(db: DatabaseSync, f: FlagRow): { last: number | null; count: number } {
  const r = (
    f.kind === 'pair'
      ? db
          .prepare('SELECT MAX(opened_at) AS t, COUNT(*) AS c FROM review_draws WHERE flag_id = ? AND asked_by = ? AND (size IS NULL OR size > 0)')
          .get(f.id, pausedAccount(f))
      : db.prepare('SELECT MAX(opened_at) AS t, COUNT(*) AS c FROM review_draws WHERE flag_id = ? AND (size IS NULL OR size > 0)').get(f.id)
  ) as { t: number | null; c: number };
  return { last: r.t === null ? null : Number(r.t), count: Number(r.c) };
}

/** When the flag's last counted check was asked for, or null. */
function lastCheckAt(db: DatabaseSync, f: FlagRow): number | null {
  return countedChecks(db, f).last;
}

/** How long the next check of a flag waits after the last one was asked for: 7 days, doubling with each check, at most 112 (28 on a same-person flag). */
export function flagRetryWaitSec(db: DatabaseSync, f: FlagRow): number {
  const { count } = countedChecks(db, f);
  const cap = f.kind === 'pair' ? PAIR_MAX_RETRY_WAIT_SEC : MAX_RETRY_WAIT_SEC;
  return Math.min(cap, REVIEW_RETRY_WAIT_SEC * 2 ** Math.max(0, Math.min(10, count - 1)));
}

/**
 * When the waits on the next check of `f` end (a failed check's retry wait,
 * the growing wait after the last draw, a week after a single flag's account's
 * last review), or null when there is none. For the apps; recheckProblem rules.
 */
export function nextCheckAt(db: DatabaseSync, f: FlagRow): number | null {
  let t = 0;
  if (f.status === 'failed' && f.settledAt !== null) t = f.settledAt + days(db, 'flag.retry_wait_days');
  const last = lastCheckAt(db, f);
  if (last !== null) t = Math.max(t, last + flagRetryWaitSec(db, f));
  if (f.kind === 'single') {
    const reviewed = lastReviewAt(db, f.targetId);
    if (reviewed !== null) t = Math.max(t, reviewed + REVIEW_RETRY_WAIT_SEC);
  }
  return t > 0 ? t : null;
}

/** Why the flagged account (on a pair, the account the flag pauses) cannot ask for a re-check of `f` at `atSec`, or null. */
export function recheckProblem(db: DatabaseSync, f: FlagRow, accountId: string, atSec: number): string | null {
  if (f.status !== 'open' && f.status !== 'failed') return 'this flag is settled';
  const allowed = f.kind === 'pair' ? [f.targetId, f.otherId] : [f.targetId];
  if (!allowed.includes(accountId)) return 'only the flagged account can ask for a re-check';
  // The free account of a pair has nothing to clear, and asking would only pick
  // the times the paused one has to come.
  if (f.kind === 'pair' && !(accountId === f.targetId ? f.targetPaused : f.otherPaused)) {
    return 'only the account this flag pauses can ask for a pair check';
  }
  for (const id of allowed) if (!getAccount(db, id!)?.isActive) return `account ${id} is closed`;
  if (f.status === 'open' && atSec > f.respondBy) return 'the time to answer this flag has passed';
  if (f.status === 'failed' && f.settledAt !== null && atSec < f.settledAt + days(db, 'flag.retry_wait_days')) {
    return 'a re-check failed recently; you can ask again after the wait';
  }
  if (runningChecks(db, f.id) > 0) return 'a re-check of this flag is already under way';
  const last = lastCheckAt(db, f);
  const wait = flagRetryWaitSec(db, f);
  if (last !== null && atSec < last + wait) {
    return `the last check ${f.kind === 'pair' ? 'this account asked for' : 'of this flag'} was asked for less than ${Math.round(wait / DAY_SEC)} days ago; you can ask again after that`;
  }
  if (f.kind === 'pair') return null;
  const reviewed = lastReviewAt(db, f.targetId);
  if (reviewed !== null && atSec < reviewed + REVIEW_RETRY_WAIT_SEC) return "this account's last review ended less than 7 days ago; you can ask after that";
  const open = db.prepare("SELECT 1 FROM verification_panels WHERE account_id = ? AND status IN ('pending', 'in_progress') LIMIT 1").get(f.targetId);
  if (open) return 'a review of this account is already open';
  return null;
}

export function recheckRequestProblem(db: DatabaseSync, op: RecheckRequest, atSec: number): string | null {
  if (!humanRulesActive(db)) return 'flags start with the proof-of-human rules';
  const f = getFlag(db, op.flagId);
  if (!f) return `flag not found: ${op.flagId}`;
  return recheckProblem(db, f, op.accountId, atSec);
}

/** A re-check panel: no files (a review request can carry them), drawn miners, short seats. */
export function openRecheckPanel(db: DatabaseSync, panelId: string, f: FlagRow, ts: number, height: number): void {
  db.prepare(
    `INSERT INTO verification_panels
       (id, account_id, status, created_at, completed_at, median_score, target_reviews, deadline, evidence_hashes, evidence_host)
     VALUES (?, ?, 'pending', ?, NULL, NULL, ?, NULL, NULL, NULL)`,
  ).run(panelId, f.targetId, ts, Math.max(1, Math.round(getNumberParam(db, 'mining.panel_size'))));
  openDraw(
    db,
    { subject: panelId, kind: 'recheck', accountId: f.targetId, flagId: f.id, seatHours: Math.round(getNumberParam(db, 'mining.recheck_deadline_hours')) },
    height,
    ts,
  );
}

export function applyRecheckRequest(db: DatabaseSync, op: RecheckRequest, ts: number, height: number): boolean {
  if (recheckRequestProblem(db, op, ts) !== null) return false;
  const f = getFlag(db, op.flagId)!;
  const domain = chainDomain(db);
  if (f.kind === 'single') {
    openRecheckPanel(db, humanOpId(op, domain, 'human.recheck.v1'), f, ts, height);
    return true;
  }
  // One draw for both accounts: the miners drawn meet each (human/pair-check.ts).
  const hours = Math.round(getNumberParam(db, 'flag.pair_check_hours'));
  openDraw(
    db,
    { subject: humanOpId(op, domain, 'human.paircheck.v1'), kind: 'pair', accountId: f.targetId, flagId: f.id, seatHours: hours, askedBy: op.accountId },
    height,
    ts,
  );
  return true;
}

/** Record that a pair was found to be two people (replacing an older record). */
function clearPair(db: DatabaseSync, a: string, b: string, ts: number, height: number): void {
  const [x, y] = a < b ? [a, b] : [b, a];
  db.prepare(
    `INSERT INTO pair_clearances (a_id, b_id, cleared_at, cleared_height) VALUES (?, ?, ?, ?)
     ON CONFLICT(a_id, b_id) DO UPDATE SET cleared_at = excluded.cleared_at, cleared_height = excluded.cleared_height`,
  ).run(x, y, ts, height);
}

/** Pay a finder share for a settled flag (human/rewards.ts pays it over the next 30 days of blocks). */
export function recordFinding(db: DatabaseSync, id: string, kind: 'flag' | 'proof', finderId: string, cap: bigint, ts: number, height: number): void {
  if (cap <= 0n) return;
  db.prepare(
    `INSERT INTO findings (id, kind, finder_id, settled_at, settled_height, cap, paid) VALUES (?, ?, ?, ?, ?, ?, '0')
     ON CONFLICT(id) DO NOTHING`,
  ).run(id, kind, finderId, ts, height, cap.toString());
}

/**
 * Settle a flag. `passed`: the check found a person (or two). `failed`: it did
 * not, or nobody answered (`answered` false). Returns review panels this closed.
 */
export function settleFlag(
  db: DatabaseSync,
  flagId: string,
  result: 'passed' | 'failed',
  outcome: string,
  answered: boolean,
  ts: number,
  height: number,
  /** False when the flagged account was closed by its own owner's proof or was a test case: nobody earns for that. */
  reward = true,
): string[] {
  const f = getFlag(db, flagId);
  if (!f || (f.status !== 'open' && f.status !== 'failed')) return [];
  if (result === 'passed') {
    if (f.status === 'open') {
      payDeposit(db, f, `flag:${f.id}:passed`, ts);
      db.prepare("UPDATE flags SET status = 'passed', settled_at = ?, settled_height = ?, outcome = ? WHERE id = ?").run(ts, height, outcome, f.id);
    } else {
      db.prepare("UPDATE flags SET status = 'cleared', cleared_at = ?, outcome = ? WHERE id = ?").run(ts, outcome, f.id);
      // The finding was wrong after all: it stops paying.
      db.prepare('UPDATE findings SET cap = paid WHERE id = ?').run(f.id);
    }
    if (f.kind === 'pair' && f.otherId) clearPair(db, f.targetId, f.otherId, ts, height);
  } else if (f.status === 'open') {
    unlockEarned(db, f.flaggerId, f.deposit, `flag:${f.id}:returned`, ts);
    // Change 5: flagging an account that was quiet anyway and never answered
    // earns nothing; nor does flagging one that held no passing score; nor a
    // same-person flag that ends with the older paused (it only stayed away:
    // nothing says they are one person).
    if (reward && (answered || !f.quiet) && f.targetScore >= getNumberParam(db, 'flag.pass_mark') && f.targetPaused && !f.otherPaused) {
      recordFinding(db, f.id, 'flag', f.flaggerId, f.deposit, ts, height);
    }
    db.prepare("UPDATE flags SET status = 'failed', settled_at = ?, settled_height = ?, outcome = ? WHERE id = ?").run(ts, height, outcome, f.id);
  } else {
    // Failed again: the wait before the next re-check starts over.
    db.prepare('UPDATE flags SET settled_at = ?, settled_height = ?, outcome = ? WHERE id = ?').run(ts, height, outcome, f.id);
  }
  return closeFlagChecks(db, f.id, ts);
}

/** A review panel finished with `median`: a re-check settles its flag. */
export function onPanelFinished(db: DatabaseSync, panelId: string, median: number | null, ts: number, height: number): string[] {
  const draw = getDraw(db, panelId);
  if (!draw) return [];
  closeDraw(db, panelId, ts);
  if (draw.kind !== 'recheck' || draw.flagId === null || median === null) return [];
  const pass = median >= getNumberParam(db, 'flag.pass_mark');
  return settleFlag(db, draw.flagId, pass ? 'passed' : 'failed', pass ? `re-check passed at ${median}%` : `re-check scored ${median}%`, true, ts, height);
}

/** Every block: open flags past their answer time with no re-check running fail as unanswered. */
export function sweepFlags(db: DatabaseSync, ts: number, height: number): string[] {
  const closed: string[] = [];
  const due = (db.prepare("SELECT * FROM flags WHERE status = 'open' AND respond_by < ? ORDER BY respond_by, id LIMIT 50").all(ts) as Array<
    Record<string, unknown>
  >).map(toFlag);
  for (const f of due) {
    if (runningChecks(db, f.id) > 0) continue;
    const settled = contained(db, `the deadline of flag ${f.id}`, () => {
      // Only a check that drew miners counts as an answer: none asked, or one
      // taken back before its draw, is no answer (so a quiet account still
      // earns its flagger nothing). A draw that found nobody to seat is no
      // answer either, and deadlineShare() pays nothing for it. A same-person
      // flag earns a finder share only from a majority of miners saying "one
      // person", never here.
      const tried = db.prepare('SELECT 1 FROM review_draws WHERE flag_id = ? LIMIT 1').get(f.id) !== undefined;
      const answered = db.prepare('SELECT 1 FROM review_draws WHERE flag_id = ? AND size > 0 LIMIT 1').get(f.id) !== undefined;
      closed.push(
        ...settleFlag(db, f.id, 'failed', tried ? 'no re-check passed in time' : 'no answer in time', answered, ts, height, f.kind !== 'pair' && deadlineShare(db, f.id)),
      );
    });
    // It threw, the same on every computer: try again in a day, behind the
    // others, so it never holds up the deadlines after it.
    if (!settled) contained(db, `putting off the deadline of flag ${f.id}`, () => db.prepare('UPDATE flags SET respond_by = ? WHERE id = ?').run(ts + DAY_SEC, f.id));
  }
  // Clearances past their time are no longer needed.
  db.prepare('DELETE FROM pair_clearances WHERE cleared_at < ?').run(ts - days(db, 'flag.pair_clear_days'));
  return closed;
}

/**
 * Whether a single flag failing at its deadline earns its finder share: when
 * no draw of it was made (none asked, or each taken back before its draw), or
 * when a drawn check's scores already in are mostly below the pass mark (a
 * majority of its seats). A drawn check that got too few scores says nothing
 * against the account, and neither does a draw that found nobody to seat
 * (size 0, which the account cannot cause on a network with miners besides
 * its flagger).
 */
function deadlineShare(db: DatabaseSync, flagId: string): boolean {
  const draws = db.prepare('SELECT subject, size FROM review_draws WHERE flag_id = ? AND size IS NOT NULL ORDER BY subject').all(flagId) as Array<{
    subject: string;
    size: number;
  }>;
  if (draws.length === 0) return true;
  const mark = getNumberParam(db, 'flag.pass_mark');
  const low = db.prepare('SELECT COUNT(*) AS c FROM panel_reviews WHERE panel_id = ? AND score < ?');
  return draws.some((d) => Number(d.size) > 0 && Number((low.get(d.subject, mark) as { c: number }).c) >= Math.floor(Number(d.size) / 2) + 1);
}

/** Flag deposits sit in locked balances, which the rebase rescales: move the records by the same ratio. */
export function rebaseFlagDeposits(db: DatabaseSync, targetTotal: bigint, preRebaseTotal: bigint): void {
  if (preRebaseTotal <= 0n || targetTotal < 0n) return;
  const rows = db.prepare("SELECT id, deposit FROM flags WHERE status = 'open'").all() as Array<{ id: string; deposit: string }>;
  const upd = db.prepare('UPDATE flags SET deposit = ? WHERE id = ?');
  for (const r of rows) upd.run(((BigInt(r.deposit) * targetTotal) / preRebaseTotal).toString(), r.id);
}
