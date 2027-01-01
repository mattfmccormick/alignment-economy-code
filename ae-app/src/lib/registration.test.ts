import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { api } from './api';
import { mnemonicToKeypair, deriveAccountId, hexToBytes } from './crypto';
import {
  buildAccountRegistration,
  findRegistrationNonce,
  registrationPowZeroBits,
  registrationSignatureHash,
  registrationSigningString,
  registrationStageText,
  type RegistrationStage,
} from './registration';

// A new account needs a signature by its own key and a proof of work before
// the node will queue it, and it exists only once a block carries it. These
// tests pin the wallet's side: the bytes match what ae-node checks, the work
// runs in slices with progress, and registerAccount waits for the account
// (and gives up with a clear message).

const kp = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const accountId = deriveAccountId(kp.publicKey);

describe('registration proofs', () => {
  it('finds the same nonce ae-node does (shared test vector)', async () => {
    // From ae-node, over key 'ab' x 1952 and signature 'cd' x 3309: the proof
    // of work covers the signature, so the vector names both.
    const pk = 'ab'.repeat(1952);
    const sig = 'cd'.repeat(3309);
    expect(registrationSignatureHash(sig)).toBe('a7caa9d70729411839f52607ae2f7267a01f53d7c84e0872111e162041928a6b');
    const nonce = await findRegistrationNonce('ae-local', pk, sig, 12);
    expect(nonce).toBe(366);
    expect(registrationPowZeroBits('ae-local', pk, sig, 366)).toBeGreaterThanOrEqual(12);
    expect(registrationPowZeroBits('ae-local', pk, 'ef'.repeat(3309), 366)).toBeLessThan(12);
  });

  it('signs the five-line string with the account key, then proves work over that signature', async () => {
    const G = 'f'.repeat(64);
    const reg = await buildAccountRegistration({ networkId: 'ae-test', genesisHash: G, publicKey: kp.publicKey, privateKey: kp.privateKey, powBits: 8 });
    expect(reg.accountId).toBe(accountId);
    expect(reg.type).toBe('individual');
    expect(registrationSigningString('ae-test', G, accountId, 'individual')).toBe(`ae-account-register-v2\nae-test\n${G}\n${accountId}\nindividual`);
    const msg = new TextEncoder().encode(registrationSigningString('ae-test', G, accountId, 'individual'));
    expect(ml_dsa65.verify(hexToBytes(reg.signature), msg, hexToBytes(kp.publicKey))).toBe(true);
    expect(registrationPowZeroBits('ae-test', kp.publicKey, reg.signature, reg.nonce)).toBeGreaterThanOrEqual(8);
  });

  it('works in slices, reports progress, and can be cancelled', async () => {
    const seen: number[] = [];
    const sig = 'cd'.repeat(3309);
    const nonce = await findRegistrationNonce('ae-test', kp.publicKey, sig, 16, { sliceMs: 1, onProgress: (p) => seen.push(p.percent) });
    expect(registrationPowZeroBits('ae-test', kp.publicKey, sig, nonce)).toBeGreaterThanOrEqual(16);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((p) => p >= 0 && p <= 99)).toBe(true);

    const stop = new AbortController();
    stop.abort();
    await expect(findRegistrationNonce('ae-test', kp.publicKey, sig, 30, { signal: stop.signal })).rejects.toThrow(/cancelled/);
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
  let powBits: number;
  let dropAfterPolls: number;
  const GENESIS = 'a'.repeat(64);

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
    powBits = 8;
    dropAfterPolls = Number.POSITIVE_INFINITY;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return json({ status: 'ok', networkId: 'ae-test', genesisHash: GENESIS, accountRegistration: { powBits, maxPerBlock: 25 } });
      if (url.endsWith('/accounts') && init.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        if (postAnswer) return postAnswer();
        pendingOnNode = true;
        return json({ success: true, data: { accountId, publicKey: body.publicKey, type: body.type, pending: true } }, 202);
      }
      if (url.includes(`/accounts/${accountId}`)) {
        if (pendingOnNode && ++polls > commitAfterPolls) exists = true;
        // The node dropped the registration (a busy hour raised the work).
        if (pendingOnNode && polls > dropAfterPolls) pendingOnNode = false;
        if (exists) return json({ success: true, data: { id: accountId, publicKey: kp.publicKey, percentOfEconomy: 0 } });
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
    expect(Object.keys(posts[0]).sort()).toEqual(['inviteId', 'inviteSignature', 'nonce', 'publicKey', 'signature', 'type']);
    // No code given: nothing to prove, and the node says an invite is needed.
    expect(posts[0].inviteId).toBeNull();
    expect(JSON.stringify(posts[0])).not.toContain(kp.privateKey);
    expect(registrationPowZeroBits('ae-test', kp.publicKey, posts[0].signature as string, posts[0].nonce as number)).toBeGreaterThanOrEqual(8);
    const signed = new TextEncoder().encode(registrationSigningString('ae-test', GENESIS, accountId, 'individual'));
    expect(ml_dsa65.verify(hexToBytes(posts[0].signature as string), signed, hexToBytes(kp.publicKey))).toBe(true);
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

  it('makes a fresh registration with the new difficulty when the node drops the first one', async () => {
    commitAfterPolls = Number.POSITIVE_INFINITY;
    dropAfterPolls = 1;
    let sent = 0;
    postAnswer = () => {
      sent++;
      pendingOnNode = true;
      if (sent === 2) {
        // The second registration lands.
        commitAfterPolls = polls + 1;
        dropAfterPolls = Number.POSITIVE_INFINITY;
      } else {
        powBits = 10; // what /status says now
      }
      return json({ success: true, data: { accountId, pending: true } }, 202);
    };
    const res = await api.registerAccount({ publicKey: kp.publicKey, privateKey: kp.privateKey, pollMs: 1 });
    expect(res.success).toBe(true);
    expect(posts).toHaveLength(2);
    expect(registrationPowZeroBits('ae-test', kp.publicKey, posts[1].signature as string, posts[1].nonce as number)).toBeGreaterThanOrEqual(10);
  });

  it('makes a fresh registration when one sits pending too long (the validators may never have got it)', async () => {
    commitAfterPolls = Number.POSITIVE_INFINITY;
    let sent = 0;
    postAnswer = () => {
      sent++;
      pendingOnNode = true;
      if (sent === 2) commitAfterPolls = polls; // the fresh one lands
      return json({ success: true, data: { accountId, pending: true } }, 202);
    };
    const res = await api.registerAccount({ publicKey: kp.publicKey, privateKey: kp.privateKey, pollMs: 1, repostAfterMs: 5 });
    expect(res.success).toBe(true);
    expect(posts).toHaveLength(2);
    expect(posts[1].signature).not.toBe(posts[0].signature);
  });

  it('a retry while the node still holds a stuck registration also makes a fresh one', async () => {
    // A registration from an earlier visit is waiting on the node and never lands.
    pendingOnNode = true;
    commitAfterPolls = Number.POSITIVE_INFINITY;
    postAnswer = () => {
      commitAfterPolls = polls;
      return json({ success: true, data: { accountId, pending: true } }, 202);
    };
    const res = await api.registerAccount({ publicKey: kp.publicKey, privateKey: kp.privateKey, pollMs: 1, repostAfterMs: 5 });
    expect(res.success).toBe(true);
    expect(posts).toHaveLength(1);
  });

  it('makes a fresh registration as soon as the node says it dropped the first, and why', async () => {
    commitAfterPolls = Number.POSITIVE_INFINITY;
    let sent = 0;
    let droppedOnce = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/status')) return json({ status: 'ok', networkId: 'ae-test', genesisHash: GENESIS, accountRegistration: { powBits } });
      if (url.endsWith('/accounts') && init.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        sent++;
        return json({ success: true, data: { accountId, pending: true } }, 202);
      }
      if (sent >= 2) return json({ success: true, data: { id: accountId, publicKey: kp.publicKey, percentOfEconomy: 0 } });
      if (sent === 0) return json({ success: false, error: { code: 'NOT_FOUND', message: 'not found', pending: false } }, 404);
      if (sent === 1 && !droppedOnce) {
        droppedOnce = true;
        return json({ success: false, error: { code: 'NOT_FOUND', message: 'gone', pending: false, dropped: { reason: 'expired', message: 'Send a fresh one.' } } }, 404);
      }
      // Afterwards the node reads as still holding something (another copy
      // arrived by gossip), so only the explicit drop note can trigger this.
      return json({ success: false, error: { code: 'NOT_FOUND', message: 'waiting', pending: true } }, 404);
    }));
    const res = await api.registerAccount({ publicKey: kp.publicKey, privateKey: kp.privateKey, pollMs: 1, timeoutMs: 200 });
    expect(res.success).toBe(true);
    expect(posts).toHaveLength(2);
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
