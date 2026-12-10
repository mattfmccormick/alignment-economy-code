// Leaving the validator set is not a way out of a double-sign slash.
//
// Double-sign evidence can land up to consensus.evidence_max_age_blocks after
// the offense. A validator's stake used to come back to its earned balance
// the moment it left the set (deregistered, or removed for being offline), so
// it could sign two conflicting votes, leave, and have nothing left to slash by
// the time the evidence landed. Now the stake stays locked, as an unbonding
// record, for the evidence window, and evidence slashes it there.
//
//   - Escape 1: deregister, then evidence. Slashed from the unbonding record.
//   - Escape 2: go offline until removed, then evidence. Same.
//   - A seat taken after the offense is not slashed for it, but stays
//     slashable for what it does itself.
//   - Released after the window, never earlier; rebased like any locked stake.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { getAccount } from '../src/core/account.js';
import { getFeePool } from '../src/core/fee-pool.js';
import { PRECISION } from '../src/core/constants.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import {
  signValidatorChangeDeregister,
  signValidatorChangeRegister,
} from '../src/core/consensus/validator-change.js';
import { evidenceProblem } from '../src/core/consensus/equivocation-evidence.js';
import { listUnbonding, startUnbonding } from '../src/core/consensus/unbonding.js';
import { rebaseValidatorStakes } from '../src/core/consensus/registration.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { OFFLINE_REMOVAL_AFTER_SEC, OFFLINE_REMOVAL_MIN_BLOCKS } from '../src/core/consensus/validator-liveness.js';
import type { ValidatorKeystore } from '../src/node/genesis-init.js';
import { makeNetwork, openNode, commitOnAll, consensusState, doubleVote, GENESIS_TS } from './helpers/lane-chain.js';

const STAKE = 200n * PRECISION;

function totalPoints(db: DatabaseSync): bigint {
  const rows = db.prepare('SELECT earned_balance, locked_balance FROM accounts').all() as Array<{
    earned_balance: string;
    locked_balance: string;
  }>;
  return rows.reduce((s, r) => s + BigInt(r.earned_balance) + BigInt(r.locked_balance), 0n) + getFeePool(db).currentBalance;
}

/** A parent certificate listing who signed; the liveness lane reads only the signers. */
function certSignedBy(height: number, signers: ValidatorKeystore[]): CommitCertificate {
  const blockHash = `block-${height}`;
  return {
    height,
    round: 0,
    blockHash,
    precommits: signers.map((s) => ({
      kind: 'precommit' as const,
      height,
      round: 0,
      blockHash,
      validatorAccountId: s.accountId,
      validatorPublicKey: s.publicKey,
      timestamp: 0,
      signature: 'sig',
    })),
  } as unknown as CommitCertificate;
}

function deregister(ks: ValidatorKeystore, timestamp: number) {
  return signValidatorChangeDeregister({ accountId: ks.accountId, timestamp, accountPrivateKey: ks.account.privateKey });
}

