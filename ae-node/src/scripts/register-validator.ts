#!/usr/bin/env node
/**
 * Put this computer to work without the wallet (a server with no screen, say).
 * It does what the wallet's Become a miner and Mining pages do, skipping what is
 * done already:
 *
 *   1. registers the account on the network, if the network does not know it,
 *      with the invite code someone on it gave (--invite-file: the add chain)
 *   2. registers it as a miner
 *   3. enrolls the computer for it
 *
 *   npm run validator:register -- --keystore ./my-validator/keystore.json
 *
 * The node on this computer has to be running, and each step takes a block. The
 * node agrees to be enrolled (POST /node/seat/consent, answered only to programs
 * on this computer), the account signs that agreement here, and the result goes to
 * the node, which passes it on to the network. From then on the computer goes on
 * duty by itself whenever it runs and is caught up, once its owner is verified as
 * human. No points are needed.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { signAccountRegistration } from '../core/account-registration.js';
import { deriveAccountId } from '../core/crypto.js';
import { signRequest } from '../core/request-signing.js';
import { signMinerRegister } from '../mining/miner-operation.js';
import { signValidatorEnroll, type SeatConsent } from '../core/consensus/validator-change.js';
import type { SeatStatus } from '../node/seat-duty.js';

function usage(): never {
  console.error(`Usage: npm run validator:register -- --keystore <file> [--node <url>]

Options:
  --keystore <file>   REQUIRED. A file holding the account's keys: keystore.json from
                      "npm run validator:setup", or one from "npm run genesis:init".
  --node <url>        The node on this computer. Default http://127.0.0.1:3000.
  --invite-file <f>   A file holding the invite code someone on the network gave this
                      account. Needed to register a new account on the add chain.
  --help, -h          Show this message.
`);
  process.exit(1);
}

function parseArgs(argv: string[]): { keystore: string; node: string; inviteFile: string } {
  let keystore = '';
  let node = 'http://127.0.0.1:3000';
  let inviteFile = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--keystore') keystore = argv[++i] ?? '';
    else if (argv[i] === '--node') node = argv[++i] ?? '';
    else if (argv[i] === '--invite-file') inviteFile = argv[++i] ?? '';
    else {
      if (argv[i] !== '--help' && argv[i] !== '-h') console.error(`Unknown flag: ${argv[i]}`);
      usage();
    }
  }
  if (!keystore || !node) usage();
  return { keystore, node: node.replace(/\/+$/, ''), inviteFile };
}

async function call<T>(node: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${node}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch (err) {
    throw new Error(`No node answers at ${node}. Start the node on this computer first. (${err instanceof Error ? err.message : String(err)})`);
  }
  const answer = (await res.json()) as { error?: { code?: string; message?: string } | string };
  if (!res.ok) {
    const error = typeof answer.error === 'string' ? { message: answer.error } : answer.error;
    throw new NodeRefused(error?.message ?? `The node answered ${res.status}`, res.status, error?.code);
  }
  return answer as T;
}

class NodeRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Ask once a second until `done`, for up to two minutes. False when it did not come. */
async function waitFor(done: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 120; i++) {
    if (await done()) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/**
 * This computer's agreement to work for the account. One that keeps the record
 * for another account hands that over first; then it is asked again.
 */
async function agreement(node: string, accountId: string): Promise<SeatConsent> {
  for (let i = 0; ; i++) {
    try {
      return (await call<{ data: SeatConsent }>(node, '/node/seat/consent', { accountId })).data;
    } catch (err) {
      if (!(err instanceof NodeRefused && err.code === 'SEAT_BUSY') || i === 24) throw err;
      if (i === 0) console.log(`${err.message}...`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

const NOT_IN_A_BLOCK =
  'It is not in a block yet. If the network is paused, it goes through once the network is back. Run this again then.';

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const keystore = JSON.parse(readFileSync(resolve(args.keystore), 'utf8')) as {
    account?: { publicKey?: string; privateKey?: string };
  };
  const { publicKey, privateKey } = keystore.account ?? {};
  if (!publicKey || !privateKey) throw new Error(`${args.keystore} holds no account keys`);
  const accountId = deriveAccountId(publicKey);

  const chain = await call<{ networkId: string; genesisHash: string; accountRegistration: { powBits: number } }>(args.node, '/status');
  const domain = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  console.log(`Network ${chain.networkId}, account ${accountId}`);

  const known = async () => {
    try {
      await call(args.node, `/accounts/${accountId}`);
      return true;
    } catch (err) {
      if (err instanceof NodeRefused && err.status === 404) return false;
      throw err;
    }
  };
  if (!(await known())) {
    console.log('Registering the account (a little proof of work, then a block)...');
    // A file, not a flag, so the code never shows in the list of running programs.
    const inviteCode = args.inviteFile ? readFileSync(resolve(args.inviteFile), 'utf8').trim() : undefined;
    const reg = signAccountRegistration({ domain, publicKey, privateKey, powBits: chain.accountRegistration.powBits, inviteCode });
    await call(args.node, '/accounts', {
      type: reg.type,
      publicKey: reg.publicKey,
      nonce: reg.nonce,
      signature: reg.signature,
      inviteId: reg.inviteId,
      inviteSignature: reg.inviteSignature,
    });
    if (!(await waitFor(known))) throw new Error(NOT_IN_A_BLOCK);
  }

  const isMiner = async () => (await call<{ isMiner: boolean }>(args.node, `/miners/status/${accountId}`)).isMiner;
  if (!(await isMiner())) {
    console.log('Registering it as a miner...');
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = randomUUID().replace(/-/g, '');
    const payload = { op: signMinerRegister({ accountId, timestamp, accountPrivateKey: privateKey, domain }) };
    const signature = signRequest({ ...domain, method: 'POST', path: '/api/v1/miners/register', accountId, timestamp, nonce, payload }, privateKey);
    await call(args.node, '/miners/register', { accountId, timestamp, nonce, signature, payload });
    if (!(await waitFor(isMiner))) throw new Error(NOT_IN_A_BLOCK);
  }

  const seat = async () => (await call<{ data: SeatStatus }>(args.node, '/node/seat')).data;
  if ((await seat()).accountId !== accountId) {
    console.log('Enrolling this computer...');
    const consent = await agreement(args.node, accountId);
    await call(args.node, '/validators/enroll', { change: signValidatorEnroll({ accountId, accountPrivateKey: privateKey, consent, domain }) });
    if (!(await waitFor(async () => (await seat()).accountId === accountId))) throw new Error(NOT_IN_A_BLOCK);
  }
  const now = await seat();
  console.log('This computer is enrolled.');
  console.log(
    now.activity === 'waiting'
      ? `It is not on duty yet: ${now.reason}.`
      : 'It goes on duty by itself whenever this node runs and is caught up.',
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1; // not exit(): a connection may still be closing
});
