// Candidate-block stash and commit path, hardened (December 2026, second
// consensus review).
//
//   2. First copy wins. A block hash does not cover transaction bodies (they
//      are checked by their signatures at replay). The stash used to overwrite
//      the held copy with every new one, so a peer could let a node validate
//      and vote for the real block, then swap in a copy with altered bodies
//      under the same hash: the cached verdict waved it through and the commit
//      failed to apply, halting the node.
//   3. Parent-certificate verdicts are cached only when positive. A refusal
//      cached under a certificate's hash refused every later honest block
//      sealing that certificate.
//   4. The parent certificate a committed block seals replaces this node's own
//      copy only once it verifies.
//  10. Catch-up sync applying a different block at the height this node holds
//      a commit certificate for stops consensus instead of carrying on.
//  12. A commit for a height sync already passed moves consensus to the real
//      next height, not just one up.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { blockStore, computeBlockHash, computeMerkleRoot, getLatestBlock } from '../src/core/block.js';
import { payloadToBlock, type IncomingBlockPayload, type WireTransaction } from '../src/network/block-validator.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { runTransaction } from '../src/db/connection.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { selectProposer } from '../src/core/consensus/proposer-selection.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { createAccount, updateBalance } from '../src/core/account.js';
import { generateKeyPair, signTransactionPayload } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { deriveTxId } from '../src/core/transaction.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { makeValidator, freshValidatorDb, type TestValidator } from './helpers/bft-chain.js';
import {
  ManualClock,
  BusPeer,
  addValidator,
  splitProposer,
  candidatePayload,
  certificateByAll,
  proposalFrom,
  voteFrom,
} from './helpers/consensus-harness.js';
import { proveTestBlock } from './helpers/block-vrf.js';
import { blockSeed } from '../src/core/consensus/block-vrf.js';

const producers: BftBlockProducer[] = [];
afterEach(() => {
  for (const p of producers) p.stop();
  producers.length = 0;
});

/** Two validators; `local` runs the producer (or an observer), `remote` proposes (height 1, round 0). */
function setup(opts: { observer?: boolean } = {}) {
  const a = makeValidator('validator-1');
  const b = makeValidator('validator-2');
  const { db, set } = freshValidatorDb(a);
  addValidator(db, b);
  const { local, remote } = splitProposer(set, db, a, b);
  const clock = new ManualClock();
  const peer = new BusPeer();
  const failures: unknown[] = [];
  const producer = new BftBlockProducer({
    db,
    peerManager: peer.asPeerManager(),
    validatorSet: set,
    localValidator: opts.observer
      ? undefined
      : { accountId: local.accountId, publicKey: local.identity.publicKey, secretKey: local.identity.secretKey, vrfSecretKey: local.vrfSecretKey },
    day: 1,
    clock,
    startupDelayMs: 0,
    onApplyFailed: (_h, _hash, err) => failures.push(err),
  });
  producers.push(producer);
  const dom = chainDomainFor(db);
  return { db, set, a, b, local, remote, clock, peer, producer, failures, dom };
}

/**
 * Block 1 carrying one signed payment, plus a copy under the same hash whose
 * payment body was altered (the memo): same id, same signature, so the hash
 * and merkle root still match, but the signature no longer covers the body.
 */
