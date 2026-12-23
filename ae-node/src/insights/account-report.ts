// Account report: one account's pattern of life over a window (plan, section 4).
// Read-only; see common.ts for how time and standing orders are handled.

import type { DatabaseSync } from 'node:sqlite';
import { DAILY_ACTIVE_POINTS } from '../core/constants.js';
import {
  DAILY,
  DAY_SEC,
  accountBrief,
  ageDays,
  ambientOf,
  asOf,
  chainNow,
  citiesOf,
  flagsOf,
  flowsBy,
  hourOfWeekHistogram,
  reviewsOf,
  round4,
  share,
  sumAmount,
  timedSends,
  vouchesOf,
  windowOf,
  paymentsOf,
  type AccountBrief,
  type FlagEntry,
  type Payment,
  type Review,
  type WindowDays,
} from './common.js';

/** A day counts toward daysAllDailyToOne when one account got at least this share of that day's daily points. */
export const ALL_DAILY_TO_ONE_SHARE = 0.9;

/** A send this soon after the daily points arrive counts toward shareWithin10MinOfMint. */
const NEAR_MINT_SEC = 10 * 60;

export interface AccountReport {
  account: AccountBrief;
  asOf: ReturnType<typeof asOf>;
  ageDays: number;
  /** Days in the window on which the account signed at least one payment (standing payments are no sign of life). */
  activeDays: number;
  lastActivityAt: number | null;
  sent: { count: number; amount: string; daily: string };
  received: { count: number; amount: string };
  uniqueRecipients: number;
  uniqueSenders: number;
  /** Share of daily-point spending that went to the biggest recipient, and to the five biggest. */
  top1RecipientShare: number | null;
  top5RecipientShare: number | null;
  topRecipientId: string | null;
  /** Share of the accounts it paid that also paid it. */
  reciprocalShare: number | null;
  /** Days on which 90% or more of the day's 1,440 daily points went to one account, and the account most often. */
  daysAllDailyToOne: number;
  daysAllDailyToOneRecipientId: string | null;
  /** Standing orders in force now: how many it pays, and how many pay it. */
  standingOrders: { paying: number; receiving: number };
  /** Payments standing orders made in the window. Counted as money, never as timing. */
  standingPayments: { sent: number; received: number };
  inPersonCount: number;
  inPersonCounterparties: number;
  humanTagsReceived: number;
  uniqueTaggers: number;
  humanTagsGiven: number;
  /** How many sends the timing fields rest on (signed sends, not standing payments). */
  timedSends: number;
  /** Signed sends per hour of the week, UTC; index 0 is Sunday 00:00. */
  hourOfWeek: number[];
  /** How widely its send times spread over the day, in minutes (near 0: always the same time). */
  sendTimeSpreadMinutes: number | null;
  /** Share of its signed daily-point sends made within 10 minutes of its daily points arriving. */
  shareWithin10MinOfMint: number | null;
  /** Share of the daily points minted to it that expired unspent. */
  unusedDailyShare: number | null;
  distinctSpaces: number;
  topSpaceShare: number | null;
  cities: number;
  panels: number;
  reviewers: Review[];
  vouchesReceived: number;
  vouchesGiven: number;
  /** Court cases that name it today; flags join this list when they exist. */
  flags: FlagEntry[];
}

