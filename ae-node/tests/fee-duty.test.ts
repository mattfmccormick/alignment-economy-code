// Fees go only to miners whose computer is on duty (chain rules 2026-12-21.2,
// mining/rewards.ts). The white paper pays miners for running a node. Before the
// switch, every active miner took a share, with a computer or not; every chain
// still applies its old blocks exactly that way.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, getAccount, updateBalance } from '../src/core/account.js';
import { addToFeePool, getFeePool } from '../src/core/fee-pool.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { registerMiner, setMinerTier } from '../src/mining/registration.js';
import { commitBlockSideEffects, FEE_DUTY_RULES } from '../src/mining/rewards.js';
import { JURY_ACTIVITY_RULES } from '../src/court/jury.js';
import { PRECISION } from '../src/core/constants.js';
import { makeCourtNetwork, openCourtNode, commitCourt, seatComputer, type CourtNetwork } from './helpers/court-chain.js';
import { testVrfPublicKey } from './helpers/block-vrf.js';

const FEES = 1_000n * PRECISION;

/** Fees that came in with this block, the same on every node (as payments would bring them). */
function feesIn(nodes: DatabaseSync[]): void {
  for (const db of nodes) addToFeePool(db, FEES);
}

/** What each named miner gained since `before`. */
function gains(nodes: DatabaseSync[], net: CourtNetwork, names: string[], before: Map<string, bigint>): Record<string, bigint> {
  return Object.fromEntries(names.map((n) => [n, getAccount(nodes[0], net.actor(n).accountId)!.earnedBalance - before.get(n)!]));
}

function balances(db: DatabaseSync, net: CourtNetwork, names: string[]): Map<string, bigint> {
  return new Map(names.map((n) => [n, getAccount(db, net.actor(n).accountId)!.earnedBalance]));
}

const MINERS = ['alice', 'juror-1', 'juror-2', 'juror-3'];

/** Two nodes; juror-1 and juror-2 have a computer on duty, alice and juror-3 none. */
function network() {
  const net = makeCourtNetwork({ jurors: 3 });
  const nodes = [openCourtNode(net), openCourtNode(net)];
  seatComputer(net, nodes, 'juror-1');
  seatComputer(net, nodes, 'juror-2');
  commitCourt(nodes); // the founders, who are not miners here, go off duty
  return { net, nodes };
}

