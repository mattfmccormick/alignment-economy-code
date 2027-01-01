// Test cases with a known answer, "canaries" (rules 2026-12-23.1, package 5).
//
// A maker listed in canary.makers seals a test on chain (canary_commit: a hash
// of kind, accounts and a salt) before anyone checks it. Later it opens the
// seal (canary_reveal), signed by the test accounts too, so a maker can only
// use accounts it controls. The chain then grades every check given to the
// test after the seal: a score below the pass mark on a fake applicant passes,
// at or above it on a real one passes; on a same-person pair (two accounts of
// one maker), an answer of "one person" passes. The test accounts close.
//
// A maker has one sealed test at a time, opened within CANARY_REVEAL_DAYS or
// it expires (kept on chain, so a maker who seals and never opens shows). With
// two seals at once for the same account (one "fake", one "real") a maker
// could open whichever grades the way it likes once the scores are in. An
// account is graded by one test only, and only while it is open.
//
// Tier 2 (mining/tiers.ts) reads a miner's pass rate over its last
// canary.window graded checks. With fewer graded checks than that it passes:
// with no makers there are no tests, and every miner passes.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam, getParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { humanRulesActive, DAY_SEC } from './rules.js';
import { canaryCommitHash, humanOpId, type CanaryCommit, type CanaryReveal } from './legacy-operations.js';
import { closeForGood, courtHoldProblem } from './close.js';

/** A sealed test must be opened within this long. */
export const CANARY_REVEAL_DAYS = 60;

