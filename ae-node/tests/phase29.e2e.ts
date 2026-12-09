// Phase 29: consensus wiring at the AENode level.
//
// AENode always runs BFTConsensus and threads the validator set through
// ChainSync so cert checks fire on incoming blocks. This suite exercises the
// wiring at the unit level (without a full WebSocket round-trip).
//
// Verified:
//   1. AENode builds BFTConsensus over the supplied validator set.
//   2. The local node counts as a validator only when its account is active
//      AND the registered node key is this node's key.
//   3. An observer (no local account) is never a validator or proposer.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount } from '../src/core/account.js';
import { createGenesisBlock } from '../src/core/block.js';
import { AENode } from '../src/network/node.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import { PRECISION } from '../src/core/constants.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  return db;
}

function pts(n: number): bigint {
  return BigInt(Math.round(n * Number(PRECISION)));
}

function setupValidatorSet(): {
  db: DatabaseSync;
  set: SqliteValidatorSet;
  accountId: string;
  identity: ReturnType<typeof generateNodeIdentity>;
} {
  const db = freshDb();
  const acct = createAccount(db, 'individual', 1, 100);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(
    pts(500).toString(),
    acct.account.id,
  );
  const identity = generateNodeIdentity();
  registerValidator(db, {
    accountId: acct.account.id,
    nodePublicKey: identity.publicKey,
    vrfPublicKey: Ed25519VrfProvider.generateKeyPair().publicKey,
    stake: pts(200),
  });
  return { db, set: new SqliteValidatorSet(db), accountId: acct.account.id, identity };
}

describe('Phase 29: consensus wiring at AENode', () => {
  // Every node runs BFT. The single-authority engine was removed in
  // December 2026; these tests pin what replaced its roles.

  it('builds BFTConsensus with the provided validator set', () => {
    const env = setupValidatorSet();
    const node = new AENode(env.db, {
      nodeId: env.accountId,
      genesisHash: 'g',
      networkId: 'ae-test',
      p2pPort: 0,
      identity: env.identity,
      validatorSet: env.set,
      localAccountId: env.accountId,
    });
    assert.ok(node.consensus instanceof BFTConsensus);
    assert.equal(node.consensus.isLocalValidator(), true); // we're in the validator set
    assert.equal(node.consensus.quorumSize(), 1); // single-validator set
    assert.equal(node.getStatus().isValidator, true);
  });

  it("uses the local node's publicKey as the validator key", () => {
    const env = setupValidatorSet();
    const node = new AENode(env.db, {
      nodeId: env.accountId,
      genesisHash: 'g',
      networkId: 'ae-test',
      p2pPort: 0,
      identity: env.identity,
      validatorSet: env.set,
      localAccountId: env.accountId,
    });
    assert.ok(node.consensus instanceof BFTConsensus);
    if (node.consensus instanceof BFTConsensus) {
      const validators = node.consensus.listValidators();
      assert.equal(validators.length, 1);
      assert.equal(validators[0].nodePublicKey, env.identity.publicKey);
    }
  });

  it('an observer (no local account) follows without being a validator or proposer', () => {
    const env = setupValidatorSet();
    const node = new AENode(env.db, {
      nodeId: 'observer-1',
      genesisHash: 'g',
      networkId: 'ae-test',
      p2pPort: 0,
      identity: generateNodeIdentity(),
      validatorSet: env.set,
    });
    assert.equal(node.consensus.isLocalValidator(), false);
    assert.equal(node.consensus.canProduceBlock(), false);
    assert.equal(node.consensus.getNextProposerId(), env.accountId);
    assert.equal(node.getStatus().isValidator, false);
  });

  it('a local accountId that is not in the validator set is not a validator', () => {
    const env = setupValidatorSet();
    // Local node uses a different identity than what was registered.
    const node = new AENode(env.db, {
      nodeId: 'candidate',
      genesisHash: 'g',
      networkId: 'ae-test',
      p2pPort: 0,
      identity: generateNodeIdentity(),
      validatorSet: env.set,
      localAccountId: 'candidate-account', // not in validator set
    });
    assert.equal(node.consensus.isLocalValidator(), false);
    assert.equal(node.consensus.canProduceBlock(), false);
  });

  it('a registered account whose node key does not match ours is not a validator here', () => {
    const env = setupValidatorSet();
    const node = new AENode(env.db, {
      nodeId: env.accountId,
      genesisHash: 'g',
      networkId: 'ae-test',
      p2pPort: 0,
      identity: generateNodeIdentity(), // not the registered key
      validatorSet: env.set,
      localAccountId: env.accountId,
    });
    assert.equal(node.consensus.isLocalValidator(), false);
    assert.equal(node.consensus.canProduceBlock(), false);
  });
});
