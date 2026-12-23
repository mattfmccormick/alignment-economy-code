// Pair report: everything two accounts have in common over a window (plan,
// section 4, with changes 2 and 3). Read-only; see common.ts for time and
// standing orders.

import type { DatabaseSync } from 'node:sqlite';
import {
  IN_PERSON_GAP_SEC,
  NEAR_SIMULTANEOUS_SEC,
  accountBrief,
  ambientOf,
  asOf,
  chainNow,
  differentPlaces,
  evidenceHashesOf,
  flowsBy,
  hourOfWeekHistogram,
  paymentsOf,
  placesOf,
  reviewerSet,
  round2,
  round4,
  share,
  sumAmount,
  timedSends,
  vouchesOf,
  windowOf,
  type AccountBrief,
  type Flow,
  type Payment,
  type Place,
  type WindowDays,
} from './common.js';

/** How many shared counterparties a pair report lists. */
const TOP_SHARED = 10;

/** Counterparties two accounts share: how many, the overlap ratio, and the biggest ones. */
export interface Overlap {
  count: number;
  /** Shared divided by everyone either one dealt with (0 to 1). */
  overlapRatio: number | null;
  aCount: number;
  bCount: number;
  top: Array<{ accountId: string; a: string; b: string }>;
}

export interface PairReport {
  a: AccountBrief;
  b: AccountBrief;
  asOf: ReturnType<typeof asOf>;
  aToB: { count: number; amount: string };
  bToA: { count: number; amount: string };
  /** Share of what each one sent that went to the other. */
  shareOfOutflow: { a: number | null; b: number | null };
  sharedRecipients: Overlap;
  sharedSenders: Overlap;
  /** Miners (by account) who scored both. */
  sharedReviewers: string[];
  /** Accounts with an active vouch for both. */
  sharedVouchers: string[];
  vouchEachOther: boolean;
  /** Evidence files (by hash) both accounts' review requests used. */
  sharedEvidenceFile: number;
  /** Spaces both spent time in, and (day, space) pairs both tagged. */
  sharedSpaces: number;
  sameSpaceSameDay: number;
  createdGapSeconds: number;
  /** How many sends the timing fields rest on, for each. */
  timedSends: { a: number; b: number };
  /** Pearson correlation of the two hour-of-week patterns (-1 to 1); null without enough sends. */
  hourOfWeekCorrelation: number | null;
  /** Sends by both within a minute of each other, matched one to one. */
  nearSimultaneous: number;
  /** What two independent accounts with these hour-of-week patterns would show by chance. */
  expectedNearSimultaneous: number;
  /** In-person payments by each within 10 minutes at two known, different places. */
  seenApart: number;
  /** In-person payments by each within 10 minutes with the same receiver. */
  seenTogether: number;
}

/** The report, or null when either account is not on the chain. */
export function pairReport(db: DatabaseSync, aId: string, bId: string, days: WindowDays): PairReport | null {
  const a = accountBrief(db, aId);
  const b = accountBrief(db, bId);
  if (!a || !b) return null;
  const now = chainNow(db);
  const w = windowOf(now, days);

  const sentA = paymentsOf(db, aId, 'from', w);
  const sentB = paymentsOf(db, bId, 'from', w);
  const recvA = paymentsOf(db, aId, 'to', w);
  const recvB = paymentsOf(db, bId, 'to', w);

  const aToB = sentA.filter((p) => p.to === bId);
  const bToA = sentB.filter((p) => p.to === aId);

  const timedA = timedSends(sentA);
  const timedB = timedSends(sentB);
  const histA = hourOfWeekHistogram(timedA);
  const histB = hourOfWeekHistogram(timedB);

  const reviewersA = reviewerSet(db, aId);
  const sharedReviewers = [...reviewerSet(db, bId)].filter((r) => reviewersA.has(r)).sort();

  const vouchA = vouchesOf(db, aId);
  const vouchB = vouchesOf(db, bId);
  const sharedVouchers = [...vouchB.by].filter((v) => vouchA.by.has(v)).sort();

  const evidenceA = evidenceHashesOf(db, aId);
  const sharedEvidence = [...evidenceHashesOf(db, bId)].filter((h) => evidenceA.has(h)).length;

  const ambientA = ambientOf(db, aId, w);
  const ambientB = ambientOf(db, bId, w);

  const meetings = inPersonMeetings(db, [aId, bId], sentA, sentB, new Map());

  return {
    a,
    b,
    asOf: asOf(now, w),
    aToB: { count: aToB.length, amount: sumAmount(aToB).toString() },
    bToA: { count: bToA.length, amount: sumAmount(bToA).toString() },
    shareOfOutflow: { a: share(sumAmount(aToB), sumAmount(sentA)), b: share(sumAmount(bToA), sumAmount(sentB)) },
    sharedRecipients: overlap(flowsBy(sentA, 'to'), flowsBy(sentB, 'to'), [aId, bId]),
    sharedSenders: overlap(flowsBy(recvA, 'from'), flowsBy(recvB, 'from'), [aId, bId]),
    sharedReviewers,
    sharedVouchers,
    vouchEachOther: vouchA.for.has(bId) || vouchB.for.has(aId),
    sharedEvidenceFile: sharedEvidence,
    sharedSpaces: [...ambientB.minutes.keys()].filter((s) => ambientA.minutes.has(s)).length,
    sameSpaceSameDay: [...ambientB.daySpaces].filter((k) => ambientA.daySpaces.has(k)).length,
    createdGapSeconds: Math.abs(a.createdAt - b.createdAt),
    timedSends: { a: timedA.length, b: timedB.length },
    hourOfWeekCorrelation: correlation(histA, histB),
    nearSimultaneous: nearSimultaneous(timedA.map((p) => p.sentAt), timedB.map((p) => p.sentAt)),
    expectedNearSimultaneous: expectedNearSimultaneous(histA, histB, days),
    seenApart: meetings.apart,
    seenTogether: meetings.together,
  };
}

