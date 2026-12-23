// Reviewers picked by the chain (rules 2026-12-23.1, package 4 of
// docs/proof-of-human-plan.md).
//
// A check (a review, a re-check after a flag, or one side of a pair check)
// opens a draw. JURY_SEED_BLOCKS blocks later the chain draws its miners in an
// order nobody could know when the check opened: the hash of a seed made from
// the VRF outputs of the round-0 blocks in between (the court's jury seed,
// court/jury.ts), with each eligible miner's account. The first `size` of them
// take a seat at once, each with a deadline; up to two more wait as alternates.
// A seated miner who does not act by its deadline misses (recorded), and the
// next alternate takes the seat. Only a seated miner's score or meeting counts.
//
// Eligible: an active miner on an active individual account at or above the
// pass mark, not paused by a flag, who took part lately (a computer on duty, a
// score or a meeting in the last 30 days, or joined as a miner in that time),
// who missed no seat in the last 7 days, and is not the person checked, someone
// who vouches for them or whom they vouch for, the flagger, or (on a re-check)
// a reviewer of their last completed review. Fewer eligible than the panel
// size: everyone eligible sits.
//
// Every value here comes from chain state and block timestamps.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { sha256 } from '../core/crypto.js';
import { blockStore } from '../core/block.js';
import { blockSeed } from '../core/consensus/block-vrf.js';
import { ELECTORATE_WINDOW_BLOCKS } from '../core/consensus/seats.js';
import { JURY_SEED_BLOCKS } from '../court/case-apply.js';
import { jurySeedEnd, panelConflicts } from '../court/jury.js';
import { DAY_SEC } from './rules.js';

export type DrawKind = 'review' | 'recheck' | 'pair';
export type SeatStatus = 'waiting' | 'seated' | 'done' | 'missed' | 'released';

export interface DrawRow {
  subject: string;
  kind: DrawKind;
  accountId: string;
  flagId: string | null;
  seedHeight: number;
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
}

/** Alternates drawn after the seats, at most. */
export const ALTERNATES = 2;
/** Draws made in one block, at most; the rest wait for the next. */
export const MAX_DRAWS_PER_BLOCK = 10;
/** Taking part in this many days keeps a miner in the draw. */
export const REVIEWER_ACTIVE_DAYS = 30;
/** A miner who missed a seat sits out this many days. */
export const MISSED_SEAT_REST_DAYS = 7;

function toDraw(r: Record<string, unknown>): DrawRow {
  return {
    subject: r.subject as string,
    kind: r.kind as DrawKind,
    accountId: r.account_id as string,
    flagId: (r.flag_id as string | null) ?? null,
    seedHeight: Number(r.seed_height),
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
  };
}

export function getDraw(db: DatabaseSync, subject: string): DrawRow | null {
  const r = db.prepare('SELECT * FROM review_draws WHERE subject = ?').get(subject) as Record<string, unknown> | undefined;
  return r ? toDraw(r) : null;
}

export function seatsOf(db: DatabaseSync, subject: string): SeatRow[] {
  return (db.prepare('SELECT * FROM review_seats WHERE subject = ? ORDER BY seat').all(subject) as Array<Record<string, unknown>>).map(toSeat);
}

/** The seat `accountId` holds on `subject` and may act in at `atSec`, or null. */
export function liveSeat(db: DatabaseSync, subject: string, accountId: string, atSec: number): SeatRow | null {
  const r = db
    .prepare("SELECT * FROM review_seats WHERE subject = ? AND account_id = ? AND status = 'seated' AND deadline >= ?")
    .get(subject, accountId, atSec) as Record<string, unknown> | undefined;
  return r ? toSeat(r) : null;
}

