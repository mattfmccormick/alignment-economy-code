// Leads: pairs and rings worth a look, ranked by how many signals they trip
// (plan, section 4). There is no hidden score: each lead lists the signals it
// tripped with their numbers, and the order is simply how many.
//
// A lead is a reason for a miner to look closer. It never changes a score,
// pauses an account or opens a flag; only signed operations do that. Families
// share recipients, places and timing, so many leads are two real people.
//
// Pairs are never compared all against all. Candidates come from three places:
//   - direct transfers (A paid B or B paid A in the window);
//   - shared recipients, leaving out popular ones (paid by more than
//     HUB_MIN_SENDERS accounts), so one busy shop does not pair every customer;
//   - shared reviewers, for accounts created within a day of each other.
// A candidate is a lead when it has a direct transfer plus one more signal, or
// shares at least 5 recipients at an overlap ratio of 0.5 or more, or shares a
// reviewer and was created within 24 hours of the other.
//
// Rings: any account that 5 or more feeders (ring-report.ts) send most of their
// daily points to.

import type { DatabaseSync } from 'node:sqlite';
import {
  DAY_SEC,
  ambientOf,
  asOf,
  chainNow,
  evidenceHashesOf,
  flowsBy,
  hourOfWeekHistogram,
  pairKey,
  paymentsOf,
  timedSends,
  windowOf,
  type Flow,
  type Payment,
  type Place,
  type WindowDays,
} from './common.js';
import { correlation, expectedNearSimultaneous, inPersonMeetings, nearSimultaneous, overlap } from './pair-report.js';
import { feederTarget } from './ring-report.js';

/** A recipient paid by more accounts than this is popular: left out when looking for candidate pairs. */
export const HUB_MIN_SENDERS = 50;
/** A collector with this many feeders is a ring lead. */
export const RING_MIN_FEEDERS = 5;
/** Shared recipients that make a lead by themselves: at least this many, at this overlap ratio or more. */
export const SHARED_RECIPIENTS_MIN = 5;
export const SHARED_RECIPIENTS_RATIO = 0.5;
/** Created within this many seconds of each other. */
export const CREATED_CLOSE_SEC = DAY_SEC;
/** Near-simultaneous sends count as a signal from this many, at this many times what chance gives. */
export const NEAR_SIMULTANEOUS_MIN = 3;
export const NEAR_SIMULTANEOUS_TIMES_EXPECTED = 3;
/** The same weekly pattern: a correlation this high, with this many timed sends each. */
export const SAME_PATTERN_CORRELATION = 0.8;
export const SAME_PATTERN_MIN_SENDS = 10;
/** Bounds on the work and the answer. */
export const MAX_CANDIDATE_PAIRS = 50_000;
export const MAX_PAIR_LEADS = 100;

export type LeadSignalName =
  | 'directTransfer'
  | 'sharedRecipients'
  | 'sharedReviewers'
  | 'createdClose'
  | 'vouchEachOther'
  | 'sharedVouchers'
  | 'sharedEvidenceFile'
  | 'sameSpaceSameDay'
  | 'nearSimultaneous'
  | 'sameWeeklyPattern'
  | 'seenTogether';

/**
 * One tripped signal and its number: payments, accounts, days or times for the
 * counts; seconds for createdClose; the correlation for sameWeeklyPattern.
 * `ratio` is the overlap ratio of shared recipients; `expected` what chance
 * gives for near-simultaneous sends.
 */
export interface LeadSignal {
  signal: LeadSignalName;
  value: number;
  ratio?: number;
  expected?: number;
}

export interface PairLead {
  a: string;
  b: string;
  signals: LeadSignal[];
  signalCount: number;
  /** Counter-evidence, shown and never counted: paid in person at two different places within 10 minutes. */
  seenApart: number;
}

export interface RingLead {
  collectorId: string;
  feederCount: number;
  feederIds: string[];
}

export interface Leads {
  asOf: ReturnType<typeof asOf>;
  pairs: PairLead[];
  /** Pair leads found, before the list was cut to MAX_PAIR_LEADS. */
  pairLeadCount: number;
  rings: RingLead[];
  looked: {
    candidatePairs: number;
    /** Popular recipients left out of candidate generation. */
    popularRecipients: number;
    /** True when candidate generation stopped at MAX_CANDIDATE_PAIRS. */
    truncated: boolean;
  };
}

interface AccountRow {
  id: string;
  type: string;
  is_active: number;
  created_at: number;
}

