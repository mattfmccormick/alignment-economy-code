// End to end, over real P2P: recovering a chain that stopped for good.
//
//   1. Four validators run real nodes. A payment, a vouch, a miner
//      registration and a parameter change go through the API and commit.
//   2. Two of them vanish for good in the same moment. A block takes three of
//      four, so the chain stops: neither survivor can commit.
//   3. `npm run chain:export` (the real script, run as a separate process) on
//      a survivor's database writes a continuation genesis, dropping the
//      validators that left. `--check` verifies the file.
//   4. The two survivors start fresh databases from that file. The new chain
//      advances, and balances, the vouch, the miner, the parameter and the
//      validators carry over.
//
// Same multi-runner timing caveats as governance: usually 20-60s.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import http from 'node:http';

import { AENodeRunner } from '../src/node/runner.js';
import { buildGenesisSet, type ValidatorKeystore } from '../src/node/genesis-init.js';
import { genesisBlockHash, validateGenesisSpec } from '../src/node/genesis-config.js';
import { SMALL_NETWORK_PARAMS } from '../src/node/solo-network.js';
import { getParam } from '../src/config/params.js';
import { getAccount } from '../src/core/account.js';
import { getLatestBlock } from '../src/core/block.js';
import { readStoredNetworkId } from '../src/core/network-id.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { generateKeyPair, deriveAccountId, signTransactionPayload } from '../src/core/crypto.js';
import { PRECISION } from '../src/core/constants.js';
import { signVouchCreate } from '../src/verification/vouch-operation.js';
import { signMinerRegister } from '../src/mining/miner-operation.js';
import { newProposalId, signParamApproval, type ParamChange } from '../src/core/consensus/param-change.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import type { AENodeConfig } from '../src/node/config.js';
import { signedBody } from './helpers/auth.js';