/** Open a draw for a check. The miners are drawn JURY_SEED_BLOCKS blocks later (sweepDraws). */
export function openDraw(
  db: DatabaseSync,
  d: { subject: string; kind: DrawKind; accountId: string; flagId: string | null; seatHours: number },
  height: number,
): void {
  db.prepare(
    `INSERT INTO review_draws (subject, kind, account_id, flag_id, seed_height, seat_hours, size, drawn_at, drawn_height, status)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'drawing')`,
  ).run(d.subject, d.kind, d.accountId, d.flagId, height + JURY_SEED_BLOCKS, d.seatHours);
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

/** Accounts with an active vouch for `accountId`, or that it vouches for. */
function vouchRelations(db: DatabaseSync, accountId: string): string[] {
  return (
    db
      .prepare(
        `SELECT voucher_id AS id FROM vouches WHERE is_active = 1 AND vouched_id = ?
         UNION SELECT vouched_id AS id FROM vouches WHERE is_active = 1 AND voucher_id = ?`,
      )
      .all(accountId, accountId) as Array<{ id: string }>
  ).map((r) => r.id);
}

export interface Reviewer {
  accountId: string;
  minerId: string;
}

/** Every miner who may be drawn at `now` (see the top of this file), but those in `excluded`. Sorted by account. */
export function eligibleReviewers(db: DatabaseSync, excluded: ReadonlySet<string>, now: number, height: number): Reviewer[] {
  const since = now - REVIEWER_ACTIVE_DAYS * DAY_SEC;
  const rows = db
    .prepare(
      `SELECT m.id AS miner_id, a.id AS account_id FROM miners m JOIN accounts a ON a.id = m.account_id
        WHERE m.is_active = 1 AND a.is_active = 1 AND a.type = 'individual' AND a.percent_human >= ?
          AND NOT EXISTS (SELECT 1 FROM flags f WHERE f.target_id = a.id AND f.status IN ('open', 'failed'))
          AND NOT EXISTS (SELECT 1 FROM review_seats s WHERE s.account_id = a.id AND s.status = 'missed' AND s.closed_at >= ?)
          AND (m.registered_at >= ?
            OR EXISTS (SELECT 1 FROM validators v WHERE v.account_id = a.id
                        AND (v.present_since IS NOT NULL OR (v.off_height > 0 AND v.off_height >= ?)))
            OR EXISTS (SELECT 1 FROM panel_reviews r WHERE r.miner_id = m.id AND r.submitted_at >= ?)
            OR EXISTS (SELECT 1 FROM meetings mt WHERE mt.miner_account_id = a.id AND mt.met_at >= ?))
        ORDER BY a.id`,
    )
    .all(
      getNumberParam(db, 'flag.pass_mark'),
      now - MISSED_SEAT_REST_DAYS * DAY_SEC,
      since,
      height - ELECTORATE_WINDOW_BLOCKS,
      since,
      since,
    ) as Array<{ miner_id: string; account_id: string }>;
  return rows.filter((r) => !excluded.has(r.account_id)).map((r) => ({ accountId: r.account_id, minerId: r.miner_id }));
}

/** Who may never sit on a check of `accountId`. */
function exclusionsFor(db: DatabaseSync, draw: DrawRow): Set<string> {
  const out = new Set<string>([draw.accountId, ...vouchRelations(db, draw.accountId)]);
  if (draw.kind === 'recheck') for (const a of panelConflicts(db, draw.accountId)) out.add(a);
  if (draw.flagId !== null) {
    const f = db.prepare('SELECT flagger_id, target_id, other_id FROM flags WHERE id = ?').get(draw.flagId) as
      | { flagger_id: string; target_id: string; other_id: string | null }
      | undefined;
    if (f) {
      for (const a of [f.flagger_id, f.target_id, f.other_id]) {
        if (a === null) continue;
        out.add(a);
        for (const v of vouchRelations(db, a)) out.add(v);
      }
    }
  }
  return out;
}

function ordered(pool: Reviewer[], seed: string): Reviewer[] {
  return pool
    .map((r) => ({ r, score: sha256(`${seed}|${r.accountId}`) }))
    .sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : a.r.accountId < b.r.accountId ? -1 : 1))
    .map((x) => x.r);
}

