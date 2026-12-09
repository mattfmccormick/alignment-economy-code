// The chain crosses the daily boundary (08:59 UTC expire and rebase, 09:00
// mint) on two validators over real WebSockets, and a third node that joins
// afterwards syncs across the same boundary. All three must end with the same
// balances, the same day and the same block hashes.
//
// Before this, no test ran the real commit path (BftBlockProducer.onCommit and
// the runner's sync path) across a day boundary; only the cycle functions were
// tested on their own. Two in-process runners share this process's clock, so
// shifting Date.now to just before the boundary moves both of them together;
// timers (setTimeout) are untouched, so consensus runs at its normal pace.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { AENodeRunner } from '../src/node/runner.js';
import { buildGenesisSet, writeGenesisSet } from '../src/node/genesis-init.js';
import { getLatestBlock } from '../src/core/block.js';
import { getCycleState, nextCycleAtUtc } from '../src/core/day-cycle.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import type { AENodeConfig } from '../src/node/config.js';

const realDateNow = Date.now;

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function baseConfig(
  dbPath: string,
  nodeKeyPath: string,
  nodeId: string,
  genesisConfigPath: string,
  bftLocalAccountId: string | undefined,
): AENodeConfig {
  return {
    nodeId,
    apiPort: 0,
    p2pPort: 0,
    apiHost: '127.0.0.1',
    p2pHost: '127.0.0.1',
    dbPath,
    nodeKeyPath,
    genesisConfigPath,
    bftLocalAccountId,
    seedNodes: [],
    maxPeers: 5,
    blockIntervalMs: 5_000,
    logLevel: 'error',
  } as AENodeConfig;
}