const NETWORK = 'ae-test-recover';
const AE_NODE_DIR = resolve(import.meta.dirname, '..');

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
  return new Promise((resolvePost, reject) => {
    const req = http.request(
      `http://127.0.0.1:${port}${path}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolvePost({ status: res.statusCode!, data: JSON.parse(data) }));
      },
    );
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

/** Run `npm run chain:export -- <args>` the way an operator would (as its own process). */
function chainExport(args: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/chain-export.ts', ...args], {
    cwd: AE_NODE_DIR,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const head = (r: AENodeRunner) => getLatestBlock(r.getDb())?.number ?? 0;
const count = (r: AENodeRunner, table: string) =>
  (r.getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('recovering a stopped chain from a continuation genesis', () => {
  const tempDirs: string[] = [];
  let runners: AENodeRunner[] = [];
  const dbPaths = new Map<AENodeRunner, string>();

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

  function tempDir(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  async function startRunner(
    ks: ValidatorKeystore,
    genesisConfigPath: string,
    seedPort?: number,
    extra: Partial<AENodeConfig> = {},
  ): Promise<AENodeRunner> {
    const dir = tempDir('recover-e2e-node-');
    const keyPath = join(dir, 'node-key.json');
    writeFileSync(keyPath, JSON.stringify(ks), { mode: 0o600 });
    const config: AENodeConfig = {
      nodeId: ks.accountId,
      apiPort: 0,
      p2pPort: 0,
      apiHost: '127.0.0.1',
      p2pHost: '127.0.0.1',
      dbPath: join(dir, 'node.db'),
      nodeKeyPath: keyPath,
      genesisConfigPath,
      bftLocalAccountId: ks.accountId,
      seedNodes: seedPort ? [{ host: '127.0.0.1', port: seedPort }] : [],
      maxPeers: 5,
      blockIntervalMs: 1_000,
      logLevel: 'warn',
      corsOrigins: [],
      ...extra,
    };
    const r = new AENodeRunner(config);
    runners.push(r);
    dbPaths.set(r, config.dbPath);
    r.start();
    await r.waitForReady();
    return r;
  }

  it('four validators, two gone for good: export from a survivor, restart with two, state carried', async () => {
    resetRateLimits();

    // ── 1. The original chain: four validators and alice. ──────────────
    const set = buildGenesisSet({
      networkId: NETWORK,
      validatorCount: 4,
      names: ['validator-1', 'validator-2', 'validator-3', 'validator-4'],
      initialEarnedDisplay: 5000,
      protocolParams: { ...SMALL_NETWORK_PARAMS },
    });
    const kp = generateKeyPair();
    const alice = { id: deriveAccountId(kp.publicKey), priv: kp.privateKey };
    const rawSpec = JSON.parse(JSON.stringify(set.spec)) as { accounts: unknown[] };
    rawSpec.accounts.push({ publicKey: kp.publicKey, type: 'individual', percentHuman: 100, earnedBalance: (1000n * PRECISION).toString() });
    const spec = validateGenesisSpec(rawSpec);
    const genesisDir = tempDir('recover-e2e-genesis-');
    const specPath = join(genesisDir, 'genesis.json');
    writeFileSync(specPath, JSON.stringify(spec, null, 2));

    const [v1, v2, v3, v4] = set.keystores;
    const r1 = await startRunner(v1, specPath);
    const r2 = await startRunner(v2, specPath, r1.getP2PPort());
    const r3 = await startRunner(v3, specPath, r1.getP2PPort());
    const r4 = await startRunner(v4, specPath, r1.getP2PPort());
    const all = [r1, r2, r3, r4];
    await waitFor('peers to connect', () => r1.getP2PNode().peerManager.getPeerCount() >= 3, 15_000);
    await waitFor('block 1 everywhere', () => all.every((r) => head(r) >= 1));

    // A payment, a vouch, a miner registration and a parameter change.
    const now = () => Math.floor(Date.now() / 1000);
    const ts = now();
    const payload = {
      to: alice.id,
      amount: (50n * PRECISION).toString(),
      pointType: 'earned' as const,
      isInPerson: false,
      recipientIsHuman: false,
      memo: 'before the stop',
    };
    // Payments, requests and ops are signed for one chain: its network id and genesis hash.
    const domain = { networkId: NETWORK, genesisHash: genesisBlockHash(spec) };
    const txSig = signTransactionPayload({ from: v1.accountId, ...payload }, ts, v1.account.privateKey, domain);
    const tx = await postJson(r1.getApiPort(), '/api/v1/transactions', { accountId: v1.accountId, timestamp: ts, signature: txSig, payload });
    assert.equal(tx.status, 200, JSON.stringify(tx.data));

    const vouch = signVouchCreate({ voucherId: v1.accountId, vouchedId: alice.id, stakePercent: 5, timestamp: now(), voucherPrivateKey: v1.account.privateKey, domain });
    const vouchRes = await postJson(
      r1.getApiPort(),
      '/api/v1/miners/vouches',
      signedBody('POST', '/api/v1/miners/vouches', v1.accountId, v1.account.privateKey, { op: vouch }, domain),
    );
    assert.equal(vouchRes.status, 200, JSON.stringify(vouchRes.data));

    const minerOp = signMinerRegister({ accountId: alice.id, timestamp: now(), accountPrivateKey: alice.priv, domain });
    const minerRes = await postJson(
      r2.getApiPort(),
      '/api/v1/miners/register',
      signedBody('POST', '/api/v1/miners/register', alice.id, alice.priv, { op: minerOp }, domain),
    );
    assert.equal(minerRes.status, 200, JSON.stringify(minerRes.data));

    // What every approval signs: this network and genesis, the change, the
    // value it replaces, and the last block it may apply in.
    const what = {
      proposalId: newProposalId(),
      key: 'mining.panel_size',
      value: 5,
      previousValue: getParam(r1.getDb(), 'mining.panel_size'),
      expiresAtHeight: head(r1) + 1000,
    };
    const change: ParamChange = {
      ...what,
      approvals: set.keystores.map((ks) => ({
        validatorAccountId: ks.accountId,
        signature: signParamApproval({ networkId: NETWORK, genesisHash: genesisBlockHash(spec), ...what }, ks.account.privateKey),
      })),
    };
    const paramRes = await postJson(r1.getApiPort(), '/api/v1/governance/param-changes', { change });
    assert.equal(paramRes.status, 200, JSON.stringify(paramRes.data));

    await waitFor('everything to commit on all four nodes', () =>
      all.every(
        (r) =>
          getAccount(r.getDb(), alice.id)!.earnedBalance > 1000n * PRECISION &&
          count(r, 'vouches') === 1 &&
          count(r, 'miners') === 5 && // the four founders are miners from the start
          getParam(r.getDb(), 'mining.panel_size') === 5,
      ),
    );

    // ── 2. Two go away for good at once: the chain stops. ───────────────
    r3.stop();
    r4.stop();
    runners = runners.filter((r) => r !== r3 && r !== r4);
    // Wait until neither survivor has committed anything for 8 seconds
    // (blocks come every second while all four are up).
    let last = [head(r1), head(r2)].join('/');
    let quietSince = Date.now();
    await waitFor(
      'the chain to stop',
      () => {
        const now2 = [head(r1), head(r2)].join('/');
        if (now2 !== last) {
          last = now2;
          quietSince = Date.now();
        }
        return Date.now() - quietSince >= 8_000;
      },
      60_000,
    );
    const stoppedAt = Math.max(head(r1), head(r2));
    await wait(4_000);
    assert.equal(Math.max(head(r1), head(r2)), stoppedAt, 'two of four cannot commit a block');

    // What must survive, read from the survivor that will export.
    const exporter = head(r1) >= head(r2) ? r1 : r2;
    const exporterDb = exporter.getDb();
    const dayOf = (db: ReturnType<AENodeRunner['getDb']>) =>
      (db.prepare('SELECT current_day FROM day_cycle_state WHERE id = 1').get() as { current_day: number }).current_day;
    const before = {
      day: dayOf(exporterDb),
      alice: getAccount(exporterDb, alice.id)!,
      v1: getAccount(exporterDb, v1.accountId)!,
      v3: getAccount(exporterDb, v3.accountId)!,
      vouches: exporterDb.prepare('SELECT id, voucher_id, vouched_id, stake_amount FROM vouches').all(),
      miners: exporterDb.prepare('SELECT id, account_id, tier FROM miners ORDER BY id').all(),
      panelSize: getParam(exporterDb, 'mining.panel_size'),
    };
    const exporterDbPath = dbPaths.get(exporter)!;

    // Operators stop the survivors before exporting (simplest; read-only open
    // works on a running node too).
    r1.stop();
    r2.stop();
    runners = [];

    // ── 3. Export a continuation genesis from the survivor. ────────────
    const outDir = tempDir('recover-e2e-out-');
    const continuationPath = join(outDir, 'genesis.json');
    const exported = chainExport([
      '--db', exporterDbPath,
      '--height', String(stoppedAt),
      '--drop', v3.accountId,
      '--drop', v4.accountId,
      '--out', continuationPath,
    ]);
    assert.equal(exported.status, 0, exported.out);
    assert.match(exported.out, /Continuation genesis written/);
    assert.match(exported.out, new RegExp(`${NETWORK}-r2`));
    // Each survivor checks the file against its own database of the stopped
    // chain. A brand-new node has none: it checks the file on its own and
    // compares the spec hash.
    const checked = chainExport(['--check', continuationPath, '--db', exporterDbPath]);
    assert.equal(checked.status, 0, checked.out);
    assert.match(checked.out, /Continuation file checks out/);
    assert.match(checked.out, /verified against/);
    const trusted = chainExport(['--check', continuationPath, '--trust-file']);
    assert.equal(trusted.status, 0, trusted.out);
    assert.match(trusted.out, /NOT checked against a database of the stopped chain/);
    const hashOf = (out: string) => /Spec hash:\s+([0-9a-f]{64})/.exec(out)?.[1];
    assert.ok(hashOf(exported.out));
    assert.equal(hashOf(checked.out), hashOf(exported.out), 'every operator sees the same spec hash');
    assert.equal(hashOf(trusted.out), hashOf(exported.out));

    // An edited file (one more point for alice) is refused against the old
    // database.
    const edited = JSON.parse(readFileSync(continuationPath, 'utf8'));
    const accounts = edited.continuation.state.accounts;
    const idCol = accounts.columns.indexOf('id');
    const earnedCol = accounts.columns.indexOf('earned_balance');
    const aliceRow = accounts.rows.find((row: unknown[]) => row[idCol] === alice.id);
    aliceRow[earnedCol] = (BigInt(aliceRow[earnedCol]) + PRECISION).toString();
    const editedPath = join(outDir, 'edited.json');
    writeFileSync(editedPath, JSON.stringify(edited, null, 2));
    const editedCheck = chainExport(['--check', editedPath, '--db', exporterDbPath]);
    assert.notEqual(editedCheck.status, 0, editedCheck.out);

    // A wrong height is refused with a plain message.
    const wrong = chainExport(['--db', exporterDbPath, '--height', String(stoppedAt - 1), '--out', join(outDir, 'x.json')]);
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.out, /newest block is/);

    // ── 4. The two survivors restart from the continuation. ────────────
    // The exporter checks the file against its old database on the way up.
    // The other survivor may have stopped a block behind, so it starts as a
    // node that trusts the file (after comparing the spec hash above). A node
    // that names neither is refused.
    const [exporterKs, otherKs] = exporter === r1 ? [v1, v2] : [v2, v1];
    const refused = new AENodeRunner({
      nodeId: exporterKs.accountId,
      apiPort: 0,
      p2pPort: 0,
      apiHost: '127.0.0.1',
      p2pHost: '127.0.0.1',
      dbPath: join(tempDir('recover-e2e-refused-'), 'node.db'),
      nodeKeyPath: join(outDir, 'unused-key.json'),
      genesisConfigPath: continuationPath,
      seedNodes: [],
      maxPeers: 5,
      blockIntervalMs: 1_000,
      logLevel: 'warn',
      corsOrigins: [],
    });
    assert.throws(() => refused.start(), /previousChainDbPath/);
    try {
      refused.stop();
    } catch {
      /* never started */
    }
    const n1 = await startRunner(exporterKs, continuationPath, undefined, { previousChainDbPath: exporterDbPath });
    const n2 = await startRunner(otherKs, continuationPath, n1.getP2PPort(), { trustContinuationFile: true });
    await waitFor('peers to connect on the new chain', () => n1.getP2PNode().peerManager.getPeerCount() >= 1, 15_000);
    await waitFor('the new chain to advance', () => [n1, n2].every((r) => head(r) >= 3));

    for (const r of [n1, n2]) {
      const db = r.getDb();
      assert.equal(readStoredNetworkId(db), `${NETWORK}-r2`);
      // Balances move only at a day boundary (rebase); unless the new chain
      // crossed one, they are exactly what the old chain left.
      const sameDay = dayOf(db) === before.day;
      if (sameDay) assert.equal(getAccount(db, alice.id)!.earnedBalance, before.alice.earnedBalance);
      assert.equal(getAccount(db, alice.id)!.lockedBalance, before.alice.lockedBalance);
      assert.equal(getAccount(db, alice.id)!.percentHuman, before.alice.percentHuman);
      assert.deepEqual(db.prepare('SELECT id, voucher_id, vouched_id, stake_amount FROM vouches').all(), before.vouches);
      assert.deepEqual(db.prepare('SELECT id, account_id, tier FROM miners ORDER BY id').all(), before.miners);
      assert.equal(getParam(db, 'mining.panel_size'), before.panelSize);
      assert.equal(getAccount(db, v1.accountId)!.lockedBalance, before.v1.lockedBalance, 'the vouch stake is still locked');
      const active = new SqliteValidatorSet(db).listActive().map((v) => v.accountId).sort();
      // Two on duty: one keeps the record, the other stands by (core/consensus/seats.ts).
      assert.equal(active.length, 1);
      assert.ok([v1.accountId, v2.accountId].includes(active[0]));
      if (sameDay) assert.equal(getAccount(db, v3.accountId)!.earnedBalance, before.v3.earnedBalance, 'who left keeps their points');
    }
    // The two new nodes agree block by block.
    const hashAt = (r: AENodeRunner, n: number) =>
      (r.getDb().prepare('SELECT hash FROM blocks WHERE number = ?').get(n) as { hash: string }).hash;
    for (let n = 0; n <= 3; n++) assert.equal(hashAt(n1, n), hashAt(n2, n));
  });
});
