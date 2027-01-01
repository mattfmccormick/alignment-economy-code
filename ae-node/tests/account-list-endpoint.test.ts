// GET /accounts: every account on the chain, a page at a time, for the miner
// app's All Accounts page. Sorting, filtering and paging run in the database,
// and a value outside the allowed ones is refused instead of quietly replaced.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'http';

import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createAccount } from '../src/core/account.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';

function pts(n: number): string {
  return BigInt(Math.round(n * Number(PRECISION))).toString();
}

async function startApp(db: DatabaseSync): Promise<{ port: number; server: Server }> {
  const server = createServer(createApp(db));
  const port: number = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  return { port, server };
}

// Five accounts that differ in every way the list can sort or filter on:
//   alice   100%, miner with a computer, 10 points, joined first
//   bob     100%, miner without a computer, 9 points (text order would put 9 after 10)
//   carol    40%, 500 points
//   dave      0%, miner (the case the page exists for), 0 points
//   erin    100%, closed by a court verdict, joined last
function seed(): { db: DatabaseSync; ids: Record<string, string> } {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  const people: Array<[string, number, number, number]> = [
    // name, percentHuman, earned points, joined (unix seconds)
    ['alice', 100, 10, 1_000],
    ['bob', 100, 9, 2_000],
    ['carol', 40, 500, 3_000],
    ['dave', 0, 0, 4_000],
    ['erin', 100, 1, 5_000],
  ];
  const ids: Record<string, string> = {};
  for (const [name, ph, earned, joined] of people) {
    const { account } = createAccount(db, 'individual', 1, ph);
    ids[name] = account.id;
    db.prepare('UPDATE accounts SET earned_balance = ?, created_at = ? WHERE id = ?').run(pts(earned), joined, account.id);
  }
  db.prepare('UPDATE accounts SET is_active = 0 WHERE id = ?').run(ids.erin);
  for (const name of ['alice', 'bob', 'dave']) {
    db.prepare('INSERT INTO miners (id, account_id, tier, is_active, registered_at) VALUES (?, ?, 1, 1, 0)').run(`m-${name}`, ids[name]);
  }
  db.prepare(
    'INSERT INTO validators (account_id, node_public_key, vrf_public_key, is_active, registered_at) VALUES (?, ?, ?, 1, 0)',
  ).run(ids.alice, 'aa'.repeat(32), 'bb'.repeat(32));
  return { db, ids };
}

async function list(port: number, query = ''): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/accounts${query}`);
  return { status: res.status, body: await res.json() };
}

describe('GET /accounts', () => {
  it('lists, sorts, filters, searches and pages every account', async () => {
    resetRateLimits();
    const { db, ids } = seed();
    const name = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
    const names = (body: any) => body.data.accounts.map((a: any) => name[a.id]);
    const { port, server } = await startApp(db);
    try {
      // Default: every account, newest first.
      const all = await list(port);
      assert.equal(all.status, 200);
      assert.equal(all.body.data.total, 5);
      assert.deepEqual(names(all.body), ['erin', 'dave', 'carol', 'bob', 'alice']);

      // What each row says about the account.
      const alice = all.body.data.accounts.find((a: any) => a.id === ids.alice);
      assert.deepEqual(
        { ph: alice.percentHuman, miner: alice.isMiner, tier: alice.minerTier, computer: alice.hasComputer, open: alice.isActive, earned: alice.earnedBalance },
        { ph: 100, miner: true, tier: 1, computer: true, open: true, earned: pts(10) },
      );
      // onTrial (frozen by a court case) went with the court.
      assert.equal('onTrial' in alice, false);
      const bob = all.body.data.accounts.find((a: any) => a.id === ids.bob);
      assert.equal(bob.isMiner, true);
      assert.equal(bob.hasComputer, false);
      const carol = all.body.data.accounts.find((a: any) => a.id === ids.carol);
      assert.equal(carol.isMiner, false);
      assert.equal(carol.minerTier, null);
      assert.equal(all.body.data.accounts.find((a: any) => a.id === ids.erin).isActive, false);

      // Least human first, ties by account ID.
      const human = await list(port, '?sort=human&order=asc');
      assert.deepEqual(names(human.body).slice(0, 2), ['dave', 'carol']);

      // Earned sorts by amount, not as text: 10 comes before 9.
      const earned = await list(port, '?sort=earned&order=desc');
      assert.deepEqual(names(earned.body), ['carol', 'alice', 'bob', 'erin', 'dave']);

      // Filters. Verified, unverified and miners leave out the closed account.
      assert.deepEqual(names((await list(port, '?filter=verified&order=asc')).body), ['alice', 'bob']);
      assert.deepEqual(names((await list(port, '?filter=partly')).body), ['carol']);
      assert.deepEqual(names((await list(port, '?filter=unverified')).body), ['dave']);
      assert.deepEqual(names((await list(port, '?filter=miners&order=asc')).body), ['alice', 'bob', 'dave']);
      assert.deepEqual(names((await list(port, '?filter=closed')).body), ['erin']);

      // Search by the start of an account ID, in either case.
      const found = await list(port, `?q=${ids.carol.slice(0, 12).toUpperCase()}`);
      assert.equal(found.status, 200);
      assert.ok(names(found.body).includes('carol'));
      assert.ok(found.body.data.accounts.every((a: any) => a.id.startsWith(ids.carol.slice(0, 12))));

      // Pages do not overlap, and the total counts every match.
      const p1 = await list(port, '?order=asc&limit=2&page=1');
      const p2 = await list(port, '?order=asc&limit=2&page=2');
      const p3 = await list(port, '?order=asc&limit=2&page=3');
      assert.deepEqual(names(p1.body), ['alice', 'bob']);
      assert.deepEqual(names(p2.body), ['carol', 'dave']);
      assert.deepEqual(names(p3.body), ['erin']);
      assert.equal(p2.body.data.total, 5);
      assert.equal(p2.body.data.page, 2);
      assert.equal(p2.body.data.limit, 2);
    } finally {
      server.close();
    }
  });

  it('refuses an unknown sort, filter or order, a bad search and an out-of-range page or limit', async () => {
    resetRateLimits();
    const { db } = seed();
    const { port, server } = await startApp(db);
    try {
      for (const query of [
        '?sort=name',
        '?order=up',
        '?filter=fake',
        '?q=xyz',
        `?q=${'a'.repeat(41)}`,
        "?q=a'%20OR%201=1",
        '?limit=0',
        '?limit=101',
        '?limit=ten',
        '?page=0',
        '?page=-1',
        '?sort=joined&sort=human',
      ]) {
        const res = await list(port, query);
        assert.equal(res.status, 400, `${query} should be refused`);
        assert.equal(res.body.success, false);
        assert.equal(res.body.error.code, 'INVALID_QUERY', query);
      }
    } finally {
      server.close();
    }
  });
});
