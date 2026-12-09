// Phase 66: founder routes. The desktop wallet runs a genesis ceremony from
// the API instead of the `npm run genesis:init` CLI.
//
// The route used to generate every validator's keys on the server and return
// them, private halves included, over HTTP. Now no private key leaves the
// program that uses it:
//   - each validator's wallet makes its own account key and shares only the
//     public key;
//   - each validator's own node makes its node identity and VRF keys
//     (POST /founder/validator-keys), keeps them in a key file the runner can
//     load as AE_NODE_KEY_PATH, and returns only the public keys;
//   - POST /founder/generate-genesis builds the public spec from those public
//     keys.
//
// What this phase tests:
//   - Happy path end to end: two nodes each make their keys, the founder
//     builds the spec, the spec hash matches genesisSpecHash, the spec loads,
//     and each key file is a node identity the runner can read whose public
//     key is the one in the spec.
//   - No response carries a private key.
//   - A request that tries to get keys made (the old validatorCount shape) or
//     that carries a private key is refused, with no key in the reply.
//   - Bad public keys, duplicates, and bad network ids are refused.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createApp } from '../src/api/server.js';
import { defaultValidatorKeyDir } from '../src/api/routes/founder.js';
import { genesisSpecHash, validateGenesisSpec } from '../src/node/genesis-config.js';
import { MAX_LOCAL_VALIDATOR_KEY_FILES } from '../src/node/genesis-init.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { loadOrCreateNodeIdentity, signNodeMessage, verifyNodeMessage } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'phase66-'));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function freshDb(path = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

