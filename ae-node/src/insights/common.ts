// Life-fingerprint reports: what they share (proof-of-human plan, package 1
// and section 4).
//
// Read-only. Nothing here writes a row, a balance, a score or a pause; a
// report is a reason for a miner to look closer, never a judgment.
//
// The same chain gives the same answer on every node:
//   - "now" is the newest block's timestamp, never this computer's clock;
//   - a payment counts in a window by the timestamp of the block that carried
//     it, and only once that block applied it;
//   - only chain tables are read (transactions in blocks, standing_payments,
//     the balance log, tags, spaces, reviews, vouches, court cases).
//
// Two kinds of time. Window membership uses the block's time. "When it was
// sent" (hour of week, the spread of send times, near-simultaneous sends) uses
// the time the sender signed the payment, which is on chain too and is at most
// an hour before its block (core/tx-expiry.ts).
//
// Standing orders (core/standing-order.ts) are money flows like any payment,
// but the network pays every one of them in the same block when the day starts
// (4:00 AM EST on the live network), so their times say nothing about the
// person. They are left out of every timing field (plan, change 2). They are
// told apart by their table, standing_payments, not by the "Recurring
// transfer" memo they show under: a memo on a signed payment is the sender's
// to type, and honoring it would let anyone hide their timing.

import type { DatabaseSync } from 'node:sqlite';
import { TX_MAX_AGE_SEC } from '../core/tx-expiry.js';
import { getSpace, getSpaceAncestors } from '../tagging/spaces.js';

export const DAY_SEC = 86_400;

/** The windows a report covers, in days. */
export const WINDOW_DAYS = [30, 90, 180] as const;
export type WindowDays = (typeof WINDOW_DAYS)[number];
export const DEFAULT_WINDOW_DAYS: WindowDays = 90;

/** In-person payments this close together count for seen apart and seen together. */
export const IN_PERSON_GAP_SEC = 10 * 60;

/** Sends this close together count as near-simultaneous. */
export const NEAR_SIMULTANEOUS_SEC = 60;

/** The newest block: the report's "now". */
export interface ChainNow {
  height: number;
  timestamp: number;
  day: number;
}

export function chainNow(db: DatabaseSync): ChainNow {
  const row = db.prepare('SELECT number, timestamp, day FROM blocks ORDER BY number DESC LIMIT 1').get() as
    | { number: number; timestamp: number; day: number }
    | undefined;
  return row ? { height: row.number, timestamp: row.timestamp, day: row.day } : { height: 0, timestamp: 0, day: 0 };
}

/** A window of `days` ending at the newest block. Days are chain days (blocks.day). */
export interface InsightWindow {
  days: WindowDays;
  from: number;
  to: number;
  fromDay: number;
  toDay: number;
}

export function windowOf(now: ChainNow, days: WindowDays): InsightWindow {
  return { days, from: now.timestamp - days * DAY_SEC, to: now.timestamp, fromDay: now.day - days + 1, toDay: now.day };
}

/** What every report says about when it was made. */
export function asOf(now: ChainNow, w: InsightWindow) {
  return { height: now.height, timestamp: now.timestamp, days: w.days, from: w.from, to: w.to };
}

/** One payment in a window, a signed transaction or one a standing order made. */
export interface Payment {
  id: string;
  from: string;
  to: string;
  amount: bigint;
  pointType: string;
  /** When it was sent: the signed time, or for a standing payment its block's time. */
  sentAt: number;
  /** The time of the block that carried it. */
  blockAt: number;
  /** The chain day of that block. */
  day: number;
  inPerson: boolean;
  /** Made by a standing order: a money flow, never timing evidence. */
  standing: boolean;
}

/** Daily points, as the code calls them. */
export const DAILY = 'active';

/**
 * Every payment `accountId` sent (side 'from') or received (side 'to') in the
 * window, oldest first. The signed-time bound uses the transactions("from" |
 * "to", timestamp) index (ensureInsightsIndexes); a payment's signed time is
 * at most TX_MAX_AGE_SEC before its block, so the bound loses nothing and the
 * block's time then decides.
 */
