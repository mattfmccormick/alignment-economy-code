// Applying a genesis spec is all or nothing (December 2026 recovery review,
// item 10).
//
// applyGenesisSpec wrote the genesis block, the params, the accounts and the
// validators one statement at a time. A crash or an error part way through
// left a genesis block with half its accounts, and the next start saw the
// block, took genesis as done, and ran a chain whose state no other node had.
// Now every write is one transaction: a failure leaves an empty database and
// the next start applies the spec again from the beginning.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { initializeSchema } from '../src/db/schema.js';
import { applyGenesisSpec, type GenesisSpec } from '../src/node/genesis-config.js';
import { getLatestBlock } from '../src/core/block.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { stateChainNetwork, openStateChainNode } from './helpers/state-chain.js';

function emptyDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  return db;
}

const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('applying a genesis spec is all or nothing', () => {
  it('a failure part way through (the last validator cannot stake) leaves an empty database', () => {
    const { spec } = stateChainNetwork({
      networkId: 'ae-test-genesis-atomic',
      genesisTimestamp: Math.floor(Date.now() / 1000) - 600,
      validatorCount: 3,
    });
    // Built in memory, past the file checks: the third validator stakes more
    // than it holds, so registering it fails after the block, the params, the
    // accounts and the first two validators were written.
    const broken = JSON.parse(JSON.stringify(spec)) as GenesisSpec;
    const third = broken.accounts.filter((a) => a.validator)[2];
    third.validator!.stake = (BigInt(third.earnedBalance) + 1n).toString();

    const db = emptyDb();
    const emptyRoot = computeStateRoot(db);
    assert.throws(() => applyGenesisSpec(db, broken), /Insufficient earned balance to stake/);
    assert.equal(getLatestBlock(db), null, 'no genesis block left behind');
    assert.equal(count(db, 'accounts'), 0);
    assert.equal(count(db, 'validators'), 0);
    assert.equal(computeStateRoot(db), emptyRoot, 'nothing at all was written');

    // The next start applies the (fixed) spec from the beginning and ends in
    // exactly the state of a node that never failed.
    applyGenesisSpec(db, spec);
    assert.equal(computeStateRoot(db), computeStateRoot(openStateChainNode(spec)));
    assert.equal(count(db, 'validators'), 3);
  });
});