function paymentBlock(db: DatabaseSync): { honest: IncomingBlockPayload; tampered: IncomingBlockPayload } {
  const kp = generateKeyPair();
  const from = createAccount(db, 'individual', 1, 100, kp.publicKey).account.id;
  const to = createAccount(db, 'individual', 1, 100).account.id;
  updateBalance(db, from, 'earned_balance', 500_00000000n);
  const ts = Math.floor(Date.now() / 1000);
  const body = {
    from,
    to,
    amount: '1200000000',
    pointType: 'earned' as const,
    isInPerson: false,
    recipientIsHuman: false,
    memo: '',
  };
  const signature = signTransactionPayload(body, ts, kp.privateKey, chainDomain(db));
  const id = deriveTxId(signature);
  const tx: WireTransaction = {
    id,
    ...body,
    fee: '0',
    netAmount: '1200000000',
    signature,
    receiverSignature: null,
    timestamp: ts,
  };
  const previousHash = getLatestBlock(db)!.hash;
  const merkleRoot = computeMerkleRoot([id]);
  // Blocks carry the root of the state after their parent (core/state-root.ts).
  const parentStateRoot = computeStateRoot(db);
  const honest: IncomingBlockPayload = proveTestBlock(db, {
    number: 1,
    day: 1,
    timestamp: ts,
    previousHash,
    hash: computeBlockHash(1, previousHash, ts, merkleRoot, 1, null, null, null, null, null, null, null, null, null, parentStateRoot),
    parentStateRoot,
    merkleRoot,
    transactionCount: 1,
    rebaseEvent: null,
    txIds: [id],
    transactions: [tx],
    prevCommitCertHash: null,
  });
  const tampered = { ...honest, transactions: [{ ...tx, memo: 'not what was signed' }] };
  return { honest, tampered };
}

type StashInternals = {
  stash: Map<string, { payload: IncomingBlockPayload }>;
  validateStashedBlock: (hash: string) => { valid: boolean; error?: string };
};
const internals = (p: BftBlockProducer) => p as unknown as StashInternals;

