// A digest of a JSON value that does not depend on key order.
//
// Gossip de-duplication and the candidate-block stash compare copies of the
// same message by content. Two honest copies relayed along different paths can
// list keys in different orders, so the digest sorts object keys (recursively)
// before hashing. undefined members are dropped and bigints become strings,
// exactly as JSON would carry them.

import { sha256 } from '../core/crypto.js';

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : canonical(x)));
  if (typeof v === 'bigint') return v.toString();
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = canonical(x);
    }
    return out;
  }
  return v;
}

/** SHA-256 (hex) of `v` as canonical JSON. Throws only on input JSON cannot hold (very deep nesting). */
export function contentDigest(v: unknown): string {
  return sha256(JSON.stringify(canonical(v)) ?? 'undefined');
}

/**
 * Digest of a gossiped candidate block's content: everything except
 * `proposalRound`, which a locked proposer changes when it re-proposes the same
 * block and which only feeds gossip de-duplication. Two copies with the same
 * hash and the same digest are the same block; the same hash with a different
 * digest is a different copy of the unhashed parts (transaction bodies, the
 * order of the parent certificate's precommits, the sender's validator list).
 */
export function blockContentDigest(data: unknown): string {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return contentDigest(data);
  return contentDigest({ ...(data as Record<string, unknown>), proposalRound: undefined });
}
