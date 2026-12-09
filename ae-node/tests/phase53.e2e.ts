// Phase 53: A chain that has lost quorum, and the off-chain shortcut.
//
// A 3-validator genesis where only 2 validators run a node: the network is
// stalled (quorum=3, only 2 voters). This test used to recover it by
// deregistering the absent validator on each node's own database through the
// legacy route. That route is now refused on BFT chains (validator changes
// must ride a block), so the test checks the refusal and that nothing changed
// off-chain. The history notes below describe the original version.
//
// What this verifies:
//   1. Genesis with 3 validators boots correctly across 2 runners.
//   2. With N=3 active and only 2 voters, BFT cannot form quorum — the
//      chain stays at block 0 even after several seconds.
//   3. A signed POST /validators/deregister succeeds on a live BFT
//      runner's API mid-flight.
//   4. Applying the same deregister to BOTH runners' DBs synchronizes
//      the validator-set view (the manual cross-DB-sync stopgap until
//      Session-47-or-later does on-chain validator changes).
//   5. With N=2 active, quorum drops to 2 and the next round commits.
//   6. Both runners agree on the post-churn block hash.
//
// Cross-DB-sync limitation (documented in code): the API endpoint
// updates only the DB it was called on. Real production wants
// validator changes propagated through a tx or block payload so any
// node receives the change automatically. Tracked as next session.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'http';

import { AENodeRunner } from '../src/node/runner.js';
import { buildGenesisSet, writeGenesisSet } from '../src/node/genesis-init.js';
import { getLatestBlock } from '../src/core/block.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
import type { AENodeConfig } from '../src/node/config.js';