const insertSeat = (db: DatabaseSync) =>
  db.prepare(
    `INSERT INTO review_seats (subject, seat, account_id, miner_id, status, seated_at, deadline, closed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  );

/** What a block's draws and seat deadlines did, for the rules that hang on them (human/apply.ts). */
export interface SeatEvents {
  /** Review and re-check panels the draw sized (target_reviews), or closed for want of reviewers. */
  sized: Array<{ subject: string; size: number }>;
  /** Draws that ended with no seat left to fill. */
  exhausted: DrawRow[];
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
}

/** Close a draw: every seat still waiting or seated is released. */
export function closeDraw(db: DatabaseSync, subject: string, now: number): void {
  db.prepare("UPDATE review_seats SET status = 'released', closed_at = ? WHERE subject = ? AND status IN ('waiting', 'seated')").run(now, subject);
  db.prepare("UPDATE review_draws SET status = 'closed' WHERE subject = ?").run(subject);
}

/** Mark a seat as having acted. */
export function seatDone(db: DatabaseSync, subject: string, accountId: string, now: number): void {
  db.prepare("UPDATE review_seats SET status = 'done', closed_at = ? WHERE subject = ? AND account_id = ? AND status = 'seated'").run(now, subject, accountId);
}

/**
 * A pair check's two subjects, `pair:<check id>:<account>`: one per account, the
 * flagged (newer) one first. The check id is the request's, so every attempt
 * has subjects of its own.
 */
export function pairSubjects(checkId: string, targetId: string, otherId: string): [string, string] {
  return [`pair:${checkId}:${targetId}`, `pair:${checkId}:${otherId}`];
}

/** The check a pair subject belongs to. */
export function pairCheckOf(subject: string): string | null {
  return subject.startsWith('pair:') ? subject.slice(5, 45) : null;
}

/** Both sides of a pair check, flagged account first. */
export function pairDraws(db: DatabaseSync, checkId: string): DrawRow[] {
  const rows = (db.prepare("SELECT * FROM review_draws WHERE kind = 'pair' AND substr(subject, 6, 40) = ? ORDER BY subject").all(checkId) as Array<
    Record<string, unknown>
  >).map(toDraw);
  const flag = rows[0]?.flagId ? (db.prepare('SELECT target_id FROM flags WHERE id = ?').get(rows[0].flagId) as { target_id: string } | undefined) : undefined;
  return rows.sort((a, b) => (a.accountId === flag?.target_id ? -1 : b.accountId === flag?.target_id ? 1 : 0));
}

function drawPair(db: DatabaseSync, first: DrawRow, now: number, height: number, events: SeatEvents): boolean {
  const checkId = pairCheckOf(first.subject)!;
  const draws = pairDraws(db, checkId).filter((d) => d.status === 'drawing');
  if (draws.length !== 2) {
    for (const d of draws) {
      closeDraw(db, d.subject, now);
      events.exhausted.push(d);
    }
    return true;
  }
  const seed = drawSeed(db, first.seedHeight, `pair:${checkId}`);
  if (seed === null) return false;
  const excluded = new Set([...exclusionsFor(db, draws[0]), ...exclusionsFor(db, draws[1])]);
  const order = ordered(eligibleReviewers(db, excluded, now, height), seed);
  if (order.length < 2) {
    for (const d of draws) {
      markDrawn(db, d.subject, 0, now, height);
      closeDraw(db, d.subject, now);
      events.exhausted.push(d);
    }
    return true;
  }
  // Alternate the picks between the two sides, so no miner sits on both.
  draws.forEach((d, side) => {
    const picks = order.filter((_, i) => i % 2 === side).slice(0, 1 + ALTERNATES);
    seatDrawn(db, d.subject, picks, 1, d.seatHours, now);
    markDrawn(db, d.subject, 1, now, height);
  });
  return true;
}

/**
 * Draw every check whose seed is complete (at most MAX_DRAWS_PER_BLOCK a
 * block), then move seats past their deadline: the seat misses and the next
 * alternate sits. A draw with nobody seated and nobody waiting is exhausted.
 */
export function sweepDraws(db: DatabaseSync, now: number, height: number): SeatEvents {
  const events: SeatEvents = { sized: [], exhausted: [] };
  let budget = MAX_DRAWS_PER_BLOCK;
  const drawing = (db.prepare("SELECT * FROM review_draws WHERE status = 'drawing' ORDER BY seed_height, subject").all() as Array<Record<string, unknown>>).map(
    toDraw,
  );
  for (const d of drawing) {
    if (budget <= 0) break;
    if (getDraw(db, d.subject)?.status !== 'drawing') continue; // its pair partner drew it
    const ready = drawReadyAfter(db, d.seedHeight);
    if (ready === null || height <= ready) continue;
    if (d.kind === 'pair') {
      if (drawPair(db, d, now, height, events)) budget--;
      continue;
    }
    const seed = drawSeed(db, d.seedHeight, d.subject);
    if (seed === null) continue;
    budget--;
    const order = ordered(eligibleReviewers(db, exclusionsFor(db, d), now, height), seed);
    const size = Math.min(getNumberParam(db, 'mining.panel_size'), order.length);
    markDrawn(db, d.subject, size, now, height);
    events.sized.push({ subject: d.subject, size });
    if (size === 0) {
      closeDraw(db, d.subject, now);
      events.exhausted.push({ ...d, size: 0, status: 'closed' });
      continue;
    }
    seatDrawn(db, d.subject, order.slice(0, size + ALTERNATES), size, d.seatHours, now);
  }

  // Seats past their deadline: the miss is recorded, the next alternate sits.
  const overdue = (db.prepare("SELECT * FROM review_seats WHERE status = 'seated' AND deadline < ? ORDER BY subject, seat").all(now) as Array<
    Record<string, unknown>
  >).map(toSeat);
  const touched = new Set<string>();
  for (const s of overdue) {
    db.prepare("UPDATE review_seats SET status = 'missed', closed_at = ? WHERE subject = ? AND seat = ?").run(now, s.subject, s.seat);
    touched.add(s.subject);
    const draw = getDraw(db, s.subject);
    if (!draw || draw.status !== 'open') continue;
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
  }
  for (const subject of [...touched].sort()) {
    const draw = getDraw(db, subject);
    if (!draw || draw.status !== 'open') continue;
    const live = db.prepare("SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND status IN ('seated', 'waiting')").get(subject) as { c: number };
    if (Number(live.c) > 0) continue;
    closeDraw(db, subject, now);
    events.exhausted.push(draw);
  }
  return events;
}

/** A miner's seats waiting for it to act (for its app). Chain state; `nowSec` only filters. */
export function openSeatsFor(db: DatabaseSync, accountId: string, nowSec: number): Array<SeatRow & { kind: DrawKind; personId: string; flagId: string | null }> {
  return (
    db
      .prepare(
        `SELECT s.*, d.kind AS draw_kind, d.account_id AS person_id, d.flag_id AS draw_flag FROM review_seats s
           JOIN review_draws d ON d.subject = s.subject
          WHERE s.account_id = ? AND s.status = 'seated' AND s.deadline >= ? AND d.status = 'open'
          ORDER BY s.deadline`,
      )
      .all(accountId, nowSec) as Array<Record<string, unknown>>
  ).map((r) => ({ ...toSeat(r), kind: r.draw_kind as DrawKind, personId: r.person_id as string, flagId: (r.draw_flag as string | null) ?? null }));
}
