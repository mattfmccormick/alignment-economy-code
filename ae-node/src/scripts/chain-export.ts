#!/usr/bin/env node
/**
 * Restart a stopped chain: write a continuation genesis from a surviving node.
 *
 * A chain stops for good when validators holding more than a third of the
 * stake are gone. This tool takes the state a surviving node holds at its
 * newest block and writes a genesis file for a NEW network that starts from
 * exactly that state. See docs/recover-a-stopped-chain.md.
 *
 * Usage (from ae-node/):
 *
 *   npm run chain:export -- --height 1234 --out ./recovery/genesis.json
 *   npm run chain:export -- --config ./node-config.json --height 1234 --network-id ae-friends-r2 \
 *     --out ./recovery/genesis.json --drop <accountId>,<accountId>
 *
 *   # check a continuation file (for example after deleting validators by hand)
 *   npm run chain:export -- --check ./recovery/genesis.json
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
  dropContinuationValidators,
  formatContinuationSpec,
} from '../node/continuation.js';

interface Args {
  db?: string;
  config?: string;
  height?: number;
  networkId?: string;
  out?: string;
  genesisTime?: number;
  drop: string[];
  check?: string;
}

function usage(): never {
  console.error(`Usage:
  npm run chain:export -- --height <H> --out <file> [options]
  npm run chain:export -- --check <file>

Writes a continuation genesis: the full state of this node at block <H> (its
newest block), for a new network that carries on from it.

Options:
  --height <H>            The stopped chain's newest block on this node (REQUIRED).
  --network-id <id>       The NEW network's id. Must differ from the old one.
                          Default: the old id with "-r2" added (or -r3 after -r2, and so on).
  --out <file>            Where to write the continuation genesis (REQUIRED).
  --db <path>             The node's database. Default: dbPath from --config.
  --config <path>         The node's config file, to read dbPath from. Default ./node-config.json.
  --drop <id,id,...>      Validator account ids that are not coming back. Their stake
                          is returned to them on the new chain, with no penalty.
  --genesis-time <unix>   The new chain's genesis time. Default: now.
  --check <file>          Validate a continuation file, prove it imports, print its hash.
  --help, -h              Show this message.
`);
  process.exit(1);
}

function parseArgs(argv: string[]): Args {
  const out: Args = { drop: [] };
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
      case '--drop':
        out.drop.push(...needValue().split(',').map((s) => s.trim()).filter((s) => s.length > 0));
        break;
      case '--check':
        out.check = needValue();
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

function resolveDbPath(args: Args): string {
  if (args.db) return resolve(args.db);
  const configPath = resolve(args.config ?? './node-config.json');
  if (!existsSync(configPath)) {
    console.error(`No --db given and no config file at ${configPath}. Pass --db <path to the node's database>.`);
    process.exit(1);
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as { dbPath?: unknown };
  if (typeof config.dbPath !== 'string' || config.dbPath.length === 0) {
    console.error(`${configPath} has no dbPath. Pass --db <path to the node's database>.`);
    process.exit(1);
  }
  return resolve(config.dbPath);
}

/** Import into a throwaway in-memory database: the same check every node runs at boot. */
function proveImports(spec: GenesisSpec): void {
  const mem = new DatabaseSync(':memory:');
  try {
    initializeSchema(mem);
    applyGenesisSpec(mem, spec);
  } finally {
    mem.close();
  }
}

function printValidators(spec: GenesisSpec): void {
  for (const v of spec.continuation?.validators ?? []) {
    console.log(`  ${v.accountId}  (stake ${v.stake})`);
  }
}

function check(file: string): void {
  const spec = loadGenesisSpec(file);
  if (!spec.continuation) {
    console.error(`${file} is an ordinary genesis file, not a continuation.`);
    process.exit(1);
  }
  proveImports(spec);
  const c = spec.continuation;
  console.log('');
  console.log('=== Continuation file checks out ===');
  console.log('');
  console.log(`New network:   ${spec.networkId}`);
  console.log(`Continues:     ${c.previous.networkId} at block ${c.previous.height}`);
  console.log(`State root:    ${c.previous.stateRoot} (verified)`);
  console.log(`Spec hash:     ${genesisSpecHash(spec)}`);
  console.log('Validators:');
  printValidators(spec);
  console.log('');
  console.log('Every operator should see the same spec hash before starting.');
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.check) {
    check(resolve(args.check));
    return;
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
  if (!existsSync(dbPath)) {
    console.error(`No database at ${dbPath}`);
    process.exit(1);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let spec;
  try {
    // One read transaction, so a node still running cannot move the state
    // between the rows read and the root they are checked against.
    db.exec('BEGIN');
    try {
      spec = buildContinuationSpec(db, {
        height: args.height,
        networkId: args.networkId,
        genesisTimestamp: args.genesisTime,
      });
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
  if (args.drop.length > 0) spec = dropContinuationValidators(spec, args.drop);

  const text = formatContinuationSpec(spec);
  // What every operator's node will do at boot, done once here first.
  const parsed = loadGenesisSpecFromText(text);
  proveImports(parsed);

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
  console.log('  - Each operator starts a fresh database with genesisConfigPath set to this file.');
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