/** The report, or null when the chain has no such account. */
export function accountReport(db: DatabaseSync, accountId: string, days: WindowDays): AccountReport | null {
  const account = accountBrief(db, accountId);
  if (!account) return null;
  const now = chainNow(db);
  const w = windowOf(now, days);

  const sent = paymentsOf(db, accountId, 'from', w);
  const received = paymentsOf(db, accountId, 'to', w);
  const timed = timedSends(sent);

  const recipients = flowsBy(sent, 'to');
  const senders = flowsBy(received, 'from');

  // Daily-point spending by recipient, biggest first (ties by id, so every node orders alike).
  const daily = [...recipients.entries()]
    .filter(([, f]) => f.daily > 0n)
    .sort(([ia, a], [ib, b]) => (a.daily === b.daily ? (ia < ib ? -1 : 1) : a.daily > b.daily ? -1 : 1));
  const dailyTotal = daily.reduce((s, [, f]) => s + f.daily, 0n);
  const top5 = daily.slice(0, 5).reduce((s, [, f]) => s + f.daily, 0n);

  const reciprocal = [...recipients.keys()].filter((id) => senders.has(id)).length;

  const allToOne = daysAllDailyToOne(sent);

  const lastActivity = db.prepare('SELECT last_activity_at FROM accounts WHERE id = ?').get(accountId) as { last_activity_at: number | null };

  const inPerson = [...sent, ...received].filter((p) => p.inPerson);
  const inPersonOthers = new Set(inPerson.map((p) => (p.from === accountId ? p.to : p.from)));

  const tagsIn = db
    .prepare('SELECT tagger_id FROM human_tags WHERE recipient_id = ? AND created_at >= ? AND created_at <= ?')
    .all(accountId, w.from, w.to) as Array<{ tagger_id: string }>;
  const tagsOut = db
    .prepare('SELECT COUNT(*) AS n FROM human_tags WHERE tagger_id = ? AND created_at >= ? AND created_at <= ?')
    .get(accountId, w.from, w.to) as { n: number };

  const { minutes } = ambientOf(db, accountId, w);
  const totalMinutes = [...minutes.values()].reduce((s, m) => s + m, 0);
  const topMinutes = Math.max(0, ...minutes.values());
  const cities = new Set<string>();
  for (const space of minutes.keys()) for (const c of citiesOf(db, space)) cities.add(c);

  const orders = db
    .prepare('SELECT (SELECT COUNT(*) FROM standing_orders WHERE from_id = ?1) AS paying, (SELECT COUNT(*) FROM standing_orders WHERE to_id = ?1) AS receiving')
    .get(accountId) as { paying: number; receiving: number };

  const panels = db.prepare('SELECT COUNT(*) AS n FROM verification_panels WHERE account_id = ?').get(accountId) as { n: number };
  const vouches = vouchesOf(db, accountId);

  return {
    account,
    asOf: asOf(now, w),
    ageDays: ageDays(account.createdAt, now),
    activeDays: new Set(timed.map((p) => p.day)).size,
    lastActivityAt: lastActivity.last_activity_at ?? null,
    sent: { count: sent.length, amount: sumAmount(sent).toString(), daily: dailyTotal.toString() },
    received: { count: received.length, amount: sumAmount(received).toString() },
    uniqueRecipients: recipients.size,
    uniqueSenders: senders.size,
    top1RecipientShare: daily.length ? share(daily[0][1].daily, dailyTotal) : null,
    top5RecipientShare: daily.length ? share(top5, dailyTotal) : null,
    topRecipientId: daily.length ? daily[0][0] : null,
    reciprocalShare: share(reciprocal, recipients.size),
    daysAllDailyToOne: allToOne.days,
    daysAllDailyToOneRecipientId: allToOne.recipientId,
    standingOrders: { paying: orders.paying, receiving: orders.receiving },
    standingPayments: { sent: sent.filter((p) => p.standing).length, received: received.filter((p) => p.standing).length },
    inPersonCount: inPerson.length,
    inPersonCounterparties: inPersonOthers.size,
    humanTagsReceived: tagsIn.length,
    uniqueTaggers: new Set(tagsIn.map((t) => t.tagger_id)).size,
    humanTagsGiven: tagsOut.n,
    timedSends: timed.length,
    hourOfWeek: hourOfWeekHistogram(timed),
    sendTimeSpreadMinutes: sendTimeSpreadMinutes(timed),
    shareWithin10MinOfMint: shareNearMint(db, accountId, timed),
    unusedDailyShare: unusedDailyShare(db, accountId, w.from, w.to),
    distinctSpaces: minutes.size,
    topSpaceShare: share(topMinutes, totalMinutes),
    cities: cities.size,
    panels: panels.n,
    reviewers: reviewsOf(db, accountId),
    vouchesReceived: vouches.by.size,
    vouchesGiven: vouches.for.size,
    flags: flagsOf(db, accountId),
  };
}

