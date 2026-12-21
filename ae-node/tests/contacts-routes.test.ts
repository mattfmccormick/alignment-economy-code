// Contacts work like a phone's: someone gives you their account number and you
// save it under a name you choose. The list is private to its owner and kept
// on this node only (it is not chain state). These tests pin the add, rename
// and remove flow and the plain answers the wallet shows when something is off.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { createAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { signedBody, signedHeaders } from './helpers/auth.js';

interface Person { accountId: string; privateKey: string }
interface Res { status: number; data: any }

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

function person(db: DatabaseSync): Person {
  const kp = generateKeyPair();
  return { accountId: createAccount(db, 'individual', 1, 100, kp.publicKey).account.id, privateKey: kp.privateKey };
}

function call(app: ReturnType<typeof createApp>, method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      // A DELETE body is only sent with a length (Node does not chunk DELETE).
      const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
      const req = http.request(
        { host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json', ...(body ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}), ...(opts.headers ?? {}) } },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode ?? 0, data: raw ? JSON.parse(raw) : null });
          });
        },
      );
      req.on('error', (e) => { server.close(); reject(e); });
      if (body) req.write(body);
      req.end();
    });
  });
}

function send(app: ReturnType<typeof createApp>, who: Person, method: string, path: string, payload: object = {}): Promise<Res> {
  return call(app, method, path, { body: signedBody(method, path, who.accountId, who.privateKey, payload) });
}

function list(app: ReturnType<typeof createApp>, who: Person): Promise<Res> {
  const path = `/api/v1/contacts/${who.accountId}`;
  return call(app, 'GET', path, { headers: signedHeaders(path, who.accountId, who.privateKey) });
}

describe('contacts', () => {
  beforeEach(() => resetRateLimits());

  it('saves a number under a name, renames it, and removes it', async () => {
    const db = freshDb();
    const app = createApp(db);
    const me = person(db);
    const sarah = person(db);

    // Pasted with spaces around it and in capitals, as people do.
    const added = await send(app, me, 'POST', '/api/v1/contacts', { contactAccountId: `  ${sarah.accountId.toUpperCase()} `, nickname: '  Sarah   M ' });
    assert.equal(added.status, 200, JSON.stringify(added.data));
    assert.equal(added.data.contactAccountId, sarah.accountId);
    assert.equal(added.data.nickname, 'Sarah M');

    let mine = await list(app, me);
    assert.equal(mine.status, 200);
    assert.equal(mine.data.contacts.length, 1);
    assert.equal(mine.data.contacts[0].contact_account_id, sarah.accountId);
    assert.equal(mine.data.contacts[0].nickname, 'Sarah M');

    const renamed = await send(app, me, 'PUT', `/api/v1/contacts/${added.data.id}`, { nickname: 'Mom' });
    assert.equal(renamed.status, 200);
    mine = await list(app, me);
    assert.equal(mine.data.contacts[0].nickname, 'Mom');

    // Saving the same number again says what it is already saved as.
    const again = await send(app, me, 'POST', '/api/v1/contacts', { contactAccountId: sarah.accountId, nickname: 'Sarah' });
    assert.equal(again.status, 409);
    assert.equal(again.data.error.code, 'CONTACT_EXISTS');
    assert.equal(again.data.error.message, 'Already in your contacts as Mom');
    assert.equal(again.data.error.contactId, added.data.id);

    // The list is private, and the names are kept on this node only.
    const other = person(db);
    assert.equal((await list(app, other)).data.contacts.length, 0);

    const removed = await send(app, me, 'DELETE', `/api/v1/contacts/${added.data.id}`);
    assert.equal(removed.status, 200);
    assert.equal((await list(app, me)).data.contacts.length, 0);
    db.close();
  });

  it('refuses a bad number, an unknown account, your own account, and a missing or too-long name, saying why', async () => {
    const db = freshDb();
    const app = createApp(db);
    const me = person(db);
    const sarah = person(db);
    const cases: Array<[object, number, string]> = [
      [{ contactAccountId: sarah.accountId.slice(0, 39), nickname: 'Sarah' }, 400, 'INVALID_ACCOUNT_ID'],
      [{ contactAccountId: 'acc_sarah', nickname: 'Sarah' }, 400, 'INVALID_ACCOUNT_ID'],
      [{ contactAccountId: 'f'.repeat(40), nickname: 'Nobody' }, 404, 'ACCOUNT_NOT_FOUND'],
      [{ contactAccountId: me.accountId, nickname: 'Me' }, 400, 'OWN_ACCOUNT'],
      // No name field at all is stopped by the request rules (the API docs
      // say the name is required), with the same words.
      [{ contactAccountId: sarah.accountId }, 400, 'VALIDATION'],
      [{ contactAccountId: sarah.accountId, nickname: '   ' }, 400, 'NAME_REQUIRED'],
      [{ contactAccountId: sarah.accountId, nickname: 'x'.repeat(41) }, 400, 'NAME_TOO_LONG'],
      [{ contactAccountId: sarah.accountId, nickname: 'Sa\u0000rah' }, 400, 'NAME_INVALID'],
    ];
    for (const [payload, status, code] of cases) {
      const r = await send(app, me, 'POST', '/api/v1/contacts', payload);
      assert.equal(r.status, status, `${JSON.stringify(payload)}: ${JSON.stringify(r.data)}`);
      assert.equal(r.data.success, false);
      assert.equal(r.data.error.code, code);
      assert.ok(typeof r.data.error.message === 'string' && r.data.error.message.length > 0);
      if (code === 'VALIDATION') assert.match(r.data.error.message, /Give the contact a name/);
    }
    assert.equal((await list(app, me)).data.contacts.length, 0, 'nothing was saved');

    // A rename has the same name rules, and only the owner can make it.
    const added = await send(app, me, 'POST', '/api/v1/contacts', { contactAccountId: sarah.accountId, nickname: 'Sarah' });
    assert.equal((await send(app, me, 'PUT', `/api/v1/contacts/${added.data.id}`, { nickname: '' })).data.error.code, 'NAME_REQUIRED');
    const stranger = await send(app, sarah, 'PUT', `/api/v1/contacts/${added.data.id}`, { nickname: 'Hacked' });
    assert.equal(stranger.status, 403);
    assert.equal((await list(app, me)).data.contacts[0].nickname, 'Sarah');
    const gone = await send(app, me, 'DELETE', `/api/v1/contacts/${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`);
    assert.equal(gone.status, 404);
    assert.equal(gone.data.error.code, 'CONTACT_NOT_FOUND');
    db.close();
  });
});
