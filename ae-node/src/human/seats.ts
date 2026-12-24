// Reviewers picked by the chain (rules 2026-12-23.1, package 4 of
// docs/proof-of-human-plan.md).
//
// A check (a review, a re-check after a flag, or a pair check) opens a draw. JURY_SEED_BLOCKS blocks later the chain draws its miners in an
// order nobody could know when the check opened: the hash of a seed made from
// the VRF outputs of the round-0 blocks in between (the court's jury seed,
// court/jury.ts), with each eligible miner's account. The first `size` of them
// take a seat at once, each with a deadline; up to two more wait as alternates.
// A seated miner who does not act by its deadline misses (recorded), and the
// next alternate takes the seat. Only a seated miner's score, meeting or answer
// counts. An act signed by its deadline may land up to SEAT_GRACE_SEC after it:
// the block it lands in may be stamped up to 5 minutes ahead, and its maker
// must not be able to shut out the last act by stamping it so.
//
// A pair check draws like a review; each seated miner meets both accounts and
// answers (human/pair-check.ts). A pair seat that runs out: met both but did
// not answer, missed (the miner's fault), and an alternate sits; met one
// account or neither, released with no alternate: the accounts choose whom
// they meet, so an alternate would let them skip the miners they do not like
// until friendly ones sit (one that met only one account also stands as a
// record that the other did not come). A seat whose miner's account closed is
// released and an alternate sits, whatever it had done. The check is over once
// no seat is left seated.
//
// Who may be drawn is fixed when the check is asked for, before anyone can
// know the seed: the block's pool (draw_pool, one for every check that block
// asks for) and the check's strikes (draw_strikes: who it leaves out, who sits
// last). The draw itself, at the start of a block (drawReadyChecks, before any
// of its operations), only puts the pool in seed order. So nothing a block does
// once the seed is known (the block that completes it can be made by someone
// who knows it) changes who is drawn: no vouch, score, flag, missed seat or
// closed miner, and a draw that waits for a later block (more than
// MAX_DRAWS_PER_BLOCK ready at once) is drawn from the same pool. A drawn miner
// who has closed since simply never acts: its seat runs out like any other.
//
// In the pool: an active miner on an active individual account at or above
// STAY_PERCENT_HUMAN (50, the score that keeps a computer on duty; not the
// pass mark, which a vote can raise above what faded scores keep: then nobody
// could review anyone back up), not paused by a failed flag, who took part
// lately (a computer on duty, a score or a meeting in the last 30 days, or
// joined as a miner in that time), who missed no seat in the last 7 days, and
// is not the person checked, the flagger or an account the flag names. Sitting
// only when nobody else is left, on a review or re-check: those who vouch for
// the person, and (on a re-check of a passing score) the reviewers of the
// review that set it. Only vouches others made count: a vouch is one-sided and
// needs no consent, so counting the vouches the person made would let them push
// any miner back in their own draw. Nobody sits last on a pair check, and the
// vouchers of the flagger or of another account a flag names never do:
// pushing back the many honest miners who vouch for a popular account would
// leave friendly ones in front. An open flag does not
// take a miner out of other people's draws (only a failed one does), or
// flagging every miner would leave nobody to review anyone. Fewer eligible
// than the panel size: everyone eligible sits.
//
// A draw that throws (the same on every computer: nothing local is read)
// closes as though nobody could be drawn, so it neither waits for ever nor
// holds up the draws behind it.
//
// Every value here comes from chain state and block timestamps.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { sha256 } from '../core/crypto.js';
import { blockStore } from '../core/block.js';
import { blockSeed } from '../core/consensus/block-vrf.js';
import { ELECTORATE_WINDOW_BLOCKS, STAY_PERCENT_HUMAN } from '../core/consensus/seats.js';
import { JURY_SEED_BLOCKS } from '../court/case-apply.js';
import { jurySeedEnd, panelConflicts } from '../court/jury.js';
import { contained } from './contain.js';
import { DAY_SEC } from './rules.js';

export type DrawKind = 'review' | 'recheck' | 'pair';
export type SeatStatus = 'waiting' | 'seated' | 'done' | 'missed' | 'released';