describe('first copy wins in the candidate stash', () => {
  it('a copy with altered payment bodies cannot replace the block this node voted for', () => {
    const { db, peer, producer, local, remote, failures, dom } = setup();
    const { honest, tampered } = paymentBlock(db);
    producer.start();

    // Held, and passed on only once a proposal names it (gossip-admission.test.ts).
    assert.equal(peer.deliverBlock(honest, remote.accountId, remote.identity.publicKey), false, 'held, not yet passed on');
    peer.deliverProposal(proposalFrom(remote, 1, 0, honest.hash, dom));
    assert.equal(peer.relayed, 1, 'passed on once named');
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, honest.hash, 'voted for the real block');

    // The swap, from anyone, under the same hash.
    assert.equal(peer.deliverBlock(tampered, 'stranger', generateNodeIdentity().publicKey), false, 'not relayed');
    assert.equal(internals(producer).stash.get(honest.hash)?.payload.transactions?.[0].memo, '', 'the first copy is kept');

    peer.deliverVote(voteFrom(remote, 'prevote', 1, 0, honest.hash, dom));
    peer.deliverVote(voteFrom(remote, 'precommit', 1, 0, honest.hash, dom));
    assert.equal(peer.votesBroadcast('precommit').at(-1)?.blockHash, honest.hash);
    assert.deepEqual(failures, [], 'the commit applies the copy that was validated');
    assert.equal(getLatestBlock(db)!.hash, honest.hash);
    void local;
  });

  it('the same copy again (a re-proposal under a later round) is relayed; a refused copy may be replaced', () => {
    const { db, peer, producer, remote, dom } = setup();
    const { honest, tampered } = paymentBlock(db);
    producer.start();

    // The tampered copy gets here first and the vote gate refuses it. It is
    // held, but not passed on even once the proposal names its hash.
    assert.equal(peer.deliverBlock(tampered, 'stranger', generateNodeIdentity().publicKey), false);
    peer.deliverProposal(proposalFrom(remote, 1, 0, honest.hash, dom));
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, null, 'NIL on the copy that does not apply');
    assert.equal(peer.relayed, 0, 'a forged copy under a named hash is not passed on');

    // The real copy then replaces it, and is validated from scratch.
    assert.equal(peer.deliverBlock(honest, remote.accountId, remote.identity.publicKey), true);
    assert.equal(internals(producer).stash.get(honest.hash)?.payload.transactions?.[0].memo, '');
    assert.equal(internals(producer).validateStashedBlock(honest.hash).valid, true);

    // The same copy tagged with a later round is passed on again.
    assert.equal(
      peer.deliverBlock({ ...honest, proposalRound: 1 } as IncomingBlockPayload, remote.accountId, remote.identity.publicKey),
      true,
    );
  });

  it('an observer holding only a forged copy when the certificate lands waits for the real one', () => {
    // An observer has no vote gate, so nothing tested the copy it holds
    // before the commit. Applying it would fail on the signatures and halt.
    const { db, peer, producer, local, remote, failures, dom } = setup({ observer: true });
    const { honest, tampered } = paymentBlock(db);
    producer.start();
    assert.equal(peer.deliverBlock(tampered, 'stranger', generateNodeIdentity().publicKey), false);
    peer.deliverProposal(proposalFrom(remote, 1, 0, honest.hash, dom));
    assert.equal(peer.relayed, 0, 'not passed on: it fails the checks a vote would need');
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'prevote', 1, 0, honest.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'precommit', 1, 0, honest.hash, dom));
    assert.deepEqual(failures, [], 'a forged copy does not stop the node');
    assert.equal(producer.isAwaitingContent(), true, 'it waits for the real block instead');
    assert.equal(getLatestBlock(db)!.number, 0);

    assert.equal(peer.deliverBlock(honest, 'relay', generateNodeIdentity().publicKey), true);
    assert.equal(getLatestBlock(db)!.hash, honest.hash);
    assert.deepEqual(failures, []);
  });

  it('a bad copy of a certified block whose content was missing is dropped, not a halt', () => {
    const { db, peer, producer, local, remote, failures, dom } = setup({ observer: true });
    const { honest, tampered } = paymentBlock(db);
    producer.start();
    peer.deliverProposal(proposalFrom(remote, 1, 0, honest.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'prevote', 1, 0, honest.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'precommit', 1, 0, honest.hash, dom));
    assert.equal(producer.isAwaitingContent(), true);

    assert.equal(peer.deliverBlock(tampered, 'stranger', generateNodeIdentity().publicKey), false);
    assert.deepEqual(failures, [], 'a forged copy does not stop the node');
    assert.equal(producer.isAwaitingContent(), true, 'still waiting for the real block');

    assert.equal(peer.deliverBlock(honest, 'relay', generateNodeIdentity().publicKey), true);
    assert.equal(getLatestBlock(db)!.hash, honest.hash);
    assert.deepEqual(failures, []);
  });

  it('late content of a certified block that still will not apply stops consensus for good: nothing can resume it (final review E2)', () => {
    // Before, this path stopped the driver like any stop, so the no-proposer
    // resume (BftBlockProducer.checkProposing) could have started it again.
    const { db, peer, producer, local, remote, failures, dom } = setup({ observer: true });
    const { honest } = paymentBlock(db);
    producer.start();
    peer.deliverProposal(proposalFrom(remote, 1, 0, honest.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'prevote', 1, 0, honest.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'precommit', 1, 0, honest.hash, dom));
    assert.equal(producer.isAwaitingContent(), true);
    (producer as unknown as { applyCommittedBlock: () => void }).applyCommittedBlock = () => {
      throw new Error('local state disagrees');
    };
    peer.deliverBlock(honest, 'relay', generateNodeIdentity().publicKey);
    assert.equal(failures.length, 1, 'reported as a halt');
    const runtime = (producer as unknown as { runtime: { isFailStopped: () => boolean; resume: () => void; driver: { running: boolean } } }).runtime;
    assert.equal(runtime.isFailStopped(), true);
    runtime.resume();
    assert.equal(runtime.driver.running, false, 'resume() refuses');
  });
});

/** An observer at head 1 (certified by both validators), ready for block 2 candidates. */
function atHeightOne() {
  const env = setup({ observer: true });
  const { db, set, a, b, dom } = env;
  const genesis = getLatestBlock(db)!;
  const block1 = candidatePayload({ number: 1, previousHash: genesis.hash, parentStateRoot: computeStateRoot(db), proveOn: db });
  const cert1 = certificateByAll(set, [a, b], 1, block1.hash, dom);
  runTransaction(db, () => {
    const store = blockStore(db);
    store.insert(payloadToBlock(block1), false);
    store.saveCommitCertificate(1, cert1);
  });
  const proposer2 = selectProposer(set.listActive(), 2, blockSeed(block1), 0)!;
  const proposerAt2 = [a, b].find((v) => v.accountId === proposer2.accountId)!;
  return { ...env, block1, cert1, proposerAt2 };
}