describe('fees go to miners whose computer is on duty', () => {
  it('before the switch every active miner shares, computer or not (and the jury switch alone changes nothing)', () => {
    const { net, nodes } = network();
    commitCourt(nodes, { rulesUpgrade: JURY_ACTIVITY_RULES });
    const before = balances(nodes[0], net, MINERS);
    feesIn(nodes);
    commitCourt(nodes);
    const got = gains(nodes, net, MINERS, before);
    for (const n of MINERS) assert.equal(got[n], FEES / 4n, `${n} took a quarter`);
    assert.equal(computeStateRoot(nodes[0]), computeStateRoot(nodes[1]));
  });

  it('from the block after the switch only the computers on duty share; the switch block itself pays the old way', () => {
    const { net, nodes } = network();
    let before = balances(nodes[0], net, MINERS);
    feesIn(nodes);
    commitCourt(nodes, { rulesUpgrade: FEE_DUTY_RULES });
    let got = gains(nodes, net, MINERS, before);
    for (const n of MINERS) assert.equal(got[n], FEES / 4n, `the switch block still paid ${n}`);

    before = balances(nodes[0], net, MINERS);
    feesIn(nodes);
    commitCourt(nodes);
    got = gains(nodes, net, MINERS, before);
    assert.deepEqual(got, { alice: 0n, 'juror-1': FEES / 2n, 'juror-2': FEES / 2n, 'juror-3': 0n });
    assert.equal(getFeePool(nodes[0]).currentBalance, 0n, 'nothing left in the pool');
    assert.equal(computeStateRoot(nodes[0]), computeStateRoot(nodes[1]));

    // A miner whose computer comes on duty shares from then on.
    seatComputer(net, nodes, 'juror-3');
    commitCourt(nodes);
    before = balances(nodes[0], net, MINERS);
    feesIn(nodes);
    commitCourt(nodes);
    got = gains(nodes, net, MINERS, before);
    assert.equal(got.alice, 0n);
    for (const n of ['juror-1', 'juror-2', 'juror-3']) assert.ok(got[n] > 0n, `${n} shares`);
    assert.equal(computeStateRoot(nodes[0]), computeStateRoot(nodes[1]));
  });

  it('the lottery is drawn only among Tier 2 miners on duty', () => {
    const { net, nodes } = network();
    // juror-2 (computer on duty) and juror-3 (none) are Tier 2.
    for (const db of nodes) for (const n of ['juror-2', 'juror-3']) setMinerTier(db, `miner-${n}`, 2, 'test', 1_790_000_000);
    commitCourt(nodes, { rulesUpgrade: FEE_DUTY_RULES });
    const winners = new Set<string | null>();
    for (let i = 0; i < 6; i++) {
      const before = balances(nodes[0], net, MINERS);
      feesIn(nodes);
      const block = commitCourt(nodes);
      const got = gains(nodes, net, MINERS, before);
      assert.equal(got['juror-3'], 0n, 'Tier 2 with no computer: no lottery, no share');
      assert.equal(got.alice, 0n);
      // Tier 1 (20%) to juror-1 alone, all of Tier 2 (80%) to juror-2.
      assert.equal(got['juror-1'], FEES / 5n);
      assert.equal(got['juror-2'], FEES - FEES / 5n);
      const row = nodes[0].prepare('SELECT lottery_winner_id FROM fee_distributions WHERE block_number = ?').get(block.number) as {
        lottery_winner_id: string;
      };
      winners.add(row.lottery_winner_id);
    }
    assert.deepEqual([...winners], ['miner-juror-2']);
    assert.equal(computeStateRoot(nodes[0]), computeStateRoot(nodes[1]));
  });

  it('a computer standing by counts as on duty, and one that went off does not', () => {
    const { net, nodes } = network();
    commitCourt(nodes, { rulesUpgrade: FEE_DUTY_RULES });
    // juror-2 voting is taken down to standing by, juror-1's computer goes off.
    for (const db of nodes) {
      db.prepare('UPDATE validators SET is_active = 0, ready_height = last_signed_height WHERE account_id = ?').run(net.actor('juror-2').accountId);
      db.prepare('UPDATE validators SET is_active = 0, ready_height = NULL, present_since = NULL, off_height = 1 WHERE account_id = ?').run(
        net.actor('juror-1').accountId,
      );
    }
    const before = balances(nodes[0], net, MINERS);
    for (const db of nodes) commitBlockSideEffects(db, 9_999, 'hash-9999', 1_790_009_999);
    assert.equal(getFeePool(nodes[0]).currentBalance, 0n);
    feesIn(nodes);
    for (const db of nodes) commitBlockSideEffects(db, 10_000, 'hash-10000', 1_790_010_000);
    const got = gains(nodes, net, MINERS, before);
    assert.deepEqual(got, { alice: 0n, 'juror-1': 0n, 'juror-2': FEES, 'juror-3': 0n });
  });

  it('with no miner on duty the pool keeps the fees, and pays them all once one is', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    initializeSchema(db);
    seedParams(db);
    const a = createAccount(db, 'individual', 1, 100);
    updateBalance(db, a.account.id, 'earned_balance', 100n * PRECISION);
    registerMiner(db, a.account.id);
    db.prepare('INSERT INTO chain_upgrades (version, height) VALUES (?, 1)').run(FEE_DUTY_RULES);
    addToFeePool(db, FEES);

    commitBlockSideEffects(db, 2, 'hash-2', 1_790_000_020);
    assert.equal(getFeePool(db).currentBalance, FEES, 'kept, not lost and not paid');
    assert.equal(getAccount(db, a.account.id)!.earnedBalance, 100n * PRECISION);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fee_distributions').get()!.n, 0);

    registerValidator(db, {
      accountId: a.account.id,
      nodePublicKey: generateNodeIdentity().publicKey,
      vrfPublicKey: testVrfPublicKey(a.account.id),
      now: 1_790_000_025,
    });
    addToFeePool(db, FEES);
    commitBlockSideEffects(db, 3, 'hash-3', 1_790_000_030);
    assert.equal(getFeePool(db).currentBalance, 0n);
    assert.equal(getAccount(db, a.account.id)!.earnedBalance, 100n * PRECISION + 2n * FEES, 'both blocks of fees');
  });
});
