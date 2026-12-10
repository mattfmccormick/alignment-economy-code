// Which chain a signed operation belongs to.
//
// Every operation that rides a block (vouches, miner sign-ups, verification
// panels, tags) and every account registration is signed over bytes that start
// with the chain's network id AND its genesis block hash:
//
//     ae-chain-op-v1
//     <networkId>          GET /api/v1/status networkId
//     <genesisHash>        GET /api/v1/status genesisHash (block 0's hash)
//     <the op's own canonical bytes>
//
// Why both. The network id is a label two chains can share (every developer's
// solo chain is "ae-local", and a relaunch keeps its name). The genesis hash
// commits to the genesis file and its timestamp, so it is unique to one chain.
// Without either, a panel score, vouch or tag signed for a test chain was valid
// on the real one, letter for letter, and anyone holding a copy could replay it.
//
// Ids a node derives from an operation (panel, vouch, miner, product, space and
// tag-row ids) also fold in both values, so the same signed bytes can never name
// the same row on two chains.
//
// The wallet, the miner app and the SDK build the same prefix from /status.

import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_NETWORK_ID, getNetworkId } from './network-id.js';

export const CHAIN_OP_SIGNING_PREFIX = 'ae-chain-op-v1';

/**
 * Stands in for the genesis hash on a database that has no block 0 (unit tests
 * and hand-built apps that never create one). Signer and verifier on the same
 * database read the same value, so their signatures still agree; no real chain
 * ever uses it, because a running node always has a genesis block.
 */
export const NO_GENESIS_HASH = 'no-genesis';

export interface ChainDomain {
  networkId: string;
  genesisHash: string;
}

/**
 * What chainDomain() reports for a database that was never told its network
 * and has no block 0 (unit tests, hand-built apps). Signing helpers fall back
 * to it when given no domain, so signer and verifier agree there; verifiers
 * never default, they always read chainDomain(db).
 */
export const UNSET_CHAIN_DOMAIN: ChainDomain = { networkId: DEFAULT_NETWORK_ID, genesisHash: NO_GENESIS_HASH };

const genesisHashes = new WeakMap<DatabaseSync, string>();

/** Block 0's hash, read once per database handle (it never changes). */
export function getGenesisHash(db: DatabaseSync): string {
  const cached = genesisHashes.get(db);
  if (cached) return cached;
  const row = db.prepare('SELECT hash FROM blocks WHERE number = 0').get() as { hash: string } | undefined;
  if (!row) return NO_GENESIS_HASH; // not cached: a genesis block may be written later
  genesisHashes.set(db, row.hash);
  return row.hash;
}

/** The network id and genesis hash this database's chain signs under. */
export function chainDomain(db: DatabaseSync): ChainDomain {
  return { networkId: getNetworkId(db), genesisHash: getGenesisHash(db) };
}

/** The exact text an operation's signature covers. */
export function chainOpSigningString(domain: ChainDomain, canonical: string): string {
  return `${CHAIN_OP_SIGNING_PREFIX}\n${domain.networkId}\n${domain.genesisHash}\n${canonical}`;
}

/** UTF-8 bytes of chainOpSigningString, ready to sign or verify. */
export function chainOpSigningBytes(domain: ChainDomain, canonical: string): Uint8Array {
  return new TextEncoder().encode(chainOpSigningString(domain, canonical));
}

/**
 * The seed for an id derived from an operation's signature. `tag` names the
 * kind of row (and its version); `extra` distinguishes rows one op makes.
 */
export function derivedIdSeed(domain: ChainDomain, tag: string, signature: string, extra?: string | number): string {
  const base = `${tag}\n${domain.networkId}\n${domain.genesisHash}\n${signature}`;
  return extra === undefined ? base : `${base}\n${extra}`;
}
