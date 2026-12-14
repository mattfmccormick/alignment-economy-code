#!/usr/bin/env node
/**
 * Restart a stopped chain: write a continuation genesis from a surviving node.
 *
 * A chain stops for good when too many of the computers voting on it are gone
 * at once to sign a block (core/consensus/quorum.ts). This tool takes the state a
 * surviving node holds at its newest block and writes a genesis file for a NEW network that starts from
 * exactly that state. See docs/recover-a-stopped-chain.md.
 *
 * Usage (from ae-node/):
 *
 *   npm run chain:export -- --height 1234 --out ./recovery/genesis.json
 *   npm run chain:export -- --config ./node-config.json --height 1234 --network-id ae-friends-r2 \
 *     --out ./recovery/genesis.json --drop <accountId>,<accountId>
 *
 *   # check a continuation file against YOUR OWN database of the stopped chain
 *   npm run chain:export -- --check ./recovery/genesis.json --db ./data/ae-node.db
 *
 *   # a brand-new node with no database of the stopped chain
 *   npm run chain:export -- --check ./recovery/genesis.json --trust-file
 *
 * The database is opened read-only; nothing on the node changes. Stopping the
 * node first is simplest, but not required.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../db/schema.js';
import {
  applyGenesisSpec,
  genesisSpecHash,
  loadGenesisSpec,
  validateGenesisSpec,
  type GenesisSpec,
} from '../node/genesis-config.js';
import {
  buildContinuationSpec,
  editContinuationValidators,
  enrolledValidators,
  formatContinuationSpec,
  type ContinuationGenesisSpec,
  type ContinuationTrust,
} from '../node/continuation.js';

interface Args {
  db?: string;
  config?: string;
  height?: number;
  networkId?: string;
  out?: string;
  genesisTime?: number;
  add: string[];
  drop: string[];
  check?: string;
  trustFile: boolean;
}

function usage(): never {
  console.error(`Usage:
  npm run chain:export -- --height <H> --out <file> [options]
  npm run chain:export -- --check <file> [--db <old database> | --trust-file]

Writes a continuation genesis: the full state of this node at block <H> (its
newest block), for a new network that carries on from it.

Options:
  --height <H>            The stopped chain's newest block on this node (REQUIRED).
  --network-id <id>       The NEW network's id. Must differ from the old one.
                          Default: the old id with "-r2" added (or -r3 after -r2, and so on).
  --out <file>            Where to write the continuation genesis (REQUIRED).
  --db <path>             Your node's database of the stopped chain. Default: from --config
                          (previousChainDbPath if set, else dbPath).
  --config <path>         The node's config file, to read the database path from. Default ./node-config.json.
  --add <id,id,...>       Account ids whose computer was enrolled but off duty when the chain
                          stopped. They keep the record on the new chain from its first
                          block. For when the ones on duty are not coming back.
  --drop <id,id,...>      Validator account ids that are not coming back. They start
                          off duty on the new chain, with no penalty.
  --genesis-time <unix>   The new chain's genesis time. Default: now.
  --check <file>          Check a continuation file against your own database of the stopped
                          chain (--db or --config), prove it imports, print its hash.
  --trust-file            With --check, on a node that has no database of the stopped chain:
                          check the file's own consistency only, trusting it like any genesis
                          file. Compare the spec hash with the other operators.
  --help, -h              Show this message.
`);
  process.exit(1);
}

function parseArgs(argv: string[]): Args {
  const out: Args = { add: [], drop: [], trustFile: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    const needValue = () => {
      if (next === undefined || next.startsWith('--')) {
        console.error(`${a} needs a value`);
        usage();
      }
      i++;
      return next;
    };
    switch (a) {
      case '--db':
        out.db = needValue();
        break;
      case '--config':
        out.config = needValue();
        break;
      case '--height':
        out.height = Number(needValue());
        break;
      case '--network-id':
        out.networkId = needValue();
        break;
      case '--out':
        out.out = needValue();
        break;
      case '--genesis-time':
        out.genesisTime = Number(needValue());
        break;
      case '--add':
      case '--drop':
        out[a === '--add' ? 'add' : 'drop'].push(...needValue().split(',').map((s) => s.trim()).filter((s) => s.length > 0));
        break;
      case '--check':
        out.check = needValue();
        break;
      case '--trust-file':
        out.trustFile = true;
        break;
      case '--help':
      case '-h':
        usage();
        break;
      default:
        console.error(`Unknown flag: ${a}`);
        usage();
    }
  }
  return out;
}

/**
 * The stopped chain's database: --db, else from the config file
 * (previousChainDbPath once the operator has switched the node to the new
 * chain, else dbPath).
 */
