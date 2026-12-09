// Remembers which (account, nonce) pairs this node has already accepted, so a
// signed request or subscribe handshake works once and only once.
//
// A signed timestamp is accepted while it is within SIGNATURE_WINDOW_SECONDS of
// the node's clock, in either direction. So a nonce only has to be remembered
// until its own timestamp plus that window: after that the timestamp check
// alone rejects a replay. Rows past that point are pruned, which keeps the
// table small.
//
// ON DISK, IN THIS NODE'S OWN DATABASE (table request_nonces, db/schema.ts).
// It used to be an in-memory map, so a restart forgot every nonce and a
// request captured in the last five minutes before the restart could be
// replayed once after it. The table survives restarts. It is node-local: it is
// never in a block, the state root or any consensus check, and two nodes'
// tables are expected to differ.
//
// CROSS-NODE REPLAY. Each node has its own table, so a request signed for one
// node can still be replayed once at another node of the same network within
// the five-minute window. (The network id in the signature stops replay onto a
// different network, not onto a different node of the same one.) What that
// replay can do depends on the route:
//   - Requests that change chain state carry, or become, a transaction or a
//     separately signed chain operation (payments, vouches, miner and
//     validator changes, panels, tags). The chain de-duplicates those by id or
//     by per-account sequence, so a replay at a second node cannot apply them
//     twice: the copy is refused, or skipped when its block applies.
//   - Requests that write only node-local rows (for example contacts,
//     recurring transfers, vouch requests, miner heartbeats, and court actions
//     while the court is still node-local) have nothing on the chain to
//     de-duplicate them. A captured one can be replayed once at another node
//     within the window, writing the same row there. Reads replay as reads.
//     Closing this needs a nonce store shared by every API server that fronts
//     the same users (Phase 2, with Postgres), using the same expiry rule.
//
// BOUNDED. At most MAX_ENTRIES live nonces. When it is full of entries that
// have not expired yet, new requests are refused (fail closed, AUTH_BUSY)
// rather than evicting live entries, because evicting a live entry would
// re-open the replay it was guarding against. The IP rate limiter keeps an
// honest node far below this ceiling.

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { SIGNATURE_WINDOW_SECONDS } from '../../core/request-signing.js';
import { REQUEST_NONCES_TABLE } from '../../db/schema.js';

const MAX_ENTRIES = 100_000;
/** Prune expired entries at most this often (or whenever the table is full). */
const SWEEP_INTERVAL_MS = 30_000;

export type NonceResult = 'ok' | 'replay' | 'full';

interface NonceStore {
  /** Rows in the table, expired ones included until the next prune. */
  rows: number;
  lastSweepMs: number;
  readonly select: StatementSync;
  readonly insert: StatementSync;
  readonly deleteKeyIfExpired: StatementSync;
  readonly prune: StatementSync;
  readonly count: StatementSync;
}

// One store per database handle, which in practice means one per node. Tests
// that build many apps on fresh databases get independent stores; a test that
// reopens the same file sees the rows the previous handle wrote, exactly like
// a restarted node.
const stores = new WeakMap<DatabaseSync, NonceStore>();

function nowSeconds(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000);
}

function storeFor(db: DatabaseSync): NonceStore {
  const existing = stores.get(db);
  if (existing) return existing;
  // A database created before this table existed gets it here, so the node
  // does not depend on a schema migration having run.
  db.exec(REQUEST_NONCES_TABLE);
  const s: NonceStore = {
    rows: 0,
    lastSweepMs: 0,
    select: db.prepare('SELECT expires_at FROM request_nonces WHERE nonce_key = ?'),
    insert: db.prepare('INSERT OR IGNORE INTO request_nonces (nonce_key, expires_at) VALUES (?, ?)'),
    deleteKeyIfExpired: db.prepare('DELETE FROM request_nonces WHERE nonce_key = ? AND expires_at < ?'),
    prune: db.prepare('DELETE FROM request_nonces WHERE expires_at < ?'),
    count: db.prepare('SELECT COUNT(*) AS c FROM request_nonces'),
  };
  stores.set(db, s);
  // Startup prune: whatever expired while the node was down goes now.
  sweep(s, Date.now());
  return s;
}

function sweep(s: NonceStore, nowMs: number): void {
  s.prune.run(nowSeconds(nowMs));
  s.rows = Number((s.count.get() as { c: number | bigint }).c);
  s.lastSweepMs = nowMs;
}

function isLive(s: NonceStore, key: string, nowSec: number): boolean {
  const row = s.select.get(key) as { expires_at: number | bigint } | undefined;
  return row !== undefined && Number(row.expires_at) >= nowSec;
}

/**
 * Cheap pre-check before the expensive signature verification, so a replayed
 * request is turned away without spending an ML-DSA verify on it.
 */
export function nonceSeen(db: DatabaseSync, scope: string, accountId: string, nonce: string): boolean {
  return isLive(storeFor(db), `${scope}:${accountId}:${nonce}`, nowSeconds());
}

/**
 * Mark a nonce used. Call only AFTER the signature verified, otherwise anyone
 * could burn other people's nonces or fill the table without holding a key.
 * Returns 'replay' if it was already used, 'full' if the table is at its cap
 * with live entries.
 */
export function consumeNonce(
  db: DatabaseSync,
  scope: string,
  accountId: string,
  nonce: string,
  signedTimestamp: number,
): NonceResult {
  const s = storeFor(db);
  const key = `${scope}:${accountId}:${nonce}`;
  const nowMs = Date.now();
  const nowSec = nowSeconds(nowMs);
  if (isLive(s, key, nowSec)) return 'replay';
  if (s.rows >= MAX_ENTRIES || nowMs - s.lastSweepMs > SWEEP_INTERVAL_MS) sweep(s, nowMs);
  if (s.rows >= MAX_ENTRIES) return 'full';
  // An expired row under the same key is dead; clear it so the insert lands.
  s.rows -= Number(s.deleteKeyIfExpired.run(key, nowSec).changes);
  const inserted = Number(s.insert.run(key, signedTimestamp + SIGNATURE_WINDOW_SECONDS).changes);
  if (inserted === 0) return 'replay';
  s.rows += 1;
  return 'ok';
}
