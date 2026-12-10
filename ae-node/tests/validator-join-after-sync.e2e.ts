// A validator that joins a running network after catching up by sync must
// vote once it is in the set (December 2026 consensus review, bugs 2 and 3).
//
// Before the fix, two things stopped this:
//   - The BFT driver's height was fixed at boot and only moved on its own
//     commits. The joining node caught up by sync, but its consensus loop kept
//     running rounds for height 1, so it never voted. On a two-validator
//     network, registering a third (quorum 3 of 3) stalled the chain until a
//     restart.
//   - The live gossip path checked who RELAYED a block against the validator
//     set, so the joining node (an observer until registered) was banned by
//     the validators for relaying their own blocks back.
//
// The scenario: validator-1 and validator-2 run a chain; a candidate boots
// late with an empty database, configured with its (not yet registered)
// validator account, and syncs. It then registers through validator-1's API.
// The chain must keep committing blocks after the registration, which at
// quorum 3 of 3 is only possible if the candidate votes, and those blocks'
// certificates must carry the candidate's precommit.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'http';

import { AENodeRunner } from '../src/node/runner.js';
import { buildGenesisSet, writeGenesisSet } from '../src/node/genesis-init.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { signValidatorChangeRegister } from '../src/core/consensus/validator-change.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { blockStore, getLatestBlock } from '../src/core/block.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
import type { GenesisAccountSpec } from '../src/node/genesis-config.js';
import type { AENodeConfig } from '../src/node/config.js';
import { waitForCondition, wait } from './helpers/wait.js';
import { chainDomain } from '../src/core/chain-domain.js';

const pts = (n: number): bigint => BigInt(n) * PRECISION;
const BLOCK_INTERVAL_MS = 2_000;