function resolveDbPath(args: Args): string {
  if (args.db) return resolve(args.db);
  const configPath = resolve(args.config ?? './node-config.json');
  if (!existsSync(configPath)) {
    console.error(
      `No --db given and no config file at ${configPath}. Pass --db <path to your database of the stopped chain>.`,
    );
    process.exit(1);
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as { dbPath?: unknown; previousChainDbPath?: unknown };
  const path =
    typeof config.previousChainDbPath === 'string' && config.previousChainDbPath.length > 0
      ? config.previousChainDbPath
      : config.dbPath;
  if (typeof path !== 'string' || path.length === 0) {
    console.error(`${configPath} has no dbPath. Pass --db <path to your database of the stopped chain>.`);
    process.exit(1);
  }
  return resolve(path);
}

function openOldDb(path: string): DatabaseSync {
  if (!existsSync(path)) {
    console.error(`No database at ${path}`);
    process.exit(1);
  }
  return new DatabaseSync(path, { readOnly: true });
}

/** Import into a throwaway in-memory database: the same check every node runs at boot. */
function proveImports(spec: GenesisSpec, trust: ContinuationTrust): void {
  const mem = new DatabaseSync(':memory:');
  try {
    initializeSchema(mem);
    applyGenesisSpec(mem, spec, { continuation: trust });
  } finally {
    mem.close();
  }
}

/**
 * A raw SQLite error (a file that is not a node database, a damaged or
 * unreadable one) said in the operator's terms. Anything else, including the
 * continuation checks' own messages, passes through unchanged.
 */
function plainSqlError(err: unknown, dbPath: string): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || !code.startsWith('ERR_SQLITE')) return err;
  return new Error(
    `Could not read ${dbPath} (SQLite said: ${(err as Error).message}). Pass --db the database file of the ` +
      'stopped chain (dbPath in the node config, or previousChainDbPath once it runs the new chain), and check it is readable.',
  );
}

/** Who starts the new chain and, so that nobody can slip in a change to that, how the list differs from who was on duty. */
function printValidators(spec: GenesisSpec): void {
  const c = spec.continuation;
  if (!c) return;
  const listed = new Set(c.validators.map((v) => v.accountId));
  const enrolled = enrolledValidators(c);
  const wasOn = new Set(enrolled.filter((e) => e.onDuty).map((e) => e.validator.accountId));
  for (const id of listed) console.log(`  ${id}${wasOn.has(id) ? '' : '  (ADDED: its computer was off duty when the chain stopped)'}`);
  for (const id of wasOn) if (!listed.has(id)) console.log(`  ${id}  DROPPED: on duty when the chain stopped, and starts off duty`);
  const others = enrolled.map((e) => e.validator.accountId).filter((id) => !listed.has(id) && !wasOn.has(id));
  if (others.length > 0) {
    console.log('Signed up too, but off duty when the chain stopped (they come on by themselves; --add lets one start the chain):');
    for (const id of others) console.log(`  ${id}`);
  }
}

