// GET /court/cases: every case on the network, for the "All cases" lists in
// the wallet and the miner app. Courts are public, so anyone can read the
// list. It filters by open or closed, pages, and says how many there are of
// each, and a plain GET still answers as it always did (the newest 200, open
// ones first) for older apps and the SDK.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { makeCourtNetwork, openCourtNode, commitCourt, type CourtNetwork } from './helpers/court-chain.js';

function get(app: ReturnType<typeof createApp>, path: string): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const port = (server.address() as { port: number }).port;
      http
        .get(`http://127.0.0.1:${port}${path}`, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode!, data: JSON.parse(data) });
          });
        })
        .on('error', (e) => {
          server.close();
          reject(e);
        });
    });
  });
}

function file(net: CourtNetwork, db: DatabaseSync, by: string, against: string) {
  return net.sign(db, by, {
    type: 'court_file',
    defendantId: net.actor(against).accountId,
    caseType: 'not_human',
    counterpartId: '',
    stakePercent: 10,
    text: 'I do not think this account belongs to a real person.',
    attachments: [],
  } as never);
}

function caseAgainst(net: CourtNetwork, db: DatabaseSync, name: string): string {
  return (db.prepare('SELECT id FROM court_cases WHERE defendant_id = ?').get(net.actor(name).accountId) as { id: string }).id;
}

/** Three cases, filed one block apart (bob's first); dave's is then withdrawn, so it is closed. */
function threeCases() {
  const net = makeCourtNetwork({ extra: ['carol', 'dave'] });
  const db = openCourtNode(net);
  commitCourt([db], { court: [file(net, db, 'alice', 'bob')] });
  commitCourt([db], { court: [file(net, db, 'juror-1', 'carol')] });
  commitCourt([db], { court: [file(net, db, 'juror-2', 'dave')] });
  commitCourt([db], { court: [net.sign(db, 'juror-2', { type: 'court_withdraw', caseId: caseAgainst(net, db, 'dave') } as never)] });
  return { net, db, app: createApp(db), bob: caseAgainst(net, db, 'bob'), carol: caseAgainst(net, db, 'carol'), dave: caseAgainst(net, db, 'dave') };
}

describe('GET /court/cases (all cases)', () => {
  beforeEach(() => resetRateLimits());

  it('lists every case, open ones first, filters open and closed, pages, and counts each', async () => {
    const { db, app, bob, carol, dave } = threeCases();
    assert.equal((db.prepare('SELECT status FROM court_cases WHERE id = ?').get(dave) as { status: string }).status, 'withdrawn');

    // A plain GET: the list itself, as before, open first and newest first within each.
    const plain = await get(app, '/api/v1/court/cases');
    assert.equal(plain.status, 200);
    assert.deepEqual(plain.data.data.map((c: { id: string }) => c.id), [carol, bob, dave]);
    assert.deepEqual(plain.data.meta, { total: 3, page: 1, limit: 200, counts: { all: 3, open: 2, closed: 1 } });
    // Anyone can see who is in a case and what it says.
    assert.equal(plain.data.data[0].status, 'arbitration');
    assert.equal(typeof plain.data.data[0].challengerStake, 'string');

    const open = await get(app, '/api/v1/court/cases?status=open');
    assert.deepEqual(open.data.data.map((c: { id: string }) => c.id), [carol, bob]);
    assert.equal(open.data.meta.total, 2);

    const closed = await get(app, '/api/v1/court/cases?status=closed');
    assert.deepEqual(closed.data.data.map((c: { id: string }) => c.id), [dave]);
    assert.equal(closed.data.meta.total, 1);

    // A page at a time.
    const first = await get(app, '/api/v1/court/cases?limit=2&page=1');
    const second = await get(app, '/api/v1/court/cases?limit=2&page=2');
    assert.deepEqual(first.data.data.map((c: { id: string }) => c.id), [carol, bob]);
    assert.deepEqual(second.data.data.map((c: { id: string }) => c.id), [dave]);
    assert.deepEqual(second.data.meta, { total: 3, page: 2, limit: 2, counts: { all: 3, open: 2, closed: 1 } });
  });

  it('refuses a query it cannot answer, saying what it takes', async () => {
    const { app } = threeCases();
    for (const [query, words] of [
      ['status=finished', 'status must be one of: all, open, closed'],
      ['page=0', 'page must be a whole number from 1 to 1000000'],
      ['limit=201', 'limit must be a whole number from 1 to 200'],
      ['limit=ten', 'limit must be a whole number from 1 to 200'],
    ]) {
      const r = await get(app, `/api/v1/court/cases?${query}`);
      assert.equal(r.status, 400, query);
      assert.equal(r.data.error.code, 'INVALID_QUERY');
      assert.equal(r.data.error.message, words);
    }
    // An empty network answers with nothing, not an error.
    const net = makeCourtNetwork();
    const empty = await get(createApp(openCourtNode(net)), '/api/v1/court/cases?status=open');
    assert.deepEqual(empty.data.data, []);
    assert.deepEqual(empty.data.meta.counts, { all: 0, open: 0, closed: 0 });
  });
});