export interface DrawRow {
  subject: string;
  kind: DrawKind;
  accountId: string;
  flagId: string | null;
  seedHeight: number;
  poolHeight: number;
  openedAt: number;
  seatHours: number;
  size: number | null;
  drawnAt: number | null;
  drawnHeight: number | null;
  status: 'drawing' | 'open' | 'closed';
}

export interface SeatRow {
  subject: string;
  seat: number;
  accountId: string;
  minerId: string;
  status: SeatStatus;
  seatedAt: number | null;
  deadline: number | null;
  closedAt: number | null;
  doneHeight: number | null;
  /** A pair check's answer from this seat. */
  verdict: 'one' | 'two' | null;
}

/** Alternates drawn after the seats, at most. */
export const ALTERNATES = 2;
/** Draws made in one block, at most; the rest wait for the next. */
export const MAX_DRAWS_PER_BLOCK = 10;
/** Taking part in this many days keeps a miner in the draw. */
export const REVIEWER_ACTIVE_DAYS = 30;
/** A miner who missed a seat sits out this many days. */
export const MISSED_SEAT_REST_DAYS = 7;
/** An act signed by a seat's deadline may land this long after it (see the top of this file). */
export const SEAT_GRACE_SEC = 600;

function toDraw(r: Record<string, unknown>): DrawRow {
  return {
    subject: r.subject as string,
    kind: r.kind as DrawKind,
    accountId: r.account_id as string,
    flagId: (r.flag_id as string | null) ?? null,
    seedHeight: Number(r.seed_height),
    poolHeight: Number(r.pool_height),
    openedAt: Number(r.opened_at),
    seatHours: Number(r.seat_hours),
    size: r.size === null ? null : Number(r.size),
    drawnAt: r.drawn_at === null ? null : Number(r.drawn_at),
    drawnHeight: r.drawn_height === null ? null : Number(r.drawn_height),
    status: r.status as DrawRow['status'],
  };
}

function toSeat(r: Record<string, unknown>): SeatRow {
  return {
    subject: r.subject as string,
    seat: Number(r.seat),
    accountId: r.account_id as string,
    minerId: r.miner_id as string,
    status: r.status as SeatStatus,
    seatedAt: r.seated_at === null ? null : Number(r.seated_at),
    deadline: r.deadline === null ? null : Number(r.deadline),
    closedAt: r.closed_at === null ? null : Number(r.closed_at),
    doneHeight: r.done_height === null || r.done_height === undefined ? null : Number(r.done_height),
    verdict: (r.verdict as SeatRow['verdict'] | undefined) ?? null,
  };
}

export function getDraw(db: DatabaseSync, subject: string): DrawRow | null {
  const r = db.prepare('SELECT * FROM review_draws WHERE subject = ?').get(subject) as Record<string, unknown> | undefined;
  return r ? toDraw(r) : null;
}

export function seatsOf(db: DatabaseSync, subject: string): SeatRow[] {
  return (db.prepare('SELECT * FROM review_seats WHERE subject = ? ORDER BY seat').all(subject) as Array<Record<string, unknown>>).map(toSeat);
}

/**
 * SQL true when account column `col` is paused by a failed flag. Two lookups,
 * each on its own index: an OR across the columns would scan every failed
 * flag once for each miner.
 */
const pausedByFailedFlag = (col: string): string =>
  `(EXISTS (SELECT 1 FROM flags f WHERE f.target_id = ${col} AND f.status = 'failed' AND f.target_paused = 1)
    OR EXISTS (SELECT 1 FROM flags f WHERE f.other_id = ${col} AND f.status = 'failed' AND f.other_paused = 1))`;

/**
 * The seat `accountId` holds on `subject` and may act in, in a block at
 * `atSec`, by an act signed at `signedAt`, or null: seated, signed by its
 * deadline and landing within SEAT_GRACE_SEC of it, and the miner still active
 * on an open account at or above STAY_PERCENT_HUMAN that no failed flag pauses.
 */
