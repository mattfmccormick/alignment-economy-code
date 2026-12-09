// Signed-request nonces survive a restart.
//
// The nonce cache used to be an in-memory map, so restarting the node forgot
// every nonce: a request captured in the five minutes before a restart could be
// replayed once after it. Nonces now live in the node's own database (table
// request_nonces), pruned once their signed timestamp leaves the signature
// window. These tests restart a node by closing its database and opening the
// same file again, the way a real restart does.

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { createAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { consumeNonce, nonceSeen } from '../src/api/middleware/nonce-cache.js';
import { SIGNATURE_WINDOW_SECONDS } from '../src/core/request-signing.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { signedBody, freshNonce } from './helpers/auth.js';

function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  return db;
}

function makeAccount(db: DatabaseSync): { accountId: string; privateKey: string } {
  const kp = generateKeyPair();
  const r = createAccount(db, 'individual', 1, 100, kp.publicKey);
  return { accountId: r.account.id, privateKey: kp.privateKey };
}

function nonceRows(db: DatabaseSync, nonce?: string): number {
  const row = nonce
    ? db.prepare('SELECT COUNT(*) AS c FROM request_nonces WHERE nonce_key LIKE ?').get(`%:${nonce}`)
    : db.prepare('SELECT COUNT(*) AS c FROM request_nonces').get();
  return Number((row as { c: number }).c);
}

function post(app: ReturnType<typeof createApp>, path: string, body: unknown): Promise<{ status: number; data: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const s = JSON.stringify(body);
      const req = http.request(
        `http://127.0.0.1:${port}${path}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(s)) } },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode!, data: JSON.parse(data), headers: res.headers });
          });
        },
      );
      req.on('error', (e) => { server.close(); reject(e); });
      req.write(s);
      req.end();
    });
  });
}

describe('request nonces persist across a restart', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    resetRateLimits();
    dir = mkdtempSync(join(tmpdir(), 'ae-nonce-'));
    file = join(dir, 'node.db');
  });

  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold the WAL briefly */ }
  });

  it('a request accepted before a restart is refused after it; a fresh one still works', async () => {
    const db1 = openDb(file);
    seedParams(db1);
    const alice = makeAccount(db1);
    const bob = makeAccount(db1);
    const carol = makeAccount(db1);
    const body = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' });

    const first = await post(createApp(db1), '/api/v1/contacts', body);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    db1.close();

    // Restart: same file, new handle, new app.
    const db2 = openDb(file);
    const replay = await post(createApp(db2), '/api/v1/contacts', body);
    assert.equal(replay.status, 401);
    assert.equal(replay.data.error.code, 'AUTH_REPLAY');

    const fresh = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: carol.accountId, nickname: 'Carol' });
    const again = await post(createApp(db2), '/api/v1/contacts', fresh);
    assert.equal(again.status, 200, JSON.stringify(again.data));
    db2.close();
  });

  it('records a nonce only after the signature verifies', async () => {
    const db = openDb(file);
    seedParams(db);
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const nonce = freshNonce();
    const payload = { contactAccountId: bob.accountId, nickname: 'Bob' };

    // Signed with Bob's key but claiming to be Alice: refused, nothing stored.
    const forged = signedBody('POST', '/api/v1/contacts', alice.accountId, bob.privateKey, payload, { nonce });
    const bad = await post(createApp(db), '/api/v1/contacts', forged);
    assert.equal(bad.data.error.code, 'AUTH_INVALID');
    assert.equal(nonceRows(db, nonce), 0, 'a forged request must not burn the nonce');

    // So Alice can still use that nonce herself.
    const real = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, payload, { nonce });
    const ok = await post(createApp(db), '/api/v1/contacts', real);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(nonceRows(db, nonce), 1);
    db.close();
  });

  it('works on a database made before the table existed', async () => {
    const db = openDb(file);
    seedParams(db);
    db.exec('DROP TABLE request_nonces');
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const body = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' });
    const r = await post(createApp(db), '/api/v1/contacts', body);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(nonceRows(db), 1);
    db.close();
  });
});

describe('request nonce pruning and the cap', () => {
  afterEach(() => mock.timers.reset());

  it('drops entries once their signed timestamp leaves the window, and keeps live ones', () => {
    const start = 1_800_000_000_000;
    mock.timers.enable({ apis: ['Date'], now: start });
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    const t0 = Math.floor(start / 1000);

    assert.equal(consumeNonce(db, 'req', 'alice', 'a'.repeat(32), t0), 'ok');
    assert.equal(consumeNonce(db, 'req', 'alice', 'a'.repeat(32), t0), 'replay');
    assert.equal(nonceRows(db), 1);

    // Past the window (plus the prune interval), the next use prunes it.
    mock.timers.tick((SIGNATURE_WINDOW_SECONDS + 31) * 1000);
    const t1 = t0 + SIGNATURE_WINDOW_SECONDS + 31;
    assert.equal(nonceSeen(db, 'req', 'alice', 'a'.repeat(32)), false);
    assert.equal(consumeNonce(db, 'req', 'alice', 'b'.repeat(32), t1), 'ok');
    assert.equal(nonceRows(db), 1, 'the expired entry is gone, the new one is kept');
    assert.equal(nonceSeen(db, 'req', 'alice', 'b'.repeat(32)), true);
    db.close();
  });

  it('refuses new requests with AUTH_BUSY when full of live entries, without evicting any', async () => {
    resetRateLimits();
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    initializeSchema(db);
    seedParams(db);
    const alice = makeAccount(db);
    const bob = makeAccount(db);
    const farFuture = Math.floor(Date.now() / 1000) + 3600;
    db.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
       INSERT INTO request_nonces (nonce_key, expires_at) SELECT 'req:filler:' || i, ? FROM n`,
    ).run(farFuture);

    const body = signedBody('POST', '/api/v1/contacts', alice.accountId, alice.privateKey, { contactAccountId: bob.accountId, nickname: 'Bob' });
    const busy = await post(createApp(db), '/api/v1/contacts', body);
    assert.equal(busy.status, 503);
    assert.equal(busy.data.error.code, 'AUTH_BUSY');
    assert.equal(busy.headers['retry-after'], '30');
    assert.equal(nonceRows(db), 100_000, 'no live entry was evicted to make room');

    // Once those entries expire, the same request goes through.
    db.exec('UPDATE request_nonces SET expires_at = 0');
    const ok = await post(createApp(db), '/api/v1/contacts', body);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(nonceRows(db), 1);
    db.close();
  });
});
