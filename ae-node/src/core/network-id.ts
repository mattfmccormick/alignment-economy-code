// Which network this database belongs to (the genesis spec's `networkId`).
//
// Signed messages fold this in so a signature made for one network cannot be
// replayed on another: a testnet payment must not be valid on mainnet just
// because the same key signed it. Every signer (wallet, miner, scripts) reads
// the id from GET /api/v1/status and every verifier reads it from here.
//
// Held in memory per database handle rather than in a table: the runner sets
// it at boot from the genesis spec it already loaded, so there is exactly one
// source of truth (the spec) and no migration. A database that was never told
// its network (unit tests, hand-built apps) reports DEFAULT_NETWORK_ID, which
// is also what `npm run dev` and the desktop Solo mode run under.

import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_NETWORK_ID = 'ae-local';

// Same rule as genesis-config.ts NETWORK_ID_REGEX (kept local to avoid an
// import cycle through the genesis loader).
const NETWORK_ID_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

const ids = new WeakMap<DatabaseSync, string>();

export function setNetworkId(db: DatabaseSync, networkId: string): void {
  if (typeof networkId !== 'string' || !NETWORK_ID_RE.test(networkId)) {
    throw new Error(`Invalid networkId ${JSON.stringify(networkId)}`);
  }
  ids.set(db, networkId);
}

export function getNetworkId(db: DatabaseSync): string {
  return ids.get(db) ?? DEFAULT_NETWORK_ID;
}
