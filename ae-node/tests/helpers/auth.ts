// Shared builders for v2 signed requests (ae-request-v2) in tests.
//
// Every auth-gated route verifies a signature over the network id, method,
// path, account, timestamp, nonce and payload (src/core/request-signing.ts).
// Tests used to hand-build `{ accountId, timestamp, signature, payload }`
// envelopes in a dozen files; they now call these so the format lives in one
// place.

import { randomBytes } from 'node:crypto';
import { signRequest, signSubscribe } from '../../src/core/request-signing.js';
import { DEFAULT_NETWORK_ID } from '../../src/core/network-id.js';

export interface SignOptions {
  /** Defaults to 'ae-local', what an untagged test database reports. */
  networkId?: string;
  timestamp?: number;
  nonce?: string;
}

export function freshNonce(): string {
  return randomBytes(16).toString('hex');
}

/**
 * A signed JSON body for a POST / PUT / DELETE. `path` is the full request
 * path as sent, for example '/api/v1/contacts' (query string included if any).
 */
export function signedBody(
  method: string,
  path: string,
  accountId: string,
  privateKey: string,
  payload: object = {},
  opts: SignOptions = {},
): { accountId: string; timestamp: number; nonce: string; signature: string; payload: object } {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const nonce = opts.nonce ?? freshNonce();
  const signature = signRequest(
    { networkId: opts.networkId ?? DEFAULT_NETWORK_ID, method, path, accountId, timestamp, nonce, payload },
    privateKey,
  );
  return { accountId, timestamp, nonce, signature, payload };
}

/** X-AE-* headers for a signed GET of `path` (query string included if any). */
export function signedHeaders(
  path: string,
  accountId: string,
  privateKey: string,
  opts: SignOptions = {},
): Record<string, string> {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const nonce = opts.nonce ?? freshNonce();
  const signature = signRequest(
    { networkId: opts.networkId ?? DEFAULT_NETWORK_ID, method: 'GET', path, accountId, timestamp, nonce, payload: {} },
    privateKey,
  );
  return {
    'X-AE-Account': accountId,
    'X-AE-Timestamp': String(timestamp),
    'X-AE-Nonce': nonce,
    'X-AE-Signature': signature,
  };
}

/** A signed WebSocket subscribe message (ae-ws-subscribe-v2). */
export function signedSubscribe(
  accountId: string,
  privateKey: string,
  role: 'participant' | 'miner' = 'participant',
  opts: SignOptions = {},
): { type: 'subscribe'; accountId: string; role: string; timestamp: number; nonce: string; signature: string } {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const nonce = opts.nonce ?? freshNonce();
  const signature = signSubscribe(
    { networkId: opts.networkId ?? DEFAULT_NETWORK_ID, accountId, role, timestamp, nonce },
    privateKey,
  );
  return { type: 'subscribe', accountId, role, timestamp, nonce, signature };
}
