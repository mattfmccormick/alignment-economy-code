// A registration that no block takes must not leave the caller waiting
// forever. The node drops it after an hour (or when a busy hour raises the
// proof of work) and says so on GET /accounts/:id; registerAccount then makes
// a fresh one, and also does when one sits pending too long. These tests run
// against a stand-in node (a fetch function), so no ae-node build is needed.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AlignmentEconomyClient, SDKError, generateKeyPair, deriveAccountId, CHAIN_CACHE_MS } from '../src/index.js';

const GENESIS_A = 'a'.repeat(64);
const GENESIS_B = 'b'.repeat(64);

type Answer = { status: number; body: unknown };

/** A stand-in node. `lookup` answers GET /accounts/:id given how many registrations were posted. */
function fakeNode(lookup: (posted: number) => Answer, opts: { genesis?: () => string } = {}) {
  const posts: Array<Record<string, unknown>> = [];
  const statusReads: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const reply = (a: Answer) =>
      new Response(JSON.stringify(a.body), { status: a.status, headers: { 'Content-Type': 'application/json' } });
    if (url.endsWith('/status')) {
      const genesisHash = opts.genesis?.() ?? GENESIS_A;
      statusReads.push(genesisHash);
      return reply({ status: 200, body: { status: 'ok', networkId: 'ae-test', genesisHash, accountRegistration: { powBits: 4 } } });
    }
    if (url.endsWith('/accounts') && init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return reply({ status: 202, body: { success: true, data: { accountId: 'x', pending: true } } });
    }
    if (url.includes('/accounts/')) return reply(lookup(posts.length));
    if (url.includes('/miners/register')) {
      return reply({ status: 400, body: { success: false, error: { code: 'INVALID_OP_SIGNATURE', message: 'vouch operation signature does not verify' } } });
    }
    return reply({ status: 500, body: { success: false, error: { code: 'UNEXPECTED', message: url } } });
  }) as typeof globalThis.fetch;
  return { client: new AlignmentEconomyClient({ baseUrl: 'http://node.test/api/v1', fetch: fetchImpl }), posts, statusReads };
}

const notFound = (extra: Record<string, unknown>): Answer => ({
  status: 404,
  body: { success: false, error: { code: 'NOT_FOUND', message: 'not found', ...extra } },
});

describe('registration: dropped or stuck registrations are made again', () => {
  it('waitForAccount says the node dropped the registration, with the reason, instead of timing out', async () => {
    const kp = generateKeyPair();
    const { client } = fakeNode(() => notFound({ pending: false, dropped: { reason: 'weak_pow', message: 'Send a fresh one.' } }));
    await assert.rejects(
      () => client.waitForAccount(deriveAccountId(kp.publicKey), { timeoutMs: 5_000, pollMs: 1 }),
      (err: unknown) =>
        err instanceof SDKError && err.code === 'REGISTRATION_DROPPED' && (err.details as { reason?: string }).reason === 'weak_pow',
    );
  });

  it('SDKError carries the whole error object the node sent', async () => {
    const kp = generateKeyPair();
    const { client } = fakeNode(() => notFound({ pending: true }));
    await assert.rejects(
      () => client.getAccount(deriveAccountId(kp.publicKey)),
      (err: unknown) => err instanceof SDKError && err.code === 'NOT_FOUND' && err.error?.pending === true,
    );
  });

  it('registerAccount makes a fresh registration when the node drops the first', async () => {
    const kp = generateKeyPair();
    const id = deriveAccountId(kp.publicKey);
    let looked = 0;
    const { client, posts } = fakeNode((posted) => {
      looked++;
      if (posted === 0) return notFound({ pending: false });
      if (posted === 1) return notFound({ pending: false, dropped: { reason: 'expired', message: 'Send a fresh one.' } });
      return looked > 4 ? { status: 200, body: { success: true, data: { id, publicKey: kp.publicKey, type: 'individual' } } } : notFound({ pending: true });
    });
    const account = await client.registerAccount('individual', kp.publicKey, kp.privateKey, { pollMs: 1, timeoutMs: 5_000 });
    assert.equal(account.id, id);
    assert.equal(posts.length, 2);
    assert.notEqual(posts[0].signature, posts[1].signature);
  });

  it('registerAccount makes a fresh registration when one sits pending too long', async () => {
    const kp = generateKeyPair();
    const id = deriveAccountId(kp.publicKey);
    const { client, posts } = fakeNode((posted) => {
      if (posted === 0) return notFound({ pending: false });
      if (posted === 1) return notFound({ pending: true }); // never lands
      return { status: 200, body: { success: true, data: { id, publicKey: kp.publicKey, type: 'individual' } } };
    });
    const account = await client.registerAccount('individual', kp.publicKey, kp.privateKey, { pollMs: 1, repostAfterMs: 5 });
    assert.equal(account.id, id);
    assert.equal(posts.length, 2);
  });

  it('registerAccount gives up with REGISTRATION_TIMEOUT after its attempts', async () => {
    const kp = generateKeyPair();
    const { client, posts } = fakeNode((posted) => (posted === 0 ? notFound({ pending: false }) : notFound({ pending: true })));
    await assert.rejects(
      () => client.registerAccount('individual', kp.publicKey, kp.privateKey, { pollMs: 1, repostAfterMs: 5, attempts: 2 }),
      (err: unknown) => err instanceof SDKError && err.code === 'REGISTRATION_TIMEOUT',
    );
    assert.equal(posts.length, 2);
  });
});

describe('the cached chain follows the node', () => {
  it('a refused signature drops the cached chain, so the next call reads the new genesis', async () => {
    let genesis = GENESIS_A;
    const { client } = fakeNode(() => notFound({ pending: false }), { genesis: () => genesis });
    assert.equal((await client.getChainDomain()).genesisHash, GENESIS_A);
    genesis = GENESIS_B; // the node restarted on a fresh chain
    const kp = generateKeyPair();
    await assert.rejects(
      () => client.signedRequest('POST', '/miners/register', { accountId: deriveAccountId(kp.publicKey), privateKey: kp.privateKey }, { op: {} }),
      (err: unknown) => err instanceof SDKError && err.code === 'INVALID_OP_SIGNATURE',
    );
    assert.equal((await client.getChainDomain()).genesisHash, GENESIS_B);
  });

  it('the cached chain is read again once it is a minute old, so signed calls follow a relaunch', async (t) => {
    let genesis = GENESIS_A;
    const { client, statusReads } = fakeNode(() => notFound({ pending: false }), { genesis: () => genesis });
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    assert.equal((await client.getChainDomain()).genesisHash, GENESIS_A);
    assert.equal(await client.getNetworkId(), 'ae-test');
    const reads = statusReads.length;
    genesis = GENESIS_B; // relaunched on a fresh chain, same network id
    now += CHAIN_CACHE_MS - 1;
    assert.equal((await client.getChainDomain()).genesisHash, GENESIS_A, 'still cached within the minute');
    assert.equal(statusReads.length, reads);
    now += 2;
    assert.equal((await client.getChainDomain()).genesisHash, GENESIS_B, 'read again after a minute');
    await client.getNetworkId();
    assert.ok(statusReads.length > reads);
  });

  it('a /status answer naming another genesis block drops the cached chain at once', async () => {
    let genesis = GENESIS_A;
    const { client } = fakeNode(() => notFound({ pending: false }), { genesis: () => genesis });
    assert.equal((await client.getChainDomain()).genesisHash, GENESIS_A);
    genesis = GENESIS_B;
    await client.getStatus();
    assert.equal((await client.getChainDomain()).genesisHash, GENESIS_B);
  });
});
