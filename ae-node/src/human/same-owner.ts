// Two-key proofs and the leak count (rules 2026-12-23.1, package 8 and
// change 1 of docs/proof-of-human-plan.md).
//
// Anyone holding both keys can prove two accounts have one owner: both sign
// one message. The only fully objective evidence there is, so it is also how
// the leak is measured (GET /api/v1/insights/leak).
//
// The newer account closes for good (human/close.ts). Out of the older
// account's earned points the chain takes back what the newer paid it, less
// what the older paid the newer (never below zero, never more than it holds),
// and burns it. The sender earns a finder share only when the newer account
// held a passing score for leak.bounty_min_days, capped at half of what was
// taken back (and at the flag deposit), so turning yourself in never pays.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { humanRulesActive, DAY_SEC } from './rules.js';
import { humanOpId, type SameOwnerProof } from './legacy-operations.js';
import { burnEarned } from './ledger.js';
import { closeForGood, courtHoldProblem } from './close.js';
import { flagDeposit, newerOf, recordFinding } from './flags.js';

export function sameOwnerProblem(db: DatabaseSync, op: SameOwnerProof): string | null {
  if (!humanRulesActive(db)) return 'two-key proofs start with the proof-of-human rules';
  const older = getAccount(db, op.olderId);
  const newer = getAccount(db, op.newerId);
  if (!older || !newer) return 'both accounts must be on this chain';
  if (!newer.isActive) return 'the newer account is already closed';
  if (newerOf(db, op.olderId, op.newerId).newer !== op.newerId) return 'newerId must name the account made later';
  if (!getAccount(db, op.accountId)?.isActive) return 'the sending account is not an open account';
  if (db.prepare('SELECT 1 FROM same_owner_proofs WHERE newer_id = ?').get(op.newerId)) return 'this account was already proven a second account';
  // The take-back moves the older account's earned points; the close burns the newer's.
  return courtHoldProblem(db, op.newerId) ?? courtHoldProblem(db, op.olderId);
}

/**
 * What `from` paid `to`, by payment, standing order, or a flag deposit that went
 * to the account flagged (a flag passed or taken back), as far as this chain's
 * blocks record. Only what is in a block counts: the transactions table also
 * holds this computer's own payments still waiting for one, which differ from
 * computer to computer. A chain restarted from a continuation file starts the
 * payment history empty (it carries state, not history), the same on every
 * computer. Supportive and ambient tag payouts to a product or space the other
 * account owns are not counted (a known limit: at most 158.4 points a day).
 */
function netPaid(db: DatabaseSync, from: string, to: string): bigint {
  let total = 0n;
  for (const r of db
    .prepare(
      `SELECT net_amount FROM transactions WHERE "from" = ? AND "to" = ? AND block_number IS NOT NULL AND applied = 1
       UNION ALL
       SELECT net_amount FROM standing_payments WHERE from_id = ? AND to_id = ?
       UNION ALL
       SELECT paid_to_target AS net_amount FROM flags WHERE flagger_id = ? AND target_id = ? AND paid_to_target <> '0'
       UNION ALL
       SELECT paid_to_other AS net_amount FROM flags WHERE flagger_id = ? AND other_id = ? AND paid_to_other <> '0'`,
    )
    .all(from, to, from, to, from, to, from, to) as Array<{ net_amount: string }>) {
    total += BigInt(r.net_amount);
  }
  return total;
}

/** Days the account has held a passing score without a break: since its first passing review after its last failing one. */
function passedDays(db: DatabaseSync, accountId: string, ts: number): number {
  const mark = getNumberParam(db, 'flag.pass_mark');
  const r = db
    .prepare(
      `SELECT MIN(completed_at) AS t FROM verification_panels
        WHERE account_id = ? AND status = 'complete' AND median_score >= ?
          AND completed_at > COALESCE((SELECT MAX(completed_at) FROM verification_panels
                                        WHERE account_id = ? AND status = 'complete' AND median_score < ?), -1)`,
    )
    .get(accountId, mark, accountId, mark) as { t: number | null };
  return r.t === null ? 0 : Math.max(0, Math.floor((ts - Number(r.t)) / DAY_SEC));
}

