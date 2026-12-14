#!/usr/bin/env node
/**
 * Approve a protocol parameter change as a validator.
 *
 * A setting changes on-chain only when more than 2/3 of the people whose
 * computers keep the record (on duty now or within the last 30 days) have each
 * signed the same change with their account key. This signs ONE validator's approval from its keystore.
 * Collect every validator's approval file, then combine them with
 * `npm run param:bundle`.
 *
 * An approval names, besides the setting and its new value:
 *   - the network and its genesis hash (read from genesis.json), so it is
 *     worthless on any other network, including a fresh one reusing the name;
 *   - the value the setting has NOW, so it stops working once the setting
 *     changes some other way (a stale approval cannot undo a newer decision);
 *   - the last block it may apply in, so an unused bundle expires.
 *
 *   # the first validator starts a proposal, reading the current value and
 *   # block height from a running node (a fresh proposal id is made)
 *   npm run param:approve -- --keystore ./keys/<accountId>.json \
 *     --genesis ./testnet/genesis.json --key mining.panel_size --value 5 \
 *     --node http://127.0.0.1:3000 --out approval-validator-1.json
 *
 *   # or without a node: give the current value and the expiry height yourself
 *   npm run param:approve -- --keystore ./keys/<accountId>.json \
 *     --genesis ./testnet/genesis.json --key mining.panel_size --value 5 \
 *     --previous-value 3 --expires-at-height 70000 --out approval-validator-1.json
 *
 *   # every other validator signs exactly the same change, copied from the
 *   # first approval file
 *   npm run param:approve -- --keystore ./keys/<accountId>.json \
 *     --genesis ./testnet/genesis.json --from approval-validator-1.json \
 *     --out approval-validator-2.json
 *
 * Values are JSON (5, 0.25, true, {"a":1}); anything that does not parse as
 * JSON is taken as a plain string.
 *
 * Nothing is sent anywhere (--node only reads). The approval file holds no
 * secret.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deriveAccountId } from '../core/crypto.js';
import { genesisBlockHash, loadGenesisSpec } from '../node/genesis-config.js';
import { canonicalParamJson, validateParamChange, paramValueProblem } from '../config/governance.js';
import {
  newProposalId,
  signParamApproval,
  MAX_PARAM_APPROVAL_LIFETIME_BLOCKS,
  type ParamApproval,
} from '../core/consensus/param-change.js';

/** Default lifetime when --node picks the expiry: about a week at 10-second blocks. */
const DEFAULT_VALID_FOR_BLOCKS = 60_480;

/** What `npm run param:approve` writes, and what `--from` and `npm run param:bundle` read. */
export interface ApprovalFile {
  networkId: string;
  genesisHash: string;
  proposalId: string;
  key: string;
  value: unknown;
  previousValue: unknown;
  expiresAtHeight: number;
  approval: ParamApproval;
}

interface Args {
  keystore: string;
  genesis: string;
  key?: string;
  valueText?: string;
  previousValueText?: string;
  expiresAtHeight?: number;
  validForBlocks: number;
  node?: string;
  from?: string;
  proposalId?: string;
  out?: string;
}

function usage(): never {
  console.error(`Usage:
  start a proposal:
    npm run param:approve -- --keystore <file> --genesis <file> --key <param> --value <json>
                             (--node <url> | --previous-value <json> --expires-at-height <n>) [options]
  co-sign someone else's proposal:
    npm run param:approve -- --keystore <file> --genesis <file> --from <approval file> [--out <file>]

Options:
  --keystore <file>          REQUIRED. The validator's keystore (holds its account key).
  --genesis <file>           REQUIRED. The network's genesis.json (network id and genesis hash).
  --key <param>              The setting to change, e.g. mining.panel_size.
  --value <json>             The new value as JSON (5, 0.25, true, {"a":1}) or a plain string.
  --node <url>               Read the setting's current value and the block height from this node.
  --valid-for-blocks <n>     With --node: how many blocks from now the approval stays valid.
                             Default ${DEFAULT_VALID_FOR_BLOCKS} (about a week); at most ${MAX_PARAM_APPROVAL_LIFETIME_BLOCKS}.
  --previous-value <json>    Without --node: the value the setting has now.
  --expires-at-height <n>    Without --node: the last block the change may apply in.
  --proposal-id <hex>        The proposal id (32 hex). Omit to start a new proposal.
  --from <file>              Sign exactly the change in another validator's approval file.
  --out <file>               Write the approval here as well as printing it.
  --help, -h                 Show this message.
`);
  process.exit(1);
}

