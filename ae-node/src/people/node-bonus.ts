// The node bonus and the daily drawing (docs/add-chain-plan.md).
//
// Every block records which computers signed its parent on time: their votes
// are in the parent's commit certificate, which is part of this block's hash
// (core/consensus/seats.ts settleSeats calls recordSigners). At the end of the
// chain day, before the rebase:
//
//   node bonus  every person whose computer signed at least
//               people.node_bonus_uptime of the day's blocks gets
//               people.node_bonus_points Earned points, and one drawing ticket
//               (a seat belongs to one account, so it is one per person)
//   drawing     people.drawing_share of the miner pot goes to one winner drawn
//               by tickets (node-bonus days in the last
//               people.ticket_window_days); the rest is split evenly among the
//               day's node-bonus earners. Nobody earned it: the pot waits.
//
// A paused or closed account, or a business, earns neither.

import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../core/account.js';
import { sha256 } from '../core/crypto.js';
import { getNumberParam } from '../config/params.js';
import { blockStore } from '../core/block.js';
import { blockSeed } from '../core/consensus/block-vrf.js';
import { getAdd } from './adds.js';
import { creditEarned } from './ledger.js';
import { pointsParamUnits, potBalance, shareOf, takeFromPot } from './pots.js';

/** Days of signing counts and tickets kept beyond the ticket window. */
const KEEP_EXTRA_DAYS = 5;

/** One block applied in chain day `day`, whose parent `signers` signed on time. */
export function recordSigners(db: DatabaseSync, day: number, signers: Iterable<string>): void {
  db.prepare('INSERT INTO day_blocks (day, blocks) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET blocks = blocks + 1').run(day);
  const up = db.prepare('INSERT INTO signing_days (day, account_id, signed) VALUES (?, ?, 1) ON CONFLICT(day, account_id) DO UPDATE SET signed = signed + 1');
  for (const id of [...new Set(signers)].sort()) up.run(day, id);
}

export function dayBlocks(db: DatabaseSync, day: number): number {
  const r = db.prepare('SELECT blocks FROM day_blocks WHERE day = ?').get(day) as { blocks: number } | undefined;
  return r ? Number(r.blocks) : 0;
}

export function signedOn(db: DatabaseSync, day: number, accountId: string): number {
  const r = db.prepare('SELECT signed FROM signing_days WHERE day = ? AND account_id = ?').get(day, accountId) as { signed: number } | undefined;
  return r ? Number(r.signed) : 0;
}

/** Why this account may not earn the node bonus or the drawing, or null. */
export function bonusStandingProblem(db: DatabaseSync, accountId: string): string | null {
  const a = getAccount(db, accountId);
  if (!a || !a.isActive) return 'closed';
  if (a.type !== 'individual') return 'not a person';
  if (getAdd(db, accountId)?.status !== 'ok') return 'paused';
  return null;
}

/** Did `signed` of `blocks` reach the uptime setting? Whole numbers, the same on every node. */
function reached(signed: number, blocks: number, uptime: number): boolean {
  return BigInt(signed) * 1_000_000n >= BigInt(blocks) * BigInt(Math.round(uptime * 1_000_000));
}

/** Pay the node bonus for chain day `day`. Returns who earned it, in account order. */
export function runNodeBonus(db: DatabaseSync, day: number, ts: number): string[] {
  const blocks = dayBlocks(db, day);
  if (blocks === 0) return [];
  const uptime = getNumberParam(db, 'people.node_bonus_uptime');
  const bonus = pointsParamUnits(db, 'people.node_bonus_points');
  const rows = db.prepare('SELECT account_id, signed FROM signing_days WHERE day = ? ORDER BY account_id').all(day) as Array<{ account_id: string; signed: number }>;
  const earned: string[] = [];
  for (const r of rows) {
    if (!reached(Number(r.signed), blocks, uptime)) continue;
    if (bonusStandingProblem(db, r.account_id) !== null) continue;
    if (db.prepare('SELECT 1 FROM bonus_days WHERE day = ? AND account_id = ?').get(day, r.account_id)) continue;
    db.prepare('INSERT INTO bonus_days (day, account_id) VALUES (?, ?)').run(day, r.account_id);
    if (bonus > 0n) creditEarned(db, r.account_id, bonus, 'node_bonus', `node-bonus-day-${day}`, ts);
    earned.push(r.account_id);
  }
  return earned;
}

