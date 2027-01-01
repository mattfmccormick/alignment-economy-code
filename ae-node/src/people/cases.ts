// Flags going up the chain (docs/add-chain-plan.md).
//
// Someone flags an account with a deposit from their savings. The account's
// direct adder is asked and may answer, but never decides: it pays if its add
// is fake. The first account above the adder, among the nearest
// DECIDER_SEARCH_STEPS, that is established, in good standing and not the
// flagger decides, with people.step_days to do it; silence passes the case one
// step up. With nobody eligible there, the founder at the top decides, with no
// deadline; if that founder flagged it or added the account, another founder
// decides when there is one.
//
// Each flagger may have one open flag on an account, so nobody can keep a fake
// safe by holding the only flag on it. A decision is about the account, not one
// flag, so a decider cannot pick which flagger wins:
//
//   real   every open flag on it that this decider holds is decided real; each
//          deposit goes to the flagged account
//   fake   the account closes (people/close.ts), and every flag on it, open or
//          decided real before, is decided fake: each deposit goes back (from
//          the fake's savings for one it was awarded, as far as they go). The
//          direct adder owes daily points for each day the fake was active
//          (half if it was the first of the open flags). The first open flag's
//          flagger that is neither the adder nor the decider is owed a flat
//          bounty, never more than the penalty; it is paid only as the adder's
//          penalty is actually taken from its daily points (people/pots.ts).
//          A flag decided real earlier gets its deposit back but no bounty, so
//          a friendly "real" cannot hold a place in line
//
// A paused account may be added back while a flag on it is open. The new adder
// is asked from then on; a case the new adder was deciding goes up the new
// adder's chain, and every other case keeps its decider, so a re-add cannot
// take a case away from the one deciding it.
//
// Every rule reads chain state and the block timestamp only.

import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../core/account.js';
import { getNumberParam } from '../config/params.js';
import { accountsAbove, addStandingProblem, getAdd, isFounder, otherFounders } from './adds.js';
import { awardDeposit, lockDeposit, refundAward, returnDeposit } from './ledger.js';
import { pointsParamUnits, queueBounty, shareOf, UNITS } from './pots.js';
import { DAY_SEC, daysParamSec } from './time.js';

export type CaseStatus = 'open' | 'real' | 'fake' | 'withdrawn' | 'void';

export interface CaseRow {
  id: string;
  flaggerId: string;
  targetId: string;
  adderId: string | null;
  noteHash: string;
  deposit: bigint;
  openedAt: number;
  openedHeight: number;
  status: CaseStatus;
  deciderId: string | null;
  stepDeadline: number | null;
  adderAnswer: 'real' | 'fake' | null;
  adderAnsweredAt: number | null;
  decidedBy: string | null;
  decidedAt: number | null;
  decidedHeight: number | null;
  fakeDays: number | null;
  penalty: bigint | null;
  bounty: bigint | null;
  selfReport: boolean;
}

export interface CaseStep {
  caseId: string;
  step: number;
  accountId: string;
  askedAt: number;
  deadline: number | null;
  outcome: 'asked' | 'decided' | 'passed' | 'skipped';
}

const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const b = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(String(v)));

function toCase(r: Record<string, unknown>): CaseRow {
  return {
    id: String(r.id),
    flaggerId: String(r.flagger_id),
    targetId: String(r.target_id),
    adderId: s(r.adder_id),
    noteHash: String(r.note_hash),
    deposit: BigInt(String(r.deposit)),
    openedAt: Number(r.opened_at),
    openedHeight: Number(r.opened_height),
    status: r.status as CaseStatus,
    deciderId: s(r.decider_id),
    stepDeadline: n(r.step_deadline),
    adderAnswer: s(r.adder_answer) as CaseRow['adderAnswer'],
    adderAnsweredAt: n(r.adder_answered_at),
    decidedBy: s(r.decided_by),
    decidedAt: n(r.decided_at),
    decidedHeight: n(r.decided_height),
    fakeDays: n(r.fake_days),
    penalty: b(r.penalty),
    bounty: b(r.bounty),
    selfReport: Number(r.self_report) === 1,
  };
}

