// Signed API requests (ae-request-v3) and the WebSocket subscribe handshake
// (ae-ws-subscribe-v3), miner side. Same code as ae-app/src/lib/request-signing.ts.
//
// This must build byte-for-byte the same strings as ae-node's
// src/core/request-signing.ts, or the node rejects every signed request. The
// node's header comment explains the format and why each field is there; in
// short, a signature names the chain (network id and genesis hash, both from
// GET /status), the method, the path, the account, the time, a single-use nonce
// and the payload, so it cannot be reused for a different action, on a
// different chain, or twice.
//
// Transactions are NOT signed here. They keep their own format in crypto.ts.

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes, bytesToHex } from './crypto';

export const REQUEST_SIGNATURE_PREFIX = 'ae-request-v3';
export const SUBSCRIBE_SIGNATURE_PREFIX = 'ae-ws-subscribe-v3';

/**
 * Deterministic JSON: keys sorted, no whitespace, undefined values dropped
 * (they never reach the server, JSON.stringify drops them from the body).
 * Must match ae-node canonicalJson exactly.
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

/** 16 random bytes as hex. A fresh one for every signed request. */
export function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export interface RequestSigningInput {
  networkId: string;
  /** GET /status genesisHash: block 0's hash. */
  genesisHash: string;
  method: string;
  /** Path as sent on the wire from /api/v1 on, query string included. */
  path: string;
  accountId: string;
  timestamp: number;
  nonce: string;
  payload: unknown;
}

export function requestSigningString(input: RequestSigningInput): string {
  const payloadHash = bytesToHex(sha256(new TextEncoder().encode(canonicalJson(input.payload))));
  return [
    REQUEST_SIGNATURE_PREFIX,
    input.networkId,
    input.genesisHash,
    input.method.toUpperCase(),
    input.path,
    input.accountId,
    String(input.timestamp),
    input.nonce,
    payloadHash,
  ].join('\n');
}

export function signRequest(input: RequestSigningInput, privateKeyHex: string): string {
  const sig = ml_dsa65.sign(new TextEncoder().encode(requestSigningString(input)), hexToBytes(privateKeyHex));
  return bytesToHex(sig);
}

export interface SubscribeSigningInput {
  networkId: string;
  /** GET /status genesisHash: block 0's hash. */
  genesisHash: string;
  accountId: string;
  role: string;
  timestamp: number;
  nonce: string;
}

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

export function signSubscribe(input: SubscribeSigningInput, privateKeyHex: string): string {
  const sig = ml_dsa65.sign(new TextEncoder().encode(subscribeSigningString(input)), hexToBytes(privateKeyHex));
  return bytesToHex(sig);
}
