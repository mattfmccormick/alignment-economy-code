// Ring report: the accounts that feed one collecting account (plan, section 4).
// A feeder sends most of its daily points to the collector: the collector is
// its single biggest daily-point recipient and gets at least half of that
// spending. Many feeders around one collector is the shape of a farm of fake
// accounts passing their daily points to one real one. It is also the shape of
// a family paying one shared account, so it is a reason to look, nothing more.

import type { DatabaseSync } from 'node:sqlite';
import {
  accountBrief,
  ageDays,
  asOf,
  chainNow,
  flowsBy,
  paymentsOf,
  reviewerSet,
  share,
  sumAmount,
  windowOf,
  type AccountBrief,
  type Flow,
  type WindowDays,
} from './common.js';

/** A feeder sends at least this share of its daily-point spending to the collector. */
export const FEEDER_SHARE = 0.5;

export interface Feeder {
  accountId: string;
  createdAt: number;
  ageDays: number;
  percentHuman: number;
  /** How many different accounts it paid in the window. */
  recipients: number;
  reviewers: string[];
  dailySpent: string;
  sentToCollector: string;
  shareToCollector: number;
}

export interface RingReport {
  collector: AccountBrief;
  asOf: ReturnType<typeof asOf>;
  inflow: { count: number; amount: string };
  feeders: Feeder[];
  feederCount: number;
  /** Share of everything the collector received that came from its feeders. */
  feederShareOfInflow: number | null;
  /** Reviewers who scored two or more of the feeders, most first. */
  feedersShareReviewer: Array<{ accountId: string; feeders: number }>;
  /** Hours from the first feeder's creation to the last one's; null with fewer than two feeders. */
  feedersCreatedWithinHours: number | null;
}

/**
 * Whose feeder an account is, from what it sent in the window: its single
 * biggest daily-point recipient when that one got at least FEEDER_SHARE of its
 * daily-point spending. A tie for biggest makes it nobody's feeder.
 */
export function feederTarget(sent: Map<string, Flow>): { to: string; share: number } | null {
  let total = 0n;
  let best: string | null = null;
  let bestAmount = 0n;
  let tied = false;
  for (const [to, f] of sent) {
    if (f.daily <= 0n) continue;
    total += f.daily;
    if (f.daily > bestAmount) { best = to; bestAmount = f.daily; tied = false; } else if (f.daily === bestAmount) tied = true;
  }
  if (best === null || tied) return null;
  const s = share(bestAmount, total)!;
  return s >= FEEDER_SHARE ? { to: best, share: s } : null;
}

/** The report, or null when the chain has no such account. */
export function ringReport(db: DatabaseSync, collectorId: string, days: WindowDays): RingReport | null {
  const collector = accountBrief(db, collectorId);
  if (!collector) return null;
  const now = chainNow(db);
  const w = windowOf(now, days);

  const inflow = paymentsOf(db, collectorId, 'to', w);
  const candidates = [...new Set(inflow.filter((p) => p.pointType === 'active').map((p) => p.from))].sort();

  const feeders: Feeder[] = [];
  let fromFeeders = 0n;
  for (const id of candidates) {
    if (id === collectorId) continue;
    const flows = flowsBy(paymentsOf(db, id, 'from', w), 'to');
    const target = feederTarget(flows);
    if (target?.to !== collectorId) continue;
    const brief = accountBrief(db, id)!;
    const toCollector = sumAmount(inflow.filter((p) => p.from === id));
    fromFeeders += toCollector;
    feeders.push({
      accountId: id,
      createdAt: brief.createdAt,
      ageDays: ageDays(brief.createdAt, now),
      percentHuman: brief.percentHuman,
      recipients: flows.size,
      reviewers: [...reviewerSet(db, id)].sort(),
      dailySpent: [...flows.values()].reduce((s, f) => s + f.daily, 0n).toString(),
      sentToCollector: toCollector.toString(),
      shareToCollector: target.share,
    });
  }

  const byReviewer = new Map<string, number>();
  for (const f of feeders) for (const r of f.reviewers) byReviewer.set(r, (byReviewer.get(r) ?? 0) + 1);
  const created = feeders.map((f) => f.createdAt);

  return {
    collector,
    asOf: asOf(now, w),
    inflow: { count: inflow.length, amount: sumAmount(inflow).toString() },
    feeders: feeders.sort((x, y) => (BigInt(y.sentToCollector) > BigInt(x.sentToCollector) ? 1 : BigInt(y.sentToCollector) < BigInt(x.sentToCollector) ? -1 : x.accountId < y.accountId ? -1 : 1)),
    feederCount: feeders.length,
    feederShareOfInflow: share(fromFeeders, sumAmount(inflow)),
    feedersShareReviewer: [...byReviewer.entries()]
      .filter(([, n]) => n >= 2)
      .sort(([ia, a], [ib, b]) => b - a || (ia < ib ? -1 : 1))
      .map(([accountId, n]) => ({ accountId, feeders: n })),
    feedersCreatedWithinHours: created.length >= 2 ? Math.round(((Math.max(...created) - Math.min(...created)) / 3600) * 10) / 10 : null,
  };
}