export function canaryMakers(db: DatabaseSync): string[] {
  const v = getParam<unknown>(db, 'canary.makers');
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function canaryCommitProblem(db: DatabaseSync, op: CanaryCommit): string | null {
  if (!humanRulesActive(db)) return 'test cases start with the proof-of-human rules';
  if (!canaryMakers(db).includes(op.accountId)) return 'only an account listed as a test-case maker can make one';
  if (db.prepare('SELECT 1 FROM canaries WHERE commit_hash = ?').get(op.commitHash)) return 'this test case is already on chain';
  if (db.prepare("SELECT 1 FROM canaries WHERE maker_id = ? AND status = 'committed'").get(op.accountId)) {
    return 'you have a sealed test case not yet opened; open it (or let it expire) before sealing another';
  }
  return null;
}

export function applyCanaryCommit(db: DatabaseSync, op: CanaryCommit, ts: number, height: number): boolean {
  if (canaryCommitProblem(db, op) !== null) return false;
  const id = humanOpId(op, chainDomain(db), 'human.canary.v1');
  if (db.prepare('SELECT 1 FROM canaries WHERE id = ?').get(id)) return false;
  db.prepare(
    `INSERT INTO canaries (id, maker_id, commit_hash, committed_at, committed_height, status, kind, subject_id, other_id, revealed_at, revealed_height)
     VALUES (?, ?, ?, ?, ?, 'committed', NULL, NULL, NULL, NULL, NULL)`,
  ).run(id, op.accountId, op.commitHash, ts, height);
  return true;
}

interface CanaryRow {
  id: string;
  maker_id: string;
  commit_hash: string;
  committed_at: number;
  status: string;
}

export function canaryRevealProblem(db: DatabaseSync, op: CanaryReveal, atSec: number): string | null {
  if (!humanRulesActive(db)) return 'test cases start with the proof-of-human rules';
  const c = db.prepare('SELECT * FROM canaries WHERE id = ?').get(op.canaryId) as CanaryRow | undefined;
  if (!c) return `test case not found: ${op.canaryId}`;
  if (c.maker_id !== op.accountId) return 'only the maker can open its test case';
  if (c.status !== 'committed') return c.status === 'expired' ? 'this test case expired unopened' : 'this test case is already open';
  if (atSec > Number(c.committed_at) + CANARY_REVEAL_DAYS * DAY_SEC) return 'this test case expired unopened';
  if (canaryCommitHash(op.kind, op.subjectId, op.otherId, op.salt) !== c.commit_hash) return 'this is not what the test case sealed';
  for (const id of [op.subjectId, ...(op.otherId ? [op.otherId] : [])]) {
    if (!getAccount(db, id)?.isActive) return `account ${id} is not an open account`;
    const held = courtHoldProblem(db, id);
    if (held) return held;
  }
  return null;
}

/** Applies the reveal; returns review panels the closing accounts had open, or null when it did not apply. */
export function applyCanaryReveal(db: DatabaseSync, op: CanaryReveal, ts: number, height: number): string[] | null {
  if (canaryRevealProblem(db, op, ts) !== null) return null;
  const c = db.prepare('SELECT * FROM canaries WHERE id = ?').get(op.canaryId) as unknown as CanaryRow;
  const since = Number(c.committed_at);
  db.prepare("UPDATE canaries SET status = 'revealed', kind = ?, subject_id = ?, other_id = ?, revealed_at = ?, revealed_height = ? WHERE id = ?").run(
    op.kind,
    op.subjectId,
    op.otherId,
    ts,
    height,
    op.canaryId,
  );
  const grade = db.prepare(
    `INSERT INTO canary_grades (canary_id, ref, miner_account_id, passed, graded_at, graded_height) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(canary_id, ref) DO NOTHING`,
  );
  if (op.kind === 'pair') {
    const [a, b] = op.subjectId < op.otherId! ? [op.subjectId, op.otherId!] : [op.otherId!, op.subjectId];
    // Every answer a drawn miner gave on a pair check of these two, asked
    // for after the seal: "one person" is right.
    const answers = db
      .prepare(
        `SELECT s.subject, s.account_id, s.verdict FROM review_seats s JOIN review_draws d ON d.subject = s.subject
           JOIN flags f ON f.id = d.flag_id
          WHERE d.kind = 'pair' AND d.opened_at >= ? AND s.verdict IS NOT NULL
            AND ((f.target_id = ? AND f.other_id = ?) OR (f.target_id = ? AND f.other_id = ?))
          ORDER BY s.subject, s.seat`,
      )
      .all(since, a, b, b, a) as Array<{ subject: string; account_id: string; verdict: string }>;
    for (const r of answers) grade.run(op.canaryId, `${r.subject}:${r.account_id}`, r.account_id, r.verdict === 'one' ? 1 : 0, ts, height);
  } else {
    const mark = getNumberParam(db, 'flag.pass_mark');
    const reviews = db
      .prepare(
        `SELECT pr.id, pr.score, m.account_id FROM panel_reviews pr JOIN verification_panels p ON p.id = pr.panel_id
           JOIN miners m ON m.id = pr.miner_id
          WHERE p.account_id = ? AND p.created_at >= ? ORDER BY pr.id`,
      )
      .all(op.subjectId, since) as Array<{ id: string; score: number; account_id: string }>;
    for (const r of reviews) {
      const passed = op.kind === 'fake' ? Number(r.score) < mark : Number(r.score) >= mark;
      grade.run(op.canaryId, r.id, r.account_id, passed ? 1 : 0, ts, height);
    }
  }
  const closed: string[] = [];
  for (const id of [op.subjectId, ...(op.otherId ? [op.otherId] : [])]) {
    if (getAccount(db, id)?.isActive) closed.push(...closeForGood(db, id, 'a test account, now revealed', `canary:${op.canaryId}:close`, ts, height));
    // Flagging a test account finds nothing real: a finder share stops paying.
    db.prepare("UPDATE findings SET cap = paid WHERE kind = 'flag' AND id IN (SELECT id FROM flags WHERE target_id = ? OR other_id = ?)").run(id, id);
  }
  return closed;
}

/** Every block: sealed tests past their time to open expire. */
export function expireCanaries(db: DatabaseSync, ts: number): void {
  db.prepare("UPDATE canaries SET status = 'expired' WHERE status = 'committed' AND committed_at < ?").run(ts - CANARY_REVEAL_DAYS * DAY_SEC);
}

export interface CanaryRecord {
  /** Graded checks counted (the last canary.window at most). */
  graded: number;
  passed: number;
  window: number;
  /** Pass rate over `graded`, or null with none. */
  rate: number | null;
  /** Meets Tier 2's test-case bar: fewer than `window` graded, or a rate at or above mining.tier2_canary_pass_rate. */
  passing: boolean;
}

export function canaryRecord(db: DatabaseSync, minerAccountId: string): CanaryRecord {
  const window = Math.round(getNumberParam(db, 'canary.window'));
  const rows = db
    .prepare('SELECT passed FROM canary_grades WHERE miner_account_id = ? ORDER BY graded_height DESC, canary_id DESC, ref DESC LIMIT ?')
    .all(minerAccountId, window) as Array<{ passed: number }>;
  const passed = rows.filter((r) => Number(r.passed) === 1).length;
  const rate = rows.length === 0 ? null : passed / rows.length;
  const passing = rows.length < window || (rate !== null && rate >= getNumberParam(db, 'mining.tier2_canary_pass_rate'));
  return { graded: rows.length, passed, window, rate, passing };
}
