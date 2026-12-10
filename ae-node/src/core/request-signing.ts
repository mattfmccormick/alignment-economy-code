// Signed API requests, version 3 ("ae-request-v3").
//
// WHY THIS EXISTS
//
// Version 1 signed only JSON.stringify(payload) + timestamp. Nothing said WHICH
// action the signature was for, so a signature captured from one request (for
// example an empty `{}` payload on one route) authorized any other route that
// accepted the same payload, on any network, as many times as the attacker
// liked within the 5-minute window.
//
// Version 2 signed a canonical string that names everything the signature
// authorizes: one network, one HTTP method, one path (with its query string),
// one account, one moment, one random nonce, and one payload. The node
// remembers nonces it has accepted, so the same signed request cannot be
// replayed either. Version 3 (December 2026) adds the genesis block hash, so a
// request is bound to one chain, not just a network id two chains can share (a
// chain restarted from a stopped one, every developer's "ae-local").
//
// THE SIGNED STRING
//
// Nine lines joined with a single "\n" (no trailing newline), UTF-8 encoded,
// then signed with the account's ML-DSA-65 key:
//
//   ae-request-v3
//   <networkId>          from GET /api/v1/status, for example "ae-local"
//   <genesisHash>        from GET /api/v1/status (block 0's hash; "no-genesis"
//                        on a database without one, see core/chain-domain.ts)
//   <METHOD>             upper case, for example "POST"
//   <path>               as sent on the wire, starting at /api/v1, including
//                        any query string, for example "/api/v1/contacts/ab12"
//   <accountId>          the signer's 40-hex account id
//   <timestamp>          unix seconds, base-10 integer
//   <nonce>              32 to 128 lower-case hex characters, fresh per request
//   <payloadHash>        sha256 hex of canonicalJson(payload)
//
// No field can contain a newline (the network id, genesis hash, method,
// account id, timestamp, nonce and hash are restricted character sets, and a raw newline
// cannot appear in an HTTP request path), so the lines cannot be shifted to
// make one request's bytes read as another's.
//
// DOMAIN SEPARATION
//
// The first line is a fixed tag. Transactions, chain operations (vouch, miner,
// panel, tagging, validator changes) and the WebSocket subscribe handshake all
// sign bytes that start with something else (a "{", a "[", an operation name,
// or their own tag), so a signature made for any of them can never verify here,
// and a request signature can never verify as one of them.
//
// Every client (ae-app, ae-miner, the sdk, scripts) must build these bytes
// identically. Each keeps its own copy of this logic; tests pin the format.

import { sign, verify, sha256 } from './crypto.js';

export const REQUEST_SIGNATURE_PREFIX = 'ae-request-v3';

/** Tag for the WebSocket subscribe handshake. Different from requests on purpose. */
export const SUBSCRIBE_SIGNATURE_PREFIX = 'ae-ws-subscribe-v3';

/**
 * How far a signed timestamp may be from the node's clock, either way.
 * Five minutes tolerates ordinary clock drift on phones and laptops. The nonce
 * cache, not this window, is what stops replays inside it.
 */
export const SIGNATURE_WINDOW_SECONDS = 300;

const NONCE_RE = /^[0-9a-f]{32,128}$/;

/** A nonce is 16 to 64 random bytes as lower-case hex. */
export function isWellFormedNonce(nonce: unknown): nonce is string {
  return typeof nonce === 'string' && NONCE_RE.test(nonce);
}

/**
 * Deterministic JSON: object keys sorted, no whitespace.
 *
 * Plain JSON.stringify depends on the order keys were inserted, which two
 * programs building "the same" object can disagree on. Sorting removes that.
 * Values serialize exactly as JSON.stringify would (same numbers, same string
 * escapes), and keys whose value is undefined are dropped, because they never
 * reach the server: JSON.stringify drops them from the request body too.
 * Sort order is plain UTF-16 code unit order (Array.prototype.sort), which is
 * identical in every JavaScript engine.
 */
export function canonicalJson(value: unknown): string {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => (v === undefined || typeof v === 'function' ? 'null' : canonicalJson(v))).join(',') + ']';
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined && typeof obj[k] !== 'function')
      .sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
  }
  const s = JSON.stringify(value);
  return s === undefined ? 'null' : s;
}

export interface RequestSigningInput {
  networkId: string;
  /** Block 0's hash (GET /api/v1/status genesisHash). */
  genesisHash: string;
  method: string;
  /** Path as sent on the wire, from /api/v1 on, query string included. */
  path: string;
  accountId: string;
  timestamp: number;
  nonce: string;
  /** The request's payload object. GET requests sign {}. */
  payload: unknown;
}

/** The exact string a v3 request signature covers. See the header comment. */
export function requestSigningString(input: RequestSigningInput): string {
  return [
    REQUEST_SIGNATURE_PREFIX,
    input.networkId,
    input.genesisHash,
    input.method.toUpperCase(),
    input.path,
    input.accountId,
    String(input.timestamp),
    input.nonce,
    sha256(canonicalJson(input.payload)),
  ].join('\n');
}

/** Sign a v3 request. Clients do this; ae-node itself only verifies. */
export function signRequest(input: RequestSigningInput, privateKeyHex: string): string {
  return sign(new TextEncoder().encode(requestSigningString(input)), privateKeyHex);
}

export function verifyRequestSignature(
  input: RequestSigningInput,
  signatureHex: string,
  publicKeyHex: string,
): boolean {
  // Refuse anything that could smuggle a line break into the signed string.
  // The verifier builds the string from what the request claims, so a field
  // carrying "\n" could otherwise be crafted to line up with another layout.
  for (const field of [input.networkId, input.genesisHash, input.method, input.path, input.accountId, input.nonce]) {
    if (typeof field !== 'string' || field.includes('\n') || field.includes('\r')) return false;
  }
  if (!Number.isSafeInteger(input.timestamp)) return false;
  return verify(new TextEncoder().encode(requestSigningString(input)), signatureHex, publicKeyHex);
}

export interface SubscribeSigningInput {
  networkId: string;
  /** Block 0's hash (GET /api/v1/status genesisHash). */
  genesisHash: string;
  accountId: string;
  role: string;
  timestamp: number;
  nonce: string;
}

/**
 * The exact string a WebSocket subscribe signature covers:
 *
 *   ae-ws-subscribe-v3\n<networkId>\n<genesisHash>\n<accountId>\n<role>\n<timestamp>\n<nonce>
 *
 * Its own tag, so a subscribe signature can never be used as an HTTP request
 * signature or the other way round.
 */
export function subscribeSigningString(input: SubscribeSigningInput): string {
  return [
    SUBSCRIBE_SIGNATURE_PREFIX,
    input.networkId,
    input.genesisHash,
    input.accountId,
    input.role,
    String(input.timestamp),
    input.nonce,
  ].join('\n');
}

/** Sign a subscribe handshake. Clients do this; ae-node itself only verifies. */
export function signSubscribe(input: SubscribeSigningInput, privateKeyHex: string): string {
  return sign(new TextEncoder().encode(subscribeSigningString(input)), privateKeyHex);
}

export function verifySubscribeSignature(
  input: SubscribeSigningInput,
  signatureHex: string,
  publicKeyHex: string,
): boolean {
  for (const field of [input.networkId, input.genesisHash, input.accountId, input.role, input.nonce]) {
    if (typeof field !== 'string' || field.includes('\n') || field.includes('\r')) return false;
  }
  if (!Number.isSafeInteger(input.timestamp)) return false;
  return verify(new TextEncoder().encode(subscribeSigningString(input)), signatureHex, publicKeyHex);
}
