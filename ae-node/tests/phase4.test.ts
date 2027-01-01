import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, updateBalance } from '../src/core/account.js';
import { PRECISION } from '../src/core/constants.js';
import { registerMiner } from '../src/mining/registration.js';
import { distributeFeesPublicLottery } from '../src/mining/rewards.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

function pts(n: number): bigint {
  return BigInt(Math.round(n * Number(PRECISION)));
}

function createMinerAccount(db: DatabaseSync, percentHuman: number = 100): { accountId: string; minerId: string; privateKey: string } {
  const result = createAccount(db, 'individual', 1, percentHuman);
  updateBalance(db, result.account.id, 'earned_balance', pts(10000));
  const miner = registerMiner(db, result.account.id);
  return { accountId: result.account.id, minerId: miner.id, privateKey: result.privateKey };
}

describe('Phase 4: Mining System', () => {

  // Tests 1 to 6 and 8 (uptime and accuracy tiers, the panel FIFO queue, the
  // percent-human deactivation) went with those features: uptime in December
  // 2026, the rest with the add chain (mining/tiers.ts and fifo-queue.ts are
  // gone). What is left is how a block's fees are shared out.

  // Test 7: Early network - no Tier 2 miners
  it('handles early network with no Tier 2 miners', () => {
    const db = freshDb();
    const keys = new Map<string, string>();

    // Create 2 Tier 1 miners only
    for (let i = 0; i < 2; i++) {
      const m = createMinerAccount(db);
      keys.set(m.minerId, m.privateKey);
    }

    const totalFees = pts(100);
    const dist = distributeFeesPublicLottery(db, 1, 'seed123', totalFees);

    assert.ok(dist, 'Should still distribute');
    // All fees go to Tier 1
    assert.equal(dist!.tier1MinerCount, 2);
    assert.equal(dist!.tier2MinerCount, 0);
    assert.equal(dist!.tier1Pool, totalFees);
    assert.equal(dist!.tier2Pool, 0n);
    assert.equal(dist!.lotteryWinnerId, null);

    db.close();
  });
});