function reviewersOf(db: DatabaseSync, accountId: string): string[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT m.account_id FROM panel_reviews pr JOIN verification_panels p ON p.id = pr.panel_id JOIN miners m ON m.id = pr.miner_id
          WHERE p.account_id = ? AND p.status = 'complete' ORDER BY m.account_id`,
      )
      .all(accountId) as Array<{ account_id: string }>
  ).map((r) => r.account_id);
}

function evidenceKinds(db: DatabaseSync, accountId: string): string[] {
  const kinds: string[] = [];
  if (db.prepare("SELECT 1 FROM verification_panels WHERE account_id = ? AND status = 'complete' AND evidence_hashes IS NOT NULL LIMIT 1").get(accountId)) {
    kinds.push('files');
  }
  if (db.prepare('SELECT 1 FROM meetings WHERE person_id = ? LIMIT 1').get(accountId)) kinds.push('meeting');
  if (db.prepare('SELECT 1 FROM vouches WHERE vouched_id = ? LIMIT 1').get(accountId)) kinds.push('vouch');
  if (kinds.length === 0) kinds.push('none recorded');
  return kinds;
}

/** Applies the proof; returns review panels the closing account had open, or null when it did not apply. */
export function applySameOwnerProof(db: DatabaseSync, op: SameOwnerProof, ts: number, height: number): string[] | null {
  if (sameOwnerProblem(db, op) !== null) return null;
  const id = humanOpId(op, chainDomain(db), 'human.sameowner.v1');
  const newer = getAccount(db, op.newerId)!;
  const older = getAccount(db, op.olderId)!;
  const owed = netPaid(db, op.newerId, op.olderId) - netPaid(db, op.olderId, op.newerId);
  const takeBack = owed <= 0n ? 0n : owed < older.earnedBalance ? owed : older.earnedBalance;
  const burned = burnEarned(db, op.olderId, takeBack, `same-owner:${id}:take-back`, ts);
  const ageDays = Math.max(0, Math.floor((ts - newer.createdAt) / DAY_SEC));
  const passed = passedDays(db, op.newerId, ts);
  const reviewers = reviewersOf(db, op.newerId);
  const evidence = evidenceKinds(db, op.newerId);
  const closed = closeForGood(db, op.newerId, 'proven a second account', `same-owner:${id}:close`, ts, height);
  db.prepare(
    `INSERT INTO same_owner_proofs (id, older_id, newer_id, prover_id, proved_at, height, newer_age_days, passed_days, reviewers, evidence, clawback)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, op.olderId, op.newerId, op.accountId, ts, height, ageDays, passed, JSON.stringify(reviewers), JSON.stringify(evidence), burned.toString());
  if (passed >= getNumberParam(db, 'leak.bounty_min_days')) {
    const half = burned / 2n;
    const deposit = flagDeposit(db);
    recordFinding(db, id, 'proof', op.accountId, half < deposit ? half : deposit, ts, height);
  }
  return closed;
}

export interface LeakMonth {
  month: string;
  proofs: number;
  byEvidence: Record<string, number>;
  byReviewer: Record<string, number>;
  medianAgeDays: number | null;
}

/** Proofs per month (UTC, by block time), by kind of evidence the second account used and by who reviewed it. */
export function leakReport(db: DatabaseSync): { total: number; months: LeakMonth[] } {
  const rows = db.prepare('SELECT proved_at, newer_age_days, reviewers, evidence FROM same_owner_proofs ORDER BY proved_at').all() as Array<{
    proved_at: number;
    newer_age_days: number;
    reviewers: string;
    evidence: string;
  }>;
  const months = new Map<string, { proofs: number; byEvidence: Record<string, number>; byReviewer: Record<string, number>; ages: number[] }>();
  for (const r of rows) {
    const month = new Date(Number(r.proved_at) * 1000).toISOString().slice(0, 7);
    const m = months.get(month) ?? { proofs: 0, byEvidence: {}, byReviewer: {}, ages: [] };
    m.proofs++;
    m.ages.push(Number(r.newer_age_days));
    for (const e of JSON.parse(r.evidence) as string[]) m.byEvidence[e] = (m.byEvidence[e] ?? 0) + 1;
    for (const a of JSON.parse(r.reviewers) as string[]) m.byReviewer[a] = (m.byReviewer[a] ?? 0) + 1;
    months.set(month, m);
  }
  return {
    total: rows.length,
    months: [...months.entries()].map(([month, m]) => {
      const ages = [...m.ages].sort((a, b) => a - b);
      return { month, proofs: m.proofs, byEvidence: m.byEvidence, byReviewer: m.byReviewer, medianAgeDays: ages.length ? ages[Math.floor(ages.length / 2)] : null };
    }),
  };
}
