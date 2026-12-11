// Phase 33: runner-level consensus integration.
//
// Every node runs BFT: AENodeRunner always constructs a BftBlockProducer.
// A node with a local account votes when that account is an active
// validator; a node without one is an observer that follows and commits.
// An empty database with no genesis file is refused rather than given a
// throwaway chain (the command-line node makes a private one-validator
// network instead, see solo-network.test.ts).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AENodeRunner } from '../src/node/runner.js';
import { generateNodeIdentity, type NodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount } from '../src/core/account.js';
import { createGenesisBlock } from '../src/core/block.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import { PRECISION } from '../src/core/constants.js';
import type { AENodeConfig } from '../src/node/config.js';

function pts(n: number): bigint {
  return BigInt(Math.round(n * Number(PRECISION)));
}

/**
 * Create a temp dir + pre-seed a SQLite DB with one registered validator
 * whose nodePublicKey matches the supplied identity. Returns the dbPath
 * + accountId so the runner can boot against it.
 */
function setupValidatorDb(identity: NodeIdentity): {
  dir: string;
  dbPath: string;
  accountId: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'ae-runner-bft-'));
  const dbPath = join(dir, 'node.db');

  // Initialize the DB with schema, params, validator. Then close so the
  // runner can open it fresh.
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);

  const acct = createAccount(db, 'individual', 1, 100);
  const accountId = 'val-runner-test';
  db.prepare('UPDATE accounts SET id = ? WHERE id = ?').run(accountId, acct.account.id);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(
    pts(500).toString(),
    accountId,
  );
  registerValidator(db, {
    accountId,
    nodePublicKey: identity.publicKey,
    vrfPublicKey: identity.vrf?.publicKey ?? Ed25519VrfProvider.generateKeyPair().publicKey,
    stake: pts(200),
  });
  createGenesisBlock(db);
  db.close();
  return { dir, dbPath, accountId };
}

function baseConfig(dbPath: string): AENodeConfig {
  return {
    nodeId: 'runner-test',
    corsOrigins: [],
    apiPort: 0, // ephemeral
    p2pPort: 0, // ephemeral
    apiHost: '127.0.0.1',
    p2pHost: '127.0.0.1',
    dbPath,
    seedNodes: [],
    maxPeers: 5,
    blockIntervalMs: 10_000,
    logLevel: 'error',
  };
}

describe('Phase 33: Runner-level BFT integration', () => {
  const tempDirs: string[] = [];
  let runners: AENodeRunner[] = [];

  afterEach(() => {
    for (const r of runners) {
      try { r.stop(); } catch {}
    }
    runners = [];
    for (const d of tempDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch {}
    }
    tempDirs.length = 0;
  });

  it('a validator node boots and starts a BftBlockProducer', () => {
    // The key file holds the VRF key pair too: it proves the blocks this node proposes.
    const id = { ...generateNodeIdentity(), vrf: Ed25519VrfProvider.generateKeyPair() };
    const setup = setupValidatorDb(id);
    tempDirs.push(setup.dir);

    // Pre-write the node-key file so the runner picks up the SAME identity
    // that we registered in the validators table. Otherwise loadOrCreateNodeIdentity
    // would generate a new one and BFTConsensus would refuse to act as
    // proposer (registered nodePublicKey != local nodePublicKey).
    const nodeKeyPath = join(setup.dir, 'node-key.json');
    writeFileSync(nodeKeyPath, JSON.stringify(id), { mode: 0o600 });

    const runner = new AENodeRunner({
      ...baseConfig(setup.dbPath),
      // nodeId === bftLocalAccountId (the wire-envelope senderId is what
      // consensus.validateBlockProducer looks up).
      nodeId: setup.accountId,
      bftLocalAccountId: setup.accountId,
      nodeKeyPath,
    });
    runners.push(runner);

    runner.start();

    assert.ok(runner.getBftBlockProducer(), 'every node constructs a BftBlockProducer');
    assert.equal(runner.getP2PNode().consensus.isLocalValidator(), true);
  });

  it('a node with no bftLocalAccountId starts as an observer', () => {
    // The key file holds the VRF key pair too: it proves the blocks this node proposes.
    const id = { ...generateNodeIdentity(), vrf: Ed25519VrfProvider.generateKeyPair() };
    const setup = setupValidatorDb(id);
    tempDirs.push(setup.dir);

    const runner = new AENodeRunner({
      ...baseConfig(setup.dbPath),
      nodeId: 'observer-1',
      // bftLocalAccountId intentionally omitted: follows, never votes
      nodeKeyPath: join(setup.dir, 'observer-key.json'),
    });
    runners.push(runner);

    runner.start();
    assert.ok(runner.getBftBlockProducer(), 'an observer still follows rounds to commit blocks');
    assert.equal(runner.getP2PNode().consensus.isLocalValidator(), false);
    assert.equal(runner.getP2PNode().consensus.canProduceBlock(), false);
  });

  it('nodeId that differs from bftLocalAccountId is refused', () => {
    // The key file holds the VRF key pair too: it proves the blocks this node proposes.
    const id = { ...generateNodeIdentity(), vrf: Ed25519VrfProvider.generateKeyPair() };
    const setup = setupValidatorDb(id);
    tempDirs.push(setup.dir);
    const nodeKeyPath = join(setup.dir, 'node-key.json');
    writeFileSync(nodeKeyPath, JSON.stringify(id), { mode: 0o600 });

    const runner = new AENodeRunner({
      ...baseConfig(setup.dbPath),
      nodeId: 'some-other-name',
      bftLocalAccountId: setup.accountId,
      nodeKeyPath,
    });
    runners.push(runner);
    assert.throws(() => runner.start(), /nodeId must equal bftLocalAccountId/);
  });

  it('an empty database with no genesis file is refused (no throwaway chain)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ae-runner-empty-'));
    tempDirs.push(dir);
    const runner = new AENodeRunner({
      ...baseConfig(join(dir, 'empty.db')),
      nodeKeyPath: join(dir, 'node-key.json'),
    });
    runners.push(runner);
    assert.throws(() => runner.start(), /empty and no genesis file is configured/);
  });

  it('stop() tears down the BFT producer', () => {
    // The key file holds the VRF key pair too: it proves the blocks this node proposes.
    const id = { ...generateNodeIdentity(), vrf: Ed25519VrfProvider.generateKeyPair() };
    const setup = setupValidatorDb(id);
    tempDirs.push(setup.dir);

    const nodeKeyPath = join(setup.dir, 'node-key.json');
    writeFileSync(nodeKeyPath, JSON.stringify(id), { mode: 0o600 });

    const runner = new AENodeRunner({
      ...baseConfig(setup.dbPath),
      nodeId: setup.accountId,
      bftLocalAccountId: setup.accountId,
      nodeKeyPath,
    });
    runners.push(runner);

    runner.start();
    assert.ok(runner.getBftBlockProducer());

    runner.stop();
    assert.equal(
      runner.getBftBlockProducer(),
      null,
      'stop() should null out the BFT producer reference',
    );
    // Don't double-stop in afterEach
    runners.length = 0;
  });
});
