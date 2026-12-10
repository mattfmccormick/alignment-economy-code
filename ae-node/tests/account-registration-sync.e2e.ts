// A brand-new node syncing from scratch learns accounts from the chain.
//
// Before accounts rode blocks, a node that was not online when an account was
// created had no row for it, and the first block paying that account threw
// "Replay: recipient account not found" during catch-up. A new node could
// never join a network that had gained a member after genesis.
//
// Here, with real runners over real sockets:
//   1. validator-1 runs a one-validator network.
//   2. alice registers through validator-1's API, with proof of work and her
//      own signature, exactly as the wallet does. The API answers "pending";
//      the account appears once a block carries it.
//   3. validator-1 pays alice in a LATER block.
//   4. A fresh observer, started only now from the same genesis, syncs the
//      whole chain and ends up holding alice's account and balance.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

import { AENodeRunner } from '../src/node/runner.js';
import { buildGenesisSet, writeGenesisSet } from '../src/node/genesis-init.js';
import { getAccount } from '../src/core/account.js';
import { getLatestBlock } from '../src/core/block.js';
import { generateKeyPair, signTransactionPayload } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { signAccountRegistration } from '../src/core/account-registration.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
import type { AENodeConfig } from '../src/node/config.js';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function httpJson(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const bodyStr = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      `http://127.0.0.1:${port}${path}`,
      { method, headers: bodyStr ? { 'Content-Type': 'application/json' } : {} },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try { resolve({ status: res.statusCode!, data: JSON.parse(data) }); } catch { resolve({ status: res.statusCode!, data }); }
        });
      },
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function config(dir: string, extra: Partial<AENodeConfig>): AENodeConfig {
  return {
    nodeId: 'unset',
    apiPort: 0,
    p2pPort: 0,
    apiHost: '127.0.0.1',
    p2pHost: '127.0.0.1',
    dbPath: join(dir, 'node.db'),
    nodeKeyPath: join(dir, 'node-key.json'),
    seedNodes: [],
    maxPeers: 5,
    blockIntervalMs: 200,
    bftStartupDelayMs: 0,
    logLevel: 'error',
    ...extra,
  } as AENodeConfig;
}

