// A node that starts behind joins live rounds after it catches up
// (December 2026 consensus review).
//
// The bug: the BFT driver's height was fixed at boot (head + 1) and only moved
// on the driver's own commits. Catch-up sync applying blocks never moved it.
// So a node that started behind kept running rounds for a height the network
// had left: an observer followed only by the sync poll, and a validator that
// synced and then registered never voted. On a two-validator network, adding
// a third stalled the chain until a restart.
//
// The fix: BftDriver.advanceToHeight, reached through
// BftBlockProducer.syncToChainHead after every block sync applies (the runner
// calls it). These tests drive the producer by hand; the runner-level path is
// covered by validator-join-after-sync.e2e.ts.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { BftDriver, type IBftTransport } from '../src/core/consensus/bft-driver.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { blockStore, getBlock, getLatestBlock } from '../src/core/block.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { selectProposer } from '../src/core/consensus/proposer-selection.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import type { IValidatorSet } from '../src/core/consensus/IValidatorSet.js';
import type { Proposal } from '../src/core/consensus/proposal.js';
import type { Vote } from '../src/core/consensus/votes.js';
import { computeCertHash } from '../src/core/consensus/commit-certificate.js';
import { createBlock } from '../src/core/block.js';
import { runTransaction } from '../src/db/connection.js';
import { PRECISION } from '../src/core/constants.js';
import { makeValidator, freshValidatorDb, type TestValidator, type ValidatorDb } from './helpers/bft-chain.js';
import { blockSeed } from '../src/core/consensus/block-vrf.js';
import {
  ManualClock,
  BusPeer,
  addValidator,
  certificateByAll,
  nextBlockOn,
  proposalFrom,
  voteFrom,
} from './helpers/consensus-harness.js';
import { createAccount } from '../src/core/account.js';

const producers: BftBlockProducer[] = [];
afterEach(() => {
  for (const p of producers) p.stop();
  producers.length = 0;
});

const asLocal = (v: TestValidator) => ({
  accountId: v.accountId,
  publicKey: v.identity.publicKey,
  secretKey: v.identity.secretKey,
  vrfSecretKey: v.vrfSecretKey,
});

class RecordingTransport implements IBftTransport {
  readonly proposals: Proposal[] = [];
  readonly votes: Vote[] = [];
  private proposalHandler: ((p: Proposal) => void) | null = null;
  private voteHandler: ((v: Vote) => void) | null = null;
  broadcastProposal(p: Proposal): void {
    this.proposals.push(p);
  }
  broadcastVote(v: Vote): void {
    this.votes.push(v);
  }
  onProposal(h: (p: Proposal) => void): void {
    this.proposalHandler = h;
  }
  onVote(h: (v: Vote) => void): void {
    this.voteHandler = h;
  }
  deliverProposal(p: Proposal): void {
    this.proposalHandler?.(p);
  }
  deliverVote(v: Vote): void {
    this.voteHandler?.(v);
  }
}

/** Append a block to `source` certified by all of `signers` (the set voting at that height). */
function appendBlock(source: ValidatorDb, signers: TestValidator[]): void {
  const store = blockStore(source.db);
  const head = getLatestBlock(source.db)!;
  const parentCert = head.number >= 1 ? store.findCommitCertificate(head.number) : null;
  const block = createBlock(source.db, 1, [], null, parentCert ? computeCertHash(parentCert) : null);
  store.saveValidatorSnapshot(block.number, source.set.listAll());
  store.saveCommitCertificate(block.number, certificateByAll(source.set, signers, block.number, block.hash, chainDomainFor(source.db)));
}

/**
 * What the runner's sync handler does with each certified historical block:
 * persist it with its certificates, snapshot the set that signed it, apply
 * its changes (`afterApply`), then tell the producer the chain moved.
 */
function syncBlocks(
  from: DatabaseSync,
  to: ValidatorDb,
  producer: BftBlockProducer,
  upTo: number,
  afterApply: (height: number) => void = () => {},
): void {
  for (let h = (getLatestBlock(to.db)?.number ?? 0) + 1; h <= upTo; h++) {
    const block = getBlock(from, h)!;
    runTransaction(to.db, () => {
      const store = blockStore(to.db);
      store.insert(block, false);
      store.saveCommitCertificate(h, blockStore(from).findCommitCertificate(h)!);
      store.saveValidatorSnapshot(h, to.set.listAll());
      afterApply(h);
    });
    producer.syncToChainHead();
  }
}