export function liveSeat(db: DatabaseSync, subject: string, accountId: string, atSec: number, signedAt: number = atSec): SeatRow | null {
  const r = db
    .prepare(
      `SELECT s.* FROM review_seats s JOIN miners m ON m.id = s.miner_id JOIN accounts a ON a.id = s.account_id
        WHERE s.subject = ? AND s.account_id = ? AND s.status = 'seated' AND s.deadline >= ? AND s.deadline + ? >= ?
          AND m.is_active = 1 AND a.is_active = 1 AND a.percent_human >= ?
          AND NOT ${pausedByFailedFlag('a.id')}`,
    )
    .get(subject, accountId, signedAt, SEAT_GRACE_SEC, atSec, STAY_PERCENT_HUMAN) as Record<string, unknown> | undefined;
  return r ? toSeat(r) : null;
}

/**
 * Open a draw for a check, and fix its pool (see the top of this file). The
 * miners are drawn JURY_SEED_BLOCKS blocks later (drawReadyChecks).
 */
export function openDraw(
  db: DatabaseSync,
  d: { subject: string; kind: DrawKind; accountId: string; flagId: string | null; seatHours: number; askedBy?: string },
  height: number,
  ts: number,
): void {
  // The block's pool: written by its first check (none of the block's checks
  // still waits for a draw), shared by the rest. Rewritten if every earlier
  // one in this block was already taken back (its pool went with it).
  const shared = db.prepare("SELECT 1 FROM review_draws WHERE pool_height = ? AND status = 'drawing' LIMIT 1").get(height) !== undefined;
  if (!shared) {
    db.prepare('DELETE FROM draw_pool WHERE pool_height = ?').run(height);
    const ins = db.prepare('INSERT INTO draw_pool (pool_height, account_id, miner_id) VALUES (?, ?, ?)');
    for (const r of eligibleReviewers(db, ts, height, ts)) ins.run(height, r.accountId, r.minerId);
  }
  db.prepare(
    `INSERT INTO review_draws (subject, kind, account_id, flag_id, seed_height, pool_height, opened_at, seat_hours, asked_by, size, drawn_at, drawn_height, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'drawing')`,
  ).run(d.subject, d.kind, d.accountId, d.flagId, height + JURY_SEED_BLOCKS, height, ts, d.seatHours, d.askedBy ?? null);
  const draw = getDraw(db, d.subject)!;
  const inPool = db.prepare('SELECT 1 FROM draw_pool WHERE pool_height = ? AND account_id = ?');
  const strike = db.prepare('INSERT OR IGNORE INTO draw_strikes (subject, account_id, soft) VALUES (?, ?, ?)');
  for (const a of [...hardExclusions(db, draw)].sort()) if (inPool.get(height, a)) strike.run(d.subject, a, 0);
  for (const a of [...softExclusions(db, draw)].sort()) if (inPool.get(height, a)) strike.run(d.subject, a, 1);
}

/**
 * A draw left 'drawing' (drawn or closed): its strikes go, and its block's
 * pool once no check that block asked for still waits.
 */
function releasePool(db: DatabaseSync, subject: string): void {
  const draw = getDraw(db, subject);
  db.prepare('DELETE FROM draw_strikes WHERE subject = ?').run(subject);
  if (!draw) return;
  const waiting = db.prepare("SELECT 1 FROM review_draws WHERE pool_height = ? AND status = 'drawing' LIMIT 1").get(draw.poolHeight);
  if (!waiting) db.prepare('DELETE FROM draw_pool WHERE pool_height = ?').run(draw.poolHeight);
}

/** The seed of a draw (court/jury.ts jurySeed, with its own label), or null while its blocks are not all there. */
function drawSeed(db: DatabaseSync, seedHeight: number, label: string): string | null {
  const end = jurySeedEnd(db, { jurySeedHeight: seedHeight });
  if (end === null) return null;
  const store = blockStore(db);
  const outputs: string[] = [];
  for (let h = seedHeight - JURY_SEED_BLOCKS + 1; h <= end; h++) {
    const b = h >= 0 ? store.findByNumber(h) : null;
    if (!b) return null;
    outputs.push(blockSeed(b));
  }
  return sha256(`ae.review.draw.v1|${label}|${outputs.join('|')}`);
}

/** The block after which a draw's seed is complete, or null while it is not. */
function drawReadyAfter(db: DatabaseSync, seedHeight: number): number | null {
  return jurySeedEnd(db, { jurySeedHeight: seedHeight });
}

