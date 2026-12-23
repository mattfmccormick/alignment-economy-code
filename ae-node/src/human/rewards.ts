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
 * A miner's lottery tickets for the block at `height`, the window ending just
 * before `ts`: checks completed in it by earlier blocks (a score lands at its
 * block's time, so before `ts`; a meeting by height), capped per UTC day.
 */
export function lotteryTickets(db: DatabaseSync, miner: { id: string; accountId: string }, ts: number, height: number): number {
  const since = ts - Math.round(getNumberParam(db, 'mining.lottery_ticket_window_days')) * DAY_SEC;
  const cap = Math.round(getNumberParam(db, 'mining.lottery_ticket_cap_per_day'));
  const rows = db
    .prepare(
      `SELECT day, COUNT(*) AS n FROM (
         SELECT submitted_at / 86400 AS day FROM panel_reviews WHERE miner_id = ? AND submitted_at >= ? AND submitted_at < ?
         UNION ALL
         SELECT MIN(mt.met_at) / 86400 AS day FROM meetings mt JOIN review_draws d ON d.subject = mt.subject
          WHERE mt.miner_account_id = ? AND d.kind = 'pair' AND mt.met_at >= ? AND mt.height < ?
          GROUP BY mt.subject
       ) GROUP BY day`,
    )
    .all(miner.id, since, ts, miner.accountId, since, height) as Array<{ day: number; n: number }>;
  return rows.reduce((sum, r) => sum + Math.min(cap, Number(r.n)), 0);
}

/**
 * The miner holding the winning ticket, or null when nobody holds one. `miners`
 * in any order. The ticket window ends at the parent block's time, not this
 * block's: whoever makes this block picks its timestamp (within the drift
 * limit), and with it could slide the window's start past a ticket.
 */
export function lotteryWinnerByTickets<M extends { id: string; accountId: string }>(
  db: DatabaseSync,
  miners: M[],
  seed: string,
  ts: number,
  height: number,
): M | null {
  const parent = db.prepare('SELECT timestamp FROM blocks WHERE number = ?').get(height - 1) as { timestamp: number } | undefined;
  const until = parent ? Math.min(ts, Number(parent.timestamp) + 1) : ts;
  const held = [...miners]
    .sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))
    .map((m) => ({ m, n: lotteryTickets(db, m, until, height) }))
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