/** The proposer at (height, round 0), seeded by the parent block's VRF output as the producer does. */
function proposerAt(set: IValidatorSet, db: DatabaseSync, height: number): string {
  return selectProposer(set.listActive(), height, blockSeed(getBlock(db, height - 1)!), 0)!.accountId;
}

describe('BftDriver.advanceToHeight', () => {
  it('drops the old height (round, lock, timers), replays buffered messages, never goes back', () => {
    const a = makeValidator('validator-1');
    const b = makeValidator('validator-2');
    const { db, set } = freshValidatorDb(a);
    addValidator(db, b);
    const seed = 'fixed-seed';
    // Local is NOT the proposer at height 9, so a remote proposal can arrive there.
    const p9 = selectProposer(set.listActive(), 9, seed, 0)!;
    const remote = p9.accountId === a.accountId ? a : b;
    const local = remote === a ? b : a;

    const transport = new RecordingTransport();
    const clock = new ManualClock();
    const driver = new BftDriver({
      transport,
      clock,
      validatorSet: set,
      initialHeight: 1,
      proposerSeedFor: () => seed,
      localValidator: asLocal(local),
      blockProviderFor: (h) => h.toString(16).padStart(64, '0'),
      onCommit: () => {},
    });
    driver.start();

    // Lock at height 1: whoever proposes, both prevote it and we precommit.
    let hash1 = 'ab'.repeat(32);
    if (selectProposer(set.listActive(), 1, seed, 0)!.accountId === local.accountId) {
      hash1 = transport.proposals[0].blockHash;
    } else {
      transport.deliverProposal(proposalFrom(remote, 1, 0, hash1));
    }
    transport.deliverVote(voteFrom(remote, 'prevote', 1, 0, hash1));
    assert.equal(driver.getCurrentLock()?.blockHash, hash1, 'locked at height 1');
    assert.ok(driver.getPinnedHashes().has(hash1));

    driver.advanceToHeight(9);
    assert.equal(driver.getCurrentHeight(), 9);
    assert.equal(driver.getCurrentRound(), 0);
    assert.equal(driver.getCurrentLock(), null, 'a lock at a decided height is gone');
    assert.equal(driver.getPinnedHashes().size, 0);

    // Arrives before the deferred round start: buffered, then replayed.
    const hash9 = 'cd'.repeat(32);
    transport.deliverProposal(proposalFrom(remote, 9, 0, hash9));
    const votesBefore = transport.votes.length;
    clock.advance(0);
    const prevote9 = transport.votes.slice(votesBefore).find((v) => v.kind === 'prevote');
    assert.equal(prevote9?.height, 9);
    assert.equal(prevote9?.blockHash, hash9, 'votes for the height-9 proposal (an old lock would have forced NIL)');

    driver.advanceToHeight(4);
    assert.equal(driver.getCurrentHeight(), 9, 'never moves backward');

    // No timer left over from height 1 ever produces a height-1 vote.
    const afterAdvance = transport.votes.length;
    clock.advance(60_000);
    assert.ok(transport.votes.slice(afterAdvance).every((v) => v.height >= 9));
    driver.stop();
  });
});