/**
 * The counterparties both maps hold, leaving out the two accounts themselves
 * (A paying B is a direct transfer, not a shared recipient).
 */
export function overlap(a: Map<string, Flow>, b: Map<string, Flow>, leaveOut: string[]): Overlap {
  const keysA = [...a.keys()].filter((k) => !leaveOut.includes(k));
  const keysB = new Set([...b.keys()].filter((k) => !leaveOut.includes(k)));
  const shared = keysA.filter((k) => keysB.has(k));
  const union = new Set([...keysA, ...keysB]).size;
  const top = shared
    .map((k) => ({ accountId: k, a: a.get(k)!.amount, b: b.get(k)!.amount }))
    .sort((x, y) => {
      const sx = x.a + x.b;
      const sy = y.a + y.b;
      return sx === sy ? (x.accountId < y.accountId ? -1 : 1) : sx > sy ? -1 : 1;
    })
    .slice(0, TOP_SHARED)
    .map((t) => ({ accountId: t.accountId, a: t.a.toString(), b: t.b.toString() }));
  return { count: shared.length, overlapRatio: share(shared.length, union), aCount: keysA.length, bCount: keysB.size, top };
}

/**
 * Sends by both within NEAR_SIMULTANEOUS_SEC of each other, each send used at
 * most once. Both lists sorted ascending; walking them together finds the
 * largest such matching.
 */
export function nearSimultaneous(a: number[], b: number[]): number {
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  let i = 0;
  let j = 0;
  let n = 0;
  while (i < x.length && j < y.length) {
    if (Math.abs(x[i] - y[j]) <= NEAR_SIMULTANEOUS_SEC) { n++; i++; j++; } else if (x[i] < y[j]) i++; else j++;
  }
  return n;
}

/**
 * What chance alone would give two independent accounts that send at these
 * hours of the week. Within one hour-of-week slot (that hour, in each week of
 * the window), two sends at random times land within a minute of each other
 * with chance 2 x 60 / (weeks x 3,600). Summed over the slots, capped at the
 * smaller number of sends.
 */
export function expectedNearSimultaneous(histA: number[], histB: number[], days: number): number {
  const weeks = days / 7;
  let e = 0;
  for (let h = 0; h < 168; h++) e += (histA[h] * histB[h] * 2 * NEAR_SIMULTANEOUS_SEC) / (weeks * 3600);
  const cap = Math.min(histA.reduce((s, v) => s + v, 0), histB.reduce((s, v) => s + v, 0));
  return round2(Math.min(e, cap));
}

/** Pearson correlation of two hour-of-week patterns; null when either is flat (no or uniform sends). */
export function correlation(x: number[], y: number[]): number | null {
  const n = x.length;
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (y[i] - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return round4(sxy / Math.sqrt(sxx * syy));
}

/**
 * In-person payments by A and by B within IN_PERSON_GAP_SEC of each other
 * (pairs of payments). Seen together: the same receiver. Seen apart: the two
 * receivers' registered places are known and different (plan, change 3); a
 * receiver with no registered place, or the same place, counts for nothing.
 * Payments between A and B themselves are neither.
 */
export function inPersonMeetings(
  db: DatabaseSync,
  pair: [string, string],
  sentA: Payment[],
  sentB: Payment[],
  places: Map<string, Place[]>,
): { apart: number; together: number } {
  const inA = sentA.filter((p) => p.inPerson && !pair.includes(p.to));
  const inB = sentB.filter((p) => p.inPerson && !pair.includes(p.to));
  let apart = 0;
  let together = 0;
  for (const x of inA) {
    for (const y of inB) {
      if (Math.abs(x.sentAt - y.sentAt) > IN_PERSON_GAP_SEC) continue;
      if (x.to === y.to) together++;
      else if (differentPlaces(placesOf(db, x.to, places), placesOf(db, y.to, places))) apart++;
    }
  }
  return { apart, together };
}
