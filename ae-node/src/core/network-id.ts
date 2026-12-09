// Which network this database belongs to (the genesis spec's `networkId`).
//
// Signed messages fold this in so a signature made for one network cannot be
// replayed on another: a testnet payment must not be valid on mainnet just
// because the same key signed it. Every signer (wallet, miner, scripts) reads
// the id from GET /api/v1/status and every verifier reads it from here.
//
// Verifiers read it from memory (per database handle, set at boot). A running
// node also writes it into the database the first time it starts
// (bindNetworkId), so a later restart without the genesis spec cannot quietly
// verify against a different id and fail every signature. A database that was
// never told its network (unit tests, hand-built apps) reports
// DEFAULT_NETWORK_ID.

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

/** The network id this database was bound to on an earlier boot, if any. */
export function readStoredNetworkId(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT value FROM chain_meta WHERE key = 'network_id'").get() as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

/**
 * Bind this database to a network for good, then use that id for verifying.
 *
 * Refuses to start (throws, with what to do) when:
 *   - the database was bound to a different network on an earlier boot; or
 *   - it was never bound but already holds committed payments. Those were
 *     signed in the format used before payment signatures named their network
 *     (crypto.ts signTransactionPayload). This node can no longer verify them,
 *     so no new node could ever sync this chain. The only fix is a fresh
 *     database (and, for a multi-computer network, a fresh genesis).
 * Refusing at boot, with a plain message, beats a node that starts and then
 * fails on the first old block it has to check.
 */
export function bindNetworkId(db: DatabaseSync, networkId: string): void {
  if (typeof networkId !== 'string' || !NETWORK_ID_RE.test(networkId)) {
    throw new Error(`Invalid networkId ${JSON.stringify(networkId)}`);
  }
  const stored = readStoredNetworkId(db);
  if (stored !== null && stored !== networkId) {
    throw new Error(
      `This database belongs to network "${stored}", but the node was started for network ` +
        `"${networkId}". Point the node at the right genesis file, or use a different database.`,
    );
  }
  if (stored === null) {
    const oldPayment = db
      .prepare('SELECT 1 AS x FROM transactions WHERE block_number IS NOT NULL LIMIT 1')
      .get();
    if (oldPayment) {
      throw new Error(
        'This database holds payments signed in the old format, from before payment ' +
          'signatures named their network. They can no longer be verified, so this chain ' +
          'cannot be synced or continued. Stop the node, delete the database file (and its ' +
          '-wal/-shm files) and start fresh. For a multi-computer network, every node needs ' +
          'a fresh database and a new genesis.',
      );
    }
    db.prepare("INSERT INTO chain_meta (key, value) VALUES ('network_id', ?)").run(networkId);
  }
  setNetworkId(db, networkId);
}