async function withServer<T>(
  db: DatabaseSync,
  opts: Parameters<typeof createApp>[1],
  fn: (port: number) => Promise<T>,
): Promise<T> {
  const server: Server = createServer(createApp(db, opts));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    return await fn((server.address() as { port: number }).port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

async function post(port: number, path: string, body: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/founder/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}

/** True if any key in the value names a private or secret key. */
function mentionsPrivateKey(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([k, v]) => /private|secret/i.test(k) || mentionsPrivateKey(v));
}

interface Card { name: string; accountPublicKey: string; nodePublicKey: string; vrfPublicKey: string }

/** What one validator brings to the ceremony: its wallet's key plus its own node's keys. */
async function validatorFromOwnNode(name: string, keyDir: string) {
  const wallet = generateKeyPair(); // made by this validator's wallet, kept there
  const db = freshDb();
  const res = await withServer(db, { validatorKeyDir: keyDir }, (port) => post(port, 'validator-keys', {}));
  db.close();
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(Object.keys(res.json.data).sort(), ['nodePublicKey', 'vrfPublicKey']);
  const card: Card = { name, accountPublicKey: wallet.publicKey, ...res.json.data };
  return { wallet, card };
}

describe('Phase 66: founder routes keep private keys where they are used', () => {
  it('happy path: each node makes its own keys, the founder builds a spec from public keys only', async () => {
    const aliceDir = tempDir();
    const bobDir = tempDir();
    const alice = await validatorFromOwnNode('alice', aliceDir);
    const bob = await validatorFromOwnNode('bob', bobDir);

    const db = freshDb();
    const res = await withServer(db, {}, (port) =>
      post(port, 'generate-genesis', { networkId: 'ae-devnet-test', validators: [alice.card, bob.card] }),
    );
    db.close();
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.json.data).sort(), ['spec', 'specHash']);
    assert.equal(mentionsPrivateKey(res.json), false);

    // The hash the wallet shows for the out-of-band check is the canonical one.
    const spec = validateGenesisSpec(res.json.data.spec);
    assert.equal(res.json.data.specHash, genesisSpecHash(spec));
    assert.equal(spec.networkId, 'ae-devnet-test');
    assert.deepEqual(
      spec.accounts.map((a) => deriveAccountId(a.publicKey)),
      [alice, bob].map((v) => deriveAccountId(v.wallet.publicKey)),
    );

    // Each node holds exactly one key file, and it is what the runner loads as
    // AE_NODE_KEY_PATH: a node identity whose public key is the one in the spec,
    // plus the VRF keys matching the spec's VRF public key.
    const pairs = [
      { v: alice, dir: aliceDir, acct: spec.accounts[0] },
      { v: bob, dir: bobDir, acct: spec.accounts[1] },
    ];
    for (const { v, dir, acct } of pairs) {
      const files = readdirSync(dir);
      assert.deepEqual(files, [`${v.card.nodePublicKey}.json`]);
      const keyPath = join(dir, files[0]);
      const identity = loadOrCreateNodeIdentity(keyPath);
      assert.equal(identity.publicKey, acct.validator!.nodePublicKey);
      assert.ok(verifyNodeMessage(identity.publicKey, 'hello', signNodeMessage(identity.secretKey, 'hello')));
      const file = JSON.parse(readFileSync(keyPath, 'utf8'));
      assert.equal(file.vrf.publicKey, acct.validator!.vrfPublicKey);
      assert.equal(Ed25519VrfProvider.derivePublicKey(file.vrf.secretKey), file.vrf.publicKey);
      // No account key on the node: that stays in the wallet.
      assert.equal(file.account, undefined);
      if (process.platform !== 'win32') assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    }
  });

  it('keeps key files next to the database by default, and refuses on an in-memory node with no folder', async () => {
    const dir = tempDir();
    const db = freshDb(join(dir, 'ae-node.db'));
    assert.equal(defaultValidatorKeyDir(db), join(dir, 'validator-keys'));
    const made = await withServer(db, {}, (port) => post(port, 'validator-keys', {}));
    db.close();
    assert.equal(made.status, 200, made.text);
    assert.deepEqual(readdirSync(join(dir, 'validator-keys')), [`${made.json.data.nodePublicKey}.json`]);

    const mem = freshDb();
    assert.equal(defaultValidatorKeyDir(mem), null);
    const refused = await withServer(mem, {}, (port) => post(port, 'validator-keys', {}));
    mem.close();
    assert.equal(refused.status, 503);
    assert.equal(refused.json.error.code, 'NO_KEY_FOLDER');
  });

  it('refuses the old request that asked the node to make every validator\'s keys, and returns no key', async () => {
    const db = freshDb();
    for (const body of [
      { networkId: 'ae-devnet-old', validatorCount: 3, names: ['alice', 'bob', 'carol'] },
      { networkId: 'ae-devnet-old', validatorCount: 2 },
      { networkId: 'ae-devnet-old' },
    ]) {
      const res = await withServer(db, {}, (port) => post(port, 'generate-genesis', body));
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.success, false);
      assert.ok(['KEYS_STAY_WITH_THEIR_OWNERS', 'INVALID_VALIDATORS'].includes(res.json.error.code), res.text);
      assert.equal(res.json.data, undefined);
      assert.equal(mentionsPrivateKey(res.json), false);
      assert.doesNotMatch(res.text, /[0-9a-f]{64}/, 'no key material in the reply');
    }
    db.close();
  });

  it('refuses a request that carries a private key, anywhere in the body', async () => {
    const dir = tempDir();
    const alice = await validatorFromOwnNode('alice', dir);
    const db = freshDb();
    for (const body of [
      { networkId: 'ae-devnet-leak', validators: [{ ...alice.card, accountPrivateKey: alice.wallet.privateKey }] },
      { networkId: 'ae-devnet-leak', validators: [alice.card], keystores: [{ secretKey: 'ab'.repeat(32) }] },
      { networkId: 'ae-devnet-leak', validators: [{ ...alice.card, vrf: { secretKey: 'cd'.repeat(32) } }] },
    ]) {
      const res = await withServer(db, {}, (port) => post(port, 'generate-genesis', body));
      assert.equal(res.status, 400);
      assert.equal(res.json.error.code, 'PRIVATE_KEY_REFUSED');
      assert.equal(res.json.data, undefined);
      // The reply names where the key was, never the key itself.
      assert.ok(!res.text.includes(alice.wallet.privateKey.slice(0, 64)));
      assert.ok(!res.text.includes('ab'.repeat(32)) && !res.text.includes('cd'.repeat(32)));
    }
    db.close();
  });

  it('refuses bad or duplicated public keys, bad network ids, and too many validators', async () => {
    const dir = tempDir();
    const alice = await validatorFromOwnNode('alice', dir);
    const bob = await validatorFromOwnNode('bob', dir);
    const db = freshDb();
    const cases: Array<[unknown, string, RegExp?]> = [
      [{ validators: [alice.card] }, 'INVALID_NETWORK_ID'],
      [{ networkId: 'AE-DEVNET', validators: [alice.card] }, 'INVALID_NETWORK_ID'],
      [{ networkId: 'ae-devnet-x', validators: [] }, 'INVALID_VALIDATORS'],
      [{ networkId: 'ae-devnet-x', validators: [{ ...alice.card, name: ' ' }] }, 'INVALID_VALIDATORS'],
      [{ networkId: 'ae-devnet-x', validators: [{ ...alice.card, accountPublicKey: 'ab'.repeat(32) }] }, 'GENESIS_BUILD_FAILED', /ML-DSA-65/],
      [{ networkId: 'ae-devnet-x', validators: [{ ...alice.card, nodePublicKey: 'zz' }] }, 'GENESIS_BUILD_FAILED', /nodePublicKey/],
      [{ networkId: 'ae-devnet-x', validators: [alice.card, { ...bob.card, name: 'alice' }] }, 'GENESIS_BUILD_FAILED', /duplicate name/],
      [{ networkId: 'ae-devnet-x', validators: [alice.card, { ...bob.card, nodePublicKey: alice.card.nodePublicKey }] }, 'GENESIS_BUILD_FAILED', /duplicate nodePublicKey/],
      [{ networkId: 'ae-devnet-x', validators: [alice.card, { ...bob.card, accountPublicKey: alice.card.accountPublicKey }] }, 'GENESIS_BUILD_FAILED', /duplicate/],
      [{ networkId: 'ae-devnet-x', validators: Array.from({ length: 51 }, () => alice.card) }, 'VALIDATOR_COUNT_TOO_LARGE'],
    ];
    for (const [body, code, message] of cases) {
      const res = await withServer(db, {}, (port) => post(port, 'generate-genesis', body));
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 120));
      assert.equal(res.json.error.code, code, res.text.slice(0, 300));
      if (message) assert.match(res.json.error.message, message);
    }
    db.close();
  });

  it('stops making key files past the cap', async () => {
    const dir = tempDir();
    for (let i = 0; i < MAX_LOCAL_VALIDATOR_KEY_FILES; i++) writeFileSync(join(dir, `old-${i}.json`), '{}');
    const db = freshDb();
    const res = await withServer(db, { validatorKeyDir: dir }, (port) => post(port, 'validator-keys', {}));
    db.close();
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, 'TOO_MANY_KEY_FILES');
    assert.equal(readdirSync(dir).length, MAX_LOCAL_VALIDATOR_KEY_FILES);
  });
});
