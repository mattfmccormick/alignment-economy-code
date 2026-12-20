// A recurring transfer's day can be claimed once. The wallet claims it before it
// pays, so a second claim that is answered "yes" is a second payment: on
// December 20, 2026 every scheduled transfer on the live network went out twice.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { createAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { signedBody } from './helpers/auth.js';

describe('PUT /recurring/:id', () => {
  beforeEach(() => resetRateLimits());

  async function setup(run: (put: (payload: Record<string, unknown>) => Promise<{ status: number; code?: string }>, row: () => Record<string, unknown>) => Promise<void>) {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    seedParams(db);
    const alice = generateKeyPair();
    const aliceId = createAccount(db, 'individual', 1, 100, alice.publicKey).account.id;
    const bobId = createAccount(db, 'individual', 1, 100, generateKeyPair().publicKey).account.id;
    db.prepare("INSERT INTO recurring_transfers (id, from_id, to_id, amount, created_at) VALUES ('r1', ?, ?, '100', 0)").run(aliceId, bobId);
    const server = createApp(db).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const path = '/api/v1/recurring/r1';
    const put = async (payload: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signedBody('PUT', path, aliceId, alice.privateKey, payload)),
      });
      return { status: res.status, code: ((await res.json()) as { error?: { code: string } }).error?.code };
    };
    try {
      await run(put, () => db.prepare('SELECT * FROM recurring_transfers').get() as Record<string, unknown>);
    } finally {
      await new Promise((r) => server.close(r));
      db.close();
    }
  }

  it('lets one of two claims of the same day through, and the next day again', () => setup(async (put, row) => {
    const both = await Promise.all([put({ lastExecutedDay: 7 }), put({ lastExecutedDay: 7 })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal(both.find((r) => r.status === 409)!.code, 'DAY_ALREADY_CLAIMED');
    assert.equal((await put({ lastExecutedDay: 6 })).status, 409, 'an older day');
    assert.equal((await put({ lastExecutedDay: 8 })).status, 200);
    assert.equal(row().last_executed_day, 8);
  }));

  it('a refused or broken claim changes nothing else', () => setup(async (put, row) => {
    await put({ lastExecutedDay: 7 });
    assert.equal((await put({ lastExecutedDay: 7, amount: '999', isActive: false })).status, 409);
    assert.equal((await put({ lastExecutedDay: 'soon', amount: '999' })).code, 'INVALID_DAY');
    assert.deepEqual([row().amount, row().is_active, row().last_executed_day], ['100', 1, 7]);
  }));

  it('still changes the amount and how often without a claim', () => setup(async (put, row) => {
    assert.equal((await put({ amount: '250', schedule: 'monthly-weekday:1:2', isActive: false })).status, 200);
    assert.deepEqual([row().amount, row().schedule, row().is_active, row().last_executed_day], ['250', 'monthly-weekday:1:2', 0, null]);
  }));
});
