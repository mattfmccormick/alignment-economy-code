import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { api, getChainDomain, getNetworkId, resetNetworkId, sendCourtOp } from './api';
import { mnemonicToKeypair, deriveAccountId, hexToBytes } from './crypto';
import { requestSigningString } from './request-signing';

// The wallet signs every auth-gated request itself (ae-request-v3). These
// tests watch what actually goes over fetch(): the network id and genesis hash
// are read from /status, a GET carries the signature in X-AE-* headers, a write carries it
// in the body with a nonce, and each signature verifies over the exact
// method + path + payload it was sent with.

const kp = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const signer = { accountId: deriveAccountId(kp.publicKey), privateKey: kp.privateKey };

type Call = { url: string; init: RequestInit };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const GEN = 'f'.repeat(64);

function verifies(
  sig: string,
  input: { networkId: string; genesisHash?: string; method: string; path: string; timestamp: number; nonce: string; payload: unknown },
): boolean {
  const msg = requestSigningString({ genesisHash: GEN, ...input, accountId: signer.accountId });
  return ml_dsa65.verify(hexToBytes(sig), new TextEncoder().encode(msg), hexToBytes(kp.publicKey));
}

describe('signed requests', () => {
  let calls: Call[];
  let networkId: string;
  let genesisHash: string;

  beforeEach(() => {
    resetNetworkId();
    calls = [];
    networkId = 'ae-local';
    genesisHash = GEN;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId, genesisHash });
      return jsonResponse({ contacts: [] });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a GET is signed in headers over the path and an empty payload', async () => {
    const res = await api.getContacts(signer);
    expect(res.success).toBe(true);
    const get = calls.find((c) => c.url.includes('/contacts/'))!;
    expect(get.init.method).toBe('GET');
    expect(get.init.body).toBeUndefined();
    const h = get.init.headers as Record<string, string>;
    expect(h['X-AE-Account']).toBe(signer.accountId);
    expect(h['X-AE-Nonce']).toMatch(/^[0-9a-f]{32}$/);
    expect(
      verifies(h['X-AE-Signature'], {
        networkId: 'ae-local',
        method: 'GET',
        path: `/api/v1/contacts/${signer.accountId}`,
        timestamp: Number(h['X-AE-Timestamp']),
        nonce: h['X-AE-Nonce'],
        payload: {},
      }),
    ).toBe(true);
  });

  it('a write carries accountId, timestamp, nonce, signature and payload in the body', async () => {
    await api.addContact(signer, { contactAccountId: 'b'.repeat(40), nickname: 'Bob' });
    const post = calls.find((c) => c.init.method === 'POST')!;
    const body = JSON.parse(post.init.body as string);
    expect(body.accountId).toBe(signer.accountId);
    expect(body.payload).toEqual({ contactAccountId: 'b'.repeat(40), nickname: 'Bob' });
    expect(
      verifies(body.signature, {
        networkId: 'ae-local',
        method: 'POST',
        path: '/api/v1/contacts',
        timestamp: body.timestamp,
        nonce: body.nonce,
        payload: body.payload,
      }),
    ).toBe(true);
  });

  it('reads the network id once and reuses it', async () => {
    await api.getContacts(signer);
    await api.getRecurring(signer);
    expect(calls.filter((c) => c.url.endsWith('/status'))).toHaveLength(1);
  });

  it('re-signs once when the node switched networks under the wallet', async () => {
    await api.getContacts(signer); // caches 'ae-local'
    networkId = 'ae-testnet';
    let rejected = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId, genesisHash });
      const h = (init.headers ?? {}) as Record<string, string>;
      const ok = verifies(h['X-AE-Signature'], {
        networkId: 'ae-testnet',
        method: 'GET',
        path: `/api/v1/recurring/${signer.accountId}`,
        timestamp: Number(h['X-AE-Timestamp']),
        nonce: h['X-AE-Nonce'],
        payload: {},
      });
      if (!ok) {
        rejected = true;
        return jsonResponse({ success: false, error: { code: 'AUTH_INVALID', message: 'Invalid signature' } }, 401);
      }
      return jsonResponse({ transfers: [] });
    }));
    const res = await api.getRecurring(signer);
    expect(rejected).toBe(true);
    expect(res.success).toBe(true);
  });

  it('re-signs once when the node is on a new chain under the same network id', async () => {
    await api.getContacts(signer); // caches ae-local and the first genesis hash
    genesisHash = 'e'.repeat(64); // the chain was restarted under the same name
    let rejected = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId, genesisHash });
      const h = (init.headers ?? {}) as Record<string, string>;
      const ok = verifies(h['X-AE-Signature'], {
        networkId: 'ae-local',
        genesisHash: 'e'.repeat(64),
        method: 'GET',
        path: `/api/v1/recurring/${signer.accountId}`,
        timestamp: Number(h['X-AE-Timestamp']),
        nonce: h['X-AE-Nonce'],
        payload: {},
      });
      if (!ok) {
        rejected = true;
        return jsonResponse({ success: false, error: { code: 'AUTH_INVALID', message: 'Invalid signature' } }, 401);
      }
      return jsonResponse({ transfers: [] });
    }));
    const res = await api.getRecurring(signer);
    expect(rejected).toBe(true);
    expect(res.success).toBe(true);
  });
});

