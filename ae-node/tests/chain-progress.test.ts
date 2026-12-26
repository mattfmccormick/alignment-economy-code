// GET /status and /network/status say whether the chain is moving
// (api/chain-progress.ts). The wallet shows it: before, a frozen network had a
// green "Node running" in the miner app (now part of the wallet) and nothing at
// all in the wallet.

import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';

import { chainProgress, pauseAfterSec, type ChainActivity } from '../src/api/chain-progress.js';
import { healthRoutes } from '../src/api/routes/health.js';
import { networkRoutes } from '../src/api/routes/network.js';
import { AENodeRunner } from '../src/node/runner.js';
import { loadConfig } from '../src/node/config.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';

afterEach(() => mock.timers.reset());

const NOW = 1_800_000_000;
const activity = (over: Partial<ChainActivity> = {}): ChainActivity => ({
  startedAt: NOW - 86_400,
  lastBlockSeenAt: null,
  grewAt: NOW - 86_400,
  peers: 3,
  behind: false,
  halted: false,
  quorum: { waiting: false, present: 3, needed: 3, total: 4 },
  ...over,
});
const at = (age: number, over: Partial<ChainActivity> = {}, interval = 10_000) =>
  chainProgress({ number: 7, timestamp: NOW - age }, activity(over), interval, NOW);

describe('chainProgress', () => {
  it('is running while blocks come, also with a few slow rounds between them', () => {
    for (const age of [0, 12, 45, 60]) assert.equal(at(age).state, 'running', `${age} s`);
    assert.equal(at(-30, { grewAt: NOW }).secondsSinceBlock, 0, 'a block dated slightly ahead');
  });

  it('is paused when none came for a minute, and says who is missing', () => {
    const p = at(360, { quorum: { waiting: true, present: 2, needed: 3, total: 4 } });
    assert.deepEqual(p, { state: 'paused', secondsSinceBlock: 360, validatorsPresent: 2, validatorsNeeded: 3, validatorsTotal: 4 });
    assert.equal(at(360).validatorsPresent, null, 'enough of them, so nothing to count');
  });

  it('waits longer on a chain with slow blocks', () => {
    assert.equal(pauseAfterSec(60_000), 300);
    assert.equal(at(200, {}, 60_000).state, 'running');
    assert.equal(at(301, {}, 60_000).state, 'paused');
    assert.equal(pauseAfterSec(null), 60);
  });

  it('goes by when this node saw the block when the proposer had a slow clock', () => {
    const p = at(200, { lastBlockSeenAt: NOW - 8 });
    assert.deepEqual([p.state, p.secondsSinceBlock], ['running', 8]);
  });

  it('tells a stopped network from a node on its own, one that is catching up, and one that gave up', () => {
    assert.equal(at(360, { peers: 0 }).state, 'cut-off');
    assert.equal(at(360, { peers: 0, quorum: { waiting: false, present: 1, needed: 1, total: 1 } }).state, 'paused', 'a one-validator chain has no others');
    assert.equal(at(360, { behind: true, grewAt: NOW - 20 }).state, 'catching-up');
    assert.equal(at(360, { startedAt: NOW - 5, peers: 0 }).state, 'catching-up', 'just started');
    assert.equal(at(5, { halted: true }).state, 'halted');
  });

  it('a peer that says it is ahead does not hide for long that the chain has stopped', () => {
    const lie = { behind: true, grewAt: NOW - 7200 };
    assert.equal(at(7200, lie).state, 'paused');
    assert.equal(at(7200, { ...lie, startedAt: NOW - 120 }).state, 'catching-up', 'just started: it may be true');
  });

  it('a clock that was put back does not make a stopped chain look alive', () => {
    // Five hours fast until a moment ago; both times were noted before that.
    const p = at(400, { lastBlockSeenAt: NOW + 18_000, grewAt: NOW - 5 });
    assert.deepEqual([p.state, p.secondsSinceBlock], ['paused', 400]);
    const q = at(-18_000, { lastBlockSeenAt: NOW + 18_000, grewAt: NOW - 400 });
    assert.deepEqual([q.state, q.secondsSinceBlock], ['paused', 400]);
  });

  it('a new chain is starting, not paused', () => {
    const p = chainProgress({ number: 0, timestamp: NOW - 86_400 }, activity(), 10_000, NOW);
    assert.deepEqual([p.state, p.secondsSinceBlock], ['starting', null]);
  });

  it('a computer that was asleep is catching up at first, not cut off', () => {
    mock.timers.enable({ apis: ['Date'], now: NOW * 1000 });
    const { db } = freshValidatorDb(makeValidator('validator-1'));
    const runner = new AENodeRunner(loadConfig('/nonexistent.json')) as unknown as { db: typeof db; noteTime(): number; chainActivity(): ChainActivity };
    runner.db = db;
    const state = () => chainProgress({ number: 7, timestamp: NOW }, runner.chainActivity(), 10_000).state;
    const awake = (seconds: number) => {
      for (let t = 0; t < seconds; t += 5) {
        mock.timers.tick(5000);
        runner.noteTime();
      }
    };
    runner.noteTime();
    awake(300);
    assert.equal(state(), 'cut-off', 'five minutes without a block or a peer');
    mock.timers.tick(8 * 3_600_000); // asleep: nothing runs
    assert.equal(state(), 'catching-up');
    awake(50);
    assert.equal(state(), 'catching-up');
    awake(30);
    assert.equal(state(), 'cut-off');
  });

  it('is in both status answers and the metrics', async () => {
    const { db } = freshValidatorDb(makeValidator('validator-1'));
    const old = Math.floor(Date.now() / 1000) - 400;
    db.prepare(
      `INSERT INTO blocks (number, day, timestamp, previous_hash, hash, merkle_root, transaction_count) VALUES (5, 1, ?, 'p', 'h', 'm', 0)`,
    ).run(old);
    const identity = {
      accountId: () => null,
      consensusMode: 'bft',
      blockIntervalMs: 10_000,
      chainActivity: () => activity({ startedAt: old, grewAt: old, quorum: { waiting: true, present: 1, needed: 2, total: 2 } }),
    };
    const app = express();
    app.use('/network', networkRoutes(db, identity));
    app.use('/', healthRoutes(db, identity));
    const server = app.listen(0);
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const status = (await (await fetch(`${url}/status`)).json()) as { chain: Record<string, unknown> };
      const network = (await (await fetch(`${url}/network/status`)).json()) as { data: { chain: Record<string, unknown> } };
      for (const chain of [status.chain, network.data.chain]) {
        assert.equal(chain.state, 'paused');
        assert.ok((chain.secondsSinceBlock as number) >= 400);
        assert.deepEqual([chain.validatorsPresent, chain.validatorsNeeded], [1, 2]);
      }
      assert.equal(status.chain.blockHeight, 5);
      const metrics = await (await fetch(`${url}/metrics`)).text();
      assert.match(metrics, /^ae_chain_paused 1$/m);
      assert.match(metrics, /^ae_seconds_since_block 4\d\d$/m);
    } finally {
      server.close();
      db.close();
    }
  });
});
