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
// checked. Everything else still runs and still bans: a forged parent
// certificate relayed by the same observer is still a ban.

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
  return { v, chain, pm, bans, relay };
}

describe('Live gossip relayed by a non-validator', () => {
  it('does not ban an observer for relaying a valid next block, and does not apply it', () => {
    const { chain, pm, bans, relay } = observerNode();
    const block2 = nextBlockOn(chain.db);
    pm.emit('block:received', block2, relay.id, relay.key);
    assert.deepEqual(bans, [], 'relaying an honest block is not misbehaviour');
    assert.equal(pm.isBanned(relay.key), false);
    assert.equal(getLatestBlock(chain.db)!.number, 1, 'gossip alone never applies a block');
  });

  it('still bans the relayer of a block whose parent certificate was forged', () => {
    const { chain, pm, bans, relay } = observerNode();
    // A certificate for block 1 signed by a key that was never a validator.
    const stranger = makeValidator('stranger');
    const forged = certificateFor(freshValidatorDb(stranger).set, stranger, 1, getLatestBlock(chain.db)!.hash);
    const bad = candidatePayload({ number: 2, previousHash: getLatestBlock(chain.db)!.hash, parentCertificate: forged });
    pm.emit('block:received', bad, relay.id, relay.key);
    assert.equal(bans.length, 1, 'a forged certificate is a ban whoever relays it');
    assert.match(bans[0].reason ?? '', /parentCertificate verification failed/);
    assert.equal(getLatestBlock(chain.db)!.number, 1);
  });

  it('applies the relayed block only once the validators certify it', () => {
    const { v, chain, pm, bans, relay } = observerNode();
    const clock = new ManualClock();
    const producer = new BftBlockProducer({
      db: chain.db,
      peerManager: pm,
      validatorSet: chain.set,
      day: 1,
      clock,
      startupDelayMs: 0,
    });
    producer.start();
    cleanups.push(() => producer.stop());

    const block2 = nextBlockOn(chain.db);
    pm.emit('block:received', block2, relay.id, relay.key);
    assert.deepEqual(bans, []);
    assert.ok(producer.hasStashed(block2.hash), 'stashed as a candidate');

    pm.emit('proposal:received', proposalFrom(v, 2, 0, block2.hash));
    pm.emit('prevote:received', voteFrom(v, 'prevote', 2, 0, block2.hash));
    assert.equal(getLatestBlock(chain.db)!.number, 1, 'a proposal and a polka are not finality');

    pm.emit('precommit:received', voteFrom(v, 'precommit', 2, 0, block2.hash));
    assert.equal(getLatestBlock(chain.db)!.number, 2, 'applied with the commit certificate');
    assert.equal(getLatestBlock(chain.db)!.hash, block2.hash);
    // The certificate it applied with is the one the validator signed.
    const cert = blockStore(chain.db).findCommitCertificate(2)!;
    assert.equal(cert.blockHash, block2.hash);
    assert.deepEqual(cert.precommits.map((p) => p.validatorAccountId), [v.accountId]);
  });
});