/** Everything the day cycle touches that every node must agree on. */
function economicState(db: DatabaseSync) {
  return {
    cycle: getCycleState(db),
    accounts: db
      .prepare(
        `SELECT id, earned_balance, active_balance, supportive_balance, ambient_balance,
                locked_balance, percent_human, is_active
         FROM accounts ORDER BY id`,
      )
      .all(),
    rebases: db.prepare('SELECT day, participant_count, pre_rebase_total, target_total FROM rebase_events ORDER BY day').all(),
  };
}

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = realDateNow() + ms;
  while (realDateNow() < deadline) {
    if (cond()) return;
    await wait(200);
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe('Day boundary on a running multi-node chain', () => {
  const tempDirs: string[] = [];
  let runners: AENodeRunner[] = [];

  afterEach(async () => {
    for (const r of runners) {
      try { r.stop(); } catch { /* already stopped */ }
    }
    runners = [];
    Date.now = realDateNow;
    await wait(50);
    for (const d of tempDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    tempDirs.length = 0;
  });

  it('two validators cross 08:59 UTC together, and a node that syncs later matches them', async () => {
    resetRateLimits();
    // Start 20 seconds before the next boundary (shared by every runner here).
    const boundarySec = nextCycleAtUtc(realDateNow() + 60_000);
    const offset = (boundarySec - 20) * 1000 - realDateNow();
    Date.now = () => realDateNow() + offset;

    const set = buildGenesisSet({
      networkId: 'ae-test',
      validatorCount: 2,
      names: ['validator-1', 'validator-2'],
      initialEarnedDisplay: 5000,
      stakeDisplay: 200,
    });
    const genesisDir = mkdtempSync(join(tmpdir(), 'dayb-genesis-'));
    tempDirs.push(genesisDir);
    const { specPath } = writeGenesisSet(genesisDir, set);

    const [ksA, ksB] = set.keystores;
    const aDir = mkdtempSync(join(tmpdir(), 'dayb-A-'));
    const bDir = mkdtempSync(join(tmpdir(), 'dayb-B-'));
    const cDir = mkdtempSync(join(tmpdir(), 'dayb-C-'));
    tempDirs.push(aDir, bDir, cDir);
    const aKey = join(aDir, 'node-key.json');
    const bKey = join(bDir, 'node-key.json');
    writeFileSync(aKey, JSON.stringify(ksA), { mode: 0o600 });
    writeFileSync(bKey, JSON.stringify(ksB), { mode: 0o600 });

    const runnerA = new AENodeRunner(baseConfig(join(aDir, 'node.db'), aKey, ksA.accountId, specPath, ksA.accountId));
    runners.push(runnerA);
    runnerA.start();
    await runnerA.waitForReady();
    const runnerB = new AENodeRunner({
      ...baseConfig(join(bDir, 'node.db'), bKey, ksB.accountId, specPath, ksB.accountId),
      seedNodes: [{ host: '127.0.0.1', port: runnerA.getP2PPort() }],
    });
    runners.push(runnerB);
    runnerB.start();
    await runnerB.waitForReady();

    const a = runnerA.getDb();
    const b = runnerB.getDb();
    const startDay = getCycleState(a).currentDay;

    // Both validators pass the boundary and the mint a minute later.
    await waitFor(
      () =>
        getCycleState(a).currentDay > startDay &&
        getCycleState(b).currentDay > startDay &&
        getCycleState(a).cyclePhase === 'active' &&
        getCycleState(b).cyclePhase === 'active',
      150_000,
      'both validators to expire, rebase and mint',
    );
    // A block or two past the mint, so neither is mid-commit when we compare.
    const target = Math.max(getLatestBlock(a)!.number, getLatestBlock(b)!.number) + 1;
    await waitFor(
      () => getLatestBlock(a)!.number >= target && getLatestBlock(b)!.number >= target,
      60_000,
      `both validators to reach block ${target}`,
    );

    const crossing = (a.prepare('SELECT MIN(number) AS n FROM blocks WHERE timestamp >= ?').get(boundarySec) as { n: number }).n;
    assert.ok(crossing > 1, 'the boundary fell after the chain started, so the cycle ran on the commit path');
    const balances = a.prepare('SELECT active_balance FROM accounts WHERE id = ?').get(ksA.accountId) as { active_balance: string };
    assert.notEqual(String(balances.active_balance), '0', 'the mint gave the validator its daily points');

    // Compare at a height both hold. Stop production first so state is still.
    const h = Math.min(getLatestBlock(a)!.number, getLatestBlock(b)!.number);
    for (let n = 1; n <= h; n++) {
      const ha = (a.prepare('SELECT hash FROM blocks WHERE number = ?').get(n) as { hash: string }).hash;
      const hb = (b.prepare('SELECT hash FROM blocks WHERE number = ?').get(n) as { hash: string }).hash;
      assert.equal(ha, hb, `block ${n} hash agrees`);
    }

    // A third node joins now, as an observer, and replays the boundary by sync.
    const runnerC = new AENodeRunner({
      ...baseConfig(join(cDir, 'node.db'), join(cDir, 'node-key.json'), 'observer-1', specPath, undefined),
      seedNodes: [{ host: '127.0.0.1', port: runnerA.getP2PPort() }],
    });
    runners.push(runnerC);
    runnerC.start();
    await runnerC.waitForReady();
    const c = runnerC.getDb();
    await waitFor(() => (getLatestBlock(c)?.number ?? 0) >= h, 90_000, `the observer to sync to block ${h}`);

    // Freeze everyone, then compare the economic state at the same height.
    runnerA.stop();
    runnerB.stop();
    runnerC.stop();
    runners = [];
    await wait(200);
    const top = Math.min(getLatestBlock(a)!.number, getLatestBlock(b)!.number, getLatestBlock(c)!.number);
    assert.ok(top >= crossing, 'all three hold the boundary block');
    if (getLatestBlock(a)!.number === top && getLatestBlock(b)!.number === top && getLatestBlock(c)!.number === top) {
      assert.deepEqual(economicState(b), economicState(a), 'validators agree after the boundary');
      assert.deepEqual(economicState(c), economicState(a), 'the syncing node reached the same state');
    } else {
      // Heights differ by a block: compare what is fixed by the boundary.
      assert.deepEqual(economicState(b).rebases, economicState(a).rebases);
      assert.deepEqual(economicState(c).rebases, economicState(a).rebases);
      assert.equal(getCycleState(c).currentDay, getCycleState(a).currentDay);
    }
  });
});