function fail(message: string): never {
  console.error(`\n${message}\n`);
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
  const out: Partial<Args> = { validForBlocks: DEFAULT_VALID_FOR_BLOCKS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    switch (a) {
      case '--keystore': out.keystore = next; i++; break;
      case '--genesis': out.genesis = next; i++; break;
      case '--key': out.key = next; i++; break;
      case '--value': out.valueText = next; i++; break;
      case '--previous-value': out.previousValueText = next; i++; break;
      case '--expires-at-height': out.expiresAtHeight = Number(next); i++; break;
      case '--valid-for-blocks': out.validForBlocks = Number(next); i++; break;
      case '--node': out.node = next; i++; break;
      case '--from': out.from = next; i++; break;
      case '--proposal-id': out.proposalId = next; i++; break;
      case '--out': out.out = next; i++; break;
      case '--help':
      case '-h':
        usage();
        break;
      default:
        console.error(`Unknown flag: ${a}`);
        usage();
    }
  }
  if (!out.keystore || !out.genesis) usage();
  return out as Args;
}

interface NodeView {
  networkId: string;
  genesisHash: string | null;
  headHeight: number;
  current: unknown;
}

async function readFromNode(node: string, key: string): Promise<NodeView> {
  const url = `${node.replace(/\/+$/, '')}/api/v1/governance/params`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const body = (await res.json().catch(() => null)) as
    | {
        success?: boolean;
        data?: {
          params?: Array<{ key: string; value: unknown }>;
          chain?: { networkId: string; genesisHash: string | null; headHeight: number };
        };
      }
    | null;
  if (!res.ok || !body?.success || !body.data?.chain || !Array.isArray(body.data.params)) {
    fail(`Could not read the settings from ${url} (${res.status}).`);
  }
  const param = body.data.params.find((p) => p.key === key);
  if (!param) fail(`${node} does not know the setting ${key}.`);
  return { ...body.data.chain, current: param.value };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const spec = loadGenesisSpec(args.genesis);
  const networkId = spec.networkId;
  const genesisHash = genesisBlockHash(spec);

  let proposalId: string;
  let key: string;
  let value: unknown;
  let previousValue: unknown;
  let expiresAtHeight: number;

  if (args.from) {
    if (args.key || args.valueText !== undefined || args.previousValueText !== undefined || args.expiresAtHeight !== undefined || args.node || args.proposalId) {
      fail('--from copies the whole change from the approval file; do not also give --key, --value, --previous-value, --expires-at-height, --node or --proposal-id.');
    }
    let other: ApprovalFile;
    try {
      other = JSON.parse(readFileSync(resolve(args.from), 'utf8')) as ApprovalFile;
    } catch (err) {
      fail(`Cannot read ${args.from}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (other.networkId !== networkId || other.genesisHash !== genesisHash) {
      fail(
        `${args.from} is for network ${other.networkId} (genesis ${String(other.genesisHash).slice(0, 16)}…), ` +
          `but ${args.genesis} is ${networkId} (genesis ${genesisHash.slice(0, 16)}…). Not signing.`,
      );
    }
    proposalId = other.proposalId;
    key = other.key;
    value = other.value;
    previousValue = other.previousValue;
    expiresAtHeight = other.expiresAtHeight;
  } else {
    if (!args.key || args.valueText === undefined) usage();
    key = args.key;
    value = parseValue(args.valueText);
    proposalId = args.proposalId ?? newProposalId();
    if (args.node) {
      if (args.previousValueText !== undefined || args.expiresAtHeight !== undefined) {
        fail('With --node the current value and the expiry come from the node; drop --previous-value and --expires-at-height.');
      }
      if (!Number.isSafeInteger(args.validForBlocks) || args.validForBlocks < 1 || args.validForBlocks > MAX_PARAM_APPROVAL_LIFETIME_BLOCKS) {
        fail(`--valid-for-blocks must be a whole number from 1 to ${MAX_PARAM_APPROVAL_LIFETIME_BLOCKS}.`);
      }
      const view = await readFromNode(args.node, key);
      if (view.networkId !== networkId || view.genesisHash !== genesisHash) {
        fail(`${args.node} is on network ${view.networkId} (genesis ${String(view.genesisHash).slice(0, 16)}…), not the one in ${args.genesis}.`);
      }
      previousValue = view.current;
      expiresAtHeight = view.headHeight + args.validForBlocks;
    } else {
      if (args.previousValueText === undefined || args.expiresAtHeight === undefined) {
        fail('Give --node <url>, or both --previous-value <json> and --expires-at-height <n>.');
      }
      previousValue = parseValue(args.previousValueText);
      expiresAtHeight = args.expiresAtHeight;
    }
  }

  if (typeof proposalId !== 'string' || !/^[0-9a-f]{32}$/.test(proposalId)) {
    fail('The proposal id must be 32 lower-case hex characters.');
  }
  if (!Number.isSafeInteger(expiresAtHeight) || expiresAtHeight < 1) {
    fail('The expiry must be a positive whole block height.');
  }
  // Fail here, not after collecting everyone's signatures: the same checks
  // every node runs before applying the change.
  try {
    validateParamChange(key, value);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const valueProblem = paramValueProblem(key, value);
  if (valueProblem) fail(`${key}: ${valueProblem}`);
  try {
    canonicalParamJson(previousValue);
  } catch (err) {
    fail(`The previous value is not plain JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const ks = JSON.parse(readFileSync(resolve(args.keystore), 'utf8')) as {
    accountId?: string;
    account?: { publicKey?: string; privateKey?: string };
  };
  if (typeof ks.account?.publicKey !== 'string' || typeof ks.account?.privateKey !== 'string') {
    fail('The keystore has no account key pair. It is not a validator keystore.');
  }
  const accountId = deriveAccountId(ks.account.publicKey);
  if (ks.accountId && ks.accountId !== accountId) {
    fail(`Keystore accountId ${ks.accountId} does not match its account key (${accountId}).`);
  }

  const signature = signParamApproval(
    { networkId, genesisHash, proposalId, key, value, previousValue, expiresAtHeight },
    ks.account.privateKey,
  );
  const approvalFile: ApprovalFile = {
    networkId,
    genesisHash,
    proposalId,
    key,
    value,
    previousValue,
    expiresAtHeight,
    approval: { validatorAccountId: accountId, signature },
  };
  const json = JSON.stringify(approvalFile, null, 2);
  if (args.out) writeFileSync(resolve(args.out), json + '\n');

  console.log('');
  console.log(`  Approved ${key}: ${JSON.stringify(previousValue)} -> ${JSON.stringify(value)}`);
  console.log(`    network      ${networkId} (genesis ${genesisHash.slice(0, 16)}…)`);
  console.log(`    proposal id  ${proposalId}`);
  console.log(`    valid until  block ${expiresAtHeight}`);
  console.log(`    validator    ${accountId}`);
  if (args.out) console.log(`    written to   ${resolve(args.out)}`);
  console.log('');
  console.log('  Other validators co-sign with: npm run param:approve -- --keystore <theirs> --genesis <file> --from <this file>');
  console.log('  Then: npm run param:bundle -- --out bundle.json <approval files...>');
  console.log('');
  if (!args.out) console.log(json);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
