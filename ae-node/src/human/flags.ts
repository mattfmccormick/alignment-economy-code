// Flags and re-checks (rules 2026-12-23.1, package 6 of
// docs/proof-of-human-plan.md). They take the court's place for new cases.
//
// Anyone may flag an account by locking flag.deposit_points of its earned
// points and committing to a hash of what it saw. A flag pauses the account's
// daily points (daily, supportive and ambient; earned points are never frozen,
// spent points stay spent). A same-person flag names two accounts and pauses
// only the newer.
//
// The account answers by asking for a re-check: a review by drawn miners (or,
// for a same-person flag, a pair check: each account meets a different drawn
// miner at the same moment). At or above flag.pass_mark (or met at the same
// moment): the flag passes, the deposit goes to the account, the pause lifts and
// a protection window starts. Below it, or no answer by flag.respond_days: the
// flag fails, the deposit goes back to the flagger with a finder share (none if
// the account never answered and spent no daily points in the 30 days before
// the flag, and none unless it held a passing score when flagged: flagging an
// account nobody counts as a person finds nothing), and the account stays
// paused until a later re-check passes, which it may ask for
// flag.retry_wait_days after each failure.
//
// A same-person flag where the newer account met its drawn miner and the older
// one never came to any pair check by the deadline pauses the older one
// instead (no finder share): otherwise naming an absent account would pause
// anyone for good, and the owner of two accounts could keep both by never
// bringing the older one. Either account may then ask for a new pair check.
//
// A new re-check of the same flag, and a re-check soon after a review, wait
// REVIEW_RETRY_WAIT_SEC: nobody re-rolls their reviewers until friendly ones
// come up, or uses a friend's flag to skip the wait after a bad review.
//
// The flagger may take a flag back: the deposit goes to the account (for its
// trouble) and the pause lifts. A flagger whose savings a court case froze
// cannot flag (the deposit would let it move them).

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { PRECISION } from '../core/constants.js';
import { frozenProblem } from '../court/freeze.js';
import { humanRulesActive, DAY_SEC } from './rules.js';
import { burnLocked, lockEarned, payLocked, unlockEarned } from './ledger.js';
import { humanOpId, type FlagOpen, type FlagWithdraw, type RecheckRequest } from './operations.js';
import { closeDraw, getDraw, openDraw, pairDraws, pairSubjects } from './seats.js';

export type FlagStatus = 'open' | 'passed' | 'failed' | 'cleared' | 'withdrawn';