function certify(env: { peer: BusPeer; dom: string }, signers: TestValidator[], proposer: TestValidator, height: number, hash: string) {
  env.peer.deliverProposal(proposalFrom(proposer, height, 0, hash, env.dom));
  for (const v of signers) env.peer.deliverVote(voteFrom(v, 'prevote', height, 0, hash, env.dom));
  for (const v of signers) env.peer.deliverVote(voteFrom(v, 'precommit', height, 0, hash, env.dom));
}

describe('parent certificates on the commit path', () => {
  it('a refused parent certificate is not remembered as refused', () => {
    const { db, peer, producer, block1, cert1, b } = atHeightOne();
    producer.start();
    // While validator-2 is (briefly) not active, its precommit does not count
    // and the certificate does not verify.
    db.prepare('UPDATE validators SET is_active = 0 WHERE account_id = ?').run(b.accountId);
    const first = candidatePayload({ number: 2, previousHash: block1.hash, parentCertificate: cert1, day: 1 });
    peer.deliverBlock(first, 'relay', generateNodeIdentity().publicKey);
    assert.equal(producer.hasStashed(first.hash), false);

    db.prepare('UPDATE validators SET is_active = 1 WHERE account_id = ?').run(b.accountId);
    const second = candidatePayload({ number: 2, previousHash: block1.hash, parentCertificate: cert1, day: 2 });
    peer.deliverBlock(second, 'relay', generateNodeIdentity().publicKey);
    assert.equal(producer.hasStashed(second.hash), true, 'the same certificate is checked again, and now verifies');
  });

  it('a committed block sealing a certificate that does not verify keeps this node\'s own copy', () => {
    const env = atHeightOne();
    const { db, peer, producer, block1, cert1, a, b, proposerAt2, failures } = env;
    producer.start();
    producer.syncToChainHead(); // block 1 was written after the producer was built
    env.clock.advance(0); // the round at the new height starts on a timer
    assert.equal(producer.getConsensusHeight(), 2);
    // A well-formed certificate whose first signature belongs to another message.
    const bad: CommitCertificate = JSON.parse(JSON.stringify(cert1));
    const otherSig = voteFrom(a, 'precommit', 1, 0, 'ee'.repeat(32), env.dom).signature;
    bad.precommits[0] = { ...bad.precommits[0], signature: otherSig };
    const block2 = candidatePayload({
      number: 2,
      previousHash: block1.hash,
      parentCertificate: bad,
      parentStateRoot: computeStateRoot(db),
    });

    // The validators certify block 2 before this observer has its content...
    certify(env, [a, b], proposerAt2, 2, block2.hash);
    assert.equal(producer.isAwaitingContent(), true);
    // ...which then arrives, and is applied on the strength of that certificate.
    peer.deliverBlock(block2, 'relay', generateNodeIdentity().publicKey);
    assert.deepEqual(failures, []);
    assert.equal(getLatestBlock(db)!.hash, block2.hash);
    assert.deepEqual(blockStore(db).findCommitCertificate(1), cert1, 'the good certificate for block 1 is kept');
  });
});

