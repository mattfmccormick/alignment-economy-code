#!/usr/bin/env node
/**
 * Generate a fresh AE genesis set.
 *
 * Produces:
 *   <output>/genesis.json          — the shared spec, send to every operator
 *   <output>/keys/<accountId>.json — one private keystore per validator
 *
 * Each keystore holds the secret material (ML-DSA account + Ed25519 node +
 * Ed25519 VRF keys) for ONE operator. Distribute one keystore privately to
 * each operator, share genesis.json publicly.
 *
 * Usage:
 *
 *   npm run genesis:init -- --output ./testnet
 *
 *   npm run genesis:init -- \
 *     --validators 2 \
 *     --names alice,bob \
 *     --output ./testnet \
 *     --initial-earned 500 \
 *     --stake 200
 *
 *   # a test network of a few people, plus one custom starting param
 *   npm run genesis:init -- --output ./testnet --network-id ae-devnet-x \
 *     --small-network --param network.max_peers=10
 *
 * On a successful run the CLI prints the genesis spec hash so operators
 * can confirm out-of-band ("text me your genesis hash") that they all
 * loaded the same file before they try to peer.
 */

import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { buildGenesisSet, writeGenesisSet } from '../node/genesis-init.js';
import { genesisSpecHash } from '../node/genesis-config.js';
import { SMALL_NETWORK_PARAMS } from '../node/solo-network.js';
import { DEFAULT_PARAMS } from '../config/defaults.js';
import { canonicalParamJson } from '../config/governance.js';

interface ParsedArgs {
  output: string;
  networkId: string;
  validators: number;
  names?: string[];
  initialEarned: number;
  stake: number;
  genesisTimestamp?: number;
  /** Starting protocol params written into the genesis file. */
  protocolParams: Record<string, unknown>;
}

/** `key=value`, where value is JSON when it parses as JSON and a plain string otherwise. */
function parseParamFlag(raw: string | undefined): [string, unknown] {
  const eq = raw ? raw.indexOf('=') : -1;
  if (!raw || eq <= 0) {
    console.error(`--param expects key=value, got ${JSON.stringify(raw)}`);
    usage();
  }
  const key = raw.slice(0, eq);
  const text = raw.slice(eq + 1);
  try {
    return [key, JSON.parse(text)];
  } catch {
    return [key, text];
  }
}

