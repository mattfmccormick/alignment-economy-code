// End to end, over real P2P: two validators running real nodes.
//
//   1. A parameter change approved by both validators is POSTed to one node;
//      it is gossiped, rides a block and applies on both nodes at commit.
//   2. Double-sign evidence against one validator is recorded on the other
//      node (the path consensus takes when it sees two conflicting votes);
//      it is gossiped, rides a block, and both nodes take the offender off duty.
//      The remaining computer keeps the chain going.
//
// Same multi-runner timing caveats as any-computer-off: usually 5-30s per test.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

import { AENodeRunner } from '../src/node/runner.js';
import { buildGenesisSet, writeGenesisSet, type BuildGenesisSetResult } from '../src/node/genesis-init.js';
import { genesisBlockHash } from '../src/node/genesis-config.js';
import { getParam, listParamChanges } from '../src/config/params.js';
import { newProposalId, signParamApproval, type ParamChange } from '../src/core/consensus/param-change.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { signVote } from '../src/core/consensus/votes.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { getJail } from '../src/core/consensus/jail.js';
import { getLatestBlock } from '../src/core/block.js';
import { getSeat } from '../src/core/consensus/seats.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import type { EquivocationEvidence } from '../src/core/consensus/vote-aggregator.js';
import type { AENodeConfig } from '../src/node/config.js';

