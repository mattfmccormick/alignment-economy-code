import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { api, resetNetworkId } from './api';
import { mnemonicToKeypair, hexToBytes, bytesToHex } from './crypto';
import { requestSigningString } from './request-signing';

// The miner signs every auth-gated request itself (ae-request-v2). These tests
// watch what goes over fetch(): the network id comes from /status, the body
// carries accountId + timestamp + nonce + signature + payload, and the
// signature verifies over the exact method, path and payload sent.

const kp = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const accountId = bytesToHex(sha256(hexToBytes(kp.publicKey)).slice(0, 20));
const signer = { accountId, privateKey: kp.privateKey };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function verifies(networkId: string, path: string, body: { timestamp: number; nonce: string; signature: string; payload: unknown }): boolean {
  const msg = requestSigningString({
    networkId, method: 'POST', path, accountId, timestamp: body.timestamp, nonce: body.nonce, payload: body.payload,
  });
  return ml_dsa65.verify(hexToBytes(body.signature), new TextEncoder().encode(msg), hexToBytes(kp.publicKey));
}

describe('miner signed requests', () => {
  beforeEach(() => resetNetworkId());
  afterEach(() => vi.unstubAllGlobals());

  it('signs a vote over the network id, method, path and payload', async () => {
    const sent: Array<{ url: string; body: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local' });
      sent.push({ url, body: init.body as string });
      return jsonResponse({ success: true, data: { recorded: true, verdict: null } });
    }));
    await api.submitVote('case-1', signer, { vote: 'human' });
    const body = JSON.parse(sent[0].body);
    expect(body.payload).toEqual({ vote: 'human' });
    expect(body.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(verifies('ae-local', '/api/v1/court/cases/case-1/vote', body)).toBe(true);
    expect(verifies('ae-local', '/api/v1/court/cases/case-2/vote', body)).toBe(false);
  });

  it('re-signs once when the node reports a different network id', async () => {
    let networkId = 'ae-local';
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId });
      attempts += 1;
      const body = JSON.parse(init.body as string);
      if (!verifies('ae-testnet', '/api/v1/miners/register', body)) {
        return jsonResponse({ success: false, error: { code: 'AUTH_INVALID', message: 'Invalid signature' } }, 401);
      }
      return jsonResponse({ success: true, data: { miner: null } });
    }));
    const p = api.registerMiner(signer, { op: { type: 'miner_register' } });
    networkId = 'ae-testnet'; // the node switched after the wallet cached its id
    const res = await p;
    expect(res.success).toBe(true);
    expect(attempts).toBe(2);
  });
});
