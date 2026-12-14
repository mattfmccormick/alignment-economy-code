// Hand-run writes to consensus tables are refused unless this node is the
// only validator and has no peers (December 2026 recovery review, item 9).
//
// POST /admin/advance-day ran a day cycle (expire, rebase, mint) outside any
// block, on this computer's clock, and scripts/dev-bump-ph.mjs edited balances
// straight into a database. On a chain with other validators (or other nodes
// following it) that changes one node's state and nobody else's: the next
// block's state fingerprint no longer matches and the node stops. Both now
// refuse unless the chain is a private one-validator chain.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { initializeSchema } from '../src/db/schema.js';
import { applyGenesisSpec } from '../src/node/genesis-config.js';
import { getAccount } from '../src/core/account.js';
import { getCycleState } from '../src/core/day-cycle.js';
import { stateChainNetwork, openStateChainNode } from './helpers/state-chain.js';

const SECRET = 'test-admin-secret-0123456789';
const AE_NODE_DIR = resolve(import.meta.dirname, '..');

// The admin secret is read when the routes module loads, so set it first.
let createApp: typeof import('../src/api/server.js').createApp;
const savedSecret = process.env.AE_ADMIN_SECRET;
before(async () => {
  process.env.AE_ADMIN_SECRET = SECRET;
  ({ createApp } = await import('../src/api/server.js'));
});
after(() => {
  if (savedSecret === undefined) delete process.env.AE_ADMIN_SECRET;
  else process.env.AE_ADMIN_SECRET = savedSecret;
});

async function advanceDay(
  db: DatabaseSync,
  localAccountId: string | null,
  peers = 0,
): Promise<{ status: number; body: { success: boolean; error?: { code: string; message: string } } }> {
  const app = createApp(db, {
    nodeIdentity: { accountId: () => localAccountId, consensusMode: 'bft', blockIntervalMs: 1000 },
    getPeerCount: () => peers,
  });
  const server: Server = createServer(app);
  const port: number = await new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/admin/advance-day`, {
      method: 'POST',
      headers: { 'x-admin-secret': SECRET },
    });
    return { status: res.status, body: (await res.json()) as never };
  } finally {
    server.close();
  }
}

function chain(validatorCount: number) {
  const net = stateChainNetwork({
    networkId: `ae-test-admin-${validatorCount}`,
    genesisTimestamp: Math.floor(Date.now() / 1000) - 600,
    validatorCount,
  });
  return { ...net, db: openStateChainNode(net.spec) };
}

describe('POST /admin/advance-day runs only on a private one-validator chain', () => {
  it('refused on a chain with more than one validator, and nothing changes', async () => {
    const { db, keystores } = chain(2);
    const dayBefore = getCycleState(db).currentDay;
    const res = await advanceDay(db, keystores[0].accountId);
    assert.equal(res.status, 409);
    assert.equal(res.body.error?.code, 'SOLO_CHAIN_ONLY');
    assert.match(res.body.error!.message, /one and only validator/);
    assert.equal(getCycleState(db).currentDay, dayBefore);
  });

  it('refused on a node that is not the validator (an observer of a one-validator chain)', async () => {
    const { db } = chain(1);
    const res = await advanceDay(db, null);
    assert.equal(res.status, 409);
    assert.equal(res.body.error?.code, 'SOLO_CHAIN_ONLY');
  });

  it('refused while other nodes are connected, even on a one-validator chain', async () => {
    const { db, keystores } = chain(1);
    const res = await advanceDay(db, keystores[0].accountId, 1);
    assert.equal(res.status, 409);
    assert.match(res.body.error!.message, /connected to 1 other node/);
  });

  it('runs on a one-validator chain with no peers, when this node is that validator', async () => {
    const { db, keystores } = chain(1);
    const dayBefore = getCycleState(db).currentDay;
    const res = await advanceDay(db, keystores[0].accountId);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(getCycleState(db).currentDay, dayBefore + 1);
  });
});

describe('scripts/dev-bump-ph.mjs refuses a chain with more than one validator', () => {
  it('exits with a plain refusal and changes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ae-bump-'));
    try {
      const { spec, alice } = stateChainNetwork({
        networkId: 'ae-test-bump',
        genesisTimestamp: Math.floor(Date.now() / 1000) - 600,
        validatorCount: 2,
      });
      const dbPath = join(dir, 'node.db');
      const setup = new DatabaseSync(dbPath);
      initializeSchema(setup);
      applyGenesisSpec(setup, spec);
      const earnedBefore = getAccount(setup, alice.id)!.earnedBalance;
      setup.close();

      const r = spawnSync(process.execPath, ['scripts/dev-bump-ph.mjs', dbPath], { cwd: AE_NODE_DIR, encoding: 'utf8' });
      assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /Refusing: the chain in .* has 2 active validators/);
      assert.match(r.stderr, /Nothing was changed/);

      const check = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(getAccount(check, alice.id)!.earnedBalance, earnedBefore);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
