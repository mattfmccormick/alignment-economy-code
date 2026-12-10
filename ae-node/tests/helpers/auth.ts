// Shared builders for signed requests (ae-request-v3) in tests.
//
// Every auth-gated route verifies a signature over the network id, genesis
// hash, method, path, account, timestamp, nonce and payload
// (src/core/request-signing.ts).
// Tests used to hand-build `{ accountId, timestamp, signature, payload }`
// envelopes in a dozen files; they now call these so the format lives in one
// place.

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { signRequest, signSubscribe } from '../../src/core/request-signing.js';
import { DEFAULT_NETWORK_ID } from '../../src/core/network-id.js';
import { NO_GENESIS_HASH, chainDomain, type ChainDomain } from '../../src/core/chain-domain.js';

export interface SignOptions {
  /** Defaults to 'ae-local', what an untagged test database reports. */
  networkId?: string;
  /** Defaults to 'no-genesis', what a database without a block 0 reports. */
  genesisHash?: string;
  /** Sign for this database's chain (its network id and genesis hash). Wins over the two above. */
  db?: DatabaseSync;
  timestamp?: number;
  nonce?: string;
}

function domainOf(opts: SignOptions): ChainDomain {
  if (opts.db) return chainDomain(opts.db);
  return { networkId: opts.networkId ?? DEFAULT_NETWORK_ID, genesisHash: opts.genesisHash ?? NO_GENESIS_HASH };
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
    { ...domainOf(opts), method, path, accountId, timestamp, nonce, payload },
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
    { ...domainOf(opts), method: 'GET', path, accountId, timestamp, nonce, payload: {} },
    privateKey,
  );
  return {
    'X-AE-Account': accountId,
    'X-AE-Timestamp': String(timestamp),
    'X-AE-Nonce': nonce,
    'X-AE-Signature': signature,
  };
}

/** A signed WebSocket subscribe message (ae-ws-subscribe-v3). */
export function signedSubscribe(
  accountId: string,
  privateKey: string,
  role: 'participant' | 'miner' = 'participant',
  opts: SignOptions = {},
): { type: 'subscribe'; accountId: string; role: string; timestamp: number; nonce: string; signature: string } {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const nonce = opts.nonce ?? freshNonce();
  const signature = signSubscribe(
    { ...domainOf(opts), accountId, role, timestamp, nonce },
    privateKey,
  );
  return { type: 'subscribe', accountId, role, timestamp, nonce, signature };
}
