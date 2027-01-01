// Fees must not vanish, and must not be paid twice.
//
// Found on the live two-laptop network: 4.75 points collected across four
// transactions, total_distributed still 0, nothing in any miner's balance. The
// payout was scoped to one block's fees and the pool was a write-only counter.
//
// On the add chain (docs/add-chain-plan.md) the whole undistributed pool moves
// into the finder pot (20%) and the miner pot (80%) every block
// (mining/rewards.ts commitBlockSideEffects); the miner pot is paid once a day
// by the drawing (people/node-bonus.ts, tested in people-pay.test.ts).

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { getFeePool, addToFeePool } from '../src/core/fee-pool.js';
import { commitBlockSideEffects } from '../src/mining/rewards.js';
import { potBalance } from '../src/people/pots.js';
import { PRECISION } from '../src/core/constants.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

const pts = (n: number) => BigInt(Math.round(n * Number(PRECISION)));
const T = 1_790_000_000;

describe('fees: collected fees reach the pots', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = freshDb();
  });

  it('moves the pool into the finder and miner pots', () => {
    addToFeePool(db, pts(5));
    commitBlockSideEffects(db, 1, 'blockhash-1', T);
    assert.equal(potBalance(db, 'finder'), pts(1));
    assert.equal(potBalance(db, 'miner'), pts(4));
    assert.equal(getFeePool(db).currentBalance, 0n, 'the pool must be drawn down');
    assert.equal(getFeePool(db).totalDistributed, pts(5), 'distribution must be recorded');
    db.close();
  });

  it('does not move the same fees twice on later blocks', () => {
    addToFeePool(db, pts(5));
    commitBlockSideEffects(db, 1, 'blockhash-1', T);
    commitBlockSideEffects(db, 2, 'blockhash-2', T + 10);
    commitBlockSideEffects(db, 3, 'blockhash-3', T + 20);
    assert.equal(potBalance(db, 'finder') + potBalance(db, 'miner'), pts(5), 'an empty pool adds nothing');
    assert.equal(getFeePool(db).currentBalance, 0n);
    db.close();
  });

  it('nothing moves at block 0, and fees left there move with the next block', () => {
    addToFeePool(db, pts(4.75));
    commitBlockSideEffects(db, 0, 'genesis', T);
    assert.equal(getFeePool(db).currentBalance, pts(4.75));
    commitBlockSideEffects(db, 1, 'blockhash-1', T + 10);
    assert.equal(potBalance(db, 'finder') + potBalance(db, 'miner'), pts(4.75));
    db.close();
  });
});