/** Drawing tickets each account holds on `day`: its node-bonus days in the window ending that day. */
export function ticketsOn(db: DatabaseSync, day: number): Array<{ accountId: string; tickets: number }> {
  const window = Math.max(1, Math.round(getNumberParam(db, 'people.ticket_window_days')));
  const rows = db
    .prepare('SELECT account_id, COUNT(*) AS n FROM bonus_days WHERE day > ? AND day <= ? GROUP BY account_id ORDER BY account_id')
    .all(day - window, day) as Array<{ account_id: string; n: number }>;
  return rows.filter((r) => bonusStandingProblem(db, r.account_id) === null).map((r) => ({ accountId: r.account_id, tickets: Number(r.n) }));
}

export function ticketsOf(db: DatabaseSync, accountId: string, day: number): number {
  return ticketsOn(db, day).find((t) => t.accountId === accountId)?.tickets ?? 0;
}

/** The seed of the block before `height`, or a fixed stand-in on a chain too short to have one. */
function seedBefore(db: DatabaseSync, height: number): string {
  const parent = height >= 1 ? blockStore(db).findByNumber(height - 1) : null;
  return parent ? blockSeed(parent) : sha256(`ae.drawing.no-parent.${height}`);
}

export interface DrawingResult {
  day: number;
  pot: bigint;
  winnerId: string | null;
  prize: bigint;
  evenEach: bigint;
  evenCount: number;
  tickets: number;
}

/** The day's drawing from the miner pot. `earners` are the day's node-bonus earners. */
export function runDrawing(db: DatabaseSync, day: number, earners: string[], ts: number, height: number): DrawingResult | null {
  if (db.prepare('SELECT 1 FROM drawings WHERE day = ?').get(day)) return null;
  const pot = potBalance(db, 'miner');
  if (pot <= 0n || earners.length === 0) return null;
  const held = ticketsOn(db, day);
  const total = held.reduce((sum, t) => sum + t.tickets, 0);
  let winnerId: string | null = null;
  if (total > 0) {
    let pick = Number(BigInt(`0x${sha256(`${seedBefore(db, height)}|ae.drawing.v1|${day}`)}`) % BigInt(total));
    for (const t of held) {
      if (pick < t.tickets) {
        winnerId = t.accountId;
        break;
      }
      pick -= t.tickets;
    }
  }
  const prize = winnerId === null ? 0n : shareOf(pot, getNumberParam(db, 'people.drawing_share'));
  const evenEach = (pot - prize) / BigInt(earners.length);
  if (winnerId !== null && prize > 0n) creditEarned(db, winnerId, prize, 'drawing_prize', `drawing-day-${day}`, ts);
  if (evenEach > 0n) for (const id of earners) creditEarned(db, id, evenEach, 'drawing_even', `drawing-day-${day}`, ts);
  takeFromPot(db, 'miner', prize + evenEach * BigInt(earners.length));
  db.prepare('INSERT INTO drawings (day, pot, winner_id, prize, even_each, even_count, tickets, at, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    day,
    pot.toString(),
    winnerId,
    prize.toString(),
    evenEach.toString(),
    earners.length,
    total,
    ts,
    height,
  );
  return { day, pot, winnerId, prize, evenEach, evenCount: earners.length, tickets: total };
}

/** Forget signing counts and tickets too old to matter. */
export function pruneOldDays(db: DatabaseSync, day: number): void {
  const keepFrom = day - Math.max(1, Math.round(getNumberParam(db, 'people.ticket_window_days'))) - KEEP_EXTRA_DAYS;
  db.prepare('DELETE FROM signing_days WHERE day < ?').run(keepFrom);
  db.prepare('DELETE FROM day_blocks WHERE day < ?').run(keepFrom);
  db.prepare('DELETE FROM bonus_days WHERE day < ?').run(keepFrom);
}

/** The end of chain day `day`, before the rebase: node bonus, then drawing, then tidy up. */
export function endOfDayPay(db: DatabaseSync, day: number, ts: number, height: number): void {
  const earners = runNodeBonus(db, day, ts);
  runDrawing(db, day, earners, ts, height);
  pruneOldDays(db, day);
}
