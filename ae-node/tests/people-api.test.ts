// The add chain's API (api/routes/people.ts): what the wallet reads and where
// it sends signed operations; the old proof-of-human, review, court and
// vouch doors are gone.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { makePeopleNetwork, openPeopleNode } from './helpers/people-chain.js';
import { pendingHumanOperations } from '../src/human/queue.js';
import { inviteKeyOf, newInviteCode, signInviteCreate } from '../src/people/invites.js';
import { chainDomain } from '../src/core/chain-domain.js';

interface Res {
  status: number;
  data: any;
}

function call(app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const text = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = text ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) } : {};
      const req = http.request(`http://127.0.0.1:${port}${path}`, { method, headers }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          server.close();
          let parsed: unknown = data;
          try {
            parsed = JSON.parse(data);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode!, data: parsed });
        });
      });
      req.on('error', (e) => {
        server.close();
        reject(e);
      });
      if (text) req.write(text);
      req.end();
    });
  });
}

describe('people API', () => {
  beforeEach(() => resetRateLimits());

  it('shows who added an account up to the founder, and who it added', async () => {
    const net = makePeopleNetwork({ founders: ['root'] });
    const nodes = [openPeopleNode(net)];
    net.join(nodes, 'root', 'alice');
    net.join(nodes, 'alice', 'bob');
    const app = createApp(nodes[0]);
    const bob = await call(app, 'GET', `/api/v1/people/accounts/${net.id('bob')}`);
    assert.equal(bob.status, 200, JSON.stringify(bob.data));
    assert.deepEqual(bob.data.data.up.map((r: { accountId: string }) => r.accountId), [net.id('alice'), net.id('root')]);
    assert.equal(bob.data.data.account.status, 'ok');
    const alice = await call(app, 'GET', `/api/v1/people/accounts/${net.id('alice')}`);
    assert.deepEqual(alice.data.data.added.map((r: { accountId: string }) => r.accountId), [net.id('bob')]);
    const status = await call(app, 'GET', '/api/v1/people/status');
    assert.equal(status.data.data.settings['people.finder_share'], 0.2);
    assert.equal(status.data.data.accounts.ok, 3 + 3, 'root, alice, bob and the three validators');
  });

  it('takes a signed invite, refuses a forged one, and answers 404 and 400 plainly', async () => {
    const net = makePeopleNetwork({ founders: ['root'] });
    const db = openPeopleNode(net);
    const app = createApp(db);
    // The node checks an operation against its own clock.
    const now = Math.floor(Date.now() / 1000);
    const code = newInviteCode();
    const inviteProof = signInviteCreate(code, chainDomain(db), net.id('root'));
    const op = net.sign(db, 'root', { type: 'invite_create', inviteKey: inviteKeyOf(code), inviteProof, timestamp: now });
    const ok = await call(app, 'POST', '/api/v1/people/operations', { op });
    assert.equal(ok.status, 202, JSON.stringify(ok.data));
    assert.equal(pendingHumanOperations(db).length, 1);
    const forged = { ...op, inviteKey: inviteKeyOf(newInviteCode()) };
    const bad = await call(app, 'POST', '/api/v1/people/operations', { op: forged });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.error.code, 'OPERATION_REFUSED');
    assert.equal((await call(app, 'GET', `/api/v1/people/invites/${'ab'.repeat(20)}`)).status, 404);
    assert.equal((await call(app, 'GET', '/api/v1/people/accounts/nope')).status, 400);
  });

  it('the old doors are gone: proof of human, reviews, the court and vouches are not served', async () => {
    const net = makePeopleNetwork({ founders: ['root'] });
    const db = openPeopleNode(net);
    const app = createApp(db);
    const paths = [
      '/api/v1/human/operations',
      '/api/v1/verification/panels',
      '/api/v1/court/challenges',
      '/api/v1/evidence/uploads',
      '/api/v1/miners/vouches',
      '/api/v1/miners/vouch-requests',
      '/api/v1/miners/evidence',
    ];
    for (const path of paths) {
      const r = await call(app, 'POST', path, {});
      assert.equal(r.status, 404, path);
    }
    for (const path of ['/api/v1/court/cases', '/api/v1/verification/panels', '/api/v1/insights/leak']) {
      assert.equal((await call(app, 'GET', path)).status, 404, path);
    }
    // Nothing was queued for a block.
    assert.equal(pendingHumanOperations(db).length, 0);
  });
});