describe('consensus and catch-up sync agree on the chain', () => {
  it('sync applying a different block where this node holds a certificate stops consensus', () => {
    const { db, set, peer, producer, local, remote, failures, dom } = setup({ observer: true });
    producer.start();
    const genesis = getLatestBlock(db)!;
    const certified = candidatePayload({ number: 1, previousHash: genesis.hash, day: 1 });
    certify({ peer, dom }, [local, remote], remote, 1, certified.hash);
    assert.equal(producer.isAwaitingContent(), true);

    // Sync hands us a different block 1.
    const other = candidatePayload({ number: 1, previousHash: genesis.hash, day: 2 });
    runTransaction(db, () => {
      blockStore(db).insert(payloadToBlock(other), false);
      blockStore(db).saveValidatorSnapshot(1, set.listAll());
    });
    producer.syncToChainHead();

    assert.equal(failures.length, 1, 'reported as a halt');
    assert.match(String(failures[0]), /commit certificate/);
    assert.equal(producer.getConsensusHeight(), 1, 'consensus did not move on past the conflict');
    producer.syncToChainHead(); // the runner calls this after every sync batch
    assert.equal(producer.getConsensusHeight(), 1, 'and stays stopped');
    assert.equal(failures.length, 1);
    assert.equal((producer as unknown as { runtime: { isFailStopped: () => boolean } }).runtime.isFailStopped(), true, 'for good (final review E2)');
  });

  it('after sync applies one block, the next round waits only what is left of the block interval', () => {
    // With the whole interval every time, a node that learns each block by
    // sync, a second or so after the validators committed it, starts every
    // round a block behind them and never catches up.
    const a = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(a);
    const clock = new ManualClock();
    const producer = new BftBlockProducer({
      db,
      peerManager: new BusPeer().asPeerManager(),
      validatorSet: set,
      day: 1,
      clock,
      startupDelayMs: 0,
      blockIntervalMs: 5000,
    });
    producers.push(producer);
    producer.start();
    const roundRunning = () =>
      (producer as unknown as { runtime: { driver: { controller: unknown } } }).runtime.driver.controller !== null;
    const syncIn = (payload: IncomingBlockPayload) => {
      runTransaction(db, () => {
        blockStore(db).insert(payloadToBlock(payload), false);
        blockStore(db).saveValidatorSnapshot(payload.number, set.listAll());
      });
      producer.syncToChainHead();
    };

    // Committed by the validators 10 seconds ago: their pause is long over.
    const now = Math.floor(Date.now() / 1000);
    const late = candidatePayload({ number: 1, previousHash: getLatestBlock(db)!.hash, timestamp: now - 10 });
    syncIn(late);
    assert.equal(producer.getConsensusHeight(), 2);
    clock.advance(0);
    assert.equal(roundRunning(), true, 'starts at once');

    // Committed just now: wait (most of) the interval, as the validators do.
    const fresh = candidatePayload({ number: 2, previousHash: late.hash, timestamp: now + 1 });
    syncIn(fresh);
    clock.advance(0);
    assert.equal(roundRunning(), false, 'still in the pause');
    clock.advance(5000);
    assert.equal(roundRunning(), true);
  });

  it('a commit for a height sync already passed moves consensus to the real next height', () => {
    const { db, set, peer, producer, local, remote, failures, dom } = setup();
    producer.start();
    const genesis = getLatestBlock(db)!;
    const block1 = candidatePayload({ number: 1, previousHash: genesis.hash, parentStateRoot: computeStateRoot(db), proveOn: db });
    peer.deliverBlock(block1, remote.accountId, remote.identity.publicKey);
    peer.deliverProposal(proposalFrom(remote, 1, 0, block1.hash, dom));
    peer.deliverVote(voteFrom(remote, 'prevote', 1, 0, block1.hash, dom));

    // Meanwhile catch-up sync applies blocks 1 and 2 (without telling the producer yet).
    const block2 = candidatePayload({ number: 2, previousHash: block1.hash, day: 2 });
    runTransaction(db, () => {
      const store = blockStore(db);
      store.insert(payloadToBlock(block1), false);
      store.saveValidatorSnapshot(1, set.listAll());
      store.insert(payloadToBlock(block2), false);
      store.saveValidatorSnapshot(2, set.listAll());
    });

    // The certificate for block 1 completes.
    peer.deliverVote(voteFrom(remote, 'precommit', 1, 0, block1.hash, dom));
    assert.deepEqual(failures, []);
    assert.equal(producer.getConsensusHeight(), 3, 'not height 2, which already exists');
    void local;
  });
});
