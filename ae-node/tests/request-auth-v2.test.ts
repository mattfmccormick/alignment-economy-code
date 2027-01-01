// Request authentication (ae-request-v3, v2 plus the genesis hash) and API exposure.
//
// Every auth-gated route verifies an ML-DSA-65 signature over
//
//   ae-request-v3 \n networkId \n genesisHash \n METHOD \n path \n accountId \n timestamp \n nonce \n sha256(canonical payload)
//
// (src/core/request-signing.ts). Under v1 the signature covered only the
// payload and timestamp, so a signature captured from one route could be
// replayed on another route, replayed on the same route, replayed on another
// network, and a payment signature could double as a login. Each test below
// pins one of those doors shut.
//
// The second half covers exposure: the API binds to 127.0.0.1 unless told
// otherwise, browser origins are allow-listed (HTTP and WebSocket), and the
// node no longer generates or returns private keys.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp, startServer } from '../src/api/server.js';
import { setupWebSocket } from '../src/api/websocket.js';
import { createAccount } from '../src/core/account.js';
import { generateKeyPair, signPayload, signTransactionPayload } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { setNetworkId } from '../src/core/network-id.js';
import { requestSigningString, canonicalJson } from '../src/core/request-signing.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { DEFAULT_CORS_ORIGINS, loadConfig, parseCorsOrigins } from '../src/node/config.js';
import { signedBody, signedHeaders, signedSubscribe, freshNonce } from './helpers/auth.js';
import { lowerRegistrationPow, testRegistration } from './helpers/registration.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

function makeAccount(db: DatabaseSync): { accountId: string; publicKey: string; privateKey: string } {
  const kp = generateKeyPair();
  const r = createAccount(db, 'individual', 1, 100, kp.publicKey);
  return { accountId: r.account.id, publicKey: kp.publicKey, privateKey: kp.privateKey };
}

interface Res { status: number; data: any; headers: http.IncomingHttpHeaders }

/** One HTTP round trip against a throwaway server for `app`. */
function call(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const bodyStr = opts.body === undefined ? undefined : JSON.stringify(opts.body);
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (bodyStr) {
        headers['Content-Type'] = 'application/json';
        // Node does not chunk DELETE bodies by default, so without a length
        // the server would see no body at all.
        headers['Content-Length'] = String(Buffer.byteLength(bodyStr));
      }
      const req = http.request(`http://127.0.0.1:${port}${path}`, { method, headers }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          server.close();
          let parsed: unknown = data;
          try { parsed = JSON.parse(data); } catch { /* not JSON (e.g. 204) */ }
          resolve({ status: res.statusCode!, data: parsed, headers: res.headers });
        });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

