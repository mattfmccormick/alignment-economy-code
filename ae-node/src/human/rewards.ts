// Pay for checking, and finder shares (rules 2026-12-23.1, package 5 and
// section 3 of docs/proof-of-human-plan.md). All of it out of the block's fees:
// no new points for anyone.
//
// Finder share: mining.finder_fee_share of each block's fees, off the top,
// split evenly among findings (failed flags, two-key proofs) settled in the
// last 30 days, each up to its cap. What they do not take joins the lottery.
//
// Lottery tickets: one per check a Tier 2 miner completed (a score, or a
// meeting on a pair check: one per seat) in the last
// mining.lottery_ticket_window_days, at most mining.lottery_ticket_cap_per_day
// a day. Counted from earlier blocks only: whoever makes a block knows the
// seed, so the checks its own block carries must not move the odds. The
// winning ticket is drawn
// from the parent block's seed: a number below the ticket count, counted
// through the miners in account order (the same odds as the lowest hash over
// every ticket, without hashing each one). No tickets anywhere: the lottery
// share joins the even split.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { sha256 } from '../core/crypto.js';
import { creditEarned } from './ledger.js';
import { DAY_SEC } from './rules.js';

/** Findings share block fees for this long after they settle. */
export const FINDING_PAY_DAYS = 30;
/** Most findings one block pays. */
const MAX_FINDINGS_PER_BLOCK = 200;

/** Pay finders out of `pool`. Returns what was paid; the rest goes to the lottery. */
export function payFinders(db: DatabaseSync, pool: bigint, ts: number, blockNumber: number): bigint {
  if (pool <= 0n) return 0n;
  const rows = (
    db
      .prepare('SELECT id, finder_id, cap, paid FROM findings WHERE settled_at >= ? ORDER BY settled_at, id LIMIT ?')
      .all(ts - FINDING_PAY_DAYS * DAY_SEC, MAX_FINDINGS_PER_BLOCK * 4) as Array<{ id: string; finder_id: string; cap: string; paid: string }>
  )
    .filter((r) => BigInt(r.cap) > BigInt(r.paid) && getAccount(db, r.finder_id)?.isActive)
    .slice(0, MAX_FINDINGS_PER_BLOCK);
  if (rows.length === 0) return 0n;
  const per = pool / BigInt(rows.length);
  if (per === 0n) return 0n;
  let total = 0n;
  const upd = db.prepare('UPDATE findings SET paid = ? WHERE id = ?');
  for (const r of rows) {
    const left = BigInt(r.cap) - BigInt(r.paid);
    const amount = per < left ? per : left;
    creditEarned(db, r.finder_id, amount, 'finder_reward', `block-${blockNumber}:finding:${r.id}`, ts);
    upd.run((BigInt(r.paid) + amount).toString(), r.id);
    total += amount;
  }
  return total;
}

/**
 * A miner's lottery tickets: one for each seat it acted on (a score or a
 * meeting, human/seats.ts seatDone) in blocks up to `maxHeight`, in the
 * mining.lottery_ticket_window_days before `windowEnd`, capped per UTC day.
 */
export function lotteryTickets(db: DatabaseSync, accountId: string, windowEnd: number, maxHeight: number): number {
  const since = windowEnd - Math.round(getNumberParam(db, 'mining.lottery_ticket_window_days')) * DAY_SEC;
  const cap = Math.round(getNumberParam(db, 'mining.lottery_ticket_cap_per_day'));
  const rows = db
    .prepare(
      `SELECT closed_at / 86400 AS day, COUNT(*) AS n FROM review_seats
        WHERE account_id = ? AND status = 'done' AND done_height <= ? AND closed_at >= ? AND closed_at <= ?
        GROUP BY day`,
    )
    .all(accountId, maxHeight, since, windowEnd) as Array<{ day: number; n: number }>;
  return rows.reduce((sum, r) => sum + Math.min(cap, Number(r.n)), 0);
}

/**
 * The miner holding the winning ticket, or null when nobody holds one. `miners`
 * in any order. Tickets count up to two blocks back, and the window ends at
 * that block's time: block height draws with the seed of the block before it,
 * whose maker knows that seed while choosing what its block carries and how
 * it is stamped. Two blocks back, both were fixed before the seed existed.
 */
export function lotteryWinnerByTickets<M extends { id: string; accountId: string }>(
  db: DatabaseSync,
  miners: M[],
  seed: string,
  height: number,
): M | null {
  const cut = height - 2;
  const ref = db.prepare('SELECT timestamp FROM blocks WHERE number = ?').get(cut) as { timestamp: number } | undefined;
  if (!ref) return null;
  const held = [...miners]
    .sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))
    .map((m) => ({ m, n: lotteryTickets(db, m.accountId, Number(ref.timestamp), cut) }))
    .filter((x) => x.n > 0);
  const total = held.reduce((s, x) => s + x.n, 0);
  if (total === 0) return null;
  let pick = Number(BigInt(`0x${sha256(`${seed}|ae.lottery.tickets.v1`)}`) % BigInt(total));
  for (const x of held) {
    if (pick < x.n) return x.m;
    pick -= x.n;
  }
  return null;
}
