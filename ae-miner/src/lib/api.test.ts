import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { api, ApiError, fetchEvidenceFile, getChainDomain, resetNetworkId, sealVote, sendCourtOp } from './api';
import { courtCanonicalBytes } from './court-ops';
import { mnemonicToKeypair, hexToBytes, bytesToHex } from './crypto';
import { requestSigningString } from './request-signing';

// The miner signs every auth-gated request itself (ae-request-v3). These tests
// watch what goes over fetch(): the network id and genesis hash come from /status, the body
// carries accountId + timestamp + nonce + signature + payload, and the
// signature verifies over the exact method, path and payload sent.

const kp = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const accountId = bytesToHex(sha256(hexToBytes(kp.publicKey)).slice(0, 20));
const signer = { accountId, privateKey: kp.privateKey };
const GEN = 'cd'.repeat(32);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function verifies(
  networkId: string,
  path: string,
  body: { timestamp: number; nonce: string; signature: string; payload: unknown },
  genesisHash = GEN,
): boolean {
  const msg = requestSigningString({
    networkId, genesisHash, method: 'POST', path, accountId, timestamp: body.timestamp, nonce: body.nonce, payload: body.payload,
  });
  return ml_dsa65.verify(hexToBytes(body.signature), new TextEncoder().encode(msg), hexToBytes(kp.publicKey));
}

describe('miner signed requests', () => {
  beforeEach(() => resetNetworkId());
  afterEach(() => vi.unstubAllGlobals());

  it('signs a sealed court vote over the network and genesis, inside a signed request', async () => {
    const sent: Array<{ url: string; body: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash: 'cd'.repeat(32) });
      sent.push({ url, body: init.body as string });
      return jsonResponse({ success: true, data: { status: 'pending', type: 'court_vote_commit', caseId: 'case-1' } });
    }));
    await sealVote(signer, 'case-1', 1, 'human');
    const body = JSON.parse(sent[0].body);
    const op = body.payload.op;
    expect(op).toMatchObject({ type: 'court_vote_commit', accountId: signer.accountId, caseId: 'case-1', round: 1 });
    expect(op.commitment).toMatch(/^[0-9a-f]{64}$/);
    // The request envelope is signed for this route only.
    expect(verifies('ae-local', '/api/v1/court/cases/case-1/vote-commit', body)).toBe(true);
    expect(verifies('ae-local', '/api/v1/court/cases/case-2/vote-commit', body)).toBe(false);
    // The operation itself is signed over the network id and genesis hash.
    const binding = { networkId: 'ae-local', genesisHash: 'cd'.repeat(32) };
    const unsigned = { ...op };
    delete unsigned.signature;
    const msg = new TextEncoder().encode(courtCanonicalBytes(unsigned, binding));
    expect(ml_dsa65.verify(hexToBytes(op.signature), msg, hexToBytes(kp.publicKey))).toBe(true);
    const other = new TextEncoder().encode(courtCanonicalBytes(unsigned, { ...binding, genesisHash: 'ee'.repeat(32) }));
    expect(ml_dsa65.verify(hexToBytes(op.signature), other, hexToBytes(kp.publicKey))).toBe(false);
  });

  it('re-signs once when the node reports a different network id', async () => {
    let networkId = 'ae-local';
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId, genesisHash: GEN });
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

  it('re-signs once when the node is on a new chain under the same network id', async () => {
    let genesisHash = GEN;
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash });
      attempts += 1;
      const body = JSON.parse(init.body as string);
      if (!verifies('ae-local', '/api/v1/miners/register', body, 'ee'.repeat(32))) {
        return jsonResponse({ success: false, error: { code: 'AUTH_INVALID', message: 'Invalid signature' } }, 401);
      }
      return jsonResponse({ success: true, data: { miner: null } });
    }));
    const p = api.registerMiner(signer, { op: { type: 'miner_register' } });
    genesisHash = 'ee'.repeat(32); // the chain was restarted under the same name
    const res = await p;
    expect(res.success).toBe(true);
    expect(attempts).toBe(2);
  });
});