/**
 * Is the draw's seed known to everyone before block `height`? From then on the
 * request cannot be taken back. Strictly before: the answer must not depend on
 * whether block `height` itself is stored yet (live commit and catch-up differ).
 */
export function drawSeedKnownBefore(db: DatabaseSync, draw: DrawRow, height: number): boolean {
  const end = drawReadyAfter(db, draw.seedHeight);
  return end !== null && end < height;
}

/** Accounts with an active vouch for `accountId` (never the ones it vouches for: see the top of this file). */
function vouchersOf(db: DatabaseSync, accountId: string): string[] {
  return (db.prepare('SELECT voucher_id AS id FROM vouches WHERE is_active = 1 AND vouched_id = ? ORDER BY voucher_id').all(accountId) as Array<{ id: string }>).map(
    (r) => r.id,
  );
}

/** Did the account's last completed review give it a passing score? */
function lastReviewPassed(db: DatabaseSync, accountId: string): boolean {
  const r = db
    .prepare("SELECT median_score FROM verification_panels WHERE account_id = ? AND status = 'complete' ORDER BY completed_at DESC, id DESC LIMIT 1")
    .get(accountId) as { median_score: number | null } | undefined;
  return r !== undefined && r.median_score !== null && Number(r.median_score) >= getNumberParam(db, 'flag.pass_mark');
}

export interface Reviewer {
  accountId: string;
  minerId: string;
}

/**
 * Miners who may sit on a check opened at `openedAt` (see the top of this
 * file), sorted by account; draw_strikes then leaves out those who may not
 * sit on that one. Judged as of `openedAt`, before anyone could know the seed.
 */
function eligibleReviewers(db: DatabaseSync, now: number, height: number, openedAt: number): Reviewer[] {
  const since = openedAt - REVIEWER_ACTIVE_DAYS * DAY_SEC;
  const rows = db
    .prepare(
      `SELECT m.id AS miner_id, a.id AS account_id FROM miners m JOIN accounts a ON a.id = m.account_id
        WHERE m.is_active = 1 AND a.is_active = 1 AND a.type = 'individual' AND a.percent_human >= ?
          AND m.registered_at <= ?
          AND NOT ${pausedByFailedFlag('a.id')}
          AND NOT EXISTS (SELECT 1 FROM review_seats s WHERE s.account_id = a.id AND s.status = 'missed' AND s.closed_at >= ?)
          AND (m.registered_at >= ?
            OR EXISTS (SELECT 1 FROM validators v WHERE v.account_id = a.id
                        AND (v.present_since IS NOT NULL OR (v.off_height > 0 AND v.off_height >= ?)))
            OR EXISTS (SELECT 1 FROM panel_reviews r WHERE r.miner_id = m.id AND r.submitted_at BETWEEN ? AND ?)
            OR EXISTS (SELECT 1 FROM meetings mt WHERE mt.miner_account_id = a.id AND mt.met_at BETWEEN ? AND ?))
        ORDER BY a.id`,
    )
    .all(
      STAY_PERCENT_HUMAN,
      openedAt,
      now - MISSED_SEAT_REST_DAYS * DAY_SEC,
      since,
      height - ELECTORATE_WINDOW_BLOCKS,
      since,
      openedAt,
      since,
      openedAt,
    ) as Array<{ miner_id: string; account_id: string }>;
  return rows.map((r) => ({ accountId: r.account_id, minerId: r.miner_id }));
}

/** Who may never sit on a check: the person checked, and on a flag's check the flagger and both accounts it names. */
function hardExclusions(db: DatabaseSync, draw: DrawRow): Set<string> {
  const out = new Set<string>([draw.accountId]);
  for (const a of flagAccounts(db, draw)) out.add(a);
  return out;
}

/**
 * Who sits only when nobody else is left, on a review or re-check: those who
 * vouch for the person checked, and on a re-check of a passing score the
 * reviewers of the review that set it (a re-check of a failing one keeps them:
 * a friend's flag after a bad review must not buy a panel without the miners
 * who scored low). Taken out for good, they would leave a network of a few
 * miners with nobody to draw, and the flag could only fail. Nobody on a pair
 * check (see the top of this file).
 */