describe('ae-request-v3: what a signature is bound to', () => {
  beforeEach(() => resetRateLimits());

  it('the signing string matches the vector pinned in the apps and the SDK', () => {
    // Same vector as ae-app/src/lib/request-signing.test.ts and
    // sdk/tests/sdk.test.ts. Change one and the others must change with it.
    const payload = { b: 1, a: { d: [1, 'x', null], c: 'é' }, skip: undefined };
    assert.equal(canonicalJson(payload), '{"a":{"c":"é","d":[1,"x",null]},"b":1}');
    assert.equal(
      requestSigningString({
        networkId: 'ae-local',
        genesisHash: 'f'.repeat(64),
        method: 'post',
        path: '/api/v1/contacts?x=1',
        accountId: 'a'.repeat(40),
        timestamp: 1700000000,
        nonce: '0'.repeat(32),
        payload,
      }),
      'ae-request-v3\nae-local\n' + 'f'.repeat(64) + '\nPOST\n/api/v1/contacts?x=1\n' + 'a'.repeat(40) + '\n1700000000\n' + '0'.repeat(32) +
        '\nd3617964674fe7c3c47bdb6e8f5d840201a5a2e0876b052752afd064d5f533ae',
    );
  });

  it('a correctly signed write goes through', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const r = await call(createApp(db), 'POST', '/api/v1/contacts', {
      body: signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' }),
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.ownerId, alice.accountId);
    db.close();
  });

  it('a signature for route A is rejected on route B', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    // Signed for POST /contacts, sent to POST /recurring.
    const body = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, {
      toId: bob.accountId, amount: '100', pointType: 'earned', schedule: 'daily',
    });
    const r = await call(createApp(db), 'POST', '/api/v1/recurring', { body });
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, 'AUTH_INVALID');
    db.close();
  });

  it('the method is signed: a PUT signature does not work as a DELETE on the same path', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const body = signedBody('PUT', '/api/v1/contacts/some-id', alice.accountId, alice.privateKey, {});
    const r = await call(createApp(db), 'DELETE', '/api/v1/contacts/some-id', { body });
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, 'AUTH_INVALID');
    db.close();
  });

  it('the query string is signed', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const headers = signedHeaders(`/api/v1/contacts/${alice.accountId}`, alice.accountId, alice.privateKey);
    const r = await call(createApp(db), 'GET', `/api/v1/contacts/${alice.accountId}?extra=1`, { headers });
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, 'AUTH_INVALID');
    db.close();
  });

  it('the payload is signed: changing it after signing fails', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const mallory = makeAccount(db);
    const body = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' });
    body.payload = { contactAccountId: mallory.accountId, nickname: 'Bob' };
    const r = await call(createApp(db), 'POST', '/api/v1/contacts', { body });
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, 'AUTH_INVALID');
    db.close();
  });

  it('the same request sent twice is rejected the second time (nonce replay)', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const app = createApp(db);
    const body = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' });
    const first = await call(app, 'POST', '/api/v1/contacts', { body });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const replay = await call(app, 'POST', '/api/v1/contacts', { body });
    assert.equal(replay.status, 401);
    assert.equal(replay.data.error.code, 'AUTH_REPLAY');
    db.close();
  });

  it('a failed signature does not burn the nonce (no one can block your next request)', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const attacker = generateKeyPair();
    const app = createApp(db);
    const nonce = freshNonce();
    // An attacker who guesses or sees the nonce sends a forged request first.
    const forged = signedBody('POST', '/api/v1/contacts', alice.accountId, attacker.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' }, { nonce });
    assert.equal((await call(app, 'POST', '/api/v1/contacts', { body: forged })).status, 401);
    const real = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' }, { nonce });
    const r = await call(app, 'POST', '/api/v1/contacts', { body: real });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    db.close();
  });

  it('a signature made for another network is rejected', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    setNetworkId(db, 'ae-mainnet');
    const app = createApp(db);
    const wrongNet = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' }, { networkId: 'ae-testnet' });
    const r = await call(app, 'POST', '/api/v1/contacts', { body: wrongNet });
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, 'AUTH_INVALID');
    const rightNet = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' }, { networkId: 'ae-mainnet' });
    assert.equal((await call(app, 'POST', '/api/v1/contacts', { body: rightNet })).status, 200);
    db.close();
  });

  it('GET /status tells clients which network id to sign for', async () => {
    const db = freshDb();
    setNetworkId(db, 'ae-mainnet');
    const r = await call(createApp(db), 'GET', '/api/v1/status');
    assert.equal(r.status, 200);
    assert.equal(r.data.networkId, 'ae-mainnet');
    db.close();
  });

  it('the old v1 envelope (payload + timestamp only) is rejected', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const app = createApp(db);
    const payload = { contactAccountId: bob.accountId, nickname: 'Bob' };
    const timestamp = Math.floor(Date.now() / 1000);
    const v1 = { accountId: alice.accountId, timestamp, signature: signPayload(payload, timestamp, alice.privateKey), payload };
    const noNonce = await call(app, 'POST', '/api/v1/contacts', { body: v1 });
    assert.equal(noNonce.status, 401);
    assert.equal(noNonce.data.error.code, 'AUTH_MISSING');
    // Adding a nonce does not help: the v1 bytes are not the v2 bytes.
    const withNonce = await call(app, 'POST', '/api/v1/contacts', { body: { ...v1, nonce: freshNonce() } });
    assert.equal(withNonce.status, 401);
    assert.equal(withNonce.data.error.code, 'AUTH_INVALID');
    db.close();
  });

  it('a payment signature cannot be used as a request signature', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const timestamp = Math.floor(Date.now() / 1000);
    const txPayload = {
      from: alice.accountId, to: bob.accountId, amount: '100000000', pointType: 'earned',
      isInPerson: false, recipientIsHuman: false, memo: '',
    };
    const r = await call(createApp(db), 'POST', '/api/v1/contacts', {
      // A real payment signature (ae-tx-v3, this chain), offered as a login.
      body: { accountId: alice.accountId, timestamp, nonce: freshNonce(), signature: signTransactionPayload(txPayload, timestamp, alice.privateKey, chainDomain(db)), payload: txPayload },
    });
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, 'AUTH_INVALID');
    db.close();
  });

  it('a malformed nonce is refused before any signature work', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const body = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, {}, { nonce: 'not-hex!' });
    const r = await call(createApp(db), 'POST', '/api/v1/contacts', { body });
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, 'AUTH_MALFORMED');
    db.close();
  });
});

