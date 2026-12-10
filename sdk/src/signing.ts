// Signature formats ae-node accepts, byte for byte. Each kind of signature
// starts with its own tag and names the chain (network id and genesis block
// hash), so a signature made for one purpose (or one chain) can never be
// accepted as another.
//
//   API request (ae-request-v3), one field per line:
//     ae-request-v3
//     <networkId>              from GET /api/v1/status
//     <genesisHash>            from GET /api/v1/status
//     <METHOD>                 upper case, e.g. POST
//     <path>                   as the node sees it, e.g. /api/v1/miners/vouches
//     <accountId>
//     <timestamp>              unix seconds; the node allows 5 minutes of drift
//     <nonce>                  32 to 128 lowercase hex chars, used once
//     <sha256 hex of canonical JSON of the payload>
//
//   WebSocket subscribe (ae-ws-subscribe-v3):
//     ae-ws-subscribe-v3 \n networkId \n genesisHash \n accountId \n role \n timestamp \n nonce
//
//   Payment (ae-tx-v3):
//     ae-tx-v3 \n networkId \n genesisHash \n JSON.stringify(payload) \n timestamp
//     where payload is { from, to, amount, pointType, isInPerson,
//     recipientIsHuman, memo } in exactly that key order.
//
//   Chain operation (ae-chain-op-v1): vouches, miner sign-ups, verification
//   panels and tags, everything that rides a block:
//     ae-chain-op-v1 \n networkId \n genesisHash \n <the op's canonical bytes>
//   genesisHash (GET /status) is the chain's block 0 hash, so an op signed for
//   one chain is worthless on another that shares its network id.
//
// Mirrors ae-node/src/core/request-signing.ts (requests and subscribe),
// ae-node/src/core/crypto.ts (payments) and ae-node/src/core/chain-domain.ts
// (chain operations). Change them together or every signature stops verifying.

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes, bytesToHex } from './crypto.js';

export const REQUEST_SIGNATURE_PREFIX = 'ae-request-v3';
export const SUBSCRIBE_SIGNATURE_PREFIX = 'ae-ws-subscribe-v3';
export const TRANSACTION_SIGNATURE_PREFIX = 'ae-tx-v3';
export const CHAIN_OP_SIGNING_PREFIX = 'ae-chain-op-v1';

/** Which chain an operation is signed for: networkId and genesisHash from GET /status. */
export interface ChainDomain {
  networkId: string;
  genesisHash: string;
}

/** The exact text a chain operation's signature covers. */
export function chainOpSigningString(domain: ChainDomain, canonical: string): string {
  return `${CHAIN_OP_SIGNING_PREFIX}\n${domain.networkId}\n${domain.genesisHash}\n${canonical}`;
}

const encoder = new TextEncoder();

/**
 * Deterministic JSON: object keys sorted, undefined and functions dropped
 * from objects (and written as null inside arrays), the same rules
 * JSON.stringify uses otherwise. Signer and verifier hash the same bytes no
 * matter what order the payload's keys were written in.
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

/** A fresh single-use nonce: 16 random bytes as 32 hex characters. */
export function randomNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export interface RequestSigningInput {
  networkId: string;
  /** GET /status genesisHash. */
  genesisHash: string;
  method: string;
  /** Path as the node receives it, starting /api/v1, query string included. */
  path: string;
  accountId: string;
  timestamp: number;
  nonce: string;
  /** The body's `payload` object. Signed GETs use {}. */
  payload: unknown;
}

/** The exact text an API request signature covers. */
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
    bytesToHex(sha256(encoder.encode(canonicalJson(input.payload)))),
  ].join('\n');
}

/** Sign an API request. Returns the hex ML-DSA-65 signature. */
export function signRequest(input: RequestSigningInput, privateKeyHex: string): string {
  return bytesToHex(ml_dsa65.sign(encoder.encode(requestSigningString(input)), hexToBytes(privateKeyHex)));
}

export interface SubscribeSigningInput {
  networkId: string;
  /** GET /status genesisHash. */
  genesisHash: string;
  accountId: string;
  role: 'participant' | 'miner';
  timestamp: number;
  nonce: string;
}

/** The exact text a WebSocket subscribe signature covers. */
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

/** Sign a WebSocket subscribe handshake. */
export function signSubscribe(input: SubscribeSigningInput, privateKeyHex: string): string {
  return bytesToHex(ml_dsa65.sign(encoder.encode(subscribeSigningString(input)), hexToBytes(privateKeyHex)));
}

/** The seven fields a payment signature covers, in the order they are signed. */
export interface TransactionSigningPayload {
  from: string;
  to: string;
  /** Base-unit integer string (10^8 per point). */
  amount: string;
  pointType: string;
  isInPerson: boolean;
  recipientIsHuman: boolean;
  memo: string;
}

/** The exact text a payment signature (or countersignature) covers. */
export function transactionSigningString(payload: TransactionSigningPayload, timestamp: number, domain: ChainDomain): string {
  // Rebuilt field by field: the JSON is not sorted, so key order is part of
  // the format and a caller's object with keys in another order must still
  // sign the bytes the node expects.
  const ordered = {
    from: payload.from,
    to: payload.to,
    amount: payload.amount,
    pointType: payload.pointType,
    isInPerson: payload.isInPerson,
    recipientIsHuman: payload.recipientIsHuman,
    memo: payload.memo,
  };
  return `${TRANSACTION_SIGNATURE_PREFIX}\n${domain.networkId}\n${domain.genesisHash}\n${JSON.stringify(ordered)}\n${timestamp}`;
}

/** Sign a payment: the sender's signature, or the receiver's countersignature. */
export function signTransactionPayload(
  payload: TransactionSigningPayload,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): string {
  return bytesToHex(ml_dsa65.sign(encoder.encode(transactionSigningString(payload, timestamp, domain)), hexToBytes(privateKeyHex)));
}

/** Check a payment signature the way the node does. */
export function verifyTransactionPayload(
  payload: TransactionSigningPayload,
  timestamp: number,
  signatureHex: string,
  publicKeyHex: string,
  domain: ChainDomain,
): boolean {
  try {
    return ml_dsa65.verify(
      hexToBytes(signatureHex),
      encoder.encode(transactionSigningString(payload, timestamp, domain)),
      hexToBytes(publicKeyHex),
    );
  } catch {
    return false;
  }
}

/** A signed vouch_create operation, the thing that rides the chain. */
export interface VouchCreateOperation {
  type: 'vouch_create';
  voucherId: string;
  vouchedId: string;
  stakePercent: number;
  timestamp: number;
  signature: string;
}

/**
 * Sign a vouch_create operation over its canonical pipe-joined bytes behind
 * the chain prefix (ae-node/src/verification/vouch-operation.ts).
 */
export function signVouchCreate(
  voucherId: string,
  vouchedId: string,
  stakePercent: number,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): VouchCreateOperation {
  const canonical = `vouch_create|${voucherId}|${vouchedId}|${stakePercent}|${timestamp}`;
  const signature = bytesToHex(
    ml_dsa65.sign(encoder.encode(chainOpSigningString(domain, canonical)), hexToBytes(privateKeyHex)),
  );
  return { type: 'vouch_create', voucherId, vouchedId, stakePercent, timestamp, signature };
}