// Evidence files live on the applicant's node, usually not this miner's. The
// fetch goes to the host named on chain, signed as this miner over the path
// from /api/v1, so the host can check the signer against the chain.
describe('fetchEvidenceFile', () => {
  beforeEach(() => resetNetworkId());
  afterEach(() => vi.unstubAllGlobals());

  const HASH = 'a'.repeat(64);

  it('signs a GET to the host named on chain and returns the bytes', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash: GEN });
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } });
    }));
    const res = await fetchEvidenceFile('https://node.example.org/ae', 'panel-1', HASH, signer);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(new Uint8Array(res.bytes)).toEqual(new Uint8Array([1, 2, 3]));
      expect(res.mimeType).toBe('image/png');
    }
    expect(calls[0].url).toBe(`https://node.example.org/ae/api/v1/evidence/panels/panel-1/files/${HASH}`);
    const h = calls[0].headers;
    const msg = requestSigningString({
      networkId: 'ae-local',
      genesisHash: GEN,
      method: 'GET',
      path: `/api/v1/evidence/panels/panel-1/files/${HASH}`,
      accountId,
      timestamp: Number(h['X-AE-Timestamp']),
      nonce: h['X-AE-Nonce'],
      payload: {},
    });
    expect(h['X-AE-Account']).toBe(accountId);
    expect(ml_dsa65.verify(hexToBytes(h['X-AE-Signature']), new TextEncoder().encode(msg), hexToBytes(kp.publicKey))).toBe(true);
  });

  it('reports an unreachable host and a closed review distinctly', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash: GEN });
      throw new TypeError('Failed to fetch');
    }));
    const down = await fetchEvidenceFile('https://node.example.org', 'panel-1', HASH, signer);
    expect(down).toMatchObject({ ok: false, reason: 'unreachable' });

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash: GEN });
      return jsonResponse({ success: false, error: { code: 'PANEL_CLOSED', message: 'This review is closed.' } }, 410);
    }));
    const closed = await fetchEvidenceFile('https://node.example.org', 'panel-1', HASH, signer);
    expect(closed).toEqual({ ok: false, reason: 'closed', message: 'This review is closed.' });
  });

  it('refuses a host that is not a plain web address without fetching', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const res = await fetchEvidenceFile('javascript:alert(1)', 'panel-1', HASH, signer);
    expect(res.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
    for (const bad of ['file:///etc/passwd', 'https://user:pw@node.example.org', 'https://node.example.org/?x=1', 'ftp://node.example.org']) {
      expect((await fetchEvidenceFile(bad, 'panel-1', HASH, signer)).ok).toBe(false);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it('stops reading a file that says it is bigger than any real evidence file', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash: GEN });
      return new Response(new Uint8Array(16), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Content-Length': String(6 * 1024 * 1024) },
      });
    }));
    const res = await fetchEvidenceFile('https://node.example.org', 'panel-1', HASH, signer);
    expect(res).toMatchObject({ ok: false, reason: 'too_large' });
  });

  it('stops reading a file that keeps coming past the limit, with no length given', async () => {
    let sentChunks = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash: GEN });
      // An endless body: the reader must give up, not buffer it all.
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          sentChunks++;
          controller.enqueue(new Uint8Array(1024));
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }));
    const res = await fetchEvidenceFile('https://node.example.org', 'panel-1', HASH, signer, { maxBytes: 10 * 1024 });
    expect(res).toMatchObject({ ok: false, reason: 'too_large' });
    expect(sentChunks).toBeLessThan(20);
  });

  it('gives up on a host that never answers', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/status')) return Promise.resolve(jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash: GEN }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }));
    const res = await fetchEvidenceFile('https://node.example.org', 'panel-1', HASH, signer, { timeoutMs: 20 });
    expect(res).toMatchObject({ ok: false, reason: 'unreachable' });
    if (!res.ok) expect(res.message).toMatch(/too long/);
  });
});

// The chain (network id and genesis hash) is cached for signing. A node can be
// restarted on a fresh chain under the same name; ops signed for the old
// genesis are then refused. The cache must notice.
describe('the cached chain follows the node', () => {
  let genesisHash: string;
  let courtPosts: string[];
  let refuseOps: number;

  beforeEach(() => {
    resetNetworkId();
    genesisHash = 'a'.repeat(64);
    courtPosts = [];
    refuseOps = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return jsonResponse({ status: 'ok', networkId: 'ae-local', genesisHash });
      if (url.includes('/court/')) {
        courtPosts.push(init.body as string);
        if (refuseOps > 0) {
          refuseOps--;
          return jsonResponse({ success: false, error: { code: 'OP_NOT_APPLICABLE', message: 'signature does not verify' } }, 400);
        }
        return jsonResponse({ success: true, data: { status: 'pending', type: 'court_withdraw', caseId: 'case-1' } });
      }
      return jsonResponse({ success: false, error: { code: 'INVALID_OP_SIGNATURE', message: 'miner operation signature does not verify' } }, 400);
    }));
  });

  afterEach(() => vi.unstubAllGlobals());

  it('a /status naming another genesis block drops the cached chain', async () => {
    expect((await getChainDomain()).genesisHash).toBe('a'.repeat(64));
    genesisHash = 'b'.repeat(64); // the node restarted on a fresh chain
    await api.nodeStatus();
    expect((await getChainDomain()).genesisHash).toBe('b'.repeat(64));
  });

  it('a refused signature drops the cached chain', async () => {
    expect((await getChainDomain()).genesisHash).toBe('a'.repeat(64));
    genesisHash = 'b'.repeat(64);
    await expect(api.registerMiner(signer, { op: { type: 'miner_register' } })).rejects.toBeInstanceOf(ApiError);
    expect((await getChainDomain()).genesisHash).toBe('b'.repeat(64));
  });

  it('a court step refused for its signature is signed again for the new chain, once', async () => {
    await getChainDomain();
    genesisHash = 'b'.repeat(64);
    refuseOps = 1;
    const res = await sendCourtOp(signer, '/court/cases/case-1/withdraw', { type: 'court_withdraw', caseId: 'case-1' });
    expect(res.success).toBe(true);
    expect(courtPosts).toHaveLength(2);
    const first = JSON.parse(courtPosts[0]).payload.op;
    const second = JSON.parse(courtPosts[1]).payload.op;
    const unsigned = { ...second };
    delete unsigned.signature;
    const msg = new TextEncoder().encode(courtCanonicalBytes(unsigned, { networkId: 'ae-local', genesisHash: 'b'.repeat(64) }));
    expect(ml_dsa65.verify(hexToBytes(second.signature), msg, hexToBytes(kp.publicKey))).toBe(true);
    expect(second.signature).not.toBe(first.signature);
  });

  it('does not sign again when the chain did not change', async () => {
    await getChainDomain();
    refuseOps = 2;
    await expect(sendCourtOp(signer, '/court/cases/case-1/withdraw', { type: 'court_withdraw', caseId: 'case-1' })).rejects.toBeInstanceOf(ApiError);
    expect(courtPosts).toHaveLength(1);
  });
});
