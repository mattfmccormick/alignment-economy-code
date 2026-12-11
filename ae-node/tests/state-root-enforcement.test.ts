// The state root is enforced: on the vote gate, on the commit path and on
// catch-up sync.
//
//   - A validator whose state differs from the proposer's (here: one extra row
//     in the miners table) votes NIL, and says which table differs.
//   - A block that commits anyway (three of four validators agreed) stops a
//     node whose state differs: fail-stop, nothing applied, the error names
//     the height and the table.
//   - Catch-up sync refuses a block whose parent root does not match its own
//     replay, and refuses a block with no root at all, writing nothing.
//   - The root is in the block hash: change it and the hash no longer matches.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { computeBlockHash, getLatestBlock, blockStore } from '../src/core/block.js';
import { selectProposer } from '../src/core/consensus/proposer-selection.js';
import { checkBlockContentIntegrity, type IncomingBlockPayload } from '../src/network/block-validator.js';
import {
  computeStateRoot,
  computeStateTableDigests,
  stateRootFromTableDigests,
  StateRootMismatchError,
  type StateTableDigests,
} from '../src/core/state-root.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { makeValidator, freshValidatorDb, type TestValidator } from './helpers/bft-chain.js';
import { ManualClock, BusPeer, addValidator, candidatePayload, proposalFrom, voteFrom } from './helpers/consensus-harness.js';
import { blockSeed } from '../src/core/consensus/block-vrf.js';

const producers: BftBlockProducer[] = [];
afterEach(() => {
  for (const p of producers) p.stop();
  producers.length = 0;
});

/**
 * The per-table digests and root this database would have with one more
 * miner: the state of a node whose miners table differs. Nothing is kept.
 */
