// Live gossip relayed by an observer (December 2026 consensus review).
//
// The bug: ChainSync's live 'block:received' handler checked the envelope
// sender against the validator set. peer.ts re-wraps every relayed block
// under the relayer's own key, so the check tested the relayer, not the
// producer. An observer (the default for every node without a validator
// account) relaying an honest block H+1 was refused as "not an accepted block
// producer" and banned, with escalating bans.
//
// The fix: the live path does not apply anything; a block applies only with a
// finality proof (this node's own commit certificate on the live path, a
// verified certificate on the sync path), so the relayer's identity is not
// checked. Everything else still runs.
//
// Hardening (December 2026, second review): the live path never bans at all.
// A bad block is simply not relayed (peer.ts relays a block only when a
// listener accepts it), so it stops at the first honest node, while a ban here
// could cut honest validators off each other over one block they relayed.
//
// Wave 4: the candidate is passed on by the block producer, and only once a
// proposal names it (and, at the next height, it passes the checks a vote
// needs). ChainSync no longer relays live candidates at all: anyone can mint
// one that passes its checks, and honest nodes spread those under their own
// names (gossip-admission.test.ts).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { blockStore, getLatestBlock } from '../src/core/block.js';
import { ChainSync } from '../src/network/sync.js';
import { PeerManager } from '../src/network/peer.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import {
  makeValidator,
  freshValidatorDb,
  appendCertifiedBlock,
  certificateFor,
} from './helpers/bft-chain.js';
import { ManualClock, nextBlockOn, candidatePayload, proposalFrom, voteFrom } from './helpers/consensus-harness.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { VoteSet } from '../src/core/consensus/vote-aggregator.js';
import { signVote } from '../src/core/consensus/votes.js';
import { buildCommitCertificate } from '../src/core/consensus/commit-certificate.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups.length = 0;
});

/** A node (observer) at height 1 of a one-validator chain, with live gossip validation wired. */
function observerNode() {
  const v = makeValidator('validator-1');
  const chain = freshValidatorDb(v);
  appendCertifiedBlock(chain, v); // block 1, certified: block 2 must seal and ship cert(1)
  const identity = generateNodeIdentity();
  const pm = new PeerManager(identity, 'observer-node', 'relay-genesis');
  const consensus = new BFTConsensus({ validatorSet: chain.set, localNodePublicKey: identity.publicKey });
  void new ChainSync(chain.db, pm, consensus, chain.set);
  const bans: Array<{ publicKey: string; reason?: string }> = [];
  pm.on('peer:banned', (e: { publicKey: string; reason?: string }) => bans.push(e));
  const relay = { id: 'observer-relay', key: generateNodeIdentity().publicKey };
  const producer = new BftBlockProducer({
    db: chain.db,
    peerManager: pm,
    validatorSet: chain.set,
    day: 1,
    clock: new ManualClock(),
    startupDelayMs: 0,
  });
  producer.start();
  cleanups.push(() => producer.stop());
  const dom = chainDomainFor(chain.db);
  /** The validator's proposal naming `hash` at height 2, as peer.ts hands it on. */
  const propose = (hash: string) => pm.emit('proposal:received', proposalFrom(v, 2, 0, hash, dom));
  return { v, chain, pm, bans, relay, producer, propose, dom };
}

describe('Live gossip relayed by a non-validator', () => {
  it('does not ban an observer for relaying a valid next block, relays it on once proposed, and does not apply it', () => {
    const { chain, pm, bans, relay, propose } = observerNode();
    const block2 = nextBlockOn(chain.db);
    let relayed = 0;
    pm.emit('block:received', block2, relay.id, relay.key, () => relayed++);
    assert.deepEqual(bans, [], 'relaying an honest block is not misbehaviour');
    assert.equal(relayed, 0, 'held until a proposal names it');
    propose(block2.hash);
    assert.equal(relayed, 1, 'a valid next block is passed on once proposed');
    assert.equal(pm.isBanned(relay.key), false);
    assert.equal(getLatestBlock(chain.db)!.number, 1, 'gossip alone never applies a block');
  });

  it('relays a next block whose parent certificate was signed long ago (a slow round)', () => {
    const { v, chain, pm, bans, relay, propose } = observerNode();
    // Block 1 was decided twenty minutes ago: its precommits are older than
    // the ten-minute window a live vote must fall in. Signatures and quorum
    // still prove it was finalized.
    const then = Math.floor(Date.now() / 1000) - 1200;
    const head = getLatestBlock(chain.db)!;
    const dom = chainDomainFor(chain.db);
    const vs = new VoteSet('precommit', 1, 0, chain.set, { chainDomain: dom, nowSec: () => then });
    vs.addVote(
      signVote({
        kind: 'precommit',
        height: 1,
        round: 0,
        blockHash: head.hash,
        validatorAccountId: v.accountId,
        validatorPublicKey: v.identity.publicKey,
        validatorSecretKey: v.identity.secretKey,
        now: then,
        chainDomain: dom,
      }),
    );
    blockStore(chain.db).saveCommitCertificate(1, buildCommitCertificate(vs)!);
    const block2 = nextBlockOn(chain.db);
    let relayed = 0;
    pm.emit('block:received', block2, relay.id, relay.key, () => relayed++);
    propose(block2.hash);
    assert.equal(relayed, 1);
    assert.deepEqual(bans, []);
  });

  it('neither bans nor relays a block whose parent certificate was forged', () => {
    const { chain, pm, bans, relay, propose } = observerNode();
    // A certificate for block 1 signed by a key that was never a validator.
    const stranger = makeValidator('stranger');
    const forged = certificateFor(freshValidatorDb(stranger).set, stranger, 1, getLatestBlock(chain.db)!.hash);
    const bad = candidatePayload({ number: 2, previousHash: getLatestBlock(chain.db)!.hash, parentCertificate: forged });
    let relayed = 0;
    pm.emit('block:received', bad, relay.id, relay.key, () => relayed++);
    propose(bad.hash); // even named by a proposal
    assert.deepEqual(bans, [], 'no ban on the live path: the relayer may be an honest node');
    assert.equal(relayed, 0, 'the bad block stops here');
    assert.equal(getLatestBlock(chain.db)!.number, 1);
  });

  it('applies the relayed block only once the validators certify it', () => {
    const { v, chain, pm, bans, relay, producer } = observerNode();

    const block2 = nextBlockOn(chain.db);
    pm.emit('block:received', block2, relay.id, relay.key);
    assert.deepEqual(bans, []);
    assert.ok(producer.hasStashed(block2.hash), 'stashed as a candidate');

    const dom = chainDomainFor(chain.db);
    pm.emit('proposal:received', proposalFrom(v, 2, 0, block2.hash, dom));
    pm.emit('prevote:received', voteFrom(v, 'prevote', 2, 0, block2.hash, dom));
    assert.equal(getLatestBlock(chain.db)!.number, 1, 'a proposal and a polka are not finality');

    pm.emit('precommit:received', voteFrom(v, 'precommit', 2, 0, block2.hash, dom));
    assert.equal(getLatestBlock(chain.db)!.number, 2, 'applied with the commit certificate');
    assert.equal(getLatestBlock(chain.db)!.hash, block2.hash);
    // The certificate it applied with is the one the validator signed.
    const cert = blockStore(chain.db).findCommitCertificate(2)!;
    assert.equal(cert.blockHash, block2.hash);
    assert.deepEqual(cert.precommits.map((p) => p.validatorAccountId), [v.accountId]);
  });
});
