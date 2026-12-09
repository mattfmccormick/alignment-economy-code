// Remembers which (account, nonce) pairs this node has already accepted, so a
// signed request or subscribe handshake works once and only once.
//
// A signed timestamp is accepted while it is within SIGNATURE_WINDOW_SECONDS of
// the node's clock, in either direction. So a nonce only has to be remembered
// until its own timestamp plus that window: after that the timestamp check
// alone rejects a replay. That keeps the cache small.
//
// IN MEMORY, ON PURPOSE, FOR NOW. This is per node process:
//   - A restart forgets every nonce. A request captured in the last five
//     minutes before a restart could be replayed once after it. Acceptable at
//     today's scale; noted for the professional team.
//   - Each node has its own cache, so a request signed for node A can be
//     replayed once at node B of the same network within the window. Network
//     id binding stops cross-network replay, not cross-node replay. Most
//     signed requests either queue a separately signed chain operation (which
//     the chain de-duplicates) or touch node-local rows the signer asked for.
//   - Phase 2 (Postgres, several API servers) should move this to a shared
//     store with the same expiry rule.
//
// BOUNDED. At most MAX_ENTRIES live nonces. When it is full of entries that
// have not expired yet, new requests are refused (fail closed) rather than
// evicting live entries, because evicting a live entry would re-open the replay
// it was guarding against. The IP rate limiter keeps an honest node far below
// this ceiling.

import type { DatabaseSync } from 'node:sqlite';
import { SIGNATURE_WINDOW_SECONDS } from '../../core/request-signing.js';

const MAX_ENTRIES = 100_000;
/** Sweep expired entries at most this often (or whenever the cache is full). */
const SWEEP_INTERVAL_MS = 30_000;

export type NonceResult = 'ok' | 'replay' | 'full';

class NonceCache {
  /** key -> unix second after which the entry can be forgotten */
  private readonly entries = new Map<string, number>();
  private lastSweepMs = 0;

  has(key: string): boolean {
    const expiry = this.entries.get(key);
    if (expiry === undefined) return false;
    if (expiry < Math.floor(Date.now() / 1000)) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  /** Record a nonce as used. Returns 'replay' if it already was. */
  consume(key: string, signedTimestamp: number): NonceResult {
    if (this.has(key)) return 'replay';
    const nowMs = Date.now();
    if (this.entries.size >= MAX_ENTRIES || nowMs - this.lastSweepMs > SWEEP_INTERVAL_MS) {
      this.sweep(Math.floor(nowMs / 1000));
      this.lastSweepMs = nowMs;
    }
    if (this.entries.size >= MAX_ENTRIES) return 'full';
    this.entries.set(key, signedTimestamp + SIGNATURE_WINDOW_SECONDS);
    return 'ok';
  }

  private sweep(nowSec: number): void {
    for (const [key, expiry] of this.entries) {
      if (expiry < nowSec) this.entries.delete(key);
    }
  }
}

// One cache per database handle, which in practice means one per node. Tests
// that build many apps on fresh databases get independent caches.
const caches = new WeakMap<DatabaseSync, NonceCache>();

function cacheFor(db: DatabaseSync): NonceCache {
  let c = caches.get(db);
  if (!c) {
    c = new NonceCache();
    caches.set(db, c);
  }
  return c;
}

/**
 * Cheap pre-check before the expensive signature verification, so a replayed
 * request is turned away without spending an ML-DSA verify on it.
 */
export function nonceSeen(db: DatabaseSync, scope: string, accountId: string, nonce: string): boolean {
  return cacheFor(db).has(`${scope}:${accountId}:${nonce}`);
}

/**
 * Mark a nonce used. Call only AFTER the signature verified, otherwise anyone
 * could burn other people's nonces or fill the cache without holding a key.
 */
export function consumeNonce(
  db: DatabaseSync,
  scope: string,
  accountId: string,
  nonce: string,
  signedTimestamp: number,
): NonceResult {
  return cacheFor(db).consume(`${scope}:${accountId}:${nonce}`, signedTimestamp);
}
