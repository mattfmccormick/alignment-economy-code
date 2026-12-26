#!/usr/bin/env node
// One command for a local chain where everything works:
//
//   npm run dev:solo
//
// Why this exists. The single-authority mode is gone (December 2026); every
// node runs BFT consensus. Plain `npm run dev` with no config starts a private
// one-validator chain in ./data/solo/, but it reads --config= or
// AE_CONFIG_FILE when given, so on a machine that has a real network's config
// it opens that network and its database. This script always uses its own
// config, database and P2P port (below), so it never can.
//
// A one-validator BFT chain is the real thing at its smallest: same producer,
// same apply path, same day cycle as a 50-validator network, a quorum of one.
// This script creates that network the first time it runs and starts it.
//
// Created on first run, all git-ignored, all private to this machine:
//   testnet/solo-dev/genesis.json        the network spec (one validator)
//   testnet/solo-dev/keys/<id>.json      that validator's keystore
//   node-config.solo.json                points the node at the two files above
//   data/solo-dev.db                     the chain
//
// It uses P2P port 9100, not 9000, and its own database, so it can never peer
// with or write to a real network configured in node-config.json.
//
// To start over: stop the node and run `npm run dev:solo -- --reset`. That
// deletes the chain (data/solo-dev.db and its -wal/-shm files) AND the
// validator's signing record (testnet/solo-dev/keys/<id>.json.last-signed and
// .last-signed.b), then starts a fresh chain from the same genesis file.
// Deleting data/solo-dev.db* by hand works too: when the database is gone this
// script deletes the signing record before starting. The record must go with
// the database: it says the key already signed up to the old height, and the
// node refuses to sign anything below that, so a one-validator chain restarted
// from block 0 with the record still there would never make a block (the node
// refuses to start and says so).
// The genesis validator (which starts funded, 100% human and a miner) has its
// keystore file under testnet/solo-dev/keys/. The old miner app could sign in
// with that file; the wallet signs in with 12 words, and the file holds none.

import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const netDir = join(root, 'testnet', 'solo-dev');
const keysDir = join(netDir, 'keys');
const configPath = join(root, 'node-config.solo.json');
const tsx = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');

if (!existsSync(tsx)) {
  console.error('Dependencies are not installed. Run "npm install" in ae-node first.');
  process.exit(1);
}

if (!existsSync(join(netDir, 'genesis.json'))) {
  console.log('[dev:solo] No local network yet. Creating a one-validator genesis...');
  const made = spawnSync(
    process.execPath,
    [
      tsx, 'src/scripts/init-genesis.ts',
      '--output', './testnet/solo-dev',
      '--network-id', 'ae-devnet-solo',
      '--validators', '1',
      '--names', 'validator-1',
      '--initial-earned', '5000',
      // Panel of 1, jury of 1: a one-person chain can verify and hold trials.
      '--small-network',
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (made.status !== 0) process.exit(made.status ?? 1);
}

if (!existsSync(configPath)) {
  const keystores = existsSync(keysDir) ? readdirSync(keysDir).filter((f) => f.endsWith('.json')) : [];
  if (keystores.length !== 1) {
    console.error(
      `[dev:solo] Expected exactly one keystore in ${keysDir}, found ${keystores.length}. ` +
        'Delete testnet/solo-dev and run this again.',
    );
    process.exit(1);
  }
  const accountId = keystores[0].replace(/\.json$/, '');
  const config = {
    _comment:
      'LOCAL ONE-VALIDATOR DEVNET, written by scripts/dev-solo.mjs. Own database, own P2P port. Never peers with a real network.',
    genesisConfigPath: './testnet/solo-dev/genesis.json',
    nodeKeyPath: `./testnet/solo-dev/keys/${accountId}.json`,
    bftLocalAccountId: accountId,
    nodeId: accountId,
    apiPort: 3000,
    p2pPort: 9100,
    dbPath: './data/solo-dev.db',
    seedNodes: [],
    // No other computer runs this chain (config.ts soloNetwork).
    soloNetwork: true,
    blockIntervalMs: 10000,
    bftStartupDelayMs: 2000,
    logLevel: 'info',
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  console.log(`[dev:solo] Wrote ${configPath}`);
}

// The chain database and the validator's signing record live or die together
// (see "To start over" above).
const args = process.argv.slice(2);
const reset = args.includes('--reset');
{
  const solo = JSON.parse(readFileSync(configPath, 'utf8'));
  // A config written before soloNetwork existed: this chain is private, say so.
  if (solo.soloNetwork === undefined) {
    solo.soloNetwork = true;
    writeFileSync(configPath, JSON.stringify(solo, null, 2) + '\n');
    console.log(`[dev:solo] Marked ${configPath} as a private chain (soloNetwork: true)`);
  }
  const dbFile = resolve(root, solo.dbPath ?? './data/solo-dev.db');
  const recordFiles = solo.nodeKeyPath
    ? [`${resolve(root, solo.nodeKeyPath)}.last-signed`, `${resolve(root, solo.nodeKeyPath)}.last-signed.b`]
    : [];
  if (reset) {
    for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
      if (existsSync(f)) {
        rmSync(f);
        console.log(`[dev:solo] Reset: deleted ${f}`);
      }
    }
  }
  if (!existsSync(dbFile)) {
    for (const f of recordFiles) {
      if (existsSync(f)) {
        rmSync(f);
        console.log(`[dev:solo] No chain database yet, so deleted the old signing record ${f}`);
      }
    }
  }
}

const child = spawn(
  process.execPath,
  ['--import', 'tsx', 'src/node/cli.ts', '--config=./node-config.solo.json', ...args.filter((a) => a !== '--reset')],
  { cwd: root, stdio: 'inherit' },
);
child.on('exit', (code) => process.exit(code ?? 0));
// Ctrl+C reaches the node by itself (same console). Stay until it is done: on
// Windows, kill() would end it at once, in the middle of its shutdown.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => child.kill('SIGTERM'));
