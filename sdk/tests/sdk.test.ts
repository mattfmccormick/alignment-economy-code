// SDK smoke test. Spawns a real ae-node and exercises the SDK against
// it end-to-end: generate keys, create an account, hit network status,
// build + sign a transaction. We don't actually submit the transaction
// here because it requires a recipient account + a real percentHuman
// score; the transaction-building path is exercised by phase 1 in
// ae-node's own test suite. The point of THIS test is to prove the
// SDK's request layer talks to the API correctly.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  AlignmentEconomyClient,
  generateKeyPair,
  deriveAccountId,
  newMnemonic,
  mnemonicToKeypair,
  signTransaction,
  signPayload,
  verifyPayload,
  requestSigningString,
  signRequest,
  hexToBytes,
  findRegistrationNonce,
  registrationPowZeroBits,
  signAccountRegistration,
  accountRegistrationSigningString,
  registrationSignatureHash,
  chainOpSigningString,
  type KeyPair,
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const aeNodeRoot = resolvePath(here, '..', '..', 'ae-node');

let nodeProc: ChildProcess | null = null;
let baseUrl = '';
// Where the spawned node keeps validator key files (its database is in memory,
// so it has no data folder of its own).
const validatorKeyDir = mkdtempSync(join(tmpdir(), 'sdk-validator-keys-'));

async function waitForHealth(url: string, deadlineMs = 30_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch { /* still booting */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`ae-node didn't respond on /health within ${deadlineMs}ms`);
}