function digestsWithExtraMiner(db: DatabaseSync, accountId: string): { root: string; tables: StateTableDigests } {
  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO miners (id, account_id, tier, is_active, registered_at) VALUES ('miner-x', ?, 1, 1, 1700000000)`,
    ).run(accountId);
    const tables = computeStateTableDigests(db);
    return { root: stateRootFromTableDigests(tables)!, tables };
  } finally {
    db.exec('ROLLBACK');
  }
}

/** Block 1 built by a proposer holding `parent` as its state. */
function block1(db: DatabaseSync, parent: { root: string; tables?: StateTableDigests } | null): IncomingBlockPayload {
  const genesis = getLatestBlock(db)!;
  const p = candidatePayload({ number: 1, previousHash: genesis.hash, day: 1, parentStateRoot: parent?.root ?? null, proveOn: db });
  return parent?.tables ? { ...p, parentStateTables: parent.tables } : p;
}

/** `count` validators in one database; `local` is never the round-0 proposer at height 1. */
function network(count: number) {
  const vs: TestValidator[] = Array.from({ length: count }, (_, i) => makeValidator(`validator-${i + 1}`));
  const { db, set } = freshValidatorDb(vs[0]);
  for (const v of vs.slice(1)) addValidator(db, v);
  const proposerId = selectProposer(set.listActive(), 1, blockSeed(getLatestBlock(db)!), 0)!.accountId;
  const proposer = vs.find((v) => v.accountId === proposerId)!;
  const local = vs.find((v) => v.accountId !== proposerId)!;
  const others = vs.filter((v) => v !== local);
  const peer = new BusPeer();
  const failures: unknown[] = [];
  const producer = new BftBlockProducer({
    db,
    peerManager: peer.asPeerManager(),
    validatorSet: set,
    localValidator: { accountId: local.accountId, publicKey: local.identity.publicKey, secretKey: local.identity.secretKey, vrfSecretKey: local.vrfSecretKey },
    day: 1,
    clock: new ManualClock(),
    startupDelayMs: 0,
    onApplyFailed: (_h, _hash, err) => failures.push(err),
  });
  producers.push(producer);
  producer.start();
  // Votes and proposals are signed for this chain (network id / genesis hash).
  const dom = chainDomainFor(db);
  return { db, set, vs, proposer, local, others, peer, producer, failures, dom };
}

const gate = (p: BftBlockProducer, hash: string) =>
  (p as unknown as { validateStashedBlock(h: string): { valid: boolean; error?: string } }).validateStashedBlock(hash);

describe('state root on the vote gate', () => {
  it('votes NIL when the proposer\'s miners table differs from this node\'s, naming the table', () => {
    const { db, proposer, peer, producer, dom } = network(2);
    const drifted = block1(db, digestsWithExtraMiner(db, proposer.accountId));
    peer.deliverBlock(drifted, proposer.accountId, proposer.identity.publicKey);
    assert.ok(producer.hasStashed(drifted.hash), 'the block is well formed, so it is stashed');

    const verdict = gate(producer, drifted.hash);
    assert.equal(verdict.valid, false);
    assert.match(verdict.error ?? '', /State fingerprint mismatch at height 1/);
    assert.match(verdict.error ?? '', /"miners"/);

    peer.deliverProposal(proposalFrom(proposer, 1, 0, drifted.hash, dom));
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, null, 'NIL, not a vote for the block');
  });

  it('votes for the same block built on the state this node holds', () => {
    const { db, proposer, peer, producer, dom } = network(2);
    const honest = block1(db, { root: computeStateRoot(db), tables: computeStateTableDigests(db) });
    peer.deliverBlock(honest, proposer.accountId, proposer.identity.publicKey);
    assert.equal(gate(producer, honest.hash).valid, true);
    peer.deliverProposal(proposalFrom(proposer, 1, 0, honest.hash, dom));
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, honest.hash);
  });

  it('votes NIL on a block that carries no root', () => {
    const { db, proposer, peer, producer } = network(2);
    const bare = block1(db, null);
    peer.deliverBlock(bare, proposer.accountId, proposer.identity.publicKey);
    const verdict = gate(producer, bare.hash);
    assert.equal(verdict.valid, false);
    assert.match(verdict.error ?? '', /carries no state fingerprint/);
  });
});

describe('state root on the commit path', () => {
  it('stops this node when the network commits a block built on state it does not hold', () => {
    // Four validators: three precommits are a quorum without this node.
    const { db, others, proposer, peer, producer, failures, dom } = network(4);
    const rootBefore = computeStateRoot(db);
    const drifted = block1(db, digestsWithExtraMiner(db, proposer.accountId));
    peer.deliverBlock(drifted, proposer.accountId, proposer.identity.publicKey);
    peer.deliverProposal(proposalFrom(proposer, 1, 0, drifted.hash, dom));
    for (const v of others) peer.deliverVote(voteFrom(v, 'prevote', 1, 0, drifted.hash, dom));
    for (const v of others) peer.deliverVote(voteFrom(v, 'precommit', 1, 0, drifted.hash, dom));

    assert.equal(failures.length, 1, 'the commit failed instead of applying');
    const err = failures[0];
    assert.ok(err instanceof StateRootMismatchError, `expected a StateRootMismatchError, got ${String(err)}`);
    assert.equal(err.height, 1);
    assert.equal(err.firstTable, 'miners');
    assert.match(err.message, /height 1/);
    assert.match(err.message, /"miners"/);
    assert.match(err.message, /committed block 1/);
    assert.equal(getLatestBlock(db)!.number, 0, 'nothing applied');
    assert.equal(computeStateRoot(db), rootBefore, 'state untouched');
    assert.equal(producer.hasStashed(drifted.hash), true);
  });
});

describe('state root on catch-up sync', () => {
  it('refuses a block whose parent root differs from its own replay, writing nothing', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const before = computeStateRoot(db);
    const drifted = block1(db, digestsWithExtraMiner(db, v.accountId));
    assert.throws(
      () => applySyncedBlock(db, drifted, set),
      (err: unknown) =>
        err instanceof StateRootMismatchError &&
        err.firstTable === 'miners' &&
        /Catch-up sync refused block 1/.test(err.message),
    );
    assert.equal(getLatestBlock(db)!.number, 0);
    assert.equal(computeStateRoot(db), before);

    // A stored block has no per-table digests: still refused, table unnamed.
    const { parentStateTables: _t, ...stored } = drifted;
    assert.throws(
      () => applySyncedBlock(db, stored, set),
      (err: unknown) => err instanceof StateRootMismatchError && err.firstTable === null,
    );
  });

  it('refuses a block that carries no root', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    assert.throws(
      () => applySyncedBlock(db, block1(db, null), set),
      (err: unknown) => err instanceof StateRootMismatchError && /carries no state fingerprint/.test(err.message),
    );
    assert.equal(getLatestBlock(db)!.number, 0);
  });

  it('applies the honest block and records the root after it', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const honest = block1(db, { root: computeStateRoot(db) });
    applySyncedBlock(db, honest, set);
    assert.equal(getLatestBlock(db)!.number, 1);
    assert.equal(blockStore(db).findStateRoot(1), computeStateRoot(db));
    assert.equal(getLatestBlock(db)!.parentStateRoot, honest.parentStateRoot, 'the parent root is stored with the block');
  });
});

describe('state root in the block hash', () => {
  it('changes the hash, and a block whose root was swapped fails its integrity check', () => {
    const v = makeValidator('validator-1');
    const { db } = freshValidatorDb(v);
    const root = computeStateRoot(db);
    const honest = block1(db, { root });
    const args = [1, honest.previousHash, honest.timestamp, honest.merkleRoot, 1, null, null, null, null, null, null, null, null, null] as const;
    const vrf = { proposerId: honest.proposerId!, proposerRound: honest.proposerRound!, vrfProof: honest.vrfProof! };
    assert.equal(computeBlockHash(...args, root, null, vrf), honest.hash);
    assert.notEqual(computeBlockHash(...args, root), computeBlockHash(...args, null));
    assert.equal(checkBlockContentIntegrity(honest).valid, true);

    const swapped = { ...honest, parentStateRoot: 'ab'.repeat(32) };
    assert.equal(checkBlockContentIntegrity(swapped).valid, false, 'the root cannot change without the hash');
    const stripped = { ...honest, parentStateRoot: undefined };
    assert.equal(checkBlockContentIntegrity(stripped).valid, false, 'nor be dropped');
    const malformed = { ...honest, parentStateRoot: 'NOT-HEX' };
    const r = checkBlockContentIntegrity(malformed);
    assert.equal(r.valid, false);
    assert.match(r.error ?? '', /parentStateRoot is not a 64-character lowercase hex digest/);
  });
});

describe('schema v29 migration', () => {
  it('adds blocks.parent_state_root to a v28 database', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { initializeSchema, SCHEMA_VERSION } = await import('../src/db/schema.js');
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    db.exec('ALTER TABLE blocks DROP COLUMN parent_state_root; UPDATE schema_version SET version = 28');
    initializeSchema(db);
    const cols = (db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes('parent_state_root'));
    assert.ok(SCHEMA_VERSION >= 29);
    assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION);
    db.close();
  });
});
