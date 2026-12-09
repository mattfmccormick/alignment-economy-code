#!/usr/bin/env node
/**
 * Approve a protocol parameter change as a validator.
 *
 * A setting changes on-chain only when validators holding more than 2/3 of
 * the active stake have each signed the same (proposal id, key, value) with
 * their account key. This signs ONE validator's approval from its keystore.
 * Collect every validator's approval file, then combine them with
 * `npm run param:bundle`.
 *
 *   # the first validator starts a proposal (a fresh proposal id is made)
 *   npm run param:approve -- --keystore ./keys/<accountId>.json \
 *     --genesis ./testnet/genesis.json --key mining.panel_size --value 5 \
 *     --out approval-validator-1.json
 *
 *   # every other validator signs the SAME proposal id, key and value
 *   npm run param:approve -- --keystore ./keys/<accountId>.json \
 *     --genesis ./testnet/genesis.json --key mining.panel_size --value 5 \
 *     --proposal-id <id printed by the first run> --out approval-validator-2.json
 *
 * The value is JSON (5, 0.25, true, {"a":1}); anything that does not parse as
 * JSON is taken as a plain string. The approval is bound to the network id, so
 * it cannot be replayed on another network, and to the proposal id, so a
 * change can be applied at most once.
 *
 * Nothing is sent anywhere. The approval file holds no secret.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deriveAccountId } from '../core/crypto.js';
import { loadGenesisSpec, NETWORK_ID_REGEX } from '../node/genesis-config.js';
import { validateParamChange, paramValueProblem } from '../config/governance.js';
import { newProposalId, signParamApproval } from '../core/consensus/param-change.js';

interface Args {
  keystore: string;
  networkId: string;
  key: string;
  value: unknown;
  proposalId: string;
  out?: string;
}

function usage(): never {
  console.error(`Usage: npm run param:approve -- --keystore <file> (--genesis <file> | --network-id <id>) --key <param> --value <json> [options]

Options:
  --keystore <file>      REQUIRED. The validator's keystore (holds its account key).
  --genesis <file>       The network's genesis.json (the network id is read from it).
  --network-id <id>      Or give the network id directly.
  --key <param>          REQUIRED. The setting to change, e.g. mining.panel_size.
  --value <json>         REQUIRED. The new value as JSON (5, 0.25, true, {"a":1}) or a plain string.
  --proposal-id <hex>    The proposal to approve (32 hex). Omit to start a new proposal.
  --out <file>           Write the approval here as well as printing it.
  --help, -h             Show this message.
`);
  process.exit(1);
}

function parseValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function parseArgs(argv: string[]): Args {
  let keystore: string | undefined;
  let networkId: string | undefined;
  let genesis: string | undefined;
  let key: string | undefined;
  let valueText: string | undefined;
  let proposalId: string | undefined;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    switch (a) {
      case '--keystore':
        keystore = next;
        i++;
        break;
      case '--genesis':
        genesis = next;
        i++;
        break;
      case '--network-id':
        networkId = next;
        i++;
        break;
      case '--key':
        key = next;
        i++;
        break;
      case '--value':
        valueText = next;
        i++;
        break;
      case '--proposal-id':
        proposalId = next;
        i++;
        break;
      case '--out':
        out = next;
        i++;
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
  if (!keystore || !key || valueText === undefined) usage();
  if (genesis) {
    const fromGenesis = loadGenesisSpec(genesis).networkId;
    if (networkId && networkId !== fromGenesis) {
      console.error(`--network-id ${networkId} does not match ${genesis} (${fromGenesis}).`);
      process.exit(1);
    }
    networkId = fromGenesis;
  }
  if (!networkId || !NETWORK_ID_REGEX.test(networkId)) {
    console.error('Give --genesis <file> or a valid --network-id.');
    usage();
  }
  if (proposalId !== undefined && !/^[0-9a-f]{32}$/.test(proposalId)) {
    console.error('--proposal-id must be 32 lower-case hex characters.');
    process.exit(1);
  }
  return { keystore, networkId, key, value: parseValue(valueText), proposalId: proposalId ?? newProposalId(), out };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  // Fail here, not after collecting everyone's signatures: the same checks
  // every node runs before applying the change.
  try {
    validateParamChange(args.key, args.value);
  } catch (err) {
    console.error(`\n${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  const valueProblem = paramValueProblem(args.key, args.value);
  if (valueProblem) {
    console.error(`\n${args.key}: ${valueProblem}\n`);
    process.exit(1);
  }

  const ks = JSON.parse(readFileSync(resolve(args.keystore), 'utf8')) as {
    accountId?: string;
    account?: { publicKey?: string; privateKey?: string };
  };
  if (typeof ks.account?.publicKey !== 'string' || typeof ks.account?.privateKey !== 'string') {
    console.error('\nThe keystore has no account key pair. It is not a validator keystore.\n');
    process.exit(1);
  }
  const accountId = deriveAccountId(ks.account.publicKey);
  if (ks.accountId && ks.accountId !== accountId) {
    console.error(`\nKeystore accountId ${ks.accountId} does not match its account key (${accountId}).\n`);
    process.exit(1);
  }

  const signature = signParamApproval(
    { networkId: args.networkId, proposalId: args.proposalId, key: args.key, value: args.value },
    ks.account.privateKey,
  );
  const approvalFile = {
    networkId: args.networkId,
    proposalId: args.proposalId,
    key: args.key,
    value: args.value,
    approval: { validatorAccountId: accountId, signature },
  };
  const json = JSON.stringify(approvalFile, null, 2);
  if (args.out) writeFileSync(resolve(args.out), json + '\n');

  console.log('');
  console.log(`  Approved ${args.key} = ${JSON.stringify(args.value)}`);
  console.log(`    network      ${args.networkId}`);
  console.log(`    proposal id  ${args.proposalId}`);
  console.log(`    validator    ${accountId}`);
  if (args.out) console.log(`    written to   ${resolve(args.out)}`);
  console.log('');
  console.log('  Other validators approve with the same --proposal-id, --key and --value.');
  console.log('  Then: npm run param:bundle -- --out bundle.json <approval files...>');
  console.log('');
  if (!args.out) console.log(json);
}

main();
