// Two API exposure fixes:
//
// 1. The desktop "null" origin. The packaged apps load from file://, whose
//    requests carry Origin "null" (or "file://"). Sandboxed iframes on any web
//    page send "null" too, so allow-listing it let any site read public data
//    from the desktop node. Now those origins are accepted only with the
//    desktop app's per-launch token in X-AE-Desktop-Token (origin-policy.ts),
//    over HTTP and WebSocket alike.
//
// 2. Reverse proxies that serve the API under a prefix. A client that signs the
//    URL it calls signs /ae/api/v1/x, while the node sees /api/v1/x. The
//    operator names the prefix (apiPublicPathPrefix / AE_API_PUBLIC_PATH_PREFIX)
//    and the signature may cover either form.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { setupWebSocket } from '../src/api/websocket.js';
import { normalizeApiPublicPathPrefix } from '../src/api/middleware/auth.js';
import { createAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { loadConfig } from '../src/node/config.js';
import { signedBody, signedHeaders } from './helpers/auth.js';

const TOKEN = 'a1b2c3d4'.repeat(8); // 64 hex characters, like the desktop apps make

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

function makeAccount(db: DatabaseSync): { accountId: string; privateKey: string } {
  const kp = generateKeyPair();
  const r = createAccount(db, 'individual', 1, 100, kp.publicKey);
  return { accountId: r.account.id, privateKey: kp.privateKey };
}

interface Res { status: number; data: any; headers: http.IncomingHttpHeaders }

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
        headers['Content-Length'] = String(Buffer.byteLength(bodyStr));
      }
      const req = http.request(`http://127.0.0.1:${port}${path}`, { method, headers }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          server.close();
          let parsed: unknown = data;
          try { parsed = JSON.parse(data); } catch { /* 204 */ }
          resolve({ status: res.statusCode!, data: parsed, headers: res.headers });
        });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

function withEnv<T>(name: string, value: string | undefined, fn: () => T): T {
  const before = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env[name]; else process.env[name] = before;
  }
}

describe('desktop origin ("null" / "file://") needs the per-launch token', () => {
  beforeEach(() => resetRateLimits());

  it('refuses Origin null without the token, and with a wrong one', async () => {
    const db = freshDb();
    const app = createApp(db, { desktopOriginToken: TOKEN });
    const none = await call(app, 'GET', '/api/v1/health', { headers: { Origin: 'null' } });
    assert.equal(none.status, 403);
    assert.equal(none.data.error.code, 'CORS_ORIGIN_DENIED');
    assert.equal(none.headers['access-control-allow-origin'], undefined);
    const wrong = await call(app, 'GET', '/api/v1/health', { headers: { Origin: 'null', 'X-AE-Desktop-Token': 'f'.repeat(64) } });
    assert.equal(wrong.status, 403);
    db.close();
  });

  it('accepts Origin null and file:// from the app window that carries the token', async () => {
    const db = freshDb();
    const app = createApp(db, { desktopOriginToken: TOKEN });
    for (const origin of ['null', 'file://']) {
      const r = await call(app, 'GET', '/api/v1/health', { headers: { Origin: origin, 'X-AE-Desktop-Token': TOKEN } });
      assert.equal(r.status, 200, origin);
      assert.equal(r.headers['access-control-allow-origin'], origin);
    }
    db.close();
  });

  it('listing null in the allow-list no longer opens it', async () => {
    const db = freshDb();
    const app = createApp(db, { corsOrigins: ['null', 'file://', 'http://localhost:5173'], desktopOriginToken: '' });
    const r = await call(app, 'GET', '/api/v1/health', { headers: { Origin: 'null' } });
    assert.equal(r.status, 403);
    db.close();
  });

  it('answers a desktop preflight without the token only on a node a desktop app started', async () => {
    const db = freshDb();
    const preflight = { Origin: 'null', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' };

    const desktop = createApp(db, { desktopOriginToken: TOKEN });
    const pre = await call(desktop, 'OPTIONS', '/api/v1/contacts', { headers: preflight });
    assert.equal(pre.status, 204);
    assert.ok(String(pre.headers['access-control-allow-headers']).includes('X-AE-Desktop-Token'));
    // The request that follows still needs the token.
    const after = await call(desktop, 'GET', '/api/v1/health', { headers: { Origin: 'null' } });
    assert.equal(after.status, 403);

    const plain = createApp(db, { desktopOriginToken: '' });
    assert.equal((await call(plain, 'OPTIONS', '/api/v1/contacts', { headers: preflight })).status, 403);
    db.close();
  });

  it('leaves normal allow-listed and refused origins as they were', async () => {
    const db = freshDb();
    const app = createApp(db, { desktopOriginToken: TOKEN });
    const ok = await call(app, 'GET', '/api/v1/health', { headers: { Origin: 'http://localhost:5173' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['access-control-allow-origin'], 'http://localhost:5173');
    // The token does not turn an unlisted web origin into an allowed one.
    const evil = await call(app, 'GET', '/api/v1/health', { headers: { Origin: 'https://evil.example', 'X-AE-Desktop-Token': TOKEN } });
    assert.equal(evil.status, 403);
    const noOrigin = await call(app, 'GET', '/api/v1/health');
    assert.equal(noOrigin.status, 200);
    db.close();
  });

  it('reads the token from AE_DESKTOP_ORIGIN_TOKEN, and refuses one too short to be secret', async () => {
    const db = freshDb();
    const app = withEnv('AE_DESKTOP_ORIGIN_TOKEN', TOKEN, () => createApp(db));
    const r = await call(app, 'GET', '/api/v1/health', { headers: { Origin: 'null', 'X-AE-Desktop-Token': TOKEN } });
    assert.equal(r.status, 200);
    assert.throws(() => createApp(db, { desktopOriginToken: 'short' }), /at least 32 characters/);
    db.close();
  });

  it('applies the same rule to WebSocket connections', async () => {
    const db = freshDb();
    const server: Server = http.createServer();
    const wss = setupWebSocket(server, db, ['http://localhost:5173'], TOKEN);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    const tryOpen = (origin?: string, token?: string) =>
      new Promise<'open' | 'refused'>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          ...(origin ? { origin } : {}),
          ...(token ? { headers: { 'X-AE-Desktop-Token': token } } : {}),
        });
        ws.on('open', () => { ws.close(); resolve('open'); });
        ws.on('error', () => resolve('refused'));
        ws.on('unexpected-response', () => resolve('refused'));
      });
    assert.equal(await tryOpen('null'), 'refused');
    assert.equal(await tryOpen('null', 'f'.repeat(64)), 'refused');
    assert.equal(await tryOpen('null', TOKEN), 'open');
    assert.equal(await tryOpen('file://', TOKEN), 'open');
    assert.equal(await tryOpen('http://localhost:5173'), 'open');
    assert.equal(await tryOpen('https://evil.example', TOKEN), 'refused');
    assert.equal(await tryOpen(), 'open');
    wss.close();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  });
});