/** Days on which one account got 90%+ of the day's daily points, and which account got them most often. */
function daysAllDailyToOne(sent: Payment[]): { days: number; recipientId: string | null } {
  const byDay = new Map<number, Map<string, bigint>>();
  for (const p of sent) {
    if (p.pointType !== DAILY) continue;
    const day = byDay.get(p.day) ?? new Map<string, bigint>();
    day.set(p.to, (day.get(p.to) ?? 0n) + p.amount);
    byDay.set(p.day, day);
  }
  const bar = (DAILY_ACTIVE_POINTS * BigInt(Math.round(ALL_DAILY_TO_ONE_SHARE * 100))) / 100n;
  const winners = new Map<string, number>();
  let days = 0;
  for (const day of byDay.values()) {
    for (const [to, amount] of day) {
      if (amount >= bar) {
        days++;
        winners.set(to, (winners.get(to) ?? 0) + 1);
        break;
      }
    }
  }
  const best = [...winners.entries()].sort(([ia, a], [ib, b]) => b - a || (ia < ib ? -1 : 1))[0];
  return { days, recipientId: best ? best[0] : null };
}

/**
 * How widely send times spread over the day, in minutes: the circular standard
 * deviation of the time of day (UTC), so 23:55 and 00:05 are ten minutes apart.
 * A script that always sends at 09:00 gives about 0; a person, hours. Capped at
 * 720 (half a day). Null with fewer than two sends.
 */
function sendTimeSpreadMinutes(sends: Payment[]): number | null {
  if (sends.length < 2) return null;
  let c = 0;
  let s = 0;
  for (const p of sends) {
    const angle = (2 * Math.PI * (((p.sentAt % DAY_SEC) + DAY_SEC) % DAY_SEC)) / DAY_SEC;
    c += Math.cos(angle);
    s += Math.sin(angle);
  }
  const r = Math.hypot(c, s) / sends.length;
  if (r >= 1 - 1e-12) return 0;
  if (r <= 1e-12) return 720;
  const minutes = (Math.sqrt(-2 * Math.log(r)) * 1440) / (2 * Math.PI);
  return Math.min(720, Math.round(minutes));
}

/**
 * Share of signed daily-point sends made within 10 minutes of the mint that
 * funded them (the newest mint at or before the block that carried the send).
 */
function shareNearMint(db: DatabaseSync, accountId: string, timed: Payment[]): number | null {
  const sends = timed.filter((p) => p.pointType === DAILY);
  if (sends.length === 0) return null;
  const first = Math.min(...sends.map((p) => p.blockAt));
  const last = Math.max(...sends.map((p) => p.blockAt));
  const mints = (
    db
      .prepare(
        `SELECT timestamp FROM transaction_log
         WHERE account_id = ? AND change_type = 'mint' AND point_type = 'active' AND timestamp >= ? AND timestamp <= ?
         ORDER BY timestamp`,
      )
      .all(accountId, first - 2 * DAY_SEC, last) as Array<{ timestamp: number }>
  ).map((r) => r.timestamp);
  if (mints.length === 0) return share(0, sends.length);
  let near = 0;
  for (const p of sends) {
    let lo = 0;
    let hi = mints.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (mints[mid] <= p.blockAt) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (found >= 0 && Math.abs(p.sentAt - mints[found]) <= NEAR_MINT_SEC) near++;
  }
  return round4(near / sends.length);
}

/** Share of the daily points minted to the account in the window that expired unspent. */
function unusedDailyShare(db: DatabaseSync, accountId: string, from: number, to: number): number | null {
  const rows = db
    .prepare(
      `SELECT change_type, amount FROM transaction_log
       WHERE account_id = ? AND point_type = 'active' AND change_type IN ('mint', 'burn_expire') AND timestamp >= ? AND timestamp <= ?`,
    )
    .all(accountId, from, to) as Array<{ change_type: string; amount: string }>;
  let minted = 0n;
  let expired = 0n;
  for (const r of rows) {
    if (r.change_type === 'mint') minted += BigInt(r.amount);
    else expired += BigInt(r.amount);
  }
  return share(expired, minted);
}