export function leads(db: DatabaseSync, days: WindowDays): Leads {
  const now = chainNow(db);
  const w = windowOf(now, days);

  const accounts = db.prepare('SELECT id, type, is_active, created_at FROM accounts ORDER BY id').all() as unknown as AccountRow[];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const person = (id: string) => {
    const a = byId.get(id);
    return a !== undefined && a.type === 'individual' && a.is_active === 1;
  };

  // What every account sent in the window, by recipient, and who paid each recipient.
  const sentFlows = new Map<string, Map<string, Flow>>();
  const sendersOf = new Map<string, Set<string>>();
  for (const a of accounts) {
    const sent = paymentsOf(db, a.id, 'from', w);
    if (sent.length === 0) continue;
    const flows = flowsBy(sent, 'to');
    sentFlows.set(a.id, flows);
    for (const to of flows.keys()) {
      const s = sendersOf.get(to) ?? new Set<string>();
      s.add(a.id);
      sendersOf.set(to, s);
    }
  }

  // Rings.
  const feedersOf = new Map<string, string[]>();
  for (const [id, flows] of sentFlows) {
    const target = feederTarget(flows);
    if (!target || target.to === id) continue;
    feedersOf.set(target.to, [...(feedersOf.get(target.to) ?? []), id]);
  }
  const rings: RingLead[] = [...feedersOf.entries()]
    .filter(([c, f]) => f.length >= RING_MIN_FEEDERS && byId.get(c)?.is_active === 1)
    .map(([collectorId, f]) => ({ collectorId, feederCount: f.length, feederIds: [...f].sort() }))
    .sort((x, y) => y.feederCount - x.feederCount || (x.collectorId < y.collectorId ? -1 : 1));

  // Reviews (all time) and vouches in force.
  const reviewersOf = new Map<string, Set<string>>();
  const reviewedBy = new Map<string, Set<string>>();
  for (const r of db
    .prepare(
      `SELECT DISTINCT m.account_id AS reviewer, p.account_id AS reviewed
       FROM panel_reviews r JOIN verification_panels p ON p.id = r.panel_id JOIN miners m ON m.id = r.miner_id
       ORDER BY reviewer, reviewed`,
    )
    .all() as Array<{ reviewer: string; reviewed: string }>) {
    reviewersOf.set(r.reviewed, (reviewersOf.get(r.reviewed) ?? new Set()).add(r.reviewer));
    reviewedBy.set(r.reviewer, (reviewedBy.get(r.reviewer) ?? new Set()).add(r.reviewed));
  }
  const vouchedBy = new Map<string, Set<string>>();
  for (const v of db.prepare('SELECT voucher_id, vouched_id FROM vouches WHERE is_active = 1').all() as Array<{ voucher_id: string; vouched_id: string }>) {
    vouchedBy.set(v.vouched_id, (vouchedBy.get(v.vouched_id) ?? new Set()).add(v.voucher_id));
  }

  // Candidate pairs.
  const candidates = new Set<string>();
  let truncated = false;
  const add = (x: string, y: string) => {
    if (x === y || !person(x) || !person(y)) return;
    const key = pairKey(x, y);
    if (candidates.has(key)) return;
    if (candidates.size >= MAX_CANDIDATE_PAIRS) { truncated = true; return; }
    candidates.add(key);
  };
  for (const from of [...sentFlows.keys()].sort()) for (const to of [...sentFlows.get(from)!.keys()].sort()) add(from, to);
  let popularRecipients = 0;
  for (const to of [...sendersOf.keys()].sort()) {
    const senders = [...sendersOf.get(to)!].sort();
    if (senders.length > HUB_MIN_SENDERS) { popularRecipients++; continue; }
    for (let i = 0; i < senders.length; i++) for (let j = i + 1; j < senders.length; j++) add(senders[i], senders[j]);
  }
  for (const reviewer of [...reviewedBy.keys()].sort()) {
    const made = [...reviewedBy.get(reviewer)!]
      .filter((id) => byId.has(id))
      .sort((x, y) => byId.get(x)!.created_at - byId.get(y)!.created_at || (x < y ? -1 : 1));
    for (let i = 0; i < made.length; i++) {
      for (let j = i + 1; j < made.length && byId.get(made[j])!.created_at - byId.get(made[i])!.created_at <= CREATED_CLOSE_SEC; j++) add(made[i], made[j]);
    }
  }

  // Per-account data that only some candidates need, read once each.
  const sentOf = cached((id) => paymentsOf(db, id, 'from', w));
  const evidenceOf = cached((id) => evidenceHashesOf(db, id));
  const daySpacesOf = cached((id) => ambientOf(db, id, w).daySpaces);
  const places = new Map<string, Place[]>();

  const found: PairLead[] = [];
  for (const key of [...candidates].sort()) {
    const [a, b] = key.split('|');
    const cheap: LeadSignal[] = [];

    const direct = (sentFlows.get(a)?.get(b)?.count ?? 0) + (sentFlows.get(b)?.get(a)?.count ?? 0);
    const ov = overlap(sentFlows.get(a) ?? new Map(), sentFlows.get(b) ?? new Map(), [a, b]);
    const sharedRecipients = ov.count >= SHARED_RECIPIENTS_MIN && (ov.overlapRatio ?? 0) >= SHARED_RECIPIENTS_RATIO;
    if (sharedRecipients) cheap.push({ signal: 'sharedRecipients', value: ov.count, ratio: ov.overlapRatio ?? 0 });
    const sharedReviewers = intersect(reviewersOf.get(a), reviewersOf.get(b));
    if (sharedReviewers > 0) cheap.push({ signal: 'sharedReviewers', value: sharedReviewers });
    const gap = Math.abs(byId.get(a)!.created_at - byId.get(b)!.created_at);
    if (gap <= CREATED_CLOSE_SEC) cheap.push({ signal: 'createdClose', value: gap });
    if (vouchedBy.get(a)?.has(b) || vouchedBy.get(b)?.has(a)) cheap.push({ signal: 'vouchEachOther', value: 1 });
    const sharedVouchers = intersect(vouchedBy.get(a), vouchedBy.get(b));
    if (sharedVouchers > 0) cheap.push({ signal: 'sharedVouchers', value: sharedVouchers });
    const sharedEvidence = intersect(evidenceOf(a), evidenceOf(b));
    if (sharedEvidence > 0) cheap.push({ signal: 'sharedEvidenceFile', value: sharedEvidence });
    const sameSpaceDays = intersect(daySpacesOf(a), daySpacesOf(b));
    if (sameSpaceDays > 0) cheap.push({ signal: 'sameSpaceSameDay', value: sameSpaceDays });

    const byRule = sharedRecipients || (sharedReviewers > 0 && gap <= CREATED_CLOSE_SEC);
    // Without a direct transfer, only the two rules above can make a lead.
    if (!byRule && direct === 0) continue;

    // Timing and in-person signals: only for pairs that are, or may yet be, leads.
    const timedA = timedSends(sentOf(a));
    const timedB = timedSends(sentOf(b));
    const timing = timingSignals(timedA, timedB, days);
    const meetings = inPersonMeetings(db, [a, b], sentOf(a), sentOf(b), places);
    const others = [...cheap, ...timing, ...(meetings.together > 0 ? [{ signal: 'seenTogether' as const, value: meetings.together }] : [])];

    if (!byRule && others.length === 0) continue;
    const signals = direct > 0 ? [{ signal: 'directTransfer' as const, value: direct }, ...others] : others;
    found.push({ a, b, signals, signalCount: signals.length, seenApart: meetings.apart });
  }
  found.sort((x, y) => y.signalCount - x.signalCount || (pairKey(x.a, x.b) < pairKey(y.a, y.b) ? -1 : 1));

  return {
    asOf: asOf(now, w),
    pairs: found.slice(0, MAX_PAIR_LEADS),
    pairLeadCount: found.length,
    rings,
    looked: { candidatePairs: candidates.size, popularRecipients, truncated },
  };
}

