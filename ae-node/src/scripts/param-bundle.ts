#!/usr/bin/env node
/**
 * Combine validators' approvals of one parameter change into the bundle a
 * node accepts, and optionally submit it.
 *
 *   npm run param:bundle -- --out bundle.json approval-validator-1.json approval-validator-2.json
 *   npm run param:bundle -- --submit http://127.0.0.1:3000 approval-*.json
 *
 * Every approval must name the same network, proposal id, key and value (the
 * files `npm run param:approve` writes). Duplicate approvals from one
 * validator are dropped. The bundle applies on-chain only if the approving
 * validators hold more than 2/3 of active stake when the block carrying it
 * commits; the node checks that before queueing and says so if not.
 *
 * --submit POSTs the bundle to <node>/api/v1/governance/param-changes. The
 * node queues it for the next block and gossips it to its peers.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalParamJson } from '../config/governance.js';
import { paramChangeShapeProblem, type ParamApproval, type ParamChange } from '../core/consensus/param-change.js';

interface ApprovalFile {
  networkId: string;
  proposalId: string;
  key: string;
  value: unknown;
  approval: ParamApproval;
}

function usage(): never {
  console.error(`Usage: npm run param:bundle -- [--out <file>] [--submit <node url>] <approval files...>

Options:
  --out <file>        Write the bundle here.
  --submit <url>      POST the bundle to this node's API (e.g. http://127.0.0.1:3000).
  --help, -h          Show this message.
`);
  process.exit(1);
}

function fail(message: string): never {
  console.error(`\n${message}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let out: string | undefined;
  let submit: string | undefined;
  const files: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') out = argv[++i];
    else if (a === '--submit') submit = argv[++i];
    else if (a === '--help' || a === '-h') usage();
    else if (a.startsWith('--')) {
      console.error(`Unknown flag: ${a}`);
      usage();
    } else files.push(a);
  }
  if (files.length === 0 || (!out && !submit)) usage();

  const approvals = files.map((f) => {
    try {
      return { file: f, data: JSON.parse(readFileSync(resolve(f), 'utf8')) as ApprovalFile };
    } catch (err) {
      fail(`Cannot read ${f}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const first = approvals[0].data;
  const firstValue = canonicalParamJson(first.value);
  const byValidator = new Map<string, ParamApproval>();
  for (const { file, data } of approvals) {
    if (data.networkId !== first.networkId) fail(`${file} is for network ${data.networkId}, not ${first.networkId}.`);
    if (data.proposalId !== first.proposalId) fail(`${file} approves proposal ${data.proposalId}, not ${first.proposalId}.`);
    if (data.key !== first.key) fail(`${file} approves ${data.key}, not ${first.key}.`);
    if (canonicalParamJson(data.value) !== firstValue) fail(`${file} approves a different value for ${first.key}.`);
    const a = data.approval;
    if (!a || typeof a.validatorAccountId !== 'string' || typeof a.signature !== 'string') {
      fail(`${file} has no approval in it.`);
    }
    if (!byValidator.has(a.validatorAccountId)) {
      byValidator.set(a.validatorAccountId, { validatorAccountId: a.validatorAccountId, signature: a.signature });
    }
  }

  const bundle: ParamChange = {
    proposalId: first.proposalId,
    key: first.key,
    value: first.value,
    approvals: [...byValidator.values()].sort((x, y) =>
      x.validatorAccountId < y.validatorAccountId ? -1 : x.validatorAccountId > y.validatorAccountId ? 1 : 0,
    ),
  };
  const shape = paramChangeShapeProblem(bundle);
  if (shape) fail(`The combined bundle is not valid: ${shape}`);

  console.log('');
  console.log(`  ${bundle.key} = ${JSON.stringify(bundle.value)}`);
  console.log(`    network      ${first.networkId}`);
  console.log(`    proposal id  ${bundle.proposalId}`);
  console.log(`    approvals    ${bundle.approvals.length}`);
  if (out) {
    writeFileSync(resolve(out), JSON.stringify(bundle, null, 2) + '\n');
    console.log(`    written to   ${resolve(out)}`);
  }
  console.log('');

  if (submit) {
    const url = `${submit.replace(/\/+$/, '')}/api/v1/governance/param-changes`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ change: bundle }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as
      | { success?: boolean; data?: { status?: string }; error?: { message?: string } }
      | null;
    if (!res.ok || !body?.success) {
      fail(`The node refused the bundle (${res.status}): ${body?.error?.message ?? 'no reason given'}`);
    }
    console.log(`  Submitted to ${submit}: ${body.data?.status}. It applies when the next block commits.`);
    console.log('');
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
