// A blank setting reads as not set (wave 5 leftovers, item 13).
//
// The config loader used `??`, which only skips a missing value, so a blank
// one counted as set: AE_EVIDENCE_DB_PATH="" (or "evidenceDbPath": "" in the
// config file) opened SQLite's nameless temporary database and evidence
// files vanished at every restart; AE_DB_PATH="" did the same to the chain;
// AE_API_HOST="" made the API listen on every network interface instead of
// 127.0.0.1. Now blank paths, ids, hosts and the log level take the default,
// from the environment and the config file alike, and the runner treats a
// blank evidence or node key path in a config built by hand the same way.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig } from '../src/node/config.js';
import { applySoloNetworkDefaults } from '../src/node/solo-network.js';
import { AENodeRunner } from '../src/node/runner.js';
import { evidenceDbPathFor } from '../src/verification/evidence-files.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-blank-settings-'));
  dirs.push(d);
  return d;
}

const KEYS = [
  'AE_CONFIG_FILE',
  'AE_NODE_ID',
  'AE_API_HOST',
  'AE_P2P_HOST',
  'AE_DB_PATH',
  'AE_NODE_KEY_PATH',
  'AE_EVIDENCE_DB_PATH',
  'AE_GENESIS_CONFIG_PATH',
  'AE_PREVIOUS_CHAIN_DB_PATH',
  'AE_BFT_LOCAL_ACCOUNT_ID',
  'AE_LOG_LEVEL',
  'AE_CONSENSUS_MODE',
  'AE_EXECUTION_MODE',
];

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of KEYS) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

describe('a blank setting reads as not set', () => {
  it('in the environment', () => {
    const defaults = withEnv({}, () => loadConfig('/nonexistent.json'));
    const blank = Object.fromEntries(KEYS.filter((k) => !k.endsWith('_MODE')).map((k) => [k, '']));
    const cfg = withEnv(blank, () => loadConfig('/nonexistent.json'));
    assert.equal(cfg.evidenceDbPath, undefined);
    assert.equal(cfg.dbPath, defaults.dbPath);
    assert.equal(cfg.apiHost, '127.0.0.1', 'the API stays on this computer');
    assert.equal(cfg.p2pHost, defaults.p2pHost);
    assert.equal(cfg.nodeId, defaults.nodeId);
    assert.equal(cfg.nodeKeyPath, undefined);
    assert.equal(cfg.genesisConfigPath, undefined);
    assert.equal(cfg.previousChainDbPath, undefined);
    assert.equal(cfg.bftLocalAccountId, undefined);
    assert.equal(cfg.logLevel, 'info');
  });

  it('in the config file', () => {
    const dir = tempDir();
    const file = join(dir, 'node-config.json');
    writeFileSync(
      file,
      JSON.stringify({
        evidenceDbPath: '',
        dbPath: '  ',
        apiHost: '',
        nodeKeyPath: '',
        genesisConfigPath: '',
        bftLocalAccountId: '',
        logLevel: '',
      }),
    );
    const cfg = withEnv({}, () => loadConfig(file));
    assert.equal(cfg.evidenceDbPath, undefined);
    assert.equal(cfg.dbPath, './data/solo/ae-node.db');
    assert.equal(cfg.apiHost, '127.0.0.1');
    assert.equal(cfg.nodeKeyPath, undefined);
    assert.equal(cfg.genesisConfigPath, undefined);
    assert.equal(cfg.bftLocalAccountId, undefined);
    assert.equal(cfg.logLevel, 'info');
  });

  it('set values still win', () => {
    const cfg = withEnv({ AE_EVIDENCE_DB_PATH: '/srv/evidence.db', AE_API_HOST: '0.0.0.0' }, () => loadConfig('/nonexistent.json'));
    assert.equal(cfg.evidenceDbPath, '/srv/evidence.db');
    assert.equal(cfg.apiHost, '0.0.0.0');
  });

  it('a runner given blank evidence and node key paths keeps both files next to its database', () => {
    const dir = tempDir();
    const config = withEnv({}, () => loadConfig('/nonexistent.json'));
    Object.assign(config, {
      dbPath: join(dir, 'solo', 'ae-node.db'),
      apiPort: 0,
      p2pPort: 0,
      logLevel: 'error',
      bftStartupDelayMs: 60_000,
    });
    applySoloNetworkDefaults(config);
    // A blank node key path means a fresh key file next to the database, which
    // does not hold the solo validator's keys: run as an observer (a seated
    // validator without its VRF key refuses to start, core/consensus/block-vrf.ts).
    Object.assign(config, { evidenceDbPath: '', nodeKeyPath: '', bftLocalAccountId: undefined });
    const runner = new AENodeRunner(config);
    try {
      runner.start();
      assert.ok(existsSync(evidenceDbPathFor(config.dbPath)), 'the evidence file sits next to the database');
      assert.ok(existsSync(join(dir, 'solo', 'node-key.json')), 'the node key sits next to the database');
    } finally {
      runner.stop();
    }
  });
});