function check(file: string, args: Args): void {
  const spec = loadGenesisSpec(file);
  if (!spec.continuation) {
    console.error(`${file} is an ordinary genesis file, not a continuation.`);
    process.exit(1);
  }
  let verified: string;
  if (args.trustFile) {
    if (args.db) {
      console.error('Give either --db (your database of the stopped chain) or --trust-file, not both.');
      process.exit(1);
    }
    proveImports(spec, { trustFile: true });
    verified = 'NOT checked against a database of the stopped chain (--trust-file); compare the spec hash';
  } else {
    const dbPath = resolveDbPath(args);
    const old = openOldDb(dbPath);
    try {
      // One read transaction: a node still running cannot move the state
      // between the rows compared and the root they are checked against. (A
      // database one block short is copied to replay that block; the copy is
      // made outside this transaction, see continuation.ts copyDatabase.)
      old.exec('BEGIN');
      try {
        proveImports(spec, { previousChainDb: old, previousChainDbPath: dbPath });
      } finally {
        old.exec('ROLLBACK');
      }
    } catch (err) {
      throw plainSqlError(err, dbPath);
    } finally {
      old.close();
    }
    verified = `verified against ${dbPath}`;
  }
  const c = spec.continuation;
  console.log('');
  console.log('=== Continuation file checks out ===');
  console.log('');
  console.log(`New network:   ${spec.networkId}`);
  console.log(`Continues:     ${c.previous.networkId} at block ${c.previous.height}`);
  console.log(`State root:    ${c.previous.stateRoot} (${verified})`);
  console.log(`Spec hash:     ${genesisSpecHash(spec)}`);
  console.log('Validators:');
  printValidators(spec);
  console.log('');
  console.log('Every operator should see the same spec hash before starting, and agree with the list above.');
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.check) {
    check(resolve(args.check), args);
    return;
  }
  if (args.trustFile) {
    console.error('--trust-file only goes with --check.');
    usage();
  }
  if (args.height === undefined || !Number.isSafeInteger(args.height)) {
    console.error('--height is required (a whole number)');
    usage();
  }
  if (!args.out) {
    console.error('--out is required');
    usage();
  }
  if (args.genesisTime !== undefined && !Number.isSafeInteger(args.genesisTime)) {
    console.error('--genesis-time must be a unix timestamp in seconds');
    usage();
  }

  const dbPath = resolveDbPath(args);
  const db = openOldDb(dbPath);
  let spec: ContinuationGenesisSpec;
  let parsed: GenesisSpec;
  let text: string;
  try {
    // One read transaction, so a node still running cannot move the state
    // between the rows read, the root they are checked against and the test
    // import below.
    db.exec('BEGIN');
    try {
      spec = buildContinuationSpec(db, {
        height: args.height,
        networkId: args.networkId,
        genesisTimestamp: args.genesisTime,
      });
      if (args.add.length + args.drop.length > 0) spec = editContinuationValidators(spec, args);
      text = formatContinuationSpec(spec);
      // What every operator's node will do at boot, done once here first,
      // against this same database.
      parsed = loadGenesisSpecFromText(text);
      proveImports(parsed, { previousChainDb: db, previousChainDbPath: dbPath });
    } finally {
      db.exec('ROLLBACK');
    }
  } catch (err) {
    throw plainSqlError(err, dbPath);
  } finally {
    db.close();
  }

  const outPath = resolve(args.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, text);

  const c = spec.continuation;
  console.log('');
  console.log('=== Continuation genesis written ===');
  console.log('');
  console.log(`Stopped chain: ${c.previous.networkId}, block ${c.previous.height}`);
  console.log(`  block hash:  ${c.previous.blockHash}`);
  console.log(`  state root:  ${c.previous.stateRoot}`);
  console.log(`New network:   ${spec.networkId}`);
  console.log(`File:          ${outPath}`);
  console.log(`Spec hash:     ${genesisSpecHash(parsed)}`);
  console.log('Validators on the new chain:');
  printValidators(parsed);
  console.log('');
  console.log('Next:');
  console.log('  - Remove any validator that is not coming back (rerun with --drop, or delete its');
  console.log('    entry under continuation.validators and run --check on the file).');
  console.log('  - Send the SAME file to every operator who is staying, and compare spec hashes.');
  console.log('  - Each operator checks it against their OWN old database (--check <file> --db <old db>),');
  console.log('    then starts a fresh database with genesisConfigPath set to this file and');
  console.log('    previousChainDbPath set to their old database.');
  console.log('  See docs/recover-a-stopped-chain.md.');
  console.log('');
}

/** Through the same validator a node uses, so the printed hash is the one nodes compute. */
function loadGenesisSpecFromText(text: string): GenesisSpec {
  return validateGenesisSpec(JSON.parse(text) as unknown);
}

try {
  main();
} catch (err) {
  console.error(`chain:export failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