export interface FlagRow {
  id: string;
  kind: 'single' | 'pair';
  flaggerId: string;
  targetId: string;
  otherId: string | null;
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

function toFlag(r: Record<string, unknown>): FlagRow {
  return {
    id: r.id as string,
    kind: r.kind as FlagRow['kind'],
    flaggerId: r.flagger_id as string,
    targetId: r.target_id as string,
    otherId: (r.other_id as string | null) ?? null,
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
  const r = db
    .prepare("SELECT * FROM flags WHERE target_id = ? AND status IN ('open', 'failed') ORDER BY opened_height, id LIMIT 1")
    .get(accountId) as Record<string, unknown> | undefined;
  return r ? toFlag(r) : null;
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

export function flagOpenProblem(db: DatabaseSync, op: FlagOpen, atSec: number): string | null {
  if (!humanRulesActive(db)) return 'flags start with the proof-of-human rules, which this chain has not switched to yet';
  const flagger = getAccount(db, op.accountId);
  if (!flagger?.isActive) return 'the flagging account is not an open account';
  const frozen = frozenProblem(db, op.accountId);
  if (frozen) return frozen;
  if (op.targetId === op.accountId || op.otherId === op.accountId) return 'an account cannot flag itself';
  const accounts = [op.targetId, ...(op.otherId ? [op.otherId] : [])];
  for (const id of accounts) {
    const a = getAccount(db, id);
    if (!a?.isActive) return `account ${id} is not an open account`;
    if (a.type !== 'individual') return 'only a person\'s account can be flagged';
  }
  const { newer } = op.otherId ? newerOf(db, op.targetId, op.otherId) : { newer: op.targetId };
  for (const id of accounts) if (pausingFlag(db, id)) return `account ${id} is already flagged`;
  if (op.otherId && pairCleared(db, op.targetId, op.otherId, atSec)) {
    return 'these two accounts were found to be two people recently; they cannot be flagged as one again yet';
  }
  // The court's protection after an innocent verdict, and its refile wait.
  const last = db
    .prepare(
      `SELECT flagger_id, status, COALESCE(cleared_at, settled_at) AS ended FROM flags
        WHERE target_id = ? AND status IN ('passed', 'cleared', 'withdrawn') ORDER BY ended DESC LIMIT 20`,
    )
    .all(newer) as Array<{ flagger_id: string; status: string; ended: number }>;
  for (const f of last) {
    const ended = Number(f.ended);
    if (f.status === 'withdrawn') {
      if (f.flagger_id === op.accountId && atSec < ended + days(db, 'court.refile_cooldown_days')) {
        return 'you took back a flag on this account recently; you can flag it again later';
      }
      continue;
    }
    const window = f.flagger_id === op.accountId ? days(db, 'court.protection_window_days') : days(db, 'court.protection_window_others_days');
    if (atSec < ended + window) return 'this account passed a re-check recently and is protected from new flags for now';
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
    `INSERT INTO flags (id, kind, flagger_id, target_id, other_id, evidence_hash, deposit, quiet, target_score, status, opened_at, opened_height,
                        respond_by, settled_at, settled_height, cleared_at, outcome)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL, NULL, NULL, NULL)`,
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
  if (f.status !== 'open' && f.status !== 'failed') return 'this flag is already settled';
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
): string[] {
  if (f.status === 'open') {
    if (deposit === 'return') unlockEarned(db, f.flaggerId, f.deposit, `flag:${f.id}:returned`, ts);
    else if (deposit === 'burn' || !getAccount(db, f.targetId)?.isActive) burnLocked(db, f.flaggerId, f.deposit, `flag:${f.id}:burned`, ts);
    else payLocked(db, f.flaggerId, f.targetId, f.deposit, `flag:${f.id}:withdrawn`, ts);
  } else db.prepare('UPDATE findings SET cap = paid WHERE id = ?').run(f.id);
  db.prepare("UPDATE flags SET status = 'withdrawn', settled_at = ?, settled_height = ?, outcome = ? WHERE id = ?").run(ts, height, outcome, f.id);
  return closeFlagChecks(db, f.id, ts);
}

/** A flag's checks that are still running (drawing or open). */
export function runningChecks(db: DatabaseSync, flagId: string): number {
  const r = db.prepare("SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ? AND status <> 'closed'").get(flagId) as { c: number };
  return Number(r.c);
}

/** When the account's last review completed, or null. */
function lastReviewAt(db: DatabaseSync, accountId: string): number | null {
  const r = db.prepare("SELECT MAX(completed_at) AS t FROM verification_panels WHERE account_id = ? AND status = 'complete'").get(accountId) as {
    t: number | null;
  };
  return r.t === null ? null : Number(r.t);
}

/** Why the flagged account (or for a pair, either account) cannot ask for a re-check of `f` at `atSec`, or null. */
export function recheckProblem(db: DatabaseSync, f: FlagRow, accountId: string, atSec: number): string | null {
  if (f.status !== 'open' && f.status !== 'failed') return 'this flag is settled';
  const allowed = f.kind === 'pair' ? [f.targetId, f.otherId] : [f.targetId];
  if (!allowed.includes(accountId)) return 'only the flagged account can ask for a re-check';
  for (const id of allowed) if (!getAccount(db, id!)?.isActive) return `account ${id} is closed`;
  if (f.status === 'open' && atSec > f.respondBy) return 'the time to answer this flag has passed';
  if (f.status === 'failed' && f.settledAt !== null && atSec < f.settledAt + days(db, 'flag.retry_wait_days')) {
    return 'a re-check failed recently; you can ask again after the wait';
  }
  if (runningChecks(db, f.id) > 0) return 'a re-check of this flag is already under way';
  const lastDraw = db.prepare('SELECT MAX(drawn_at) AS t FROM review_draws WHERE flag_id = ?').get(f.id) as { t: number | null };
  if (lastDraw.t !== null && atSec < Number(lastDraw.t) + REVIEW_RETRY_WAIT_SEC) {
    return 'the last re-check of this flag was drawn less than 7 days ago; you can ask again after that';
  }
  if (f.kind === 'single') {
    const reviewed = lastReviewAt(db, f.targetId);
    if (reviewed !== null && atSec < reviewed + REVIEW_RETRY_WAIT_SEC) return 'this account finished a review less than 7 days ago; you can ask after that';
  }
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
  const hours = Math.round(getNumberParam(db, 'mining.recheck_deadline_hours'));
  if (f.kind === 'single') {
    openRecheckPanel(db, humanOpId(op, domain, 'human.recheck.v1'), f, ts, height);
    return true;
  }
  const checkId = humanOpId(op, domain, 'human.paircheck.v1');
  const [a, b] = pairSubjects(checkId, f.targetId, f.otherId!);
  openDraw(db, { subject: a, kind: 'pair', accountId: f.targetId, flagId: f.id, seatHours: hours }, height, ts);
  openDraw(db, { subject: b, kind: 'pair', accountId: f.otherId!, flagId: f.id, seatHours: hours }, height, ts);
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
      payLocked(db, f.flaggerId, f.targetId, f.deposit, `flag:${f.id}:passed`, ts);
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
    // earns nothing; nor does flagging one that held no passing score.
    if (reward && (answered || !f.quiet) && f.targetScore >= getNumberParam(db, 'flag.pass_mark')) {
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
    if (f.kind === 'pair' && f.otherId !== null && sideMet(db, f.id, f.targetId) && !sideMet(db, f.id, f.otherId)) {
      pauseOlderInstead(db, f, ts, height);
      continue;
    }
    // A pair check that ran (and failed to meet) counts as an answer.
    const tried = db.prepare('SELECT 1 FROM review_draws WHERE flag_id = ? LIMIT 1').get(f.id) !== undefined;
    closed.push(...settleFlag(db, f.id, 'failed', tried ? 'no re-check passed in time' : 'no answer in time', tried, ts, height));
  }
  // Clearances past their time are no longer needed.
  db.prepare('DELETE FROM pair_clearances WHERE cleared_at < ?').run(ts - days(db, 'flag.pair_clear_days'));
  return closed;
}

/** Did `accountId` meet its drawn miner in any pair check of flag `flagId`? */
function sideMet(db: DatabaseSync, flagId: string, accountId: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM meetings mt JOIN review_draws d ON d.subject = mt.subject WHERE d.flag_id = ? AND d.kind = 'pair' AND mt.person_id = ? LIMIT 1")
      .get(flagId, accountId) !== undefined
  );
}

/** The newer account came and the older never did: the older is the one paused (see the top of this file). */
function pauseOlderInstead(db: DatabaseSync, f: FlagRow, ts: number, height: number): void {
  unlockEarned(db, f.flaggerId, f.deposit, `flag:${f.id}:returned`, ts);
  db.prepare(
    `UPDATE flags SET target_id = other_id, other_id = target_id, status = 'failed', settled_at = ?, settled_height = ?, outcome = ? WHERE id = ?`,
  ).run(ts, height, 'the older account never came to a pair check: it is paused in place of the newer', f.id);
}

/** Flag deposits sit in locked balances, which the rebase rescales: move the records by the same ratio. */
export function rebaseFlagDeposits(db: DatabaseSync, targetTotal: bigint, preRebaseTotal: bigint): void {
  if (preRebaseTotal <= 0n || targetTotal < 0n) return;
  const rows = db.prepare("SELECT id, deposit FROM flags WHERE status = 'open'").all() as Array<{ id: string; deposit: string }>;
  const upd = db.prepare('UPDATE flags SET deposit = ? WHERE id = ?');
  for (const r of rows) upd.run(((BigInt(r.deposit) * targetTotal) / preRebaseTotal).toString(), r.id);
}

/** The pair check for flag `f` passed: both met their miners at the same moment. */
export function pairCheckPassed(db: DatabaseSync, checkId: string, ts: number, height: number): void {
  const draws = pairDraws(db, checkId);
  const flagId = draws[0]?.flagId;
  if (!flagId) return;
  for (const d of draws) db.prepare("UPDATE review_seats SET status = 'done', closed_at = ? WHERE subject = ? AND status = 'seated'").run(ts, d.subject);
  settleFlag(db, flagId, 'passed', 'met two miners at the same moment', true, ts, height);
}
