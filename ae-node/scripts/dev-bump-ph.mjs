// SOLO DEV ONLY. For the private one-validator chain of `npm run dev:solo`
// (or a node started with no network settings), never a network.
//
// Bumps every individual account's percentHuman to 100 and seeds a spendable
// earned balance, so the wallet (its Mining pages too) can be exercised end to end
// without verification panels. Reads the same SQLite file the running node
// uses (WAL mode, so the node can keep running).
//
// Run: node scripts/dev-bump-ph.mjs [path/to/db] [--check]
// Default path: ./data/solo-dev.db, the dev:solo chain (relative to the
// current folder: run this from ae-node/).
//
// Why solo only. This writes account state straight into one node's database,
// outside any block. Every block carries the fingerprint (state root) of the
// state before it, and every node checks it: a node whose state was edited by
// hand no longer matches the chain, and it stops. On a private chain with one
// validator nobody else holds the state, so the validator simply carries on
// from the edited state. On a network the edit would stop the edited node (or
// every other one), and even editing every node identically would break every
// node that joins later, because replaying the chain from genesis never
// produces the edit. So the script refuses a database whose chain has more
// than one active validator. It cannot see whether other nodes follow this one
// as observers: do not run it on a chain anyone else follows.
//
// `--check` prints the state root without changing anything.

import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { argv, exit } from 'node:process';

const SEED_EARNED = '500000000000'; // 5,000.00 points at 8 decimals

const args = argv.slice(2);
const checkOnly = args.includes('--check');
const dbPath = resolve(args.find((a) => !a.startsWith('--')) ?? './data/solo-dev.db');

// Guard before opening: DatabaseSync happily creates a missing file, so
// without this a wrong CWD produces a stray empty DB and a confusing
// "no such table: accounts" stack trace instead of a usable message.
if (!existsSync(dbPath)) {
  console.error(`No database at ${dbPath}`);
  console.error('');
  console.error('Run this from the ae-node directory:');
  console.error('  cd ae-node && node scripts/dev-bump-ph.mjs');
  console.error('Or pass an explicit path:');
  console.error('  node scripts/dev-bump-ph.mjs path/to/ae-node.db');
  exit(1);
}

const db = new DatabaseSync(dbPath);

// Solo chains only (see the header). Checked first, before anything else can
// fail, so the refusal is what the operator sees.
if (!checkOnly) {
  const validators = db.prepare('SELECT COUNT(*) AS n FROM validators WHERE is_active = 1').get().n;
  if (validators !== 1) {
    console.error(`Refusing: the chain in ${dbPath} has ${validators} active validators.`);
    console.error('');
    console.error('This script edits balances outside any block, which only a private');
    console.error('one-validator chain (npm run dev:solo) can take. On a network the edited');
    console.error('node no longer matches the chain and stops. Nothing was changed.');
    db.close();
    exit(1);
  }
}

// Import the node's own state-root implementation rather than re-deriving it
// here. A second copy that drifted would make two disagreeing nodes print
// matching roots, which is worse than having no check at all.
const stateRootPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'core', 'state-root.js');
if (!existsSync(stateRootPath)) {
  console.error(`Cannot find ${stateRootPath}`);
  console.error('');
  console.error('Run "npm run build" in ae-node first. This script reuses the node\'s');
  console.error('own state-root code so the comparison between machines is meaningful.');
  db.close();
  exit(1);
}
const { computeStateRoot } = await import(pathToFileURL(stateRootPath).href);

const before = db.prepare(
  "SELECT id, percent_human, earned_balance FROM accounts WHERE type = 'individual'",
).all();

if (checkOnly) {
  console.log(`Database:    ${dbPath}`);
  console.log(`Individuals: ${before.length}`);
  console.log(`STATE ROOT:  ${computeStateRoot(db)}`);
  console.log('');
  console.log('Two nodes on the same chain at the same height must print the same value.');
  db.close();
  exit(0);
}

if (before.length === 0) {
  console.log(`No individual accounts in ${dbPath}.`);
  console.log('Create an account in the wallet first, then run this again.');
  db.close();
  exit(0);
}

console.log(`Found ${before.length} individual account(s) in ${dbPath}.`);

// No `percent_human < 100` filter. With one, the script was a one-shot: an
// account already at 100 was skipped even when its earned balance had been
// spent down to nothing, so a second run printed the same success output
// having changed zero rows. Setting both columns unconditionally makes the
// script idempotent and re-runnable as a top-up.
const result = db.prepare(
  `UPDATE accounts
      SET percent_human = 100, earned_balance = ?
    WHERE type = 'individual'`,
).run(SEED_EARNED);

const changed = Number(result.changes ?? 0);
console.log(`Set percentHuman=100 and earned=${SEED_EARNED} on ${changed} row(s).`);

const after = db.prepare(
  "SELECT id, percent_human, earned_balance FROM accounts WHERE type = 'individual'",
).all();
for (const row of after) {
  console.log(`  ${row.id.slice(0, 12)}…  pH=${row.percent_human}  earned=${row.earned_balance}`);
}

const root = computeStateRoot(db);
db.close();

console.log('');
console.log(`STATE ROOT: ${root}`);
console.log('');
console.log('Done. The Mining dashboard in the wallet picks this up within 30s (it polls).');
console.log('The other wallet pages have no poll and get no balance:updated event for a raw');
console.log('SQL write: switch tabs or reload the page to see the new numbers.');
