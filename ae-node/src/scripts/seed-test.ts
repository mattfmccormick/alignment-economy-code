#!/usr/bin/env node
/**
 * Seed script for 2-person testing.
 * Creates a private one-validator network, 2 verified accounts, and runs one
 * day cycle.
 *
 * It writes NO protocol params. The small-network values (panel of 1, jury of
 * 1) are in the private network's genesis file, which is where a chain's
 * params come from, so the node started afterwards agrees with this database.
 *
 * Usage: npx tsx src/scripts/seed-test.ts
 *        AE_SEED_DATA_DIR=<dir> npx tsx src/scripts/seed-test.ts   (default ./data)
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { initializeSchema } from '../db/schema.js';
import { createAccount } from '../core/account.js';
import { getLatestBlock } from '../core/block.js';
import { runDayCycle, getCycleState } from '../core/day-cycle.js';
import { registerMiner } from '../mining/registration.js';
import { ensureSoloNetwork } from '../node/solo-network.js';
import { loadGenesisSpec, applyGenesisSpec } from '../node/genesis-config.js';
import { bindNetworkId } from '../core/network-id.js';

const dir = resolve(process.env.AE_SEED_DATA_DIR ?? './data');
const DB_PATH = join(dir, 'ae-node.db');

// Ensure data directory exists
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
initializeSchema(db);

if (getLatestBlock(db)) {
  console.log('');
  console.log(`Database already has a chain. To start fresh, delete ${DB_PATH} (and ${join(dir, 'solo-network')}) and run again.`);
  console.log('');
  db.close();
  process.exit(0);
}

console.log('');
console.log('=== AE Test Seed ===');
console.log('');

// 1. A private one-validator network, in the folder the node looks in when it
// is started on this database with no network settings (solo-network.ts). Its
// genesis carries the small-network params.
const solo = ensureSoloNetwork(join(dir, 'solo-network'));
const spec = loadGenesisSpec(solo.genesisPath);

// 2. Genesis block, starting params and the validator, exactly as the node
// would write them.
applyGenesisSpec(db, spec);
bindNetworkId(db, spec.networkId);
console.log(`Created private network ${spec.networkId} (small-network params from its genesis file).`);

// 3. Create two verified accounts
const matt = createAccount(db, 'individual', 1, 100);
const wife = createAccount(db, 'individual', 1, 100);

// 4. Register both as miners so they can verify each other
const mattMiner = registerMiner(db, matt.account.id);
const wifeMiner = registerMiner(db, wife.account.id);

// 5. Run one day cycle so they have starting balances
runDayCycle(db);
const state = getCycleState(db);

// 6. Save keys to a file for easy reference
const keyFile = {
  warning: 'KEEP THIS FILE SAFE. These are real private keys for your test accounts.',
  created: new Date().toISOString(),
  accounts: [
    {
      name: 'Account 1 (Matt)',
      accountId: matt.account.id,
      publicKey: matt.publicKey,
      privateKey: matt.privateKey,
      minerId: mattMiner.id,
    },
    {
      name: 'Account 2 (Wife)',
      accountId: wife.account.id,
      publicKey: wife.publicKey,
      privateKey: wife.privateKey,
      minerId: wifeMiner.id,
    },
  ],
};

writeFileSync(join(dir, 'test-keys.json'), JSON.stringify(keyFile, null, 2));

console.log('');
console.log('--- ACCOUNT 1 (Matt) ---');
console.log(`  Account ID:  ${matt.account.id}`);
console.log(`  Public Key:  ${matt.publicKey}`);
console.log(`  Private Key: ${matt.privateKey}`);
console.log(`  Miner ID:    ${mattMiner.id}`);
console.log(`  Active Pts:  1,440.00`);
console.log(`  Human Score: 100%`);
console.log('');
console.log('--- ACCOUNT 2 (Wife) ---');
console.log(`  Account ID:  ${wife.account.id}`);
console.log(`  Public Key:  ${wife.publicKey}`);
console.log(`  Private Key: ${wife.privateKey}`);
console.log(`  Miner ID:    ${wifeMiner.id}`);
console.log(`  Active Pts:  1,440.00`);
console.log(`  Human Score: 100%`);
console.log('');
console.log(`Current Day: ${state.currentDay}`);
console.log('');
console.log(`Keys saved to: ${join(dir, 'test-keys.json')}`);
console.log('');
console.log('Start the node:  npm run dev');
console.log('Then open:       http://localhost:5173 (wallet)');
console.log('                 http://localhost:5173/#/mining (Mining, signed in as either account)');
console.log('');

db.close();
