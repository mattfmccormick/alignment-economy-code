import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { api } from './api';
import { mnemonicToKeypair, hexToBytes } from './crypto';
import {
  buildAccountRegistration,
  deriveAccountId,
  findRegistrationNonce,
  registrationPowZeroBits,
  registrationSigningString,
  registrationStageText,
  type RegistrationStage,
} from './registration';

// The miner registers new accounts exactly like the wallet does.
// A new account needs a signature by its own key and a proof of work before
// the node will queue it, and it exists only once a block carries it. These
// tests pin the wallet's side: the bytes match what ae-node checks, the work
// runs in slices with progress, and registerAccount waits for the account
// (and gives up with a clear message).

const kp = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const accountId = deriveAccountId(kp.publicKey);

describe('registration proofs', () => {
  it('finds the same nonce ae-node does (shared test vector)', async () => {
    // From ae-node: findRegistrationNonce('ae-local', 'ab' x 1952, 12) === 1250.
    const nonce = await findRegistrationNonce('ae-local', 'ab'.repeat(1952), 12);
    expect(nonce).toBe(1250);
    expect(registrationPowZeroBits('ae-local', 'ab'.repeat(1952), 1250)).toBeGreaterThanOrEqual(12);
    expect(registrationPowZeroBits('ae-local', 'ab'.repeat(1952), 0)).toBe(0);
  });

  it('signs the four-line string with the account key', async () => {
    const reg = await buildAccountRegistration({ networkId: 'ae-test', publicKey: kp.publicKey, privateKey: kp.privateKey, powBits: 8 });
    expect(reg.accountId).toBe(accountId);
    expect(reg.type).toBe('individual');
    expect(registrationSigningString('ae-test', accountId, 'individual')).toBe(`ae-account-register-v1\nae-test\n${accountId}\nindividual`);
    const msg = new TextEncoder().encode(registrationSigningString('ae-test', accountId, 'individual'));
    expect(ml_dsa65.verify(hexToBytes(reg.signature), msg, hexToBytes(kp.publicKey))).toBe(true);
    expect(registrationPowZeroBits('ae-test', kp.publicKey, reg.nonce)).toBeGreaterThanOrEqual(8);
  });

  it('works in slices, reports progress, and can be cancelled', async () => {
    const seen: number[] = [];
    const nonce = await findRegistrationNonce('ae-test', kp.publicKey, 16, { sliceMs: 1, onProgress: (p) => seen.push(p.percent) });
    expect(registrationPowZeroBits('ae-test', kp.publicKey, nonce)).toBeGreaterThanOrEqual(16);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((p) => p >= 0 && p <= 99)).toBe(true);

    const stop = new AbortController();
    stop.abort();
    await expect(findRegistrationNonce('ae-test', kp.publicKey, 30, { signal: stop.signal })).rejects.toThrow(/cancelled/);
  });

  it('progress text is plain and names the Alignment Economy', () => {
    const lines = [
      registrationStageText({ stage: 'working', percent: 40 }),
      registrationStageText({ stage: 'sending' }),
      registrationStageText({ stage: 'waiting', secondsWaited: 3 }),
      registrationStageText({ stage: 'waiting', secondsWaited: 45 }),
    ];
    expect(lines[0]).toContain('40%');
    expect(lines[1]).toContain('Alignment Economy');
    expect(lines[3]).toContain('45 seconds');
    for (const l of lines) expect(l).not.toMatch(/—/);
  });
});

describe('registerAccount', () => {
  let posts: Array<Record<string, unknown>>;
  let exists: boolean;
  let pendingOnNode: boolean;
  let commitAfterPolls: number;
  let polls: number;
  let postAnswer: (() => Response) | null;

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  beforeEach(() => {
    posts = [];
    exists = false;
    pendingOnNode = false;
    commitAfterPolls = 1;
    polls = 0;
    postAnswer = null;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return json({ status: 'ok', networkId: 'ae-test', accountRegistration: { powBits: 8, maxPerBlock: 25 } });
      if (url.endsWith('/accounts') && init.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        if (postAnswer) return postAnswer();
        pendingOnNode = true;
        return json({ success: true, data: { accountId, publicKey: body.publicKey, type: body.type, pending: true } }, 202);
      }
      if (url.includes(`/accounts/${accountId}`)) {
        if (pendingOnNode && ++polls > commitAfterPolls) exists = true;
        if (exists) return json({ success: true, data: { id: accountId, publicKey: kp.publicKey } });
        return json({ success: false, error: { code: 'NOT_FOUND', message: 'not found', pending: pendingOnNode } }, 404);
      }
      return json({ success: false, error: { code: 'UNEXPECTED', message: url } }, 500);
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('proves, sends only public data, then waits for the block', async () => {
    const stages: RegistrationStage['stage'][] = [];
    const res = await api.registerAccount({
      publicKey: kp.publicKey,
      privateKey: kp.privateKey,
      pollMs: 1,
      onStage: (s) => stages.push(s.stage),
    });
    expect(res.success).toBe(true);
    expect(res.accountId).toBe(accountId);
    expect(posts).toHaveLength(1);
    expect(Object.keys(posts[0]).sort()).toEqual(['nonce', 'publicKey', 'signature', 'type']);
    expect(JSON.stringify(posts[0])).not.toContain(kp.privateKey);
    expect(registrationPowZeroBits('ae-test', kp.publicKey, posts[0].nonce as number)).toBeGreaterThanOrEqual(8);
    expect(stages[0]).toBe('working');
    expect(stages).toContain('sending');
    expect(stages[stages.length - 1]).toBe('waiting');
  });

  it('gives up with a clear message when the network is slow, and a retry resumes without new work', async () => {
    commitAfterPolls = Number.POSITIVE_INFINITY;
    const slow = await api.registerAccount({ publicKey: kp.publicKey, privateKey: kp.privateKey, pollMs: 1, timeoutMs: 20 });
    expect(slow.success).toBe(false);
    if (slow.success) return;
    expect(slow.code).toBe('REGISTRATION_TIMEOUT');
    expect(slow.message).toContain('Alignment Economy');
    expect(slow.message).not.toMatch(/—/);

    // The node still holds the registration, so trying again just waits.
    commitAfterPolls = polls + 1;
    const retry = await api.registerAccount({ publicKey: kp.publicKey, privateKey: kp.privateKey, pollMs: 1 });
    expect(retry.success).toBe(true);
    expect(posts).toHaveLength(1);
  });

  it('returns an existing account without any work', async () => {
    exists = true;
    const res = await api.registerAccount({ publicKey: kp.publicKey, privateKey: kp.privateKey });
    expect(res.success).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it("passes on the node's reason when it refuses the registration", async () => {
    postAnswer = () => json({ success: false, error: { code: 'INVALID_POW', message: 'proof of work too weak' } }, 400);
    const res = await api.registerAccount({ publicKey: kp.publicKey, privateKey: kp.privateKey, pollMs: 1 });
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.code).toBe('INVALID_POW');
    expect(res.message).toBe('proof of work too weak');
  });
});