function softExclusions(db: DatabaseSync, draw: DrawRow): Set<string> {
  if (draw.kind === 'pair') return new Set();
  const out = new Set<string>(vouchersOf(db, draw.accountId));
  if (draw.kind === 'recheck' && lastReviewPassed(db, draw.accountId)) for (const a of panelConflicts(db, draw.accountId)) out.add(a);
  return out;
}

/** The flagger, then the accounts the flag names. */
function flagAccounts(db: DatabaseSync, draw: DrawRow): string[] {
  if (draw.flagId === null) return [];
  const f = db.prepare('SELECT flagger_id, target_id, other_id FROM flags WHERE id = ?').get(draw.flagId) as
    | { flagger_id: string; target_id: string; other_id: string | null }
    | undefined;
  return f ? [f.flagger_id, f.target_id, ...(f.other_id === null ? [] : [f.other_id])] : [];
}

/**
 * The draw order for a check: the pool fixed when it was asked for, less its
 * strikes, by seed; the soft ones last. Nothing read here can change once the
 * seed is known.
 */
function drawOrder(db: DatabaseSync, d: DrawRow, seed: string): Reviewer[] {
  const rows = db.prepare('SELECT account_id, miner_id FROM draw_pool WHERE pool_height = ? ORDER BY account_id').all(d.poolHeight) as Array<{
    account_id: string;
    miner_id: string;
  }>;
  const hard = new Set<string>();
  const soft = new Set<string>();
  for (const r of db.prepare('SELECT account_id, soft FROM draw_strikes WHERE subject = ?').all(d.subject) as Array<{ account_id: string; soft: number }>) {
    (Number(r.soft) === 1 ? soft : hard).add(r.account_id);
  }
  const pool = rows.filter((r) => !hard.has(r.account_id)).map((r) => ({ accountId: r.account_id, minerId: r.miner_id }));
  return [...ordered(pool.filter((r) => !soft.has(r.accountId)), seed), ...ordered(pool.filter((r) => soft.has(r.accountId)), seed)];
}

function ordered(pool: Reviewer[], seed: string): Reviewer[] {
  return pool
    .map((r) => ({ r, score: sha256(`${seed}|${r.accountId}`) }))
    .sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : a.r.accountId < b.r.accountId ? -1 : 1))
    .map((x) => x.r);
}

