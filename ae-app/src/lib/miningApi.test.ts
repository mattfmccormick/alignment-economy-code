import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ApiError, errorText, fetchEvidenceFile, resetNetworkId, sealVote, strictApi } from './api';
import { courtCanonicalBytes } from './court-ops';
import { mnemonicToKeypair, hexToBytes, bytesToHex } from './crypto';
import { requestSigningString } from './request-signing';

// The calls the Mining pages make (they came from the miner app): a juror's
// sealed vote, evidence files fetched from the applicant's node, and strictApi,
// the same calls as api but a failure throws an ApiError. These watch what goes
// over fetch().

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

describe('a juror\'s sealed vote', () => {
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

describe('strictApi', () => {
  beforeEach(() => resetNetworkId());
  afterEach(() => vi.unstubAllGlobals());

  it('hands back an answer that went through, the same as api', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ success: true, data: { accounts: [], total: 0, page: 1, limit: 50 } })));
    const res = await strictApi.listAccounts({ filter: 'miners' });
    expect(res.success).toBe(true);
    expect(res.data.total).toBe(0);
    expect(vi.mocked(fetch).mock.calls[0][0]).toContain('/accounts?filter=miners');
  });

  it("throws the node's refusal as an ApiError with its status and code", async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse({ success: false, error: { code: 'NOT_FOUND', message: 'Account not found: abc' } }, 404)));
    const e = await strictApi.getAccountInsights('abc', 30).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(404);
    expect((e as ApiError).code).toBe('NOT_FOUND');
    expect(errorText(e, 'Could not load the report.')).toBe('Account not found: abc');
  });

  it('throws a bare refusal too, with its words', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'Validator not found' }, 404)));
    const e = await strictApi.getComputerOf('abc').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(404);
    expect(errorText(e, 'x')).toBe('Validator not found');
  });

  it('throws with status 0 when the node cannot be reached, and falls back to the page\'s words without a reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const e = await strictApi.getLeads(90).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(0);
    expect(errorText(new ApiError('API GET /x failed (500)', 500, undefined), 'Could not load the leads.')).toBe('Could not load the leads.');
  });
});