function usage(): never {
  console.error(`Usage: npm run genesis:init -- --output <dir> --network-id <id> [options]

Options:
  --output, -o <dir>           Output directory (REQUIRED).
  --network-id <id>            Human-readable network identifier (REQUIRED).
                               Lowercase alphanumeric+hyphen, 3-32 chars.
                               Examples: ae-mainnet-1, ae-testnet-1, ae-devnet-matt.
  --validators, -n <count>     Number of validators. Default 2.
  --names <a,b,...>            Comma-separated friendly names. Default validator-1,validator-2,...
  --initial-earned <pts>       Initial earned balance per validator in display units. Default 500.
  --stake <pts>                Stake per validator in display units. Default 200.
  --genesis-timestamp <unix>   Pin a specific genesis unix timestamp. Default = now.
  --small-network              Start with small-network params (panel of 1, jury of 1,
                               1 miner for a jury) so a few people can test everything.
                               Every setting is written into genesis.json either way.
  --param <key=value>          Set one starting protocol param (repeatable). Value is
                               JSON (10, 0.5, true, {"a":1}) or a plain string.
                               Applied after --small-network.
  --help, -h                   Show this message.
`);
  process.exit(1);
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: Partial<ParsedArgs> = {};
  let smallNetwork = false;
  const params: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    switch (a) {
      case '--output':
      case '-o':
        out.output = next;
        i++;
        break;
      case '--network-id':
        out.networkId = next;
        i++;
        break;
      case '--validators':
      case '-n':
        out.validators = parseInt(next, 10);
        i++;
        break;
      case '--names':
        out.names = next.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
        i++;
        break;
      case '--initial-earned':
        out.initialEarned = parseFloat(next);
        i++;
        break;
      case '--stake':
        out.stake = parseFloat(next);
        i++;
        break;
      case '--genesis-timestamp':
        out.genesisTimestamp = parseInt(next, 10);
        i++;
        break;
      case '--small-network':
        smallNetwork = true;
        break;
      case '--param': {
        const [key, value] = parseParamFlag(next);
        params[key] = value;
        i++;
        break;
      }
      case '--help':
      case '-h':
        usage();
        break;
      default:
        console.error(`Unknown flag: ${a}`);
        usage();
    }
  }
  if (!out.output) {
    console.error('--output is required');
    usage();
  }
  if (!out.networkId) {
    console.error('--network-id is required');
    usage();
  }
  return {
    output: out.output,
    networkId: out.networkId,
    validators: out.validators ?? 2,
    names: out.names,
    initialEarned: out.initialEarned ?? 500,
    stake: out.stake ?? 200,
    genesisTimestamp: out.genesisTimestamp,
    protocolParams: { ...(smallNetwork ? SMALL_NETWORK_PARAMS : {}), ...params },
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  const outputDir = resolve(args.output);
  if (existsSync(outputDir)) {
    console.warn(
      `[warn] output directory already exists: ${outputDir}\n` +
        `      existing files will be overwritten by this run.`,
    );
  }

  const set = buildGenesisSet({
    networkId: args.networkId,
    validatorCount: args.validators,
    names: args.names,
    initialEarnedDisplay: args.initialEarned,
    stakeDisplay: args.stake,
    genesisTimestamp: args.genesisTimestamp,
    protocolParams: args.protocolParams,
  });

  const { specPath, keystorePaths } = writeGenesisSet(outputDir, set);
  const specHash = genesisSpecHash(set.spec);

  console.log('');
  console.log('=== AE genesis generated ===');
  console.log('');
  console.log(`Network:     ${args.networkId}`);
  console.log(`Spec:        ${specPath}`);
  console.log(`Spec hash:   ${specHash}`);
  console.log(`Validators:  ${set.keystores.length}`);
  // The file lists every setting; show only the ones that differ from this
  // build's defaults.
  const params = set.spec.protocolParams ?? {};
  const changed = Object.keys(params)
    .sort()
    .filter((k) => canonicalParamJson(params[k]) !== canonicalParamJson(DEFAULT_PARAMS[k] ?? null));
  console.log(`Params:      ${Object.keys(params).length} settings written; ${changed.length === 0 ? 'all at their defaults' : `changed: ${changed.map((k) => `${k}=${JSON.stringify(params[k])}`).join(', ')}`}`);
  console.log('');
  for (const ks of set.keystores) {
    const path = keystorePaths.find((p) => p.endsWith(`${ks.accountId}.json`))!;
    console.log(`  [${ks.name}]`);
    console.log(`    accountId:    ${ks.accountId}`);
    console.log(`    nodePubKey:   ${ks.publicKey.slice(0, 16)}…`);
    console.log(`    keystore:     ${path}`);
  }
  console.log('');
  console.log('Distribution:');
  console.log(`  - Send the spec file (${specPath}) to every operator. Public.`);
  console.log(`  - Send each keystore to its named operator ONLY. PRIVATE — never share.`);
  console.log('');
  console.log('Each operator boots their node with:');
  console.log('  AE_GENESIS_CONFIG_PATH=<path/to/genesis.json>');
  console.log('  AE_NODE_KEY_PATH=<path/to/keys/<accountId>.json>');
  console.log('  AE_BFT_LOCAL_ACCOUNT_ID=<accountId>');
  console.log('  AE_NODE_ID=<accountId>');
  console.log('');
  console.log('All operators must compare spec hashes out-of-band before trying to peer.');
  console.log('');
}

main();