export function paymentsOf(db: DatabaseSync, accountId: string, side: 'from' | 'to', w: InsightWindow): Payment[] {
  const col = side === 'from' ? '"from"' : '"to"';
  const signed = db
    .prepare(
      `SELECT t.id, t."from" AS f, t."to" AS r, t.amount, t.point_type, t.is_in_person, t.timestamp AS sent_at,
              b.timestamp AS block_at, b.day
       FROM transactions t JOIN blocks b ON b.number = t.block_number
       WHERE t.${col} = ? AND t.timestamp >= ? AND t.applied = 1 AND b.timestamp >= ? AND b.timestamp <= ?`,
    )
    .all(accountId, w.from - TX_MAX_AGE_SEC, w.from, w.to) as Array<Record<string, unknown>>;
  const standingCol = side === 'from' ? 'from_id' : 'to_id';
  const standing = db
    .prepare(
      `SELECT id, from_id, to_id, amount, point_type, timestamp, day FROM standing_payments
       WHERE ${standingCol} = ? AND timestamp >= ? AND timestamp <= ?`,
    )
    .all(accountId, w.from, w.to) as Array<Record<string, unknown>>;
  const out: Payment[] = [
    ...signed.map((r) => ({
      id: r.id as string,
      from: r.f as string,
      to: r.r as string,
      amount: BigInt(r.amount as string),
      pointType: r.point_type as string,
      sentAt: r.sent_at as number,
      blockAt: r.block_at as number,
      day: r.day as number,
      inPerson: (r.is_in_person as number) === 1,
      standing: false,
    })),
    ...standing.map((r) => ({
      id: r.id as string,
      from: r.from_id as string,
      to: r.to_id as string,
      amount: BigInt(r.amount as string),
      pointType: r.point_type as string,
      sentAt: r.timestamp as number,
      blockAt: r.timestamp as number,
      day: r.day as number,
      inPerson: false,
      standing: true,
    })),
  ];
  return out.sort((a, b) => a.blockAt - b.blockAt || a.sentAt - b.sentAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The sends whose time says something about the person: signed by them, not paid by a standing order. */
export const timedSends = (sent: Payment[]): Payment[] => sent.filter((p) => !p.standing);

/** Hour of the week, UTC: 0 is Sunday 00:00 to 00:59, 167 is Saturday 23:00 to 23:59. */
export function hourOfWeekOf(sec: number): number {
  const d = new Date(sec * 1000);
  return d.getUTCDay() * 24 + d.getUTCHours();
}

export function hourOfWeekHistogram(sends: Payment[]): number[] {
  const h = new Array<number>(168).fill(0);
  for (const p of sends) h[hourOfWeekOf(p.sentAt)]++;
  return h;
}

/** Totals per counterparty: how many payments and how many points. */
export interface Flow {
  count: number;
  amount: bigint;
  daily: bigint;
}

export function flowsBy(payments: Payment[], key: 'from' | 'to'): Map<string, Flow> {
  const out = new Map<string, Flow>();
  for (const p of payments) {
    const k = p[key];
    const f = out.get(k) ?? { count: 0, amount: 0n, daily: 0n };
    f.count++;
    f.amount += p.amount;
    if (p.pointType === DAILY) f.daily += p.amount;
    out.set(k, f);
  }
  return out;
}

export const sumAmount = (payments: Payment[]): bigint => payments.reduce((s, p) => s + p.amount, 0n);

/** part / whole as a share from 0 to 1, rounded to 4 places; null when there is no whole. */
export function share(part: bigint | number, whole: bigint | number): number | null {
  if (typeof whole === 'bigint' ? whole <= 0n : whole <= 0) return null;
  // Scaled in whole numbers first, so a share of very large amounts keeps its digits.
  const ratio = typeof part === 'bigint' && typeof whole === 'bigint' ? Number((part * 1_000_000n) / whole) / 1_000_000 : Number(part) / Number(whole);
  return round4(ratio);
}

export const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Who reviewed an account: one entry per score, oldest first. Miners are named by their account. */
export interface Review {
  accountId: string;
  panelId: string;
  score: number;
  scoredAt: number;
}

export function reviewsOf(db: DatabaseSync, accountId: string): Review[] {
  return (
    db
      .prepare(
        `SELECT m.account_id, r.panel_id, r.score, r.submitted_at
         FROM panel_reviews r
         JOIN verification_panels p ON p.id = r.panel_id
         JOIN miners m ON m.id = r.miner_id
         WHERE p.account_id = ?
         ORDER BY r.submitted_at, r.id`,
      )
      .all(accountId) as Array<{ account_id: string; panel_id: string; score: number; submitted_at: number }>
  ).map((r) => ({ accountId: r.account_id, panelId: r.panel_id, score: r.score, scoredAt: r.submitted_at }));
}

export const reviewerSet = (db: DatabaseSync, accountId: string): Set<string> =>
  new Set(reviewsOf(db, accountId).map((r) => r.accountId));

/** Accounts with an active vouch for `accountId`, and accounts it vouches for. */
export function vouchesOf(db: DatabaseSync, accountId: string): { by: Set<string>; for: Set<string> } {
  const by = db.prepare('SELECT voucher_id AS id FROM vouches WHERE vouched_id = ? AND is_active = 1').all(accountId) as Array<{ id: string }>;
  const forIds = db.prepare('SELECT vouched_id AS id FROM vouches WHERE voucher_id = ? AND is_active = 1').all(accountId) as Array<{ id: string }>;
  return { by: new Set(by.map((r) => r.id)), for: new Set(forIds.map((r) => r.id)) };
}

/** The evidence files (by hash) an account's review requests committed to, and those that verified it. */
export function evidenceHashesOf(db: DatabaseSync, accountId: string): Set<string> {
  const out = new Set<string>();
  const panels = db.prepare('SELECT evidence_hashes FROM verification_panels WHERE account_id = ? AND evidence_hashes IS NOT NULL').all(accountId) as Array<{
    evidence_hashes: string;
  }>;
  for (const p of panels) {
    try {
      const list = JSON.parse(p.evidence_hashes) as unknown;
      if (Array.isArray(list)) for (const h of list) if (typeof h === 'string') out.add(h.toLowerCase());
    } catch {
      // A row that is not a list commits to nothing readable.
    }
  }
  const used = db.prepare('SELECT hash FROM used_evidence_hashes WHERE account_id = ?').all(accountId) as Array<{ hash: string }>;
  for (const u of used) out.add(u.hash.toLowerCase());
  return out;
}

/** Ambient tags in the window: minutes per space, and the (day, space) pairs. */
export function ambientOf(db: DatabaseSync, accountId: string, w: InsightWindow): { minutes: Map<string, number>; daySpaces: Set<string> } {
  const rows = db
    .prepare('SELECT day, space_id, minutes_occupied FROM ambient_tags WHERE account_id = ? AND day >= ? AND day <= ?')
    .all(accountId, w.fromDay, w.toDay) as Array<{ day: number; space_id: string; minutes_occupied: number }>;
  const minutes = new Map<string, number>();
  const daySpaces = new Set<string>();
  for (const r of rows) {
    minutes.set(r.space_id, (minutes.get(r.space_id) ?? 0) + r.minutes_occupied);
    daySpaces.add(`${r.day}|${r.space_id}`);
  }
  return { minutes, daySpaces };
}

/** The cities a space sits in (itself included when it is one), by walking up its parents. */
export function citiesOf(db: DatabaseSync, spaceId: string): string[] {
  const self = getSpace(db, spaceId);
  if (!self) return [];
  return [self, ...getSpaceAncestors(db, spaceId)].filter((s) => s.type === 'city').map((s) => s.id);
}

/**
 * Where an account takes in-person payments: the active spaces registered as
 * run by it (spaces.entity_id), each with the spaces above it. Empty when it
 * has none, so its place is unknown. Memoized per call site through `cache`.
 */
export function placesOf(db: DatabaseSync, accountId: string, cache: Map<string, Place[]>): Place[] {
  const hit = cache.get(accountId);
  if (hit) return hit;
  const ids = db.prepare('SELECT id FROM spaces WHERE entity_id = ? AND is_active = 1 ORDER BY id').all(accountId) as Array<{ id: string }>;
  const places = ids.map((r) => ({ id: r.id, above: new Set(getSpaceAncestors(db, r.id).map((s) => s.id)) }));
  cache.set(accountId, places);
  return places;
}

export interface Place {
  id: string;
  above: Set<string>;
}

/**
 * Two receivers are at different places when both places are known and no
 * place of one is, contains or sits inside a place of the other. A room and the
 * building it is in are one place; two shops in one city are two.
 */
export function differentPlaces(a: Place[], b: Place[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  for (const x of a) {
    for (const y of b) {
      if (x.id === y.id || x.above.has(y.id) || y.above.has(x.id)) return false;
    }
  }
  return true;
}

/** Court cases that name an account, the flags of today (a flags table comes with package 6). */
export interface FlagEntry {
  kind: 'court_case';
  id: string;
  caseType: string;
  role: 'defendant' | 'counterpart';
  status: string;
  outcome: string | null;
  filedAt: number;
  open: boolean;
}

const OPEN_STATUSES = new Set(['arbitration', 'jury_pending', 'voting', 'revealing', 'verdict_pending']);

export function flagsOf(db: DatabaseSync, accountId: string): FlagEntry[] {
  const rows = db
    .prepare(
      `SELECT id, type, defendant_id, status, outcome, filed_at FROM court_cases
       WHERE defendant_id = ?1 OR counterpart_id = ?1 ORDER BY filed_at, id`,
    )
    .all(accountId) as Array<{ id: string; type: string; defendant_id: string; status: string; outcome: string | null; filed_at: number }>;
  return rows.map((r) => ({
    kind: 'court_case',
    id: r.id,
    caseType: r.type,
    role: r.defendant_id === accountId ? 'defendant' : 'counterpart',
    status: r.status,
    outcome: r.outcome,
    filedAt: r.filed_at,
    open: OPEN_STATUSES.has(r.status),
  }));
}

/** An account as the reports name it. */
export interface AccountBrief {
  id: string;
  type: string;
  percentHuman: number;
  isActive: boolean;
  createdAt: number;
  isMiner: boolean;
}

export function accountBrief(db: DatabaseSync, id: string): AccountBrief | null {
  const row = db
    .prepare(
      `SELECT a.id, a.type, a.percent_human, a.is_active, a.created_at,
              EXISTS (SELECT 1 FROM miners m WHERE m.account_id = a.id AND m.is_active = 1) AS is_miner
       FROM accounts a WHERE a.id = ?`,
    )
    .get(id) as { id: string; type: string; percent_human: number; is_active: number; created_at: number; is_miner: number } | undefined;
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    percentHuman: row.percent_human,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    isMiner: row.is_miner === 1,
  };
}

/** Whole days from `createdAt` to the newest block, never below zero. */
export const ageDays = (createdAt: number, now: ChainNow): number => Math.max(0, Math.floor((now.timestamp - createdAt) / DAY_SEC));

/**
 * The indexes the reports read through. Created when the routes are set up
 * (api/routes/insights.ts), not by a numbered migration: an index holds no
 * state, every node may have it or not, and the state root never reads it.
 */
export function ensureInsightsIndexes(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_transactions_from_time ON transactions("from", timestamp);
    CREATE INDEX IF NOT EXISTS idx_transactions_to_time ON transactions("to", timestamp);
  `);
}

/** Order two ids so a pair has one name. */
export const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