const insertSeat = (db: DatabaseSync) =>
  db.prepare(
    `INSERT INTO review_seats (subject, seat, account_id, miner_id, status, seated_at, deadline, closed_at, done_height, verdict)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
  );

/** What a block's draws and seat deadlines did, for the rules that hang on them (human/apply.ts). */
export interface SeatEvents {
  /** Review and re-check panels the draw sized (target_reviews), or closed for want of reviewers. */
  sized: Array<{ subject: string; size: number }>;
  /** Draws that ended with no seat left to fill (size 0: nobody could be drawn at all). */
  exhausted: DrawRow[];
  /** Pair checks with no seat left seated (human/pair-check.ts settlePairCheck). */
  pairsOver: string[];
}

function seatDrawn(db: DatabaseSync, subject: string, picks: Reviewer[], size: number, hours: number, now: number): void {
  const ins = insertSeat(db);
  picks.forEach((r, i) => {
    if (i < size) ins.run(subject, i, r.accountId, r.minerId, 'seated', now, now + hours * 3600);
    else ins.run(subject, i, r.accountId, r.minerId, 'waiting', null, null);
  });
}

function markDrawn(db: DatabaseSync, subject: string, size: number, now: number, height: number): void {
  db.prepare("UPDATE review_draws SET status = 'open', size = ?, drawn_at = ?, drawn_height = ? WHERE subject = ?").run(size, now, height, subject);
  releasePool(db, subject);
}

/** Close a draw: every seat still waiting or seated is released, and its pool goes. */
export function closeDraw(db: DatabaseSync, subject: string, now: number): void {
  db.prepare("UPDATE review_seats SET status = 'released', closed_at = ? WHERE subject = ? AND status IN ('waiting', 'seated')").run(now, subject);
  db.prepare("UPDATE review_draws SET status = 'closed' WHERE subject = ?").run(subject);
  releasePool(db, subject);
}

/** Mark a seat as having acted, in block `height` (one lottery ticket, human/rewards.ts), with a pair check's answer. */
export function seatDone(db: DatabaseSync, subject: string, accountId: string, now: number, height: number, verdict: 'one' | 'two' | null = null): void {
  db.prepare(
    "UPDATE review_seats SET status = 'done', closed_at = ?, done_height = ?, verdict = ? WHERE subject = ? AND account_id = ? AND status = 'seated'",
  ).run(now, height, verdict, subject, accountId);
}

/** Draw a check; false while its seed is not all there. */
function drawCheck(db: DatabaseSync, d: DrawRow, now: number, height: number, events: SeatEvents): boolean {
  const seed = drawSeed(db, d.seedHeight, d.subject);
  if (seed === null) return false;
  const order = drawOrder(db, d, seed);
  const size = Math.min(getNumberParam(db, 'mining.panel_size'), order.length);
  if (size > 0) seatDrawn(db, d.subject, order.slice(0, size + ALTERNATES), size, d.seatHours, now);
  markDrawn(db, d.subject, size, now, height);
  if (d.kind !== 'pair') events.sized.push({ subject: d.subject, size });
  if (size === 0) {
    closeDraw(db, d.subject, now);
    events.exhausted.push({ ...d, size: 0, status: 'closed' });
  }
  return true;
}

/** A draw that threw: closed as though nobody could be drawn. */
function closeUndrawn(db: DatabaseSync, d: DrawRow, now: number, height: number, events: SeatEvents): void {
  db.prepare("UPDATE review_draws SET status = 'open', size = 0, drawn_at = ?, drawn_height = ? WHERE subject = ?").run(now, height, d.subject);
  closeDraw(db, d.subject, now);
  if (d.kind !== 'pair') events.sized.push({ subject: d.subject, size: 0 });
  events.exhausted.push({ ...d, size: 0, status: 'closed' });
}

/**
 * Draw every check whose seed is complete, at most MAX_DRAWS_PER_BLOCK a
 * block. Runs at the start of a block, before its operations.
 */
export function drawReadyChecks(db: DatabaseSync, now: number, height: number): SeatEvents {
  const events: SeatEvents = { sized: [], exhausted: [], pairsOver: [] };
  let budget = MAX_DRAWS_PER_BLOCK;
  const drawing = (db.prepare("SELECT * FROM review_draws WHERE status = 'drawing' ORDER BY seed_height, subject").all() as Array<Record<string, unknown>>).map(
    toDraw,
  );
  const merge = (e: SeatEvents) => {
    events.sized.push(...e.sized);
    events.exhausted.push(...e.exhausted);
    events.pairsOver.push(...e.pairsOver);
  };
  for (const d of drawing) {
    if (budget <= 0) break;
    if (getDraw(db, d.subject)?.status !== 'drawing') continue;
    const ready = drawReadyAfter(db, d.seedHeight);
    if (ready === null || height <= ready) continue;
    // Its own savepoint (human/contain.ts): one that throws undoes only itself.
    const mine: SeatEvents = { sized: [], exhausted: [], pairsOver: [] };
    let drew = false;
    const ok = contained(db, `the draw for ${d.subject}`, () => {
      drew = drawCheck(db, d, now, height, mine);
    });
    if (ok) {
      if (!drew) continue;
      merge(mine);
      budget--;
      continue;
    }
    // It threw, the same on every computer: close it as though nobody could
    // be drawn, so it neither waits for ever nor holds a draw slot.
    const closed: SeatEvents = { sized: [], exhausted: [], pairsOver: [] };
    if (contained(db, `closing the draw for ${d.subject}`, () => closeUndrawn(db, d, now, height, closed))) {
      merge(closed);
      budget--;
    }
  }
  return events;
}

/**
 * Seats past their deadline (and its grace): on a review the miss is recorded
 * and the next alternate sits; on a pair check it depends on whom the miner
 * met (see the top of this file). A review draw with nobody seated and nobody
 * waiting is exhausted; a pair check with nobody seated is over (pairsOver).
 */
export function expireSeats(db: DatabaseSync, now: number): SeatEvents {
  const events: SeatEvents = { sized: [], exhausted: [], pairsOver: [] };
  const overdue = (db.prepare("SELECT * FROM review_seats WHERE status = 'seated' AND deadline + ? < ? ORDER BY subject, seat").all(SEAT_GRACE_SEC, now) as Array<
    Record<string, unknown>
  >).map(toSeat);
  const touched = new Set<string>();
  const metCount = db.prepare('SELECT COUNT(DISTINCT person_id) AS c FROM meetings WHERE subject = ? AND miner_account_id = ?');
  for (const s of overdue) {
    const ok = contained(db, `the seat ${s.seat} of check ${s.subject}`, () => {
      const draw = getDraw(db, s.subject);
      const pair = draw?.kind === 'pair';
      const met = pair ? Number((metCount.get(s.subject, s.accountId) as { c: number }).c) : 0;
      // A miner whose account closed gave its seat up, whatever it had done.
      const gone = !getAccount(db, s.accountId)?.isActive;
      // A pair seat that met both and did not answer is the miner's fault.
      const status = gone || (pair && met < 2) ? 'released' : 'missed';
      db.prepare('UPDATE review_seats SET status = ?, closed_at = ? WHERE subject = ? AND seat = ?').run(status, now, s.subject, s.seat);
      touched.add(s.subject);
      if (!draw || draw.status !== 'open') return;
      // A pair seat that met one account or neither ends with no alternate: the
      // accounts choose whom they meet, so another miner here would let them
      // skip the drawn ones they do not want. One that met only one account
      // stands as a record of who did not come.
      if (pair && met < 2 && !gone) return;
      const next = db.prepare("SELECT seat FROM review_seats WHERE subject = ? AND status = 'waiting' ORDER BY seat LIMIT 1").get(s.subject) as
        | { seat: number }
        | undefined;
      if (next) {
        db.prepare("UPDATE review_seats SET status = 'seated', seated_at = ?, deadline = ? WHERE subject = ? AND seat = ?").run(
          now,
          now + draw.seatHours * 3600,
          s.subject,
          next.seat,
        );
      }
    });
    // It threw, the same on every computer: release it and the check's
    // alternates (one that threw may throw again when seated), so the check
    // still ends with whoever is seated.
    if (!ok) {
      contained(db, `releasing the seat ${s.seat} of check ${s.subject}`, () => {
        db.prepare("UPDATE review_seats SET status = 'released', closed_at = ? WHERE subject = ? AND (seat = ? OR status = 'waiting')").run(
          now,
          s.subject,
          s.seat,
        );
        touched.add(s.subject);
      });
    }
  }
  const count = (subject: string, statuses: string): number =>
    Number((db.prepare(`SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND status IN (${statuses})`).get(subject) as { c: number }).c);
  for (const subject of [...touched].sort()) {
    const draw = getDraw(db, subject);
    if (!draw || draw.status !== 'open') continue;
    if (draw.kind === 'pair') {
      if (count(subject, "'seated'") === 0) events.pairsOver.push(subject);
      continue;
    }
    if (count(subject, "'seated', 'waiting'") > 0) continue;
    closeDraw(db, subject, now);
    events.exhausted.push(draw);
  }
  return events;
}

/**
 * A miner's seats waiting for it to act (for its app): the person to review or
 * meet, and on a pair check the other account too. Chain state; `nowSec` only filters.
 */
export function openSeatsFor(
  db: DatabaseSync,
  accountId: string,
  nowSec: number,
): Array<SeatRow & { kind: DrawKind; personId: string; otherId: string | null; flagId: string | null }> {
  return (
    db
      .prepare(
        `SELECT s.*, d.kind AS draw_kind, d.account_id AS person_id, d.flag_id AS draw_flag,
                CASE WHEN d.kind = 'pair' THEN f.other_id ELSE NULL END AS other_person
           FROM review_seats s JOIN review_draws d ON d.subject = s.subject LEFT JOIN flags f ON f.id = d.flag_id
          WHERE s.account_id = ? AND s.status = 'seated' AND s.deadline >= ? AND d.status = 'open'
          ORDER BY s.deadline`,
      )
      .all(accountId, nowSec) as Array<Record<string, unknown>>
  ).map((r) => ({
    ...toSeat(r),
    kind: r.draw_kind as DrawKind,
    personId: r.person_id as string,
    otherId: (r.other_person as string | null) ?? null,
    flagId: (r.draw_flag as string | null) ?? null,
  }));
}