describe('signed requests behind a reverse proxy that adds a path prefix', () => {
  beforeEach(() => resetRateLimits());

  // The proxy turns https://example.org/ae/api/v1/x into /api/v1/x here, so
  // the request below arrives at the node path while the client signed the
  // public one.
  it('accepts a signature over the public path when the prefix is configured', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const app = createApp(db, { apiPublicPathPrefix: '/ae' });
    const body = signedBody('POST', '/ae/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' });
    const r = await call(app, 'POST', '/api/v1/contacts', { body });
    assert.equal(r.status, 200, JSON.stringify(r.data));

    // Query strings ride along: a signed GET over the public path works too.
    const path = `/api/v1/contacts/${alice.accountId}`;
    const read = await call(app, 'GET', path, { headers: signedHeaders(`/ae${path}`, alice.accountId, alice.privateKey) });
    assert.equal(read.status, 200, JSON.stringify(read.data));
    db.close();
  });

  it('still accepts the node path the wallet and miner sign', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const app = createApp(db, { apiPublicPathPrefix: '/ae' });
    const body = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' });
    assert.equal((await call(app, 'POST', '/api/v1/contacts', { body })).status, 200);
    db.close();
  });

  it('refuses the public path when no prefix is configured, and any other prefix', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const payload = { contactAccountId: bob.accountId, nickname: 'Bob' };

    const plain = await call(createApp(db), 'POST', '/api/v1/contacts', {
      body: signedBody('POST', '/ae/api/v1/contacts', alice.accountId, alice.privateKey, payload),
    });
    assert.equal(plain.status, 401);
    assert.equal(plain.data.error.code, 'AUTH_INVALID');

    const other = await call(createApp(db, { apiPublicPathPrefix: '/ae' }), 'POST', '/api/v1/contacts', {
      body: signedBody('POST', '/other/api/v1/contacts', alice.accountId, alice.privateKey, payload),
    });
    assert.equal(other.status, 401);
    assert.equal(other.data.error.code, 'AUTH_INVALID');
    db.close();
  });

  it('reads AE_API_PUBLIC_PATH_PREFIX, in the server and in the node config', async () => {
    const db = freshDb();
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const app = withEnv('AE_API_PUBLIC_PATH_PREFIX', '/ae/', () => createApp(db));
    const body = signedBody('POST', '/ae/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' });
    assert.equal((await call(app, 'POST', '/api/v1/contacts', { body })).status, 200);
    const cfg = withEnv('AE_API_PUBLIC_PATH_PREFIX', '/ae', () => loadConfig('does-not-exist.json'));
    assert.equal(cfg.apiPublicPathPrefix, '/ae');
    db.close();
  });

  it('tidies good prefixes and refuses bad ones at startup', () => {
    assert.equal(normalizeApiPublicPathPrefix(undefined), '');
    assert.equal(normalizeApiPublicPathPrefix(''), '');
    assert.equal(normalizeApiPublicPathPrefix('/'), '');
    assert.equal(normalizeApiPublicPathPrefix('/ae/'), '/ae');
    assert.equal(normalizeApiPublicPathPrefix('/org/ae-node'), '/org/ae-node');
    for (const bad of ['ae', '/a b', '/ae?x=1', '/ae#x', '/../ae', '/api/v1', '/API/V1/x', 'https://example.org/ae']) {
      assert.throws(() => normalizeApiPublicPathPrefix(bad), /apiPublicPathPrefix/, bad);
    }
    const db = freshDb();
    assert.throws(() => createApp(db, { apiPublicPathPrefix: 'ae' }), /apiPublicPathPrefix/);
    db.close();
  });
});
