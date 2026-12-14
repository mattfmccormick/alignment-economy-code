// Double-signing is punished on-chain.
//
//   - Consensus reports two conflicting votes from one validator.
//   - A block carries the pair as evidence; every node verifies it against
//     the validator's key at the evidence height, takes its computer out of the
//     voting and bars it for consensus.jail_blocks. It costs no points.
//   - Invalid, already-punished, too-old and future evidence is skipped the
//     same way on every node; malformed evidence makes the block invalid.
//   - The last one voting is never removed.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { getAccount } from '../src/core/account.js';
import { getFeePool } from '../src/core/fee-pool.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { SqliteBlockStore } from '../src/core/stores/SqliteBlockStore.js';
import { signVote } from '../src/core/consensus/votes.js';
import { RoundController } from '../src/core/consensus/round-controller.js';
import {
  evidenceAdmissionProblem,
  evidenceProblem,
  enqueueEvidence,
  drainEvidence,
  removeAppliedEvidence,
  type EquivocationEvidence,
} from '../src/core/consensus/equivocation-evidence.js';
import { getJail } from '../src/core/consensus/jail.js';
import { dutyProblem } from '../src/core/consensus/seats.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import {
  makeNetwork,
  networkDomain,
  openNode,
  buildPayload,
  applyPayload,
  commitOnAll,
  consensusState,
  doubleVote,
} from './helpers/lane-chain.js';

/** Everything that exists as points: balances plus the fee pool. */
function totalPoints(db: DatabaseSync): bigint {
  const rows = db.prepare('SELECT earned_balance, locked_balance FROM accounts').all() as Array<{
    earned_balance: string;
    locked_balance: string;
  }>;
  return rows.reduce((s, r) => s + BigInt(r.earned_balance) + BigInt(r.locked_balance), 0n) + getFeePool(db).currentBalance;
}