describe('a fresh node syncs accounts registered on chain', () => {
  const dirs: string[] = [];
  const runners: AENodeRunner[] = [];

  afterEach(async () => {
    for (const r of runners.splice(0)) {
      try { r.stop(); } catch { /* already stopped */ }
    }
    await wait(50);
    for (const d of dirs.splice(0)) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows file locks */ }
    }
  });

  it('applies a payment to an account that a block registered earlier', async () => {
    resetRateLimits();
    const set = buildGenesisSet({
      networkId: 'ae-test',
      validatorCount: 1,
      names: ['validator-1'],
      initialEarnedDisplay: 5000,
      stakeDisplay: 200,
    });
    const genesisDir = mkdtempSync(join(tmpdir(), 'acct-sync-genesis-'));
    const vDir = mkdtempSync(join(tmpdir(), 'acct-sync-v1-'));
    const oDir = mkdtempSync(join(tmpdir(), 'acct-sync-observer-'));
    dirs.push(genesisDir, vDir, oDir);
    const { specPath } = writeGenesisSet(genesisDir, set);
    const ks = set.keystores[0];
    writeFileSync(join(vDir, 'node-key.json'), JSON.stringify(ks), { mode: 0o600 });

    const validator = new AENodeRunner(
      config(vDir, { nodeId: ks.accountId, bftLocalAccountId: ks.accountId, genesisConfigPath: specPath }),
    );
    runners.push(validator);
    validator.start();
    await validator.waitForReady();
    const api = validator.getApiPort();
    const vdb = validator.getDb();

    // ── alice registers the way the wallet does ─────────────────────────
    const status = await httpJson(api, 'GET', '/api/v1/status');
    assert.equal(status.data.networkId, 'ae-test');
    const { powBits } = status.data.accountRegistration;
    assert.equal(powBits, 20, 'the production default');
    const alice = generateKeyPair();
    assert.match(status.data.genesisHash, /^[0-9a-f]{64}$/, 'the chain the registration is signed for');
    const reg = signAccountRegistration({
      domain: { networkId: status.data.networkId, genesisHash: status.data.genesisHash },
      publicKey: alice.publicKey,
      privateKey: alice.privateKey,
      powBits,
    });
    const posted = await httpJson(api, 'POST', '/api/v1/accounts', {
      type: 'individual', publicKey: alice.publicKey, nonce: reg.nonce, signature: reg.signature,
    });
    assert.equal(posted.status, 202, JSON.stringify(posted.data));
    assert.equal(posted.data.data.pending, true);

    await until('alice to be registered by a block', async () => (await httpJson(api, 'GET', `/api/v1/accounts/${reg.accountId}`)).status === 200);
    const registeredAt = (vdb.prepare(
      "SELECT number FROM blocks WHERE account_registrations LIKE '%' || ? || '%'",
    ).get(reg.accountId) as { number: number }).number;
    assert.ok(registeredAt >= 1);

    // ── validator-1 pays alice in a later block ─────────────────────────
    const amount = 50n * PRECISION;
    const timestamp = Math.floor(Date.now() / 1000);
    const internal = {
      from: ks.accountId, to: reg.accountId, amount: amount.toString(), pointType: 'earned' as const,
      isInPerson: false, recipientIsHuman: false, memo: '',
    };
    const signature = signTransactionPayload(internal, timestamp, ks.account.privateKey, chainDomain(validator.getDb()));
    const paid = await httpJson(api, 'POST', '/api/v1/transactions', {
      accountId: ks.accountId, timestamp, signature,
      payload: { to: reg.accountId, amount: amount.toString(), pointType: 'earned', isInPerson: false, recipientIsHuman: false, memo: '' },
    });
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    const txId = paid.data.data.transaction.id as string;
    await until('the payment to commit', () => {
      const row = vdb.prepare('SELECT block_number FROM transactions WHERE id = ?').get(txId) as { block_number: number | null } | undefined;
      return !!row?.block_number;
    });
    const paidAt = (vdb.prepare('SELECT block_number FROM transactions WHERE id = ?').get(txId) as { block_number: number }).block_number;
    assert.ok(paidAt > registeredAt, `payment block ${paidAt} comes after registration block ${registeredAt}`);
    const aliceOnValidator = getAccount(vdb, reg.accountId)!;
    assert.ok(aliceOnValidator.earnedBalance > 0n);

    // ── a fresh observer joins now and syncs from block 0 ───────────────
    const observer = new AENodeRunner(
      config(oDir, {
        nodeId: 'observer-1',
        genesisConfigPath: specPath,
        seedNodes: [{ host: '127.0.0.1', port: validator.getP2PPort() }],
      }),
    );
    runners.push(observer);
    observer.start();
    await observer.waitForReady();
    const odb = observer.getDb();
    assert.equal(getAccount(odb, reg.accountId), null, 'the observer starts without alice');

    await until('the observer to sync past the payment block', () => (getLatestBlock(odb)?.number ?? 0) >= paidAt, 90_000);

    const aliceOnObserver = getAccount(odb, reg.accountId);
    assert.ok(aliceOnObserver, 'the observer learned alice from the chain');
    assert.equal(aliceOnObserver.publicKey, alice.publicKey);
    assert.equal(aliceOnObserver.joinedDay, aliceOnValidator.joinedDay);
    assert.equal(aliceOnObserver.createdAt, aliceOnValidator.createdAt);
    assert.equal(aliceOnObserver.earnedBalance, getAccount(vdb, reg.accountId)!.earnedBalance);
    const h = paidAt;
    const hashAt = (db: typeof vdb) => (db.prepare('SELECT hash FROM blocks WHERE number = ?').get(h) as { hash: string }).hash;
    assert.equal(hashAt(odb), hashAt(vdb), 'same chain');
  });
});