function pts(n: number): bigint {
  return BigInt(Math.round(n * Number(PRECISION)));
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function postJson(
  port: number,
  path: string,
  body: unknown,
): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const req = http.request(
      `http://127.0.0.1:${port}${path}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode!, data });
          }
        });
      },
    );
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

function baseConfig(
  dbPath: string,
  nodeKeyPath: string,
  nodeId: string,
  genesisConfigPath: string,
  bftLocalAccountId: string,
): AENodeConfig {
  return {
    nodeId,
    authorityNodeId: '',
    apiPort: 0,
    p2pPort: 0,
    apiHost: '127.0.0.1',
    p2pHost: '127.0.0.1',
    dbPath,
    nodeKeyPath,
    genesisConfigPath,
    consensusMode: 'bft',
    bftLocalAccountId,
    seedNodes: [],
    maxPeers: 5,
    dayCycleIntervalMs: 86_400_000,
    blockIntervalMs: 10_000,
    logLevel: 'error',
  };
}

describe('Phase 53: Validator-set churn end-to-end', () => {
  const tempDirs: string[] = [];
  let runners: AENodeRunner[] = [];

  afterEach(async () => {
    for (const r of runners) {
      try { r.stop(); } catch {}
    }
    runners = [];
    await wait(50);
    for (const d of tempDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch {}
    }
    tempDirs.length = 0;
  });

  it('quorum stalls at N=3 with 2 runners; deregister of absent validator unstalls', async () => {
    resetRateLimits();

    // ── 1. Genesis: 3 validators (A + B + absent), all funded ───────
    const set = buildGenesisSet({ networkId: 'ae-test',
      validatorCount: 3,
      names: ['validator-1', 'validator-2', 'validator-absent'],
      initialEarnedDisplay: 5000,
      stakeDisplay: 200,
    });

    const genesisDir = mkdtempSync(join(tmpdir(), 'phase53-genesis-'));
    tempDirs.push(genesisDir);
    const { specPath } = writeGenesisSet(genesisDir, set);

    const ksA = set.keystores[0];
    const ksB = set.keystores[1];
    const ksAbsent = set.keystores[2]; // present in genesis, but no runner

    // ── 2. Per-runner data dirs + node-key files (A + B) ────────────
    const aDir = mkdtempSync(join(tmpdir(), 'phase53-A-'));
    const bDir = mkdtempSync(join(tmpdir(), 'phase53-B-'));
    tempDirs.push(aDir, bDir);

    const aDb = join(aDir, 'node.db');
    const aKey = join(aDir, 'node-key.json');
    const bDb = join(bDir, 'node.db');
    const bKey = join(bDir, 'node-key.json');

    writeFileSync(aKey, JSON.stringify(ksA), { mode: 0o600 });
    writeFileSync(bKey, JSON.stringify(ksB), { mode: 0o600 });

    // ── 3. Start runner A ───────────────────────────────────────────
    const runnerA = new AENodeRunner(
      baseConfig(aDb, aKey, ksA.accountId, specPath, ksA.accountId),
    );
    runners.push(runnerA);
    runnerA.start();
    await runnerA.waitForReady();
    const aP2P = runnerA.getP2PPort();
    const aApi = runnerA.getApiPort();

    // ── 4. Start runner B with seed pointing at A ───────────────────
    const runnerB = new AENodeRunner({
      ...baseConfig(bDb, bKey, ksB.accountId, specPath, ksB.accountId),
      seedNodes: [{ host: '127.0.0.1', port: aP2P }],
    });
    runners.push(runnerB);
    runnerB.start();
    await runnerB.waitForReady();
    const bApi = runnerB.getApiPort();

    // Wait for peer mesh
    const meshDeadline = Date.now() + 5_000;
    while (
      Date.now() < meshDeadline &&
      runnerA.getP2PNode().peerManager.getPeerCount() < 1
    ) {
      await wait(50);
    }
    assert.equal(
      runnerA.getP2PNode().peerManager.getPeerCount(),
      1,
      'A must see B as peer',
    );

    // ── 5. Confirm both runners see 3 active validators (genesis) ──
    const aSetEarly = new SqliteValidatorSet(runnerA.getDb()).listActive();
    const bSetEarly = new SqliteValidatorSet(runnerB.getDb()).listActive();
    assert.equal(aSetEarly.length, 3, 'A sees 3 active validators initially');
    assert.equal(bSetEarly.length, 3, 'B sees 3 active validators initially');

    // ── 6. Network is stalled — quorum=3 needs all three voters ────
    // BFT rounds will fire and NIL-time-out. No block 1 should land
    // for several seconds.
    await wait(4_000);
    const aLatestStalled = getLatestBlock(runnerA.getDb());
    const bLatestStalled = getLatestBlock(runnerB.getDb());
    assert.equal(aLatestStalled?.number, 0, 'A stays at genesis (quorum unreachable)');
    assert.equal(bLatestStalled?.number, 0, 'B stays at genesis (quorum unreachable)');

    // ── 7. The old off-chain shortcut is refused ─────────────────────
    // This test used to "recover" by deregistering the absent validator
    // through the legacy route on each node separately, so each node edited
    // its own validator table outside the chain. That is the same off-chain
    // drift a validator change must never have (one node's set differing from
    // another's forks the chain), so on a BFT chain the route now answers 410
    // and points at the on-chain route. The guard runs before auth.
    for (const api of [aApi, bApi]) {
      const r = await postJson(api, '/api/v1/validators/deregister', {
        accountId: ksAbsent.accountId,
        payload: {},
      });
      assert.equal(r.status, 410, JSON.stringify(r.data));
      assert.equal(r.data.error.code, 'USE_PROPOSE_ROUTE');
    }

    // ── 8. Nothing changed off-chain, and the chain is still stalled ─
    // A chain that has lost quorum cannot change its own validator set:
    // the change has to ride a block. Recovering it takes the operators
    // (today: a coordinated restart from a new genesis). Offline removal
    // (validator-liveness.ts) only works while the chain still commits.
    assert.equal(new SqliteValidatorSet(runnerA.getDb()).listActive().length, 3);
    assert.equal(new SqliteValidatorSet(runnerB.getDb()).listActive().length, 3);
    assert.equal(getLatestBlock(runnerA.getDb())?.number, 0);
    assert.equal(getLatestBlock(runnerB.getDb())?.number, 0);
  });
});