describe('double-sign evidence', () => {
  it('consensus reports two conflicting votes from one validator', () => {
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    const [ks] = net.keystores;
    const controller = new RoundController({
      validatorSet: new SqliteValidatorSet(db),
      height: 1,
      round: 0,
      proposerSeed: 'seed',
      chainDomain: networkDomain(net),
    });
    const vote = (blockHash: string) =>
      signVote({
        kind: 'prevote',
        height: 1,
        round: 0,
        blockHash,
        validatorAccountId: ks.accountId,
        validatorPublicKey: ks.publicKey,
        validatorSecretKey: ks.secretKey,
        chainDomain: networkDomain(net),
      });
    assert.deepEqual(controller.handle({ type: 'received-vote', vote: vote('aa'.repeat(32)) }), []);
    const actions = controller.handle({ type: 'received-vote', vote: vote('bb'.repeat(32)) });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'equivocation');
    const ev = (actions[0] as { evidence: EquivocationEvidence }).evidence;
    assert.equal(ev.first.validatorAccountId, ks.accountId);
    // Votes for the height being decided are checked against the live set.
    assert.equal(evidenceAdmissionProblem(db, ev), null);
  });

  it('a block carrying the evidence takes the validator off duty and bars it on every node, and takes no points', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const offender = net.keystores[3];
    commitOnAll([a, b]); // block 1: the height the offence happens at
    const before = totalPoints(a);
    const earnedBefore = getAccount(a, offender.accountId)!.earnedBalance;

    const ev = doubleVote(offender, 1);
    assert.equal(evidenceProblem(a, ev, 2), null);
    commitOnAll([a, b], { evidence: [ev] }); // block 2

    for (const db of [a, b]) {
      const v = new SqliteValidatorSet(db).findByAccountId(offender.accountId)!;
      assert.equal(v.isActive, false, 'removed from the active set');
      const acct = getAccount(db, offender.accountId)!;
      assert.equal(acct.lockedBalance, 0n);
      assert.equal(acct.earnedBalance, earnedBefore);
      assert.equal(totalPoints(db), before, 'supply is conserved');
      const jail = getJail(db, offender.accountId)!;
      assert.equal(jail.reason, 'double_sign');
      assert.equal(jail.jailedAtHeight, 2);
      assert.equal(jail.jailedUntilHeight, 2 + 259_200, 'about 30 days');
      const row = db.prepare('SELECT * FROM applied_evidence').get() as Record<string, unknown>;
      assert.equal(row.validator_account_id, offender.accountId);
      assert.equal(row.evidence_height, 1);
      assert.equal(row.block_number, 2);
      assert.equal(new SqliteValidatorSet(db).activeCount(), 3);
    }
    assert.deepEqual(consensusState(a), consensusState(b));
    // The set that signed block 2 is on record with the offender still in it,
    // so block 2's certificate still verifies during sync.
    const snap = new SqliteBlockStore(a).findValidatorSnapshot(2)!;
    assert.equal(snap.find((v) => v.accountId === offender.accountId)?.isActive, true);
    // The next block is signed without it.
    commitOnAll([a, b]);
    const after = new SqliteBlockStore(a).findValidatorSnapshot(3)!;
    assert.equal(after.length, 3);
    assert.ok(!after.some((v) => v.accountId === offender.accountId));
  });

  it('skips invalid, already-punished, future and wrong-key evidence the same way on every node', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const [v1, v2, v3] = net.keystores;
    commitOnAll([a, b]);

    // A flipped signature.
    const badSig = doubleVote(v1, 1);
    const s = badSig.second.signature;
    badSig.second = { ...badSig.second, signature: s.slice(0, -1) + (s.endsWith('0') ? '1' : '0') };
    assert.match(evidenceProblem(a, badSig, 2) ?? '', /signature invalid/);

    // Votes signed by some other key that claim to be v2's.
    const stranger = generateNodeIdentity();
    const forged = doubleVote({ ...v2, publicKey: stranger.publicKey, secretKey: stranger.secretKey }, 1);
    assert.match(evidenceProblem(a, forged, 2) ?? '', /not signed with/);

    // Evidence for a height that is not before the block.
    const future = doubleVote(v3, 2);
    assert.match(evidenceProblem(a, future, 2) ?? '', /not before block/);

    // The same block twice for one slot is not a double-sign.
    const sameBlock: EquivocationEvidence = {
      first: doubleVote(v3, 1).first,
      second: signVote({
        kind: 'prevote',
        height: 1,
        round: 0,
        blockHash: 'aa'.repeat(32),
        validatorAccountId: v3.accountId,
        validatorPublicKey: v3.publicKey,
        validatorSecretKey: v3.secretKey,
        now: 1_790_000_999,
        chainDomain: networkDomain(net),
      }),
    };
    assert.match(evidenceProblem(a, sameBlock, 2) ?? '', /same block/);

    commitOnAll([a, b], { evidence: [badSig, forged, future, sameBlock] });
    for (const db of [a, b]) {
      assert.equal(new SqliteValidatorSet(db).activeCount(), 4);
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM applied_evidence').get() as { n: number }).n, 0);
    }

    // Punish v1 once; the same offence again, even as a different pair of
    // votes for that slot, is skipped.
    const real = doubleVote(v1, 1);
    commitOnAll([a, b], { evidence: [real] });
    const barred = getJail(a, v1.accountId)!;
    const otherPair: EquivocationEvidence = {
      first: real.first,
      second: signVote({
        kind: 'prevote',
        height: 1,
        round: 0,
        blockHash: 'cc'.repeat(32),
        validatorAccountId: v1.accountId,
        validatorPublicKey: v1.publicKey,
        validatorSecretKey: v1.secretKey,
        now: 1_790_000_010,
        chainDomain: networkDomain(net),
      }),
    };
    assert.match(evidenceProblem(a, real, 4) ?? '', /already been punished/);
    assert.match(evidenceProblem(a, otherPair, 4) ?? '', /already been punished/);
    commitOnAll([a, b], { evidence: [real] });
    commitOnAll([a, b], { evidence: [otherPair] });
    assert.deepEqual(getJail(a, v1.accountId), barred, 'the bar is not made longer');
    assert.equal((a.prepare('SELECT COUNT(*) AS n FROM applied_evidence').get() as { n: number }).n, 1);
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('skips evidence older than consensus.evidence_max_age_blocks', () => {
    // A genesis may start this below its live-change floor (100), which keeps the test short.
    const net = makeNetwork({ validators: 4, protocolParams: { 'consensus.evidence_max_age_blocks': 2 } });
    const db = openNode(net);
    commitOnAll([db]); // 1
    commitOnAll([db]); // 2
    commitOnAll([db]); // 3
    const ev = doubleVote(net.keystores[0], 1);
    assert.equal(evidenceProblem(db, ev, 3), null, 'two blocks old is still in the window');
    assert.match(evidenceProblem(db, ev, 4) ?? '', /more than 2 blocks old/);
    commitOnAll([db], { evidence: [ev] }); // 4
    assert.equal(new SqliteValidatorSet(db).activeCount(), 4);
  });

  it('a malformed entry, or one offence twice in a block, makes the block invalid; the lane is in the hash', () => {
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    commitOnAll([db]);
    const ev = doubleVote(net.keystores[0], 1);

    const extra = { ...ev, note: 'x' } as unknown as EquivocationEvidence;
    assert.throws(() => applyPayload(db, buildPayload(db, { evidence: [extra] })), /evidence\[0\]/);
    const badHex = { ...ev, first: { ...ev.first, signature: 'zz' } };
    assert.throws(() => applyPayload(db, buildPayload(db, { evidence: [badHex] })), /evidence\[0\]/);
    assert.throws(() => applyPayload(db, buildPayload(db, { evidence: [ev, ev] })), /repeats an offense/);

    const real = buildPayload(db, { evidence: [ev] });
    const stripped = { ...real };
    delete stripped.evidence;
    assert.throws(() => applyPayload(db, stripped), /hash mismatch/i);
    applyPayload(db, real);
    assert.equal(new SqliteValidatorSet(db).findByAccountId(net.keystores[0].accountId)!.isActive, false);
  });

  it('the local queue holds evidence for earlier heights only and drops what can never apply', () => {
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    commitOnAll([db]); // head = 1
    const old = doubleVote(net.keystores[0], 1);
    const current = doubleVote(net.keystores[1], 2); // the height being decided
    const tooFar = doubleVote(net.keystores[2], 5);
    assert.equal(evidenceAdmissionProblem(db, old), null);
    assert.equal(evidenceAdmissionProblem(db, current), null);
    assert.match(evidenceAdmissionProblem(db, tooFar) ?? '', /beyond the next block/);
    assert.equal(enqueueEvidence(db, old), true);
    assert.equal(enqueueEvidence(db, old), false, 'one entry per offence');
    assert.equal(enqueueEvidence(db, current), true);
    // Block 2 can carry only the evidence from height 1.
    assert.deepEqual(drainEvidence(db, 2), [old]);
    commitOnAll([db], { evidence: drainEvidence(db, 2) });
    assert.equal(removeAppliedEvidence(db, [old]), 1);
    // Block 3 may carry the height-2 evidence now.
    assert.deepEqual(drainEvidence(db, 3), [current]);
  });

  it('a barred computer may be on duty again once the time is over', () => {
    const net = makeNetwork({ validators: 4, protocolParams: { 'consensus.jail_blocks': 3 } });
    const db = openNode(net);
    const offender = net.keystores[3];
    commitOnAll([db]); // 1
    commitOnAll([db], { evidence: [doubleVote(offender, 1)] }); // 2: barred until 5
    assert.equal(getJail(db, offender.accountId)!.jailedUntilHeight, 5);
    assert.match(dutyProblem(db, offender.accountId, 4) ?? '', /signed two different blocks at block 2; .* from block 5/);
    assert.equal(dutyProblem(db, offender.accountId, 5), null);
  });

  it('never removes the last active validator', () => {
    const net = makeNetwork({ validators: 1 });
    const db = openNode(net);
    const only = net.keystores[0];
    commitOnAll([db]);
    commitOnAll([db], { evidence: [doubleVote(only, 1)] });
    const set = new SqliteValidatorSet(db);
    assert.equal(set.activeCount(), 1);
    assert.equal(set.findByAccountId(only.accountId)!.isActive, true);
    // It is on record all the same, so it goes as soon as another can take over.
    assert.equal(getJail(db, only.accountId)!.jailedAtHeight, 2);
  });
});