export function getCase(db: DatabaseSync, id: string): CaseRow | null {
  const r = db.prepare('SELECT * FROM people_cases WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? toCase(r) : null;
}

/** Cases, newest first. `accountId` matches the flagger, the flagged account, the adder or the decider. */
export function listCases(db: DatabaseSync, filter: { accountId?: string; status?: CaseStatus } = {}, limit = 200): CaseRow[] {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (filter.accountId) {
    where.push('(flagger_id = ? OR target_id = ? OR adder_id = ? OR decider_id = ?)');
    args.push(filter.accountId, filter.accountId, filter.accountId, filter.accountId);
  }
  if (filter.status) {
    where.push('status = ?');
    args.push(filter.status);
  }
  const sql = `SELECT * FROM people_cases ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY opened_height DESC, id LIMIT ?`;
  return (db.prepare(sql).all(...args, limit) as Array<Record<string, unknown>>).map(toCase);
}

export function caseSteps(db: DatabaseSync, caseId: string): CaseStep[] {
  return (db.prepare('SELECT * FROM case_steps WHERE case_id = ? ORDER BY step').all(caseId) as Array<Record<string, unknown>>).map((r) => ({
    caseId: String(r.case_id),
    step: Number(r.step),
    accountId: String(r.account_id),
    askedAt: Number(r.asked_at),
    deadline: n(r.deadline),
    outcome: r.outcome as CaseStep['outcome'],
  }));
}

/** Flags on `targetId` with `status`, first opened first. */
function casesOn(db: DatabaseSync, targetId: string, status: CaseStatus): CaseRow[] {
  return (db.prepare('SELECT * FROM people_cases WHERE target_id = ? AND status = ? ORDER BY opened_height, id').all(targetId, status) as Array<
    Record<string, unknown>
  >).map(toCase);
}

/** Most flags one account may have open at once. */
export const MAX_OPEN_FLAGS = 20;

/** `flaggerId`'s open flag on `targetId`, if it has one. */
export function openCaseBy(db: DatabaseSync, flaggerId: string, targetId: string): CaseRow | null {
  const r = db.prepare("SELECT * FROM people_cases WHERE flagger_id = ? AND target_id = ? AND status = 'open' LIMIT 1").get(flaggerId, targetId) as
    | Record<string, unknown>
    | undefined;
  return r ? toCase(r) : null;
}

export function flagDepositUnits(db: DatabaseSync): bigint {
  return pointsParamUnits(db, 'flag.deposit_points');
}

/** Why `flaggerId` may not flag `targetId` at `atSec`, or null. */
export function flagOpenProblem(db: DatabaseSync, flaggerId: string, targetId: string, atSec: number): string | null {
  void atSec;
  if (flaggerId === targetId) return 'an account cannot flag itself';
  const standing = addStandingProblem(db, flaggerId);
  if (standing) return standing;
  const target = getAccount(db, targetId);
  const add = getAdd(db, targetId);
  if (!target || !add) return 'that account is not on the chain';
  if (!target.isActive || add.status === 'closed') return 'that account is closed';
  if (add.status === 'waiting') return 'that account is already paused until someone adds it again';
  if (isFounder(db, targetId)) return 'a founder is at the top of the chain and cannot be flagged';
  if (openCaseBy(db, flaggerId, targetId)) return 'you already flagged that account; your case is still open';
  const mine = db.prepare("SELECT COUNT(*) AS c FROM people_cases WHERE flagger_id = ? AND status = 'open'").get(flaggerId) as { c: number };
  if (Number(mine.c) >= MAX_OPEN_FLAGS) return `you have ${MAX_OPEN_FLAGS} flags open; wait for one to be decided`;
  const deposit = flagDepositUnits(db);
  const flagger = getAccount(db, flaggerId)!;
  if (flagger.earnedBalance < deposit) {
    return `flagging takes a deposit of ${getNumberParam(db, 'flag.deposit_points')} points from your savings, and you have ${flagger.earnedBalance / UNITS}`;
  }
  return null;
}

/**
 * Who should decide `c` now, searching above `afterId` (the adder to begin
 * with, then each decider that passed): the first of the nearest
 * DECIDER_SEARCH_STEPS accounts that is established and not the flagger. Null
 * when none of them qualifies; then the founder decides (lastResort).
 */
function nextDecider(db: DatabaseSync, c: Pick<CaseRow, 'targetId' | 'flaggerId'>, afterId: string, atSec: number): string | null {
  for (const a of accountsAbove(db, afterId, atSec)) {
    if (a.accountId === c.flaggerId || a.accountId === c.targetId) continue;
    if (a.isFounder) return null;
    if (a.established) return a.accountId;
  }
  return null;
}

/**
 * The founder at the top of the target's chain, who decides with no deadline.
 * If that founder flagged the account or is its direct adder, another founder
 * in good standing decides when there is one, so neither a flagger nor an
 * adder decides while anyone else can.
 */
function lastResort(db: DatabaseSync, c: Pick<CaseRow, 'targetId' | 'flaggerId' | 'adderId'>): string | null {
  const founder = getAdd(db, c.targetId)?.founderId ?? null;
  if (founder === null) return null;
  if (founder !== c.flaggerId && founder !== c.adderId) return founder;
  const other = otherFounders(db, [c.flaggerId, c.adderId ?? '', c.targetId])[0];
  if (other) return other;
  // Only the flagger and the adder are left: the flagger decides (it gets no
  // bounty for that) rather than the adder, which would pay for its own add.
  if (founder === c.adderId && isFounder(db, c.flaggerId)) return c.flaggerId;
  return founder;
}

function addStep(db: DatabaseSync, caseId: string, accountId: string, ts: number, deadline: number | null): void {
  const r = db.prepare('SELECT COALESCE(MAX(step), 0) AS s FROM case_steps WHERE case_id = ?').get(caseId) as { s: number };
  db.prepare("INSERT INTO case_steps (case_id, step, account_id, asked_at, deadline, outcome) VALUES (?, ?, ?, ?, ?, 'asked')").run(
    caseId,
    Number(r.s) + 1,
    accountId,
    ts,
    deadline,
  );
}

function setStepOutcome(db: DatabaseSync, caseId: string, accountId: string, outcome: CaseStep['outcome']): void {
  db.prepare(
    "UPDATE case_steps SET outcome = ? WHERE case_id = ? AND account_id = ? AND outcome = 'asked' AND step = (SELECT MAX(step) FROM case_steps WHERE case_id = ? AND account_id = ?)",
  ).run(outcome, caseId, accountId, caseId, accountId);
}

/**
 * Put the case to its next decider above `afterId`, or to the founder. A chain
 * with no founder at its top (never on a chain started from a genesis file)
 * leaves nobody to decide: the case ends and the deposit goes back.
 */
function moveTo(db: DatabaseSync, c: CaseRow, afterId: string, ts: number): void {
  const next = nextDecider(db, c, afterId, ts);
  const who = next ?? lastResort(db, c);
  if (!who) {
    returnDeposit(db, c.flaggerId, c.deposit, `case-${c.id}`, ts);
    db.prepare("UPDATE people_cases SET status = 'void', decider_id = NULL, step_deadline = NULL, decided_at = ? WHERE id = ?").run(ts, c.id);
    return;
  }
  const deadline = next ? ts + daysParamSec(db, 'people.step_days') : null;
  db.prepare('UPDATE people_cases SET decider_id = ?, step_deadline = ? WHERE id = ?').run(who, deadline, c.id);
  addStep(db, c.id, who, ts, deadline);
}

export function applyFlagOpen(db: DatabaseSync, caseId: string, flaggerId: string, targetId: string, noteHash: string, ts: number, height: number): boolean {
  if (flagOpenProblem(db, flaggerId, targetId, ts) !== null) return false;
  if (getCase(db, caseId)) return false;
  const deposit = flagDepositUnits(db);
  const adderId = getAdd(db, targetId)!.addedBy;
  lockDeposit(db, flaggerId, deposit, `case-${caseId}`, ts);
  db.prepare(
    `INSERT INTO people_cases (id, flagger_id, target_id, adder_id, note_hash, deposit, opened_at, opened_height, status, self_report)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  ).run(caseId, flaggerId, targetId, adderId, noteHash, deposit.toString(), ts, height, adderId === flaggerId ? 1 : 0);
  const c = getCase(db, caseId)!;
  // The adder is asked (it may answer; it never decides), then the case goes up.
  if (adderId) addStep(db, caseId, adderId, ts, null);
  moveTo(db, c, adderId ?? targetId, ts);
  return true;
}

export function flagWithdrawProblem(db: DatabaseSync, accountId: string, caseId: string): string | null {
  const c = getCase(db, caseId);
  if (!c) return 'case not found';
  if (c.flaggerId !== accountId) return 'only the account that flagged can take the flag back';
  if (c.status !== 'open') return `this case is already ${c.status}`;
  return null;
}

/** The flagger takes the flag back: the deposit goes to the flagged account, for the trouble. */
export function applyFlagWithdraw(db: DatabaseSync, accountId: string, caseId: string, ts: number, height: number): boolean {
  if (flagWithdrawProblem(db, accountId, caseId) !== null) return false;
  const c = getCase(db, caseId)!;
  awardDeposit(db, c.flaggerId, c.targetId, c.deposit, `case-${c.id}`, ts);
  db.prepare("UPDATE people_cases SET status = 'withdrawn', decided_at = ?, decided_height = ?, step_deadline = NULL WHERE id = ?").run(ts, height, c.id);
  if (c.deciderId) setStepOutcome(db, c.id, c.deciderId, 'skipped');
  return true;
}

/** May `accountId` decide this case now? The current decider, still in good standing. */
function deciderProblem(db: DatabaseSync, c: CaseRow, accountId: string): string | null {
  if (c.deciderId === null) return 'this case has nobody to decide it';
  if (c.deciderId !== accountId) return 'this case is not yours to decide now';
  return addStandingProblem(db, accountId);
}

export function caseAnswerProblem(db: DatabaseSync, accountId: string, caseId: string): string | null {
  const c = getCase(db, caseId);
  if (!c) return 'case not found';
  if (c.status !== 'open') return `this case is already ${c.status}`;
  if (c.deciderId === accountId) return deciderProblem(db, c, accountId);
  if (c.adderId === accountId) {
    if (c.adderAnswer !== null) return 'you already answered this case';
    return getAccount(db, accountId)?.isActive ? null : 'this account is closed';
  }
  return 'this case is not yours to answer';
}

export interface DecideHooks {
  /** Close a fake (people/close.ts), passed in to keep the two modules apart. */
  closeFake: (accountId: string, reason: string, ref: string) => void;
}

/**
 * An answer to a case. From the decider it decides; from the direct adder it is
 * recorded for the decider to see (when the founder is both, it decides).
 */
export function applyCaseAnswer(db: DatabaseSync, accountId: string, caseId: string, answer: 'real' | 'fake', ts: number, height: number, hooks: DecideHooks): boolean {
  if (caseAnswerProblem(db, accountId, caseId) !== null) return false;
  const c = getCase(db, caseId)!;
  if (c.deciderId !== accountId) {
    db.prepare('UPDATE people_cases SET adder_answer = ?, adder_answered_at = ? WHERE id = ?').run(answer, ts, c.id);
    return true;
  }
  if (c.adderId === accountId && c.adderAnswer === null) {
    db.prepare('UPDATE people_cases SET adder_answer = ?, adder_answered_at = ? WHERE id = ?').run(answer, ts, c.id);
  }
  decide(db, getCase(db, caseId)!, accountId, answer, ts, height, hooks);
  return true;
}

/** Days a fake was active for its adder: since the adder added it, rounded up, at least one. */
export function fakeDaysOf(addedAt: number, decidedAt: number): number {
  return Math.max(1, Math.ceil((decidedAt - addedAt) / DAY_SEC));
}

function decide(db: DatabaseSync, c: CaseRow, deciderId: string, answer: 'real' | 'fake', ts: number, height: number, hooks: DecideHooks): void {
  if (answer === 'real') {
    // Every open flag on the account that this decider holds; one held further
    // up (this decider let its time run out) stays with that decider.
    for (const x of casesOn(db, c.targetId, 'open')) {
      if (x.deciderId !== deciderId) continue;
      setStepOutcome(db, x.id, deciderId, 'decided');
      awardDeposit(db, x.flaggerId, x.targetId, x.deposit, `case-${x.id}`, ts);
      db.prepare("UPDATE people_cases SET status = 'real', decided_by = ?, decided_at = ?, decided_height = ?, step_deadline = NULL WHERE id = ?").run(
        deciderId,
        ts,
        height,
        x.id,
      );
    }
    return;
  }
  const add = getAdd(db, c.targetId)!;
  const adderId = add.addedBy;
  const days = fakeDaysOf(add.addedAt, ts);
  // Every flag that was right: the open ones (first opened first), then any
  // decided real before.
  const open = casesOn(db, c.targetId, 'open');
  const found = [...open, ...casesOn(db, c.targetId, 'real')];
  const full = BigInt(days) * pointsParamUnits(db, 'people.penalty_per_day');
  // Half off only when the adder's open flag came before every other open one.
  const self = adderId !== null && open[0]?.flaggerId === adderId;
  const penalty = adderId === null ? 0n : self ? full - shareOf(full, getNumberParam(db, 'people.self_report_discount')) : full;
  // The penalty is owed only by an adder still open: a closed one's savings
  // already burned. No penalty, no bounty. The bounty goes to the first flagger
  // that is neither the adder nor the decider and is still open.
  const charged = adderId !== null && penalty > 0n && getAccount(db, adderId)?.isActive === true ? penalty : 0n;
  const hunter = open.find((x) => x.flaggerId !== adderId && x.flaggerId !== deciderId && getAccount(db, x.flaggerId)?.isActive === true) ?? null;
  const flat = pointsParamUnits(db, 'people.bounty_points');
  const bounty = self || hunter === null || charged === 0n ? 0n : flat < charged ? flat : charged;
  const upd = db.prepare(
    `UPDATE people_cases SET status = 'fake', decided_by = ?, decided_at = ?, decided_height = ?, step_deadline = NULL,
            fake_days = ?, penalty = ?, bounty = ?, self_report = ? WHERE id = ?`,
  );
  for (const x of found) {
    if (x.status === 'open') {
      if (x.deciderId) setStepOutcome(db, x.id, x.deciderId, x.deciderId === deciderId ? 'decided' : 'skipped');
      returnDeposit(db, x.flaggerId, x.deposit, `case-${x.id}`, ts);
    } else if (getAccount(db, x.flaggerId)?.isActive === true) {
      refundAward(db, x.targetId, x.flaggerId, x.deposit, `case-${x.id}`, ts);
    }
    upd.run(deciderId, ts, height, days, charged.toString(), (x === hunter ? bounty : 0n).toString(), x.flaggerId === adderId ? 1 : 0, x.id);
  }
  if (charged > 0n) addOwed(db, adderId!, charged);
  hooks.closeFake(c.targetId, `found fake in case ${c.id}`, `case-${c.id}`);
  if (bounty > 0n) queueBounty(db, hunter!.id, hunter!.flaggerId, bounty, adderId!, ts, height);
}

/**
 * `targetId` was just added back: the new adder is asked in its open cases (it
 * may answer). A case the new adder was deciding goes up the new adder's chain,
 * so it never decides on its own add while anyone else can; every other case
 * keeps its decider and deadline.
 */
export function rerouteCasesOf(db: DatabaseSync, targetId: string, ts: number): void {
  const adderId = getAdd(db, targetId)?.addedBy ?? null;
  if (adderId === null) return;
  for (const c of casesOn(db, targetId, 'open')) {
    db.prepare('UPDATE people_cases SET adder_id = ?, adder_answer = NULL, adder_answered_at = NULL, self_report = 0 WHERE id = ?').run(adderId, c.id);
    if (c.deciderId === adderId) setStepOutcome(db, c.id, adderId, 'skipped');
    addStep(db, c.id, adderId, ts, null);
    if (c.deciderId === adderId) moveTo(db, { ...c, adderId }, adderId, ts);
  }
}

// ── Daily points an adder owes ─────────────────────────────────────────

export function owedOf(db: DatabaseSync, accountId: string): bigint {
  const r = db.prepare('SELECT owed FROM daily_owed WHERE account_id = ?').get(accountId) as { owed: string } | undefined;
  return r ? BigInt(r.owed) : 0n;
}

function addOwed(db: DatabaseSync, accountId: string, amount: bigint): void {
  setOwed(db, accountId, owedOf(db, accountId) + amount);
}

export function setOwed(db: DatabaseSync, accountId: string, owed: bigint): void {
  if (owed <= 0n) db.prepare('DELETE FROM daily_owed WHERE account_id = ?').run(accountId);
  else db.prepare('INSERT INTO daily_owed (account_id, owed) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET owed = excluded.owed').run(accountId, owed.toString());
}

// ── Every block ────────────────────────────────────────────────────────

/**
 * Cases whose decider's time ran out, or whose decider can no longer decide
 * (paused or closed), go one step up. A founder has no deadline.
 */
export function sweepCases(db: DatabaseSync, ts: number): void {
  const due = db
    .prepare("SELECT * FROM people_cases WHERE status = 'open' AND step_deadline IS NOT NULL AND step_deadline < ? ORDER BY opened_height, id")
    .all(ts) as Array<Record<string, unknown>>;
  for (const raw of due) {
    const c = toCase(raw);
    setStepOutcome(db, c.id, c.deciderId!, 'passed');
    moveTo(db, c, c.deciderId!, ts);
  }
}

/** `accountId` was paused or closed: the cases it was deciding go one step up now. */
export function passCasesOf(db: DatabaseSync, accountId: string, ts: number): void {
  const rows = db.prepare("SELECT * FROM people_cases WHERE status = 'open' AND decider_id = ? ORDER BY opened_height, id").all(accountId) as Array<
    Record<string, unknown>
  >;
  for (const raw of rows) {
    const c = toCase(raw);
    if (isFounder(db, accountId)) continue;
    setStepOutcome(db, c.id, accountId, 'skipped');
    moveTo(db, c, accountId, ts);
  }
}

/**
 * An account in a case closed for another reason: a case against it ends with
 * no decision (the deposit goes back); a case it opened ends and its deposit
 * burns with the rest of its savings.
 */
export function voidCasesOf(db: DatabaseSync, accountId: string, ts: number, height: number): void {
  for (const raw of db.prepare("SELECT * FROM people_cases WHERE status = 'open' AND target_id = ?").all(accountId) as Array<Record<string, unknown>>) {
    const c = toCase(raw);
    returnDeposit(db, c.flaggerId, c.deposit, `case-${c.id}`, ts);
    db.prepare("UPDATE people_cases SET status = 'void', decided_at = ?, decided_height = ?, step_deadline = NULL WHERE id = ?").run(ts, height, c.id);
  }
  db.prepare("UPDATE people_cases SET status = 'void', decided_at = ?, decided_height = ?, step_deadline = NULL WHERE status = 'open' AND flagger_id = ?").run(
    ts,
    height,
    accountId,
  );
}

/**
 * Deposits sit in locked balances, which the rebase rescales: move the records
 * by the same ratio. A deposit awarded by a "real" decision is rescaled too, as
 * it goes back if the account is later found fake.
 */
export function rebaseCaseDeposits(db: DatabaseSync, targetTotal: bigint, preRebaseTotal: bigint): void {
  if (preRebaseTotal <= 0n || targetTotal < 0n) return;
  const rows = db
    .prepare(
      `SELECT id, deposit FROM people_cases WHERE status = 'open'
         OR (status = 'real' AND target_id IN (SELECT account_id FROM adds WHERE status != 'closed')) ORDER BY id`,
    )
    .all() as Array<{ id: string; deposit: string }>;
  const upd = db.prepare('UPDATE people_cases SET deposit = ? WHERE id = ?');
  for (const r of rows) upd.run(((BigInt(r.deposit) * targetTotal) / preRebaseTotal).toString(), r.id);
}