function timingSignals(timedA: Payment[], timedB: Payment[], days: WindowDays): LeadSignal[] {
  const out: LeadSignal[] = [];
  const histA = hourOfWeekHistogram(timedA);
  const histB = hourOfWeekHistogram(timedB);
  const near = nearSimultaneous(timedA.map((p) => p.sentAt), timedB.map((p) => p.sentAt));
  const expected = expectedNearSimultaneous(histA, histB, days);
  if (near >= NEAR_SIMULTANEOUS_MIN && near >= NEAR_SIMULTANEOUS_TIMES_EXPECTED * expected) {
    out.push({ signal: 'nearSimultaneous', value: near, expected });
  }
  if (timedA.length >= SAME_PATTERN_MIN_SENDS && timedB.length >= SAME_PATTERN_MIN_SENDS) {
    const r = correlation(histA, histB);
    if (r !== null && r >= SAME_PATTERN_CORRELATION) out.push({ signal: 'sameWeeklyPattern', value: r });
  }
  return out;
}

function intersect<T>(x: Set<T> | undefined, y: Set<T> | undefined): number {
  if (!x || !y) return 0;
  let n = 0;
  for (const v of x) if (y.has(v)) n++;
  return n;
}

function cached<T>(load: (id: string) => T): (id: string) => T {
  const memo = new Map<string, T>();
  return (id) => {
    if (!memo.has(id)) memo.set(id, load(id));
    return memo.get(id)!;
  };
}