describe('signed GETs (X-AE-* headers) on owner-only reads', () => {
  beforeEach(() => resetRateLimits());

  const OWNER_ONLY = (id: string) => [
    `/api/v1/contacts/${id}`,
    `/api/v1/recurring/${id}`,
    // (GET /miners/vouch-requests/:id was here; it went with vouches.)
    `/api/v1/tags/supportive/${id}/1`,
    `/api/v1/tags/ambient/${id}/1`,
  ];

  it('the owner can read with a header signature', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const app = createApp(db);
    for (const path of OWNER_ONLY(alice.accountId)) {
      const r = await call(app, 'GET', path, { headers: signedHeaders(path, alice.accountId, alice.privateKey) });
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.data)}`);
    }
    db.close();
  });

  it('an unsigned read is refused (these used to be public)', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const app = createApp(db);
    for (const path of OWNER_ONLY(alice.accountId)) {
      const r = await call(app, 'GET', path);
      assert.equal(r.status, 401, path);
      assert.equal(r.data.error.code, 'AUTH_MISSING', path);
    }
    db.close();
  });

  it("a correctly signed read of someone else's data is refused with 403", async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const app = createApp(db);
    for (const path of OWNER_ONLY(bob.accountId)) {
      const r = await call(app, 'GET', path, { headers: signedHeaders(path, alice.accountId, alice.privateKey) });
      assert.equal(r.status, 403, path);
      assert.equal(r.data.error.code, 'NOT_OWNER', path);
    }
    db.close();
  });

  it('a GET signature replayed is refused', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const app = createApp(db);
    const path = `/api/v1/contacts/${alice.accountId}`;
    const headers = signedHeaders(path, alice.accountId, alice.privateKey);
    assert.equal((await call(app, 'GET', path, { headers })).status, 200);
    const again = await call(app, 'GET', path, { headers });
    assert.equal(again.status, 401);
    assert.equal(again.data.error.code, 'AUTH_REPLAY');
    db.close();
  });
});

describe('POST /accounts never handles private keys', () => {
  beforeEach(() => resetRateLimits());

  it('refuses a request without a publicKey', async () => {
    const db = freshDb();
    const r = await call(createApp(db), 'POST', '/api/v1/accounts', { body: { type: 'individual' } });
    assert.equal(r.status, 400);
    assert.match(r.data.error.message, /publicKey is required/);
    db.close();
  });

  it('registers a client-made public key and returns no privateKey', async () => {
    const db = freshDb();
    lowerRegistrationPow(db);
    const kp = generateKeyPair();
    const { nonce, signature, inviteId, inviteSignature } = testRegistration(db, kp);
    const r = await call(createApp(db), 'POST', '/api/v1/accounts', {
      body: { type: 'individual', publicKey: kp.publicKey, nonce, signature, inviteId, inviteSignature },
    });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    assert.equal(r.data.data.pending, true);
    assert.equal(r.data.data.publicKey, kp.publicKey);
    assert.equal('privateKey' in r.data.data, false);
    db.close();
  });
});

describe('CORS allow-list', () => {
  beforeEach(() => resetRateLimits());

  it('defaults to the local dev servers only', () => {
    assert.ok(DEFAULT_CORS_ORIGINS.includes('http://localhost:5173'));
    assert.ok(DEFAULT_CORS_ORIGINS.includes('http://localhost:5174'));
    assert.ok(!DEFAULT_CORS_ORIGINS.includes('*'));
    assert.ok(!DEFAULT_CORS_ORIGINS.includes('null'));
  });

  it('an allowed origin gets its own origin back, plus the signing headers on preflight', async () => {
    const db = freshDb();
    const app = createApp(db);
    const r = await call(app, 'GET', '/api/v1/health', { headers: { Origin: 'http://localhost:5173' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['access-control-allow-origin'], 'http://localhost:5173');
    const pre = await call(app, 'OPTIONS', '/api/v1/contacts', {
      headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'GET' },
    });
    assert.equal(pre.status, 204);
    const allowHeaders = String(pre.headers['access-control-allow-headers']);
    for (const h of ['X-AE-Account', 'X-AE-Timestamp', 'X-AE-Nonce', 'X-AE-Signature']) {
      assert.ok(allowHeaders.includes(h), `${h} missing from Allow-Headers: ${allowHeaders}`);
    }
    db.close();
  });

  it('any other web page is refused before a route runs', async () => {
    const db = freshDb();
    const r = await call(createApp(db), 'GET', '/api/v1/health', { headers: { Origin: 'https://evil.example' } });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, 'CORS_ORIGIN_DENIED');
    assert.equal(r.headers['access-control-allow-origin'], undefined);
    db.close();
  });

  it('requests with no Origin (curl, scripts, other nodes) still work', async () => {
    const db = freshDb();
    const r = await call(createApp(db), 'GET', '/api/v1/health');
    assert.equal(r.status, 200);
    db.close();
  });

  it('the list is configurable, and * opts into every origin', async () => {
    const db = freshDb();
    const custom = createApp(db, { corsOrigins: ['https://wallet.example'] });
    assert.equal((await call(custom, 'GET', '/api/v1/health', { headers: { Origin: 'https://wallet.example' } })).status, 200);
    assert.equal((await call(custom, 'GET', '/api/v1/health', { headers: { Origin: 'http://localhost:5173' } })).status, 403);
    const open = createApp(db, { corsOrigins: ['*'] });
    assert.equal((await call(open, 'GET', '/api/v1/health', { headers: { Origin: 'https://anything.example' } })).status, 200);
    db.close();
  });

  it('parses AE_CORS_ORIGINS as a comma list', () => {
    assert.deepEqual(parseCorsOrigins(' http://a.example , null,, file:// '), ['http://a.example', 'null', 'file://']);
  });

  it('WebSocket connections from a disallowed origin are refused; allowed and no-origin connect', async () => {
    const db = freshDb();
    const server: Server = http.createServer();
    const wss = setupWebSocket(server, db, ['http://localhost:5173']);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    const tryOpen = (origin?: string) =>
      new Promise<'open' | 'refused'>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin ? { origin } : {});
        ws.on('open', () => { ws.close(); resolve('open'); });
        ws.on('error', () => resolve('refused'));
        ws.on('unexpected-response', () => resolve('refused'));
      });
    assert.equal(await tryOpen('https://evil.example'), 'refused');
    assert.equal(await tryOpen('http://localhost:5173'), 'open');
    assert.equal(await tryOpen(), 'open');

    // And the v2 handshake works over an allowed connection.
    const alice = makeAccount(db);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: 'http://localhost:5173' });
    await new Promise<void>((r) => ws.on('open', () => r()));
    const ack = new Promise<any>((r) => ws.once('message', (d) => r(JSON.parse(d.toString()))));
    ws.send(JSON.stringify(signedSubscribe(alice.accountId, alice.privateKey)));
    assert.equal((await ack).type, 'subscribed');
    ws.close();
    wss.close();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  });
});

describe('API bind address', () => {
  it('startServer listens on 127.0.0.1 unless a host is given', async () => {
    const db = freshDb();
    const { server, wss } = startServer(db, 0);
    await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
    assert.equal((server.address() as AddressInfo).address, '127.0.0.1');
    wss.close();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  });

  it('honours an explicit host', async () => {
    const db = freshDb();
    const { server, wss } = startServer(db, 0, { host: '0.0.0.0' });
    await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
    assert.equal((server.address() as AddressInfo).address, '0.0.0.0');
    wss.close();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  });

  it('the node config defaults apiHost to 127.0.0.1 and honours AE_API_HOST', () => {
    const before = { host: process.env.AE_API_HOST, cors: process.env.AE_CORS_ORIGINS };
    try {
      delete process.env.AE_API_HOST;
      delete process.env.AE_CORS_ORIGINS;
      const def = loadConfig('does-not-exist.json');
      assert.equal(def.apiHost, '127.0.0.1');
      assert.deepEqual(def.corsOrigins, [...DEFAULT_CORS_ORIGINS]);
      process.env.AE_API_HOST = '0.0.0.0';
      process.env.AE_CORS_ORIGINS = 'null,file://';
      const env = loadConfig('does-not-exist.json');
      assert.equal(env.apiHost, '0.0.0.0');
      assert.deepEqual(env.corsOrigins, ['null', 'file://']);
    } finally {
      if (before.host === undefined) delete process.env.AE_API_HOST; else process.env.AE_API_HOST = before.host;
      if (before.cors === undefined) delete process.env.AE_CORS_ORIGINS; else process.env.AE_CORS_ORIGINS = before.cors;
    }
  });
});