function postJson(port: number, path: string, body: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const req = http.request(
      `http://127.0.0.1:${port}${path}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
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

function config(dir: string, accountId: string, specPath: string, seeds: AENodeRunner[]): AENodeConfig {
  return {
    nodeId: accountId,
    apiPort: 0,
    p2pPort: 0,
    apiHost: '127.0.0.1',
    p2pHost: '127.0.0.1',
    dbPath: join(dir, 'node.db'),
    nodeKeyPath: join(dir, 'node-key.json'),
    genesisConfigPath: specPath,
    bftLocalAccountId: accountId,
    seedNodes: seeds.map((r) => ({ host: '127.0.0.1', port: r.getP2PPort() })),
    maxPeers: 5,
    blockIntervalMs: BLOCK_INTERVAL_MS,
    logLevel: 'error',
  };
}

const head = (r: AENodeRunner) => getLatestBlock(r.getDb())?.number ?? 0;

describe('A validator that joins after syncing votes once registered', () => {
  const tempDirs: string[] = [];
  let runners: AENodeRunner[] = [];

  afterEach(async () => {
    for (const r of runners) {
      try { r.stop(); } catch {}
    }
    runners = [];
    await wait(100);
    for (const d of tempDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch {}
    }
    tempDirs.length = 0;
  });

  it('syncs, follows live rounds, registers, and its votes keep the chain moving', async () => {
    resetRateLimits();
    const set = buildGenesisSet({
      networkId: 'ae-test',
      validatorCount: 2,
      names: ['validator-1', 'validator-2'],
      initialEarnedDisplay: 5000,
      stakeDisplay: 200,
    });
    const candidateKp = generateKeyPair();
    const candidateAccountId = deriveAccountId(candidateKp.publicKey);
    const candidateSpec: GenesisAccountSpec = {
      publicKey: candidateKp.publicKey,
      type: 'individual',
      percentHuman: 100,
      earnedBalance: pts(5000).toString(),
    };
    set.spec.accounts.push(candidateSpec);
    const genesisDir = mkdtempSync(join(tmpdir(), 'join-genesis-'));
    tempDirs.push(genesisDir);
    const { specPath } = writeGenesisSet(genesisDir, set);

    const dirFor = (label: string, key: object) => {
      const dir = mkdtempSync(join(tmpdir(), `join-${label}-`));
      tempDirs.push(dir);
      writeFileSync(join(dir, 'node-key.json'), JSON.stringify(key), { mode: 0o600 });
      return dir;
    };

    // ── The running network ─────────────────────────────────────────────
    const [ks1, ks2] = set.keystores;
    const v1 = new AENodeRunner(config(dirFor('v1', ks1), ks1.accountId, specPath, []));
    runners.push(v1);
    v1.start();
    await v1.waitForReady();
    const v2 = new AENodeRunner(config(dirFor('v2', ks2), ks2.accountId, specPath, [v1]));
    runners.push(v2);
    v2.start();
    await v2.waitForReady();

    const bans: string[] = [];
    for (const r of [v1, v2]) {
      r.getP2PNode().peerManager.on('peer:banned', (e: { reason?: string }) => bans.push(e.reason ?? '?'));
    }

    assert.ok(
      await waitForCondition(() => head(v1) >= 3 && head(v2) >= 3, 120_000, 200),
      `the two-validator chain must reach block 3 (v1=${head(v1)} v2=${head(v2)})`,
    );

    // ── The candidate boots late, empty, and catches up ─────────────────
    const candidateNode = generateNodeIdentity();
    const c = new AENodeRunner(config(dirFor('candidate', candidateNode), candidateAccountId, specPath, [v1, v2]));
    runners.push(c);
    c.start();
    await c.waitForReady();

    const producerOf = (r: AENodeRunner) => r.getBftBlockProducer()!;
    assert.ok(
      await waitForCondition(() => head(c) >= 3, 60_000, 200),
      `the candidate must catch up by sync (head ${head(c)})`,
    );
    // Its consensus loop follows the head instead of sitting at height 1.
    assert.ok(
      await waitForCondition(() => producerOf(c).getConsensusHeight() === head(c) + 1, 30_000, 100),
      `consensus height ${producerOf(c).getConsensusHeight()} must track head ${head(c)} + 1`,
    );

    // ── It registers through validator-1's API ──────────────────────────
    const vrf = Ed25519VrfProvider.generateKeyPair();
    const change = signValidatorChangeRegister({
      accountId: candidateAccountId,
      nodePublicKey: candidateNode.publicKey,
      vrfPublicKey: vrf.publicKey,
      stake: pts(200).toString(),
      timestamp: Math.floor(Date.now() / 1000),
      accountPrivateKey: candidateKp.privateKey,
      domain: chainDomain(v1.getDb()),
    });
    const resp = await postJson(v1.getApiPort(), '/api/v1/validators/propose-register', { change });
    assert.equal(resp.status, 200, JSON.stringify(resp.data));

    const inSet = (r: AENodeRunner) => !!new SqliteValidatorSet(r.getDb()).findByAccountId(candidateAccountId)?.isActive;
    assert.ok(
      await waitForCondition(() => inSet(v1) && inSet(v2), 120_000, 100),
      `the registration must commit (v1=${head(v1)} v2=${head(v2)} c=${head(c)}, bans=${JSON.stringify(bans)})`,
    );
    const registeredBy = head(v1);

    // ── Quorum is now 3 of 3: the chain only moves if the candidate votes ─
    const target = registeredBy + 2;
    assert.ok(
      await waitForCondition(() => head(v1) >= target && head(v2) >= target && head(c) >= target, 120_000, 200),
      `the chain must keep committing past the registration at ${registeredBy} ` +
        `(v1=${head(v1)} v2=${head(v2)} c=${head(c)}, c consensus h=${producerOf(c).getConsensusHeight()}, ` +
        `bans=${JSON.stringify(bans)})`,
    );

    const cert = blockStore(v1.getDb()).findCommitCertificate(target)!;
    assert.ok(
      cert.precommits.some((p) => p.validatorAccountId === candidateAccountId),
      `the certificate for block ${target} must carry the new validator's precommit`,
    );
    assert.deepEqual(bans, [], 'nobody is banned for relaying blocks');
    for (let h = 1; h <= target; h++) {
      const ref = blockStore(v1.getDb()).findByNumber(h)?.hash;
      assert.equal(blockStore(c.getDb()).findByNumber(h)?.hash, ref, `block ${h} agrees on the candidate`);
      assert.equal(blockStore(v2.getDb()).findByNumber(h)?.hash, ref, `block ${h} agrees on validator-2`);
    }
  });
});