// The chain (network id and genesis hash) is cached for signing. A node can be
// restarted on a fresh chain under the same name; ops signed for the old
// genesis are then refused. The cache must notice.
describe('the cached chain follows the node', () => {
  let calls: Call[];
  let genesisHash: string;
  let refuseOps: number;

  beforeEach(() => {
    resetNetworkId();
    calls = [];
    genesisHash = 'a'.repeat(64);
    refuseOps = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash });
      if (url.includes('/court/') && refuseOps > 0) {
        refuseOps--;
        return jsonResponse({ success: false, error: { code: 'OP_NOT_APPLICABLE', message: 'signature does not verify' } }, 400);
      }
      if (url.includes('/vouch')) {
        return jsonResponse({ success: false, error: { code: 'INVALID_OP_SIGNATURE', message: 'vouch operation signature does not verify' } }, 400);
      }
      return jsonResponse({ success: true, data: { status: 'pending', type: 'court_withdraw', caseId: 'case-1' } });
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a /status naming another genesis block drops the cached chain', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    await getNetworkId();
    vi.setSystemTime(1_030_000);
    expect((await getChainDomain()).genesisHash).toBe('a'.repeat(64));
    genesisHash = 'b'.repeat(64); // the node restarted on a fresh chain
    vi.setSystemTime(1_061_000); // the network id is re-read; its /status names the new genesis
    await getNetworkId();
    expect((await getChainDomain()).genesisHash).toBe('b'.repeat(64));
  });

  it('a refused signature drops the cached chain', async () => {
    expect((await getChainDomain()).genesisHash).toBe('a'.repeat(64));
    genesisHash = 'b'.repeat(64);
    const refused = await api.createVouch(signer, { op: { type: 'vouch_create' } });
    expect(refused.error?.code).toBe('INVALID_OP_SIGNATURE');
    expect((await getChainDomain()).genesisHash).toBe('b'.repeat(64));
  });

  it('a court step refused for its signature is signed again for the new chain, once', async () => {
    expect((await getChainDomain()).genesisHash).toBe('a'.repeat(64));
    genesisHash = 'b'.repeat(64);
    refuseOps = 1;
    const res = await sendCourtOp(signer, '/court/cases/case-1/withdraw', { type: 'court_withdraw', caseId: 'case-1' });
    expect(res.success).toBe(true);
    const posts = calls.filter((c) => c.url.includes('/court/'));
    expect(posts).toHaveLength(2);
    const first = JSON.parse(String(posts[0].init.body)).payload.op;
    const second = JSON.parse(String(posts[1].init.body)).payload.op;
    expect(second.signature).not.toBe(first.signature);
  });

  it('does not sign again when the chain did not change', async () => {
    await getChainDomain();
    refuseOps = 2;
    const res = await sendCourtOp(signer, '/court/cases/case-1/withdraw', { type: 'court_withdraw', caseId: 'case-1' });
    expect(res.success).toBe(false);
    expect(calls.filter((c) => c.url.includes('/court/'))).toHaveLength(1);
  });
});
