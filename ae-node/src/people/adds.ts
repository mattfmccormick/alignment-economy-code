// Who added whom (docs/add-chain-plan.md).
//
// Every account has one row in `adds`: who is responsible for it now and since
// when, and its standing. A founder (an account in the genesis file) has no
// adder. An account joins through an invite (people/invites.ts); a paused one
// comes back when an established account adds it again (readd), and the new
// adder is responsible only from that day.
//
// Each row also keeps its founder and its depth (steps below the founder), kept
// current on every add and re-add, so nothing a block applies walks a chain of
// unbounded length: a flag reads the founder from the row and looks for a
// decider only among the nearest DECIDER_SEARCH_STEPS accounts above.

import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../core/account.js';
import { getNumberParam } from '../config/params.js';
import { DAY_SEC, daysParamSec } from './time.js';

export type AddStatus = 'ok' | 'waiting' | 'closed';

/** How far above an adder a flag looks for an established decider before it goes to the founder. */
export const DECIDER_SEARCH_STEPS = 64;
/** Most paused accounts that close in one block when nobody added them back; the rest close in the next blocks. */
export const MAX_CLOSES_PER_BLOCK = 100;

export interface AddRow {
  accountId: string;
  addedBy: string | null;
  founderId: string;
  depth: number;
  addedAt: number;
  addedHeight: number;
  status: AddStatus;
  waitingSince: number | null;
  waitingUntil: number | null;
  waitingReason: string | null;
  closedAt: number | null;
  closeReason: string | null;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toRow(r: Record<string, unknown>): AddRow {
  return {
    accountId: String(r.account_id),
    addedBy: str(r.added_by),
    founderId: String(r.founder_id),
    depth: Number(r.depth),
    addedAt: Number(r.added_at),
    addedHeight: Number(r.added_height),
    status: r.status as AddStatus,
    waitingSince: num(r.waiting_since),
    waitingUntil: num(r.waiting_until),
    waitingReason: str(r.waiting_reason),
    closedAt: num(r.closed_at),
    closeReason: str(r.close_reason),
  };
}

export function getAdd(db: DatabaseSync, accountId: string): AddRow | null {
  const r = db.prepare('SELECT * FROM adds WHERE account_id = ?').get(accountId) as Record<string, unknown> | undefined;
  return r ? toRow(r) : null;
}

/** A founder: in the genesis file, at the top of the chain. */
export function isFounder(db: DatabaseSync, accountId: string): boolean {
  const a = getAdd(db, accountId);
  return a !== null && a.addedBy === null;
}

/**
 * Why `accountId` may not act for the add chain now (add someone, flag, decide,
 * add back), or null: an open person account whose standing is ok. A business
 * account can be added but adds nobody.
 */
export function addStandingProblem(db: DatabaseSync, accountId: string): string | null {
  const a = getAccount(db, accountId);
  if (!a) return `account ${accountId} is not on the chain`;
  if (!a.isActive) return 'this account is closed';
  if (a.type !== 'individual') return 'only a person account can do this, not a business';
  const add = getAdd(db, accountId);
  if (!add) return 'this account is not in the add chain';
  if (add.status === 'waiting') return 'this account is paused until someone adds it again';
  if (add.status === 'closed') return 'this account is closed';
  return null;
}

/** Days since the account was made. */
export function accountAgeDays(db: DatabaseSync, accountId: string, atSec: number): number {
  const a = getAccount(db, accountId);
  return a ? Math.max(0, (atSec - a.createdAt) / DAY_SEC) : 0;
}

/**
 * Why `accountId` is not established at `atSec`, or null: in good standing, and
 * a founder or at least people.established_days old.
 */
export function establishedProblem(db: DatabaseSync, accountId: string, atSec: number): string | null {
  const standing = addStandingProblem(db, accountId);
  if (standing) return standing;
  if (isFounder(db, accountId)) return null;
  const a = getAccount(db, accountId)!;
  const need = daysParamSec(db, 'people.established_days');
  if (atSec - a.createdAt < need) {
    return `an account must be ${getNumberParam(db, 'people.established_days')} days old for this; this one is ${Math.floor(accountAgeDays(db, accountId, atSec))}`;
  }
  return null;
}

function nextSeq(db: DatabaseSync, accountId: string): number {
  const r = db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM add_history WHERE account_id = ?').get(accountId) as { s: number };
  return Number(r.s) + 1;
}

/** A new account joined through an invite from `adderId`. */
export function recordJoin(db: DatabaseSync, accountId: string, adderId: string, ts: number, height: number): void {
  const adder = getAdd(db, adderId);
  if (!adder) throw new Error(`the adder ${adderId} is not in the add chain`);
  db.prepare(
    "INSERT INTO adds (account_id, added_by, founder_id, depth, added_at, added_height, status) VALUES (?, ?, ?, ?, ?, ?, 'ok')",
  ).run(accountId, adderId, adder.founderId, adder.depth + 1, ts, height);
  db.prepare("INSERT INTO add_history (account_id, seq, added_by, kind, at, height) VALUES (?, ?, ?, 'join', ?, ?)").run(
    accountId,
    nextSeq(db, accountId),
    adderId,
    ts,
    height,
  );
}

/** Why `adderId` may not add `targetId` back at `atSec`, or null. */
export function readdProblem(db: DatabaseSync, adderId: string, targetId: string, atSec: number): string | null {
  if (adderId === targetId) return 'an account cannot add itself back';
  const est = establishedProblem(db, adderId, atSec);
  if (est) return est;
  const t = getAdd(db, targetId);
  const acct = getAccount(db, targetId);
  if (!t || !acct) return 'that account is not on the chain';
  if (!acct.isActive || t.status === 'closed') return 'that account is closed';
  if (t.status !== 'waiting') return 'that account is not paused';
  if (t.waitingUntil !== null && t.waitingUntil < atSec) return 'the time to add that account back has run out';
  // A flag on it stays open and goes up the new adder's chain
  // (rerouteCasesOf), so the new adder never decides it. Its flagger cannot be
  // the one to add it back.
  if (db.prepare("SELECT 1 FROM people_cases WHERE target_id = ? AND flagger_id = ? AND status = 'open' LIMIT 1").get(targetId, adderId)) {
    return 'you flagged that account; take the flag back before adding it back';
  }
  // Every account must lead up to a founder: someone below the paused account
  // (it added them, or added who added them) cannot be the one to add it back.
  if (isAbove(db, targetId, adderId)) {
    return 'that account is above you in the add chain; someone outside your branch has to add it back';
  }
  return null;
}

/** Is `upperId` somewhere above `lowerId` in the add chain? Walks only the steps between their depths, in SQL. */
export function isAbove(db: DatabaseSync, upperId: string, lowerId: string): boolean {
  const upper = getAdd(db, upperId);
  const lower = getAdd(db, lowerId);
  if (!upper || !lower) return false;
  if (upper.founderId !== lower.founderId || upper.depth >= lower.depth) return false;
  const r = db
    .prepare(
      `WITH RECURSIVE up(id, d) AS (
         SELECT added_by, 1 FROM adds WHERE account_id = ?
         UNION ALL
         SELECT a.added_by, up.d + 1 FROM adds a JOIN up ON a.account_id = up.id WHERE up.d < ?
       )
       SELECT id FROM up WHERE d = ?`,
    )
    .get(lowerId, lower.depth - upper.depth, lower.depth - upper.depth) as { id: string | null } | undefined;
  return r?.id === upperId;
}

/** `adderId` adds a paused account back: it counts as a person again, and `adderId` is responsible from now on. */
export function applyReadd(db: DatabaseSync, adderId: string, targetId: string, ts: number, height: number): boolean {
  if (readdProblem(db, adderId, targetId, ts) !== null) return false;
  const adder = getAdd(db, adderId)!;
  const target = getAdd(db, targetId)!;
  const depth = adder.depth + 1;
  // Everyone below the target moves with it: same founder as the new adder,
  // and as many steps deeper (or shallower) as the target moved. The branch was
  // checked above to hold no loop; UNION stops even if one slipped in.
  db.prepare(
    `WITH RECURSIVE below(id) AS (
       SELECT account_id FROM adds WHERE added_by = ?
       UNION
       SELECT a.account_id FROM adds a JOIN below ON a.added_by = below.id
     )
     UPDATE adds SET founder_id = ?, depth = depth + ? WHERE account_id IN (SELECT id FROM below)`,
  ).run(targetId, adder.founderId, depth - target.depth);
  db.prepare(
    `UPDATE adds SET added_by = ?, founder_id = ?, depth = ?, added_at = ?, added_height = ?, status = 'ok',
            waiting_since = NULL, waiting_until = NULL, waiting_reason = NULL WHERE account_id = ?`,
  ).run(adderId, adder.founderId, depth, ts, height, targetId);
  db.prepare("INSERT INTO add_history (account_id, seq, added_by, kind, at, height) VALUES (?, ?, ?, 'readd', ?, ?)").run(
    targetId,
    nextSeq(db, targetId),
    adderId,
    ts,
    height,
  );
  return true;
}

/**
 * Pause every account `adderId` is responsible for that still counts as a
 * person, in one statement however many there are. Returns the ones paused.
 */
export function pauseAddsOf(db: DatabaseSync, adderId: string, reason: string, ts: number): string[] {
  const until = ts + daysParamSec(db, 'people.readd_window_days');
  const rows = db
    .prepare("UPDATE adds SET status = 'waiting', waiting_since = ?, waiting_until = ?, waiting_reason = ? WHERE added_by = ? AND status = 'ok' RETURNING account_id")
    .all(ts, until, reason, adderId) as Array<{ account_id: string }>;
  return rows.map((r) => r.account_id).sort();
}

/** The accounts `accountId` is responsible for now, oldest add first (the first `limit`, for screens). */
export function directAdds(db: DatabaseSync, accountId: string, limit = 200): AddRow[] {
  return (db.prepare('SELECT * FROM adds WHERE added_by = ? ORDER BY added_at, account_id LIMIT ?').all(accountId, limit) as Array<Record<string, unknown>>).map(toRow);
}

/** From `accountId` up toward its founder: itself first, at most `max` rows (for screens; block apply never walks the chain). */
export function chainUp(db: DatabaseSync, accountId: string, max = 50): AddRow[] {
  const out: AddRow[] = [];
  const seen = new Set<string>();
  let id: string | null = accountId;
  while (id !== null && !seen.has(id) && out.length < max) {
    seen.add(id);
    const row = getAdd(db, id);
    if (!row) break;
    out.push(row);
    id = row.addedBy;
  }
  return out;
}

/** One account above an adder, as the decider search reads it. */
export interface DeciderCandidate {
  accountId: string;
  isFounder: boolean;
  /** Open, a person, in good standing, and old enough (or a founder). */
  established: boolean;
}

/**
 * The nearest `max` accounts above `accountId`, nearest first, in one query,
 * with what the decider search needs. `atSec` decides who is established.
 */
export function accountsAbove(db: DatabaseSync, accountId: string, atSec: number, max = DECIDER_SEARCH_STEPS): DeciderCandidate[] {
  const need = daysParamSec(db, 'people.established_days');
  const rows = db
    .prepare(
      `WITH RECURSIVE up(id, d) AS (
         SELECT added_by, 1 FROM adds WHERE account_id = ?
         UNION ALL
         SELECT a.added_by, up.d + 1 FROM adds a JOIN up ON a.account_id = up.id WHERE up.d < ?
       )
       SELECT up.id AS id, ad.added_by AS added_by, ad.status AS status, ac.is_active AS is_active, ac.type AS type, ac.created_at AS created_at
         FROM up JOIN adds ad ON ad.account_id = up.id JOIN accounts ac ON ac.id = up.id
        ORDER BY up.d`,
    )
    .all(accountId, max) as Array<{ id: string; added_by: string | null; status: string; is_active: number; type: string; created_at: number }>;
  return rows.map((r) => {
    const founder = r.added_by === null;
    const standing = Number(r.is_active) === 1 && r.type === 'individual' && r.status === 'ok';
    return { accountId: r.id, isFounder: founder, established: standing && (founder || atSec - Number(r.created_at) >= need) };
  });
}

/** Founders other than those named, open and in good standing, in account order. */
export function otherFounders(db: DatabaseSync, exclude: string[]): string[] {
  const rows = db
    .prepare(
      `SELECT ad.account_id AS id FROM adds ad JOIN accounts ac ON ac.id = ad.account_id
        WHERE ad.added_by IS NULL AND ad.status = 'ok' AND ac.is_active = 1 AND ac.type = 'individual' ORDER BY ad.account_id`,
    )
    .all() as Array<{ id: string }>;
  return rows.map((r) => r.id).filter((id) => !exclude.includes(id));
}

/** How many accounts `accountId` added (joins and re-adds) since `sinceSec`. */
export function addsSince(db: DatabaseSync, accountId: string, sinceSec: number): number {
  const r = db.prepare("SELECT COUNT(*) AS c FROM add_history WHERE added_by = ? AND kind IN ('join', 'readd') AND at >= ?").get(accountId, sinceSec) as { c: number };
  return Number(r.c);
}

export interface AddHistoryRow {
  accountId: string;
  seq: number;
  addedBy: string | null;
  kind: 'founder' | 'join' | 'readd';
  at: number;
  height: number;
}

export function addHistory(db: DatabaseSync, accountId: string): AddHistoryRow[] {
  return (db.prepare('SELECT * FROM add_history WHERE account_id = ? ORDER BY seq').all(accountId) as Array<Record<string, unknown>>).map((r) => ({
    accountId: String(r.account_id),
    seq: Number(r.seq),
    addedBy: str(r.added_by),
    kind: r.kind as AddHistoryRow['kind'],
    at: Number(r.at),
    height: Number(r.height),
  }));
}
