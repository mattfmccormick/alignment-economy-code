// Double-signing is punished on-chain.
//
//   - Consensus reports two conflicting votes from one validator.
//   - A block carries the pair as evidence; every node verifies it against
//     the validator's key at the evidence height, slashes a share of the
//     stake into the fee pool, removes the validator and jails it.
//   - Invalid, already-punished, too-old and future evidence is skipped the
//     same way on every node; malformed evidence makes the block invalid.
//   - A jailed validator cannot register again until the jail ends.
//   - The last active validator is never removed.
//   - What a partial slash leaves stays locked for the evidence window and is
//     not slashed again (unbonding.test.ts covers validators that left first).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';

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
import {
  signValidatorChangeRegister,
  validateValidatorChangeApplicable,
} from '../src/core/consensus/validator-change.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { createApp } from '../src/api/server.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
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

const STAKE = 200n * PRECISION;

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

  it('a block carrying the evidence slashes, removes and jails the validator on every node', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const offender = net.keystores[3];
    commitOnAll([a, b]); // block 1: the height the offence happens at
    const before = totalPoints(a);
    const earnedBefore = getAccount(a, offender.accountId)!.earnedBalance;
    const poolBefore = getFeePool(a).currentBalance;

    const ev = doubleVote(offender, 1);
    assert.equal(evidenceProblem(a, ev, 2), null);
    commitOnAll([a, b], { evidence: [ev] }); // block 2

    for (const db of [a, b]) {
      const v = new SqliteValidatorSet(db).findByAccountId(offender.accountId)!;
      assert.equal(v.isActive, false, 'removed from the active set');
      const acct = getAccount(db, offender.accountId)!;
      assert.equal(acct.lockedBalance, 0n, 'the whole stake is slashed at the default 100%');
      assert.equal(acct.earnedBalance, earnedBefore, 'nothing is refunded');
      assert.equal(getFeePool(db).currentBalance, poolBefore + STAKE, 'the slash goes to the fee pool');
      assert.equal(totalPoints(db), before, 'supply is conserved');
      const jail = getJail(db, offender.accountId)!;
      assert.equal(jail.reason, 'double_sign');
      assert.equal(jail.jailedAtHeight, 2);
      assert.equal(jail.jailedUntilHeight, 2 + 8640);
      const row = db.prepare('SELECT * FROM applied_evidence').get() as Record<string, unknown>;
      assert.equal(row.validator_account_id, offender.accountId);
      assert.equal(row.evidence_height, 1);
      assert.equal(row.block_number, 2);
      assert.equal(row.slashed_amount, STAKE.toString());
      assert.equal(row.removed, 1);
      assert.equal(new SqliteValidatorSet(db).activeCount(), 3);
    }
    assert.deepEqual(consensusState(a), consensusState(b));
    // The set that signed block 2 is on record with the offender still in it,
    // so block 2's certificate still verifies during sync.
    const snap = new SqliteBlockStore(a).findValidatorSnapshot(2)!;
    assert.equal(snap.find((v) => v.accountId === offender.accountId)?.isActive, true);
    // The next block is signed without it.
    commitOnAll([a, b]);
    assert.equal(new SqliteBlockStore(a).findValidatorSnapshot(3)?.find((v) => v.accountId === offender.accountId)?.isActive, false);
  });

  it('slashes only the configured share; the rest stays locked for the evidence window and is not slashed twice', () => {
    const net = makeNetwork({
      validators: 4,
      protocolParams: { 'consensus.double_sign_slash_percent': 50, 'consensus.evidence_max_age_blocks': 5 },
    });
    const db = openNode(net);
    const offender = net.keystores[0];
    commitOnAll([db]); // 1
    commitOnAll([db]); // 2
    const earnedBefore = getAccount(db, offender.accountId)!.earnedBalance;
    const poolBefore = getFeePool(db).currentBalance;
    commitOnAll([db], { evidence: [doubleVote(offender, 1)] }); // 3
    let acct = getAccount(db, offender.accountId)!;
    assert.equal(getFeePool(db).currentBalance - poolBefore, STAKE / 2n);
    assert.equal(acct.lockedBalance, STAKE / 2n, 'the other half stays locked');
    assert.equal(acct.earnedBalance, earnedBefore, 'nothing comes back yet');
    assert.equal(new SqliteValidatorSet(db).findByAccountId(offender.accountId)!.isActive, false);
    assert.deepEqual(
      db.prepare('SELECT amount, started_height, reason FROM validator_unbonding').all().map((r) => ({ ...r })),
      [{ amount: (STAKE / 2n).toString(), started_height: 3, reason: 'slashed' }],
    );

    // A second offense from the same seat (another height) slashes nothing
    // more: a stake is slashed for double-signing once.
    commitOnAll([db], { evidence: [doubleVote(offender, 2)] }); // 4
    assert.equal(getFeePool(db).currentBalance - poolBefore, STAKE / 2n);
    assert.equal(getAccount(db, offender.accountId)!.lockedBalance, STAKE / 2n);

    // Released once more than 5 blocks have passed since block 3.
    for (let h = 5; h <= 8; h++) commitOnAll([db]);
    assert.equal(getAccount(db, offender.accountId)!.lockedBalance, STAKE / 2n, 'still locked at block 8');
    commitOnAll([db]); // 9
    acct = getAccount(db, offender.accountId)!;
    assert.equal(acct.lockedBalance, 0n);
    assert.equal(acct.earnedBalance, earnedBefore + STAKE / 2n);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM validator_unbonding').get() as { n: number }).n, 0);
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

    const poolBefore = getFeePool(a).currentBalance;
    commitOnAll([a, b], { evidence: [badSig, forged, future, sameBlock] });
    for (const db of [a, b]) {
      assert.equal(new SqliteValidatorSet(db).activeCount(), 4);
      assert.equal(getFeePool(db).currentBalance, poolBefore);
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM applied_evidence').get() as { n: number }).n, 0);
    }

    // Punish v1 once; the same offence again, even as a different pair of
    // votes for that slot, is skipped.
    const real = doubleVote(v1, 1);
    commitOnAll([a, b], { evidence: [real] });
    const poolAfterFirst = getFeePool(a).currentBalance;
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
    assert.equal(getFeePool(a).currentBalance, poolAfterFirst);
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

  it('a jailed validator cannot register again until the jail ends (block lane and API)', async () => {
    resetRateLimits();
    const net = makeNetwork({ validators: 4, protocolParams: { 'consensus.jail_blocks': 3 } });
    const db = openNode(net);
    const offender = net.keystores[3];
    commitOnAll([db]); // 1
    commitOnAll([db], { evidence: [doubleVote(offender, 1)] }); // 2: jailed until 5
    assert.equal(getJail(db, offender.accountId)!.jailedUntilHeight, 5);

    const signRegister = (timestamp: number) =>
      signValidatorChangeRegister({
        accountId: offender.accountId,
        nodePublicKey: offender.publicKey,
        vrfPublicKey: offender.vrf.publicKey,
        stake: (100n * PRECISION).toString(),
        timestamp,
        accountPrivateKey: offender.account.privateKey,
        domain: chainDomain(db),
      });

    // The API refuses it before queueing (next block is 3, still jailed).
    const app = createApp(db);
    const res = await new Promise<{ status: number; data: any }>((resolve, reject) => {
      const server = http.createServer(app);
      server.listen(0, () => {
        const body = JSON.stringify({ change: signRegister(Math.floor(Date.now() / 1000)) });
        const req = http.request(
          {
            host: '127.0.0.1',
            port: (server.address() as { port: number }).port,
            path: '/api/v1/validators/propose-register',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          },
          (r) => {
            let data = '';
            r.on('data', (c) => (data += c));
            r.on('end', () => {
              server.close();
              resolve({ status: r.statusCode!, data: JSON.parse(data) });
            });
          },
        );
        req.on('error', (e) => {
          server.close();
          reject(e);
        });
        req.write(body);
        req.end();
      });
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error.message, /may not register again until block 5/);

    // A registration that reaches a block anyway is skipped while jailed.
    const ts3 = 1_790_000_030;
    const early = signRegister(ts3);
    assert.match(validateValidatorChangeApplicable(db, early, ts3, 3) ?? '', /until block 5/);
    commitOnAll([db], { validatorChanges: [early] }); // 3
    assert.equal(new SqliteValidatorSet(db).findByAccountId(offender.accountId)!.isActive, false);
    commitOnAll([db]); // 4

    // From the release height on, it may come back (with fresh stake).
    const ts5 = 1_790_000_050;
    const onTime = signRegister(ts5);
    assert.equal(validateValidatorChangeApplicable(db, onTime, ts5, 5), null);
    commitOnAll([db], { validatorChanges: [onTime] }); // 5
    assert.equal(new SqliteValidatorSet(db).findByAccountId(offender.accountId)!.isActive, true);
  });

  it('never removes the last active validator', () => {
    const net = makeNetwork({ validators: 1 });
    const db = openNode(net);
    const only = net.keystores[0];
    commitOnAll([db]);
    const poolBefore = getFeePool(db).currentBalance;
    commitOnAll([db], { evidence: [doubleVote(only, 1)] });
    const set = new SqliteValidatorSet(db);
    assert.equal(set.activeCount(), 1);
    assert.equal(set.findByAccountId(only.accountId)!.isActive, true);
    // Still slashed: the stake goes to the fee pool and the recorded stake drops with it.
    assert.equal(getFeePool(db).currentBalance - poolBefore, STAKE);
    assert.equal(set.findByAccountId(only.accountId)!.stake, 0n);
    const row = db.prepare('SELECT removed FROM applied_evidence').get() as { removed: number };
    assert.equal(row.removed, 0);
  });
});