before(async () => {
  // Boot ae-node on a non-default port so we don't fight any locally-running
  // instance. With no network settings it starts a one-validator solo
  // network; blocks come quickly here so new accounts land within a second
  // or two.
  const port = 4521;
  baseUrl = `http://127.0.0.1:${port}/api/v1`;
  nodeProc = spawn('node', ['dist/node/cli.js'], {
    cwd: aeNodeRoot,
    env: {
      ...process.env,
      AE_API_PORT: String(port),
      AE_P2P_PORT: '4621',
      AE_DB_PATH: ':memory:',
      AE_LOG_LEVEL: 'error',
      AE_VALIDATOR_KEY_DIR: validatorKeyDir,
      AE_BLOCK_INTERVAL_MS: '300',
      AE_BFT_STARTUP_DELAY_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Surface stderr so a fail isn't a black box. stdout is too chatty.
  nodeProc.stderr?.on('data', (chunk) => {
    const s = chunk.toString();
    if (s.includes('ERROR') || s.includes('FATAL')) process.stderr.write(`[ae-node] ${s}`);
  });
  await waitForHealth(baseUrl);
});

after(async () => {
  if (nodeProc) {
    nodeProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    if (!nodeProc.killed) nodeProc.kill('SIGKILL');
  }
  rmSync(validatorKeyDir, { recursive: true, force: true });
});

/** Create an account and wait for the block that adds it. */
async function register(client: AlignmentEconomyClient, kp: KeyPair) {
  const { accountId } = await client.createAccount('individual', kp.publicKey, kp.privateKey);
  return client.waitForAccount(accountId, { timeoutMs: 30_000 });
}

describe('SDK v0.1 smoke', () => {

  it('client.getHealth returns status:ok', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const h = await client.getHealth();
    assert.equal(h.status, 'ok');
    assert.ok(typeof h.timestamp === 'number');
  });

  it('crypto round-trip: generateKeyPair -> deriveAccountId -> sign -> verify', () => {
    const kp = generateKeyPair();
    assert.match(kp.publicKey, /^[0-9a-f]+$/);
    assert.match(kp.privateKey, /^[0-9a-f]+$/);
    const id = deriveAccountId(kp.publicKey);
    assert.match(id, /^[0-9a-f]{40}$/);

    const payload = { hello: 'world' };
    const ts = Math.floor(Date.now() / 1000);
    const sig = signPayload(payload, ts, kp.privateKey);
    assert.equal(verifyPayload(payload, ts, sig, kp.publicKey), true);

    // Tamper with the payload — verify must fail.
    assert.equal(verifyPayload({ hello: 'tampered' }, ts, sig, kp.publicKey), false);
  });

  it('mnemonic round-trip is deterministic', () => {
    const phrase = newMnemonic();
    const k1 = mnemonicToKeypair(phrase);
    const k2 = mnemonicToKeypair(phrase);
    assert.equal(k1.publicKey, k2.publicKey);
    assert.equal(k1.privateKey, k2.privateKey);
  });

  it('client.createAccount + waitForAccount end-to-end', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const { publicKey, privateKey } = generateKeyPair();
    const progress: number[] = [];
    const created = await client.createAccount('individual', publicKey, privateKey, {
      onProgress: (p) => progress.push(p.percent),
    });
    assert.equal(created.pending, true, 'a block adds the account; the API only queues it');
    assert.equal(created.accountId, deriveAccountId(publicKey));

    const fetched = await client.waitForAccount(created.accountId, { timeoutMs: 30_000 });
    assert.equal(fetched.id, created.accountId);
    assert.equal(fetched.publicKey, publicKey);
    assert.equal(fetched.type, 'individual');

    // Asking again returns the account without any work.
    const again = await client.createAccount('individual', publicKey, privateKey);
    assert.equal(again.pending, false);
    assert.equal(again.alreadyRegistered, true);
    assert.equal(again.account?.id, created.accountId);
  });

  it('the node refuses a registration with too little work or a borrowed signature', async () => {
    const { SDKError } = await import('../src/index.js');
    const client = new AlignmentEconomyClient({ baseUrl });
    const domain = await client.getChainDomain();
    const { networkId } = domain;
    const powBits = ((await client.getStatus()) as any).accountRegistration.powBits as number;
    const mine = generateKeyPair();
    const theirs = generateKeyPair();
    const reg = await signAccountRegistration({ domain, publicKey: mine.publicKey, privateKey: mine.privateKey, powBits });
    let weak = 0;
    while (registrationPowZeroBits(networkId, mine.publicKey, reg.signature, weak) >= 4) weak++;
    await assert.rejects(
      () => client.submitAccountRegistration({ ...reg, nonce: weak }),
      (err: unknown) => err instanceof SDKError && err.httpStatus === 400 && err.code === 'INVALID_POW',
    );
    const borrowed = await signAccountRegistration({ domain, publicKey: theirs.publicKey, privateKey: theirs.privateKey, powBits: 8 });
    // The proof of work covers the signature, so a swapped signature without
    // fresh work is refused before the node spends anything checking it.
    await assert.rejects(
      () => client.submitAccountRegistration({ ...reg, signature: borrowed.signature }),
      (err: unknown) => err instanceof SDKError && err.httpStatus === 400 && err.code === 'INVALID_POW',
    );
    // With fresh work over the borrowed signature it gets as far as the signature check.
    const nonce = await findRegistrationNonce(networkId, mine.publicKey, borrowed.signature, powBits);
    await assert.rejects(
      () => client.submitAccountRegistration({ ...reg, signature: borrowed.signature, nonce }),
      (err: unknown) => err instanceof SDKError && err.httpStatus === 400 && err.code === 'INVALID_SIGNATURE',
    );
  });

  it('waitForAccount gives up with REGISTRATION_TIMEOUT for an account nobody registered', async () => {
    const { SDKError } = await import('../src/index.js');
    const client = new AlignmentEconomyClient({ baseUrl });
    await assert.rejects(
      () => client.waitForAccount(deriveAccountId(generateKeyPair().publicKey), { timeoutMs: 200, pollMs: 50 }),
      (err: unknown) => err instanceof SDKError && err.code === 'REGISTRATION_TIMEOUT',
    );
  });

  it('registration bytes match the vectors shared with ae-node and the apps', async () => {
    // Same vector as ae-app/src/lib/registration.test.ts (computed by ae-node).
    assert.equal(
      registrationSignatureHash('cd'.repeat(3309)),
      'a7caa9d70729411839f52607ae2f7267a01f53d7c84e0872111e162041928a6b',
    );
    assert.equal(await findRegistrationNonce('ae-local', 'ab'.repeat(1952), 'cd'.repeat(3309), 12), 366);
    assert.equal(
      accountRegistrationSigningString({ networkId: 'ae-local', genesisHash: 'g0', accountId: 'x', type: 'individual' }),
      'ae-account-register-v2\nae-local\ng0\nx\nindividual',
    );
    const kp = generateKeyPair();
    const domain = { networkId: 'ae-test', genesisHash: 'f'.repeat(64) };
    const reg = await signAccountRegistration({ domain, publicKey: kp.publicKey, privateKey: kp.privateKey, powBits: 8 });
    const msg = new TextEncoder().encode(accountRegistrationSigningString({ ...domain, accountId: reg.accountId, type: 'individual' }));
    assert.equal(ml_dsa65.verify(hexToBytes(reg.signature), msg, hexToBytes(kp.publicKey)), true);
    assert.ok(registrationPowZeroBits('ae-test', kp.publicKey, reg.signature, reg.nonce) >= 8, 'the work covers the signature');
    assert.equal(
      chainOpSigningString(domain, 'vouch_create|a|b|5|1'),
      `ae-chain-op-v1\nae-test\n${'f'.repeat(64)}\nvouch_create|a|b|5|1`,
    );
  });

  it('client.getNetworkStatus returns the expected fields', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const s = await client.getNetworkStatus();
    assert.ok(typeof s.blockHeight === 'number');
    assert.ok(typeof s.participantCount === 'number');
    assert.ok(typeof s.minerCount === 'number');
  });

  it('client.getTransaction throws SDKError NOT_FOUND for unknown id', async () => {
    const { SDKError } = await import('../src/index.js');
    const client = new AlignmentEconomyClient({ baseUrl });
    await assert.rejects(
      () => client.getTransaction('not-a-real-tx-id'),
      (err: unknown) => err instanceof SDKError && err.httpStatus === 404,
    );
  });

  it('v0.2 court reads: getCases / getJuryDuty / getMyCases return well-formed shapes', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const all = await client.getCases();
    assert.ok(Array.isArray(all.cases));
    // Use a fake account id; the endpoints should still respond cleanly
    // (empty arrays are valid; we just want to know the wiring is right).
    const jd = await client.getJuryDuty('not-a-real-account');
    assert.ok(Array.isArray(jd.assignments));
    const mine = await client.getMyCases('not-a-real-account');
    assert.ok(Array.isArray(mine.cases));
    // An unknown case is a 404 the SDK surfaces as an error.
    const { SDKError } = await import('../src/index.js');
    await assert.rejects(
      () => client.getCase('0'.repeat(40)),
      (err: unknown) => err instanceof SDKError && err.httpStatus === 404,
    );
  });

  it('v0.2 miner reads: getMinerStatus returns isMiner=false for unknown account', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const s = await client.getMinerStatus('not-a-real-account');
    assert.equal(s.isMiner, false);
  });

  it('v0.2 miner reads: getVouches returns received/given arrays', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const v = await client.getVouches('not-a-real-account');
    assert.ok(Array.isArray(v.received));
    assert.ok(Array.isArray(v.given));
  });

  it('v0.2 tag reads: getProducts / getSpaces / getCurrentDay return well-formed shapes', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const p = await client.getProducts();
    assert.ok(Array.isArray(p.products));
    const s = await client.getSpaces();
    assert.ok(Array.isArray(s.spaces));
    const d = await client.getCurrentDay();
    assert.ok(typeof d.day === 'number');
    assert.ok(typeof d.cyclePhase === 'string');
  });

  it('v0.3 submitVouch signs the envelope; rejects when voucher has insufficient balance', async () => {
    const { SDKError } = await import('../src/index.js');
    const client = new AlignmentEconomyClient({ baseUrl });
    const voucher = generateKeyPair();
    const vouchee = generateKeyPair();
    const [v, u] = await Promise.all([register(client, voucher), register(client, vouchee)]);
    await assert.rejects(
      () => client.submitVouch({
        voucherId: v.id,
        voucherPrivateKey: voucher.privateKey,
        vouchedId: u.id,
        stakePercent: 10,
      }),
      // 400, not 401: the v2 request signature and the signed vouch op both
      // verified, and the node refused only because the voucher holds nothing.
      (err: unknown) => err instanceof SDKError && err.httpStatus === 400 && err.code === 'OP_NOT_APPLICABLE',
    );
  });

  it('v0.3 submitVouch with a wrong private key fails authMiddleware (401)', async () => {
    const { SDKError } = await import('../src/index.js');
    const client = new AlignmentEconomyClient({ baseUrl });
    const voucher = generateKeyPair();
    const wrongKey = generateKeyPair();
    const vouchee = generateKeyPair();
    const [v, u] = await Promise.all([register(client, voucher), register(client, vouchee)]);
    await assert.rejects(
      () => client.submitVouch({
        voucherId: v.id,
        voucherPrivateKey: wrongKey.privateKey,
        vouchedId: u.id,
        stakePercent: 10,
      }),
      (err: unknown) => err instanceof SDKError && err.httpStatus === 401,
    );
  });

  it('the node reports the network id signatures must name', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const id = await client.getNetworkId();
    assert.equal(typeof id, 'string');
    assert.ok(id.length > 0);
    const status = await client.getStatus();
    assert.equal(status.networkId, id);
  });

  it('ae-request-v3 signing string matches the pinned vector shared with ae-node and the apps', () => {
    // Same vector as ae-app/src/lib/request-signing.test.ts and
    // ae-node/tests/request-auth-v2.test.ts. If one side changes, all must.
    const input = {
      networkId: 'ae-local',
      genesisHash: 'f'.repeat(64),
      method: 'post',
      path: '/api/v1/contacts?x=1',
      accountId: 'a'.repeat(40),
      timestamp: 1700000000,
      nonce: '0'.repeat(32),
      payload: { b: 1, a: { d: [1, 'x', null], c: 'é' }, skip: undefined },
    };
    assert.equal(
      requestSigningString(input),
      'ae-request-v3\nae-local\n' + 'f'.repeat(64) + '\nPOST\n/api/v1/contacts?x=1\n' + 'a'.repeat(40) +
        '\n1700000000\n' + '0'.repeat(32) +
        '\nd3617964674fe7c3c47bdb6e8f5d840201a5a2e0876b052752afd064d5f533ae',
    );
    const kp = generateKeyPair();
    const sig = signRequest(input, kp.privateKey);
    assert.equal(
      ml_dsa65.verify(hexToBytes(sig), new TextEncoder().encode(requestSigningString(input)), hexToBytes(kp.publicKey)),
      true,
    );
  });

  it('signTransaction signs the ae-tx-v3 bytes the node verifies', () => {
    const sender = generateKeyPair();
    const recipient = generateKeyPair();
    const senderId = deriveAccountId(sender.publicKey);
    const recipientId = deriveAccountId(recipient.publicKey);
    const amountBaseUnits = 100_00000000n;

    const { timestamp, signature } = signTransaction({
      from: senderId,
      to: recipientId,
      amountBaseUnits,
      pointType: 'earned',
      privateKey: sender.privateKey,
      domain: { networkId: 'ae-local', genesisHash: 'f'.repeat(64) },
    });

    // Re-derive what the server actually verifies against and confirm the sig
    // checks out. This must mirror ae-node/src/core/transaction.ts, which
    // builds { from, to, amount, pointType, isInPerson, recipientIsHuman, memo }
    // before calling verifyPayload.
    //
    // This literal previously omitted recipientIsHuman, matching the SDK's own
    // (wrong) payload rather than the node's. Both sides of the assertion were
    // wrong in the same way, so it passed while every real send failed with
    // 400 INVALID_SIGNATURE. Keep this in sync with the NODE, never with
    // signTransaction — asserting the SDK against itself proves nothing.
    //
    // The bytes are written out by hand from the protocol format
    // (ae-tx-v3 \n networkId \n genesisHash \n JSON payload \n timestamp) rather than
    // through the SDK's own transactionSigningString, for the same reason.
    const payload = {
      from: senderId,
      to: recipientId,
      amount: amountBaseUnits.toString(),
      pointType: 'earned' as const,
      isInPerson: false,
      recipientIsHuman: false,
      memo: '',
    };
    const message = `ae-tx-v3\nae-local\n${'f'.repeat(64)}\n${JSON.stringify(payload)}\n${timestamp}`;
    const enc = (m: string) => new TextEncoder().encode(m);
    assert.equal(ml_dsa65.verify(hexToBytes(signature), enc(message), hexToBytes(sender.publicKey)), true);
    // Bound to the network: the same payment for another network fails.
    const otherNet = `ae-tx-v3\nae-mainnet\n${'f'.repeat(64)}\n${JSON.stringify(payload)}\n${timestamp}`;
    assert.equal(ml_dsa65.verify(hexToBytes(signature), enc(otherNet), hexToBytes(sender.publicKey)), false);
    // And to the chain: same network id, another genesis (a restarted chain) fails.
    const otherChain = `ae-tx-v3\nae-local\n${'e'.repeat(64)}\n${JSON.stringify(payload)}\n${timestamp}`;
    assert.equal(ml_dsa65.verify(hexToBytes(signature), enc(otherChain), hexToBytes(sender.publicKey)), false);
    // And no longer the old untagged format.
    assert.equal(verifyPayload(payload, timestamp, signature, sender.publicKey), false);
  });

  it('founder ceremony: the node makes and keeps its keys, the spec is built from public keys', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    const nodeKeys = await client.createValidatorKeys();
    assert.deepEqual(Object.keys(nodeKeys).sort(), ['nodePublicKey', 'vrfPublicKey']);
    // The private halves stayed in the node's key file.
    assert.deepEqual(readdirSync(validatorKeyDir), [`${nodeKeys.nodePublicKey}.json`]);

    const wallet = generateKeyPair(); // the founder's own wallet key, never sent
    const out = await client.generateGenesis({
      networkId: 'ae-sdk-smoke',
      validators: [{ name: 'alice', accountPublicKey: wallet.publicKey, ...nodeKeys }],
    });
    assert.equal(out.spec.networkId, 'ae-sdk-smoke');
    assert.equal(out.spec.accounts[0].publicKey, wallet.publicKey);
    assert.match(out.specHash, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(out), /private|secret/i);
  });

  it('founder ceremony: the old request for server-made keystores is refused', async () => {
    const client = new AlignmentEconomyClient({ baseUrl });
    await assert.rejects(
      () => client.generateGenesis({ networkId: 'ae-sdk-smoke', validatorCount: 2 } as never),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, 'KEYS_STAY_WITH_THEIR_OWNERS');
        return true;
      },
    );
  });
});