describe('A node that starts behind', () => {
  it('catches up by sync, then votes in rounds for later heights', () => {
    const a = makeValidator('validator-1');
    const b = makeValidator('validator-2');
    const source = freshValidatorDb(a);
    addValidator(source.db, b);
    for (let i = 0; i < 3; i++) appendBlock(source, [a, b]);

    // Same genesis and validators, but nothing past genesis: three blocks behind.
    const behind = freshValidatorDb(a, source.db);
    addValidator(behind.db, b);
    const height4Proposer = proposerAt(source.set, source.db, 4);
    const local = height4Proposer === a.accountId ? b : a; // so the remote proposes height 4
    const remote = local === a ? b : a;

    const clock = new ManualClock();
    const peer = new BusPeer();
    const producer = new BftBlockProducer({
      db: behind.db,
      peerManager: peer.asPeerManager(),
      validatorSet: behind.set,
      localValidator: asLocal(local),
      day: 1,
      clock,
      startupDelayMs: 0,
    });
    producers.push(producer);
    producer.start();
    assert.equal(producer.getConsensusHeight(), 1, 'starts on the height after its stale head');

    syncBlocks(source.db, behind, producer, 3);
    assert.equal(producer.getConsensusHeight(), 4, 'consensus follows the synced head');
    clock.advance(0);

    // The live network proposes height 4.
    const block4 = nextBlockOn(behind.db);
    peer.deliverBlock(block4, remote.accountId, remote.identity.publicKey);
    peer.deliverProposal(proposalFrom(remote, 4, 0, block4.hash, chainDomainFor(behind.db)));
    const prevote = peer.votesBroadcast('prevote').at(-1);
    assert.equal(prevote?.height, 4);
    assert.equal(prevote?.blockHash, block4.hash, 'votes for the live proposal');

    peer.deliverVote(voteFrom(remote, 'prevote', 4, 0, block4.hash, chainDomainFor(behind.db)));
    assert.equal(peer.votesBroadcast('precommit').at(-1)?.blockHash, block4.hash);
    peer.deliverVote(voteFrom(remote, 'precommit', 4, 0, block4.hash, chainDomainFor(behind.db)));
    assert.equal(getLatestBlock(behind.db)!.hash, block4.hash, 'commits height 4 live, not by sync');
    assert.equal(producer.getConsensusHeight(), 5);
  });

  it('a validator that joins by registration while syncing votes once it is in the set', () => {
    const founder = makeValidator('validator-1');
    const candidate = makeValidator('candidate');
    const REGISTER_AT = 2;
    const register = (db: DatabaseSync) =>
      registerValidator(db, {
        accountId: candidate.accountId,
        nodePublicKey: candidate.identity.publicKey,
        vrfPublicKey: candidate.vrfPublicKey,
        stake: 200n * PRECISION,
        now: 1_000,
      });
    const fund = (db: DatabaseSync) => {
      const acct = createAccount(db, 'individual', 1, 100);
      db.prepare('UPDATE accounts SET id = ? WHERE id = ?').run(candidate.accountId, acct.account.id);
      db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run((500n * PRECISION).toString(), candidate.accountId);
    };

    // The network: the founder alone certifies blocks 1-2; block 2 registers the candidate.
    const source = freshValidatorDb(founder);
    fund(source.db);
    appendBlock(source, [founder]);
    appendBlock(source, [founder]);
    register(source.db);

    // The candidate's node: configured as a validator, not yet in the set, behind.
    const node = freshValidatorDb(founder, source.db);
    fund(node.db);
    const clock = new ManualClock();
    const peer = new BusPeer();
    const producer = new BftBlockProducer({
      db: node.db,
      peerManager: peer.asPeerManager(),
      validatorSet: node.set,
      localValidator: asLocal(candidate),
      day: 1,
      clock,
      startupDelayMs: 0,
    });
    producers.push(producer);
    producer.start();

    syncBlocks(source.db, node, producer, 2, (h) => {
      if (h === REGISTER_AT) register(node.db);
    });
    assert.equal(node.set.findByAccountId(candidate.accountId)?.isActive, true, 'registered by the synced block');
    assert.equal(producer.getConsensusHeight(), 3);
    clock.advance(0);

    // Height 3 needs both votes now (quorum 2 of 2): the chain only moves if the candidate votes.
    let block3Hash: string;
    if (proposerAt(node.set, node.db, 3) === candidate.accountId) {
      const own = peer.blocksBroadcast().at(-1)!;
      assert.equal(own.number, 3, 'the candidate proposes height 3 itself');
      block3Hash = own.hash as string;
    } else {
      const block3 = nextBlockOn(node.db);
      peer.deliverBlock(block3, founder.accountId, founder.identity.publicKey);
      peer.deliverProposal(proposalFrom(founder, 3, 0, block3.hash, chainDomainFor(node.db)));
      block3Hash = block3.hash;
    }
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, block3Hash, 'the candidate prevotes');
    peer.deliverVote(voteFrom(founder, 'prevote', 3, 0, block3Hash, chainDomainFor(node.db)));
    assert.equal(peer.votesBroadcast('precommit').at(-1)?.blockHash, block3Hash, 'the candidate precommits');
    peer.deliverVote(voteFrom(founder, 'precommit', 3, 0, block3Hash, chainDomainFor(node.db)));

    assert.equal(getLatestBlock(node.db)!.hash, block3Hash);
    const cert = blockStore(node.db).findCommitCertificate(3)!;
    assert.deepEqual(
      cert.precommits.map((p) => p.validatorAccountId).sort(),
      [candidate.accountId, founder.accountId].sort(),
      'the certificate for height 3 carries the new validator',
    );
  });
});