const NETWORK = 'ae-test-gov';

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(what: string, cond: () => boolean, timeoutMs = 150_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await wait(100);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

function postJson(port: number, path: string, body: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `http://127.0.0.1:${port}${path}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode!, data: JSON.parse(data) }));
      },
    );
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

describe('on-chain governance and punishment, two real nodes', () => {
  const tempDirs: string[] = [];
  let runners: AENodeRunner[] = [];

  afterEach(async () => {
    for (const r of runners) {
      try {
        r.stop();
      } catch {
        /* already stopped */
      }
    }
    runners = [];
    await wait(50);
    for (const d of tempDirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
    tempDirs.length = 0;
  });

  async function startPair(): Promise<{ set: BuildGenesisSetResult; a: AENodeRunner; b: AENodeRunner }> {
    resetRateLimits();
    const set = buildGenesisSet({
      networkId: NETWORK,
      validatorCount: 2,
      names: ['validator-1', 'validator-2'],
      initialEarnedDisplay: 5000,
    });
    const genesisDir = mkdtempSync(join(tmpdir(), 'gov-e2e-genesis-'));
    tempDirs.push(genesisDir);
    const { specPath } = writeGenesisSet(genesisDir, set);

    const config = (i: number, seedPort?: number): AENodeConfig => {
      const dir = mkdtempSync(join(tmpdir(), `gov-e2e-${i}-`));
      tempDirs.push(dir);
      const ks = set.keystores[i];
      const keyPath = join(dir, 'node-key.json');
      writeFileSync(keyPath, JSON.stringify(ks), { mode: 0o600 });
      return {
        nodeId: ks.accountId,
        apiPort: 0,
        p2pPort: 0,
        apiHost: '127.0.0.1',
        p2pHost: '127.0.0.1',
        dbPath: join(dir, 'node.db'),
        nodeKeyPath: keyPath,
        genesisConfigPath: specPath,
        bftLocalAccountId: ks.accountId,
        seedNodes: seedPort ? [{ host: '127.0.0.1', port: seedPort }] : [],
        maxPeers: 5,
        blockIntervalMs: 1_000,
        logLevel: 'warn',
      };
    };

    const a = new AENodeRunner(config(0));
    runners.push(a);
    a.start();
    await a.waitForReady();
    const b = new AENodeRunner(config(1, a.getP2PPort()));
    runners.push(b);
    b.start();
    await b.waitForReady();
    await waitFor('peers to connect', () => a.getP2PNode().peerManager.getPeerCount() >= 1, 10_000);
    return { set, a, b };
  }

  it('an approved parameter change posted to one node applies on both at commit', async () => {
    const { set, a, b } = await startPair();
    const proposalId = newProposalId();
    // What every approval signs: this network and genesis, the change, the
    // value it replaces, and the last block it may apply in.
    const what = {
      proposalId,
      key: 'mining.panel_size',
      value: 5,
      previousValue: 3,
      expiresAtHeight: (getLatestBlock(a.getDb())?.number ?? 0) + 1000,
    };
    const change: ParamChange = {
      ...what,
      approvals: set.keystores.map((ks) => ({
        validatorAccountId: ks.accountId,
        signature: signParamApproval(
          { networkId: NETWORK, genesisHash: genesisBlockHash(set.spec), ...what },
          ks.account.privateKey,
        ),
      })),
    };
    const res = await postJson(a.getApiPort(), '/api/v1/governance/param-changes', { change });
    assert.equal(res.status, 200, JSON.stringify(res.data));

    await waitFor(
      'the change to apply on both nodes',
      () => getParam(a.getDb(), 'mining.panel_size') === 5 && getParam(b.getDb(), 'mining.panel_size') === 5,
    );
    const [ra] = listParamChanges(a.getDb(), { key: 'mining.panel_size' });
    const [rb] = listParamChanges(b.getDb(), { key: 'mining.panel_size' });
    assert.equal(ra.proposalId, proposalId);
    assert.equal(ra.blockNumber, rb.blockNumber);
    assert.equal(ra.updatedAt, rb.updatedAt);
    const hashAt = (r: AENodeRunner, n: number) =>
      (r.getDb().prepare('SELECT hash FROM blocks WHERE number = ?').get(n) as { hash: string }).hash;
    assert.equal(hashAt(a, ra.blockNumber!), hashAt(b, ra.blockNumber!));
    await waitFor('both queues to drain', () =>
      [a, b].every((r) => (r.getDb().prepare('SELECT COUNT(*) AS n FROM pending_param_changes').get() as { n: number }).n === 0),
    );
  });

  it('double-sign evidence recorded on one node takes the offender off duty on both', async () => {
    const { set, a, b } = await startPair();
    await waitFor('block 1 on both nodes', () =>
      [a, b].every((r) => (getLatestBlock(r.getDb())?.number ?? 0) >= 1),
    );
    const offender = set.keystores[1];
    const vote = (blockHash: string) =>
      signVote({
        kind: 'prevote',
        height: 1,
        round: 0,
        blockHash,
        validatorAccountId: offender.accountId,
        validatorPublicKey: offender.publicKey,
        validatorSecretKey: offender.secretKey,
        chainDomain: chainDomainFor(a.getDb()),
      });
    const ev: EquivocationEvidence = { first: vote('aa'.repeat(32)), second: vote('bb'.repeat(32)) };

    // What the runner does when its consensus reports conflicting votes:
    // check, queue, gossip.
    (a as unknown as { recordEquivocation(e: EquivocationEvidence): void }).recordEquivocation(ev);

    // Not voting is no proof of it: of two computers on duty, one only stands by.
    await waitFor('the evidence to be in a block on both nodes', () =>
      [a, b].every((r) => r.getDb().prepare('SELECT 1 FROM applied_evidence').get() !== undefined),
    );
    const evidenceBlock = (db: ReturnType<AENodeRunner['getDb']>) =>
      (db.prepare('SELECT block_number FROM applied_evidence').get() as { block_number: number }).block_number;
    assert.equal(evidenceBlock(a.getDb()), evidenceBlock(b.getDb()));
    for (const r of [a, b]) {
      const seat = getSeat(r.getDb(), offender.accountId)!;
      assert.ok(!seat.voting && seat.readyHeight === null, 'neither voting nor standing by');
      assert.equal(getJail(r.getDb(), offender.accountId)?.reason, 'double_sign');
      assert.equal(new SqliteValidatorSet(r.getDb()).activeCount(), 1);
    }

    // The honest validator carries on alone, and the other node follows.
    const after = evidenceBlock(a.getDb()) + 2;
    await waitFor('the chain to keep going', () =>
      [a, b].every((r) => (getLatestBlock(r.getDb())?.number ?? 0) >= after),
    );
    const hashAt = (r: AENodeRunner, n: number) =>
      (r.getDb().prepare('SELECT hash FROM blocks WHERE number = ?').get(n) as { hash: string }).hash;
    assert.equal(hashAt(a, after), hashAt(b, after));
  });
});