describe('unbonding: a departed validator stays slashable for the evidence window', () => {
  it('deregistering does not escape the slash for an offense committed while in the set', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const offender = net.keystores[3];
    commitOnAll([a, b]); // 1
    const earnedBefore = getAccount(a, offender.accountId)!.earnedBalance;
    const supplyBefore = totalPoints(a);

    // Block 2: it signs two conflicting prevotes at height 2 and, in the same
    // block, deregisters (the set that signed block 2 still includes it).
    commitOnAll([a, b], { validatorChanges: [deregister(offender, GENESIS_TS + 20)] }); // 2
    for (const db of [a, b]) {
      assert.equal(new SqliteValidatorSet(db).findByAccountId(offender.accountId)!.isActive, false);
      const acct = getAccount(db, offender.accountId)!;
      assert.equal(acct.lockedBalance, STAKE, 'the stake did not come back on leaving');
      assert.equal(acct.earnedBalance, earnedBefore);
    }

    // Block 3 carries the evidence. The stake is still there to take.
    const ev = doubleVote(offender, 2);
    assert.equal(evidenceProblem(a, ev, 3), null);
    const poolBefore = getFeePool(a).currentBalance;
    commitOnAll([a, b], { evidence: [ev] }); // 3
    for (const db of [a, b]) {
      const acct = getAccount(db, offender.accountId)!;
      assert.equal(acct.lockedBalance, 0n, 'slashed from the unbonding stake (default 100%)');
      assert.equal(acct.earnedBalance, earnedBefore, 'nothing refunded');
      assert.equal(getFeePool(db).currentBalance - poolBefore, STAKE, 'into the fee pool');
      assert.equal(totalPoints(db), supplyBefore, 'supply conserved');
      assert.deepEqual(listUnbonding(db, offender.accountId), []);
      const row = db.prepare('SELECT slashed_amount, removed FROM applied_evidence').get() as {
        slashed_amount: string;
        removed: number;
      };
      assert.equal(row.slashed_amount, STAKE.toString());
      assert.equal(row.removed, 0, 'it was already out');
    }
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('going offline until removed does not escape the slash either', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const others = net.keystores.slice(0, 3);
    const offender = net.keystores[3];
    commitOnAll([a, b]); // 1
    // From block 2 on, the parent certificate never carries the offender.
    const lastQuiet = 2 + OFFLINE_REMOVAL_MIN_BLOCKS;
    for (let h = 2; h <= lastQuiet; h++) commitOnAll([a, b], { parentCertificate: certSignedBy(h - 1, others) });
    assert.equal(new SqliteValidatorSet(a).findByAccountId(offender.accountId)!.isActive, true, 'not a day yet');

    // A day of block time later it is removed for being offline.
    const removalHeight = lastQuiet + 1;
    commitOnAll([a, b], {
      parentCertificate: certSignedBy(lastQuiet, others),
      timestamp: GENESIS_TS + 20 + OFFLINE_REMOVAL_AFTER_SEC + 60,
    });
    const earnedBefore = getAccount(a, offender.accountId)!.earnedBalance;
    for (const db of [a, b]) {
      assert.equal(new SqliteValidatorSet(db).findByAccountId(offender.accountId)!.isActive, false, 'removed');
      assert.equal(getAccount(db, offender.accountId)!.lockedBalance, STAKE, 'stake still locked');
      assert.deepEqual(
        listUnbonding(db, offender.accountId).map((u) => [u.amount, u.startedHeight, u.reason]),
        [[STAKE, removalHeight, 'offline']],
      );
    }

    // It had double-signed at the removal height; the evidence lands next block.
    const ev = doubleVote(offender, removalHeight);
    assert.equal(evidenceProblem(a, ev, removalHeight + 1), null);
    commitOnAll([a, b], { evidence: [ev], parentCertificate: certSignedBy(removalHeight, others) });
    for (const db of [a, b]) {
      const acct = getAccount(db, offender.accountId)!;
      assert.equal(acct.lockedBalance, 0n, 'slashed from the unbonding stake');
      assert.equal(acct.earnedBalance, earnedBefore);
    }
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('a seat taken after the offense is not slashed for it, but stays slashable for its own', () => {
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    const v = net.keystores[3];
    commitOnAll([db]); // 1: v double-signs at height 1
    commitOnAll([db], { validatorChanges: [deregister(v, GENESIS_TS + 20)] }); // 2: leaves
    const comeBack = signValidatorChangeRegister({
      accountId: v.accountId,
      nodePublicKey: v.publicKey,
      vrfPublicKey: v.vrf.publicKey,
      stake: (150n * PRECISION).toString(),
      timestamp: GENESIS_TS + 30,
      accountPrivateKey: v.account.privateKey,
    });
    commitOnAll([db], { validatorChanges: [comeBack] }); // 3: back, with 150
    assert.equal(new SqliteValidatorSet(db).findByAccountId(v.accountId)!.isActive, true);
    assert.equal(getAccount(db, v.accountId)!.lockedBalance, STAKE + 150n * PRECISION);
    commitOnAll([db]); // 4: double-signs again, in the new seat

    // Evidence of the height-1 offense: takes the first seat's unbonding
    // stake, not the new seat's (it was not bonded then). The validator is
    // still removed; the new seat's stake unbonds, untouched.
    commitOnAll([db], { evidence: [doubleVote(v, 1)] }); // 5
    assert.equal(new SqliteValidatorSet(db).findByAccountId(v.accountId)!.isActive, false);
    assert.equal(getAccount(db, v.accountId)!.lockedBalance, 150n * PRECISION);
    assert.deepEqual(
      listUnbonding(db, v.accountId).map((u) => [u.amount, u.startedHeight, u.reason]),
      [[150n * PRECISION, 5, 'removed']],
    );

    // Evidence of the height-4 offense: that stake was bonded then, so it goes.
    commitOnAll([db], { evidence: [doubleVote(v, 4)] }); // 6
    assert.equal(getAccount(db, v.accountId)!.lockedBalance, 0n);
    assert.deepEqual(listUnbonding(db, v.accountId), []);
  });

  it('comes back to earned one block after the window, and not before', () => {
    const net = makeNetwork({ validators: 4, protocolParams: { 'consensus.evidence_max_age_blocks': 3 } });
    const db = openNode(net);
    const leaver = net.keystores[3];
    commitOnAll([db]); // 1
    const earnedBefore = getAccount(db, leaver.accountId)!.earnedBalance;
    commitOnAll([db], { validatorChanges: [deregister(leaver, GENESIS_TS + 20)] }); // 2
    // Evidence for height 2 is accepted through block 5 (5 - 2 <= 3), so the
    // stake must still be locked during block 5.
    for (let h = 3; h <= 5; h++) {
      commitOnAll([db]);
      assert.equal(getAccount(db, leaver.accountId)!.lockedBalance, STAKE, `still locked at block ${h}`);
    }
    assert.equal(evidenceProblem(db, doubleVote(leaver, 2), 5), null, 'evidence still admissible at the last locked block');
    commitOnAll([db]); // 6
    const acct = getAccount(db, leaver.accountId)!;
    assert.equal(acct.lockedBalance, 0n);
    assert.equal(acct.earnedBalance, earnedBefore + STAKE);
    assert.match(evidenceProblem(db, doubleVote(leaver, 2), 6) ?? '', /more than 3 blocks old/);
    const log = db
      .prepare("SELECT amount, reference_id FROM transaction_log WHERE account_id = ? AND change_type = 'vouch_unlock'")
      .all(leaver.accountId) as Array<{ amount: string; reference_id: string }>;
    assert.deepEqual(log.map((r) => [BigInt(r.amount), r.reference_id]), [[STAKE, `validator-unbonded:${leaver.accountId}:2`]]);
  });

  it('is rebased with the locked balance', () => {
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    const id = net.keystores[0].accountId;
    startUnbonding(db, id, 1000n, 7, 'deregister');
    startUnbonding(db, id, 500n, 7, 'deregister'); // same block: added together
    startUnbonding(db, id, 300n, 7, 'slashed'); // same block, other reason: its own record
    rebaseValidatorStakes(db, 3n, 2n);
    assert.deepEqual(
      listUnbonding(db, id).map((u) => [u.amount, u.reason]),
      [
        [2250n, 'deregister'],
        [450n, 'slashed'],
      ],
    );
  });
});
