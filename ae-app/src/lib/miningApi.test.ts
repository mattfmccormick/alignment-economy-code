import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApiError, errorText, resetNetworkId, strictApi } from './api';

// strictApi, which the Mining pages use (they came from the miner app): the
// same calls as api, but a failure throws an ApiError. These watch what goes
// over fetch().

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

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
