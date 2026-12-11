// The single-authority mode is gone (December 2026). These tests pin what
// replaced it for a node started with no network settings, and that the old
// settings are refused rather than silently ignored.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSoloNetwork, applySoloNetworkDefaults } from '../src/node/solo-network.js';
import { loadConfig, type AENodeConfig } from '../src/node/config.js';
import { loadGenesisSpec } from '../src/node/genesis-config.js';
import { deriveAccountId } from '../src/core/crypto.js';
import { AENodeRunner } from '../src/node/runner.js';
import { getLatestBlock } from '../src/core/block.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { eventBus } from '../src/api/websocket.js';
import { nextBlockOn } from './helpers/consensus-harness.js';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-solo-test-'));
  dirs.push(d);
  return d;
}

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const CLEAN_ENV = {
  AE_CONSENSUS_MODE: undefined,
  AE_EXECUTION_MODE: undefined,
  AE_GENESIS_CONFIG_PATH: undefined,
  AE_DB_PATH: undefined,
  AE_CONFIG_FILE: undefined,
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('solo network: a node started with no network settings', () => {
  it('creates a one-validator network once and reuses it after', () => {
    const dir = join(tempDir(), 'solo-network');
    const first = ensureSoloNetwork(dir);
    assert.equal(first.created, true);
    assert.match(first.networkId, /^ae-solo-[0-9a-f]{8}$/);

    const spec = loadGenesisSpec(first.genesisPath);
    const validators = spec.accounts.filter((a) => a.validator);
    assert.equal(validators.length, 1);
    assert.equal(deriveAccountId(validators[0].publicKey), first.accountId);

    const second = ensureSoloNetwork(dir);
    assert.equal(second.created, false);
    assert.equal(second.accountId, first.accountId);
    assert.equal(second.networkId, first.networkId);
    // No staging folders left behind.
    assert.deepEqual(readdirSync(join(dir, '..')).filter((n) => n.includes('.tmp-')), []);
  });

  it('two separate solo networks get different network ids', () => {
    const a = ensureSoloNetwork(join(tempDir(), 'n'));
    const b = ensureSoloNetwork(join(tempDir(), 'n'));
    assert.notEqual(a.networkId, b.networkId);
    assert.notEqual(a.accountId, b.accountId);
  });

  it('refuses a folder that has files but no genesis.json', () => {
    const dir = join(tempDir(), 'solo-network');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'stray.txt'), 'x');
    assert.throws(() => ensureSoloNetwork(dir), /has no genesis\.json/);
  });

  it('refuses a network folder whose keystore was removed', () => {
    const dir = join(tempDir(), 'solo-network');
    const net = ensureSoloNetwork(dir);
    rmSync(net.keystorePath);
    assert.throws(() => ensureSoloNetwork(dir), /exactly one validator keystore/);
  });

  it('fills in a config that names no network, and leaves a configured one alone', () => {
    const dir = tempDir();
    const config = withEnv(CLEAN_ENV, () => loadConfig(join(dir, 'missing.json')));
    config.dbPath = join(dir, 'solo', 'ae-node.db');
    const solo = applySoloNetworkDefaults(config);
    assert.ok(solo);
    assert.equal(config.genesisConfigPath, solo.genesisPath);
    assert.equal(config.bftLocalAccountId, solo.accountId);
    assert.equal(config.nodeId, solo.accountId);
    assert.equal(config.nodeKeyPath, solo.keystorePath);
    assert.ok(existsSync(join(dir, 'solo', 'solo-network', 'genesis.json')));

    const configured = { ...config, genesisConfigPath: '/some/real/genesis.json' } as AENodeConfig;
    assert.equal(applySoloNetworkDefaults(configured), null);
    assert.equal(configured.genesisConfigPath, '/some/real/genesis.json');
  });

  it('an in-memory database keeps its network files out of the working directory', () => {
    const config = withEnv(CLEAN_ENV, () => loadConfig('/nonexistent.json'));
    config.dbPath = ':memory:';
    const solo = applySoloNetworkDefaults(config)!;
    dirs.push(solo.dir);
    assert.ok(solo.dir.startsWith(tmpdir()));
  });

  it('the solo node boots, is the only validator, and commits blocks on its own', async () => {
    const dir = tempDir();
    const config = withEnv(CLEAN_ENV, () => loadConfig('/nonexistent.json'));
    Object.assign(config, {
      dbPath: join(dir, 'solo', 'ae-node.db'),
      apiPort: 0,
      p2pPort: 0,
      logLevel: 'error',
      blockIntervalMs: 50,
      bftStartupDelayMs: 0,
    });
    const solo = applySoloNetworkDefaults(config)!;
    const runner = new AENodeRunner(config);
    try {
      runner.start();
      const db = runner.getDb();
      const active = new SqliteValidatorSet(db).listActive();
      assert.deepEqual(active.map((v) => v.accountId), [solo.accountId]);
      assert.equal(runner.getP2PNode().consensus.isLocalValidator(), true);
      const deadline = Date.now() + 20_000;
      while ((getLatestBlock(db)?.number ?? 0) < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok((getLatestBlock(db)?.number ?? 0) >= 2, 'a quorum of one commits blocks');
    } finally {
      runner.stop();
    }
  });

  it('API clients hear block:new for committed blocks only, never for a gossiped candidate', async () => {
    const dir = tempDir();
    const config = withEnv(CLEAN_ENV, () => loadConfig('/nonexistent.json'));
    Object.assign(config, {
      dbPath: join(dir, 'solo', 'ae-node.db'),
      apiPort: 0,
      p2pPort: 0,
      logLevel: 'error',
      blockIntervalMs: 50,
      bftStartupDelayMs: 0,
    });
    applySoloNetworkDefaults(config);
    const runner = new AENodeRunner(config);
    const heard: Array<{ number: number; hash: string }> = [];
    const listener = (b: { number: number; hash: string }) => heard.push({ number: b.number, hash: b.hash });
    eventBus.on('block:new', listener);
    try {
      runner.start();
      const db = runner.getDb();
      const deadline = Date.now() + 20_000;
      while ((getLatestBlock(db)?.number ?? 0) < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      // A candidate for the next height from a peer: never certified here
      // (the only validator is this node, which builds its own).
      // (No VRF proof: this node's keys are its own, and the candidate never gets a vote anyway.)
      const candidate = nextBlockOn(db, 99, null);
      runner.getP2PNode().peerManager.emit('block:received', candidate, 'peer-1', 'ab'.repeat(32), () => {});
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(heard.some((b) => b.hash === candidate.hash), false, 'a candidate is not a new block');
      assert.ok(heard.length >= 1);
      for (const b of heard) {
        const row = db.prepare('SELECT hash FROM blocks WHERE number = ?').get(b.number) as { hash: string } | undefined;
        assert.equal(row?.hash, b.hash, 'every one was committed');
      }
    } finally {
      eventBus.off('block:new', listener);
      runner.stop();
    }
  });
});

describe('legacy settings are refused, not ignored', () => {
  it('consensusMode "authority" in the environment', () => {
    assert.throws(
      () => withEnv({ ...CLEAN_ENV, AE_CONSENSUS_MODE: 'authority' }, () => loadConfig('/nonexistent.json')),
      /no longer supported.*every node runs BFT/s,
    );
  });

  it('consensusMode "authority" in a config file', () => {
    const dir = tempDir();
    const file = join(dir, 'cfg.json');
    writeFileSync(file, JSON.stringify({ consensusMode: 'authority' }));
    assert.throws(() => withEnv(CLEAN_ENV, () => loadConfig(file)), /no longer supported/);
  });

  it('executionMode "receipt"', () => {
    assert.throws(
      () => withEnv({ ...CLEAN_ENV, AE_EXECUTION_MODE: 'receipt' }, () => loadConfig('/nonexistent.json')),
      /executionMode "receipt" is no longer supported/,
    );
  });

  it('consensusMode "bft" is still accepted (it is the only mode)', () => {
    const dir = tempDir();
    const file = join(dir, 'cfg.json');
    writeFileSync(file, JSON.stringify({ consensusMode: 'bft', genesisConfigPath: './g.json' }));
    const config = withEnv(CLEAN_ENV, () => loadConfig(file));
    assert.equal(config.genesisConfigPath, './g.json');
    assert.equal(config.dbPath, './data/ae-node.db');
    assert.equal((config as unknown as Record<string, unknown>).consensusMode, undefined);
  });
});

describe('a solo chain started over from block 0', () => {
  // The validator's signing record lives next to its key, not in the
  // database, so deleting the database to start over leaves a record that says
  // the key already signed up to the old height. On a one-validator chain
  // nobody else can make those blocks, and the guard will not sign below
  // them: the chain stood still with no message. Now a solo chain whose
  // database is gone forgets the record with it, and a node pointed at the
  // same key and genesis by hand refuses to start with what to do.
  async function soloRunToHeight(config: AENodeConfig, height: number): Promise<void> {
    const runner = new AENodeRunner(config);
    try {
      runner.start();
      const db = runner.getDb();
      const deadline = Date.now() + 20_000;
      while ((getLatestBlock(db)?.number ?? 0) < height && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok((getLatestBlock(db)?.number ?? 0) >= height, `the solo chain reached block ${height}`);
    } finally {
      runner.stop();
    }
  }
  function soloConfig(dbPath: string): AENodeConfig {
    const config = withEnv(CLEAN_ENV, () => loadConfig('/nonexistent.json'));
    Object.assign(config, { dbPath, apiPort: 0, p2pPort: 0, logLevel: 'error', blockIntervalMs: 50, bftStartupDelayMs: 0 });
    return config;
  }
  function deleteDatabase(dbPath: string): void {
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
  }

  it('the same key and genesis on an empty database: refused with what to do, not a silent stall', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'solo', 'ae-node.db');
    const first = soloConfig(dbPath);
    const solo = applySoloNetworkDefaults(first)!;
    await soloRunToHeight(first, 3);
    deleteDatabase(dbPath);

    // Pointed at the network by hand (as an operator's config file would),
    // so nothing cleans the record up. The config says the chain is private
    // (signer-record-advice.test.ts covers one that does not).
    const byHand = soloConfig(dbPath);
    Object.assign(byHand, {
      genesisConfigPath: solo.genesisPath,
      nodeKeyPath: solo.keystorePath,
      bftLocalAccountId: solo.accountId,
      nodeId: solo.accountId,
      seedNodes: [],
      soloNetwork: true,
    });
    const runner = new AENodeRunner(byHand);
    try {
      assert.throws(() => runner.start(), /only validator.*delete .*last-signed/s);
    } finally {
      try {
        runner.stop();
      } catch {
        /* never fully started */
      }
    }
  });

  it('a solo chain whose database was deleted forgets the old signing record and makes blocks again', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'solo', 'ae-node.db');
    const first = soloConfig(dbPath);
    const solo = applySoloNetworkDefaults(first)!;
    await soloRunToHeight(first, 3);
    const recordFiles = [`${solo.keystorePath}.last-signed`, `${solo.keystorePath}.last-signed.b`];
    assert.ok(recordFiles.some((f) => existsSync(f)), 'the validator kept a signing record');
    deleteDatabase(dbPath);

    const again = soloConfig(dbPath);
    applySoloNetworkDefaults(again);
    for (const f of recordFiles) assert.equal(existsSync(f), false, `${f} was forgotten with the database`);
    await soloRunToHeight(again, 2);

    // With the database still there, the record is kept.
    applySoloNetworkDefaults(soloConfig(dbPath));
    assert.ok(recordFiles.some((f) => existsSync(f)), 'a record for a database that still exists is kept');
  });
});
