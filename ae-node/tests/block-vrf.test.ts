// Every block after genesis names its proposer and carries that proposer's
// ECVRF proof over the previous block's seed (core/consensus/block-vrf.ts).
// The proof's output is the block's seed: the next proposer is drawn from it,
// and so are juries (court/jury.ts). A proposer cannot change its output by
// trying other block contents, timestamps or certificate signatures, which is
// what made the old hash-based seed grindable.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils.js';
import { blockStore, createBlock, getBlock, getLatestBlock } from '../src/core/block.js';
import { blockContentBytes, withoutUnreadBlockFields } from '../src/core/block-size.js';
import { syncBlockEntry } from '../src/network/sync.js';
import {
  blockSeed,
  blockVrfAlpha,
  blockVrfProblem,
  neutralSeed,
  proveBlockVrf,
} from '../src/core/consensus/block-vrf.js';
import { ecvrfVerify } from '../src/core/consensus/ecvrf.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { selectProposer } from '../src/core/consensus/proposer-selection.js';
import { computeCertHash } from '../src/core/consensus/commit-certificate.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import {
  checkBlockContentIntegrity,
  computeBlockPayloadHash,
  payloadToBlock,
  validateIncomingBlock,
  type IncomingBlockPayload,
} from '../src/network/block-validator.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { makeValidator, freshValidatorDb, appendCertifiedBlock, type TestValidator } from './helpers/bft-chain.js';
import {
  BusPeer,
  ManualClock,
  addValidator,
  candidatePayload,
  certificateByAll,
  proposalFrom,
  splitProposer,
} from './helpers/consensus-harness.js';
import { proveTestBlock } from './helpers/block-vrf.js';

const producers: BftBlockProducer[] = [];
afterEach(() => {
  for (const p of producers) p.stop();
  producers.length = 0;
});

/** Two validators at genesis; `remote` proposes height 1, round 0. */
function twoValidators() {
  const a = makeValidator('validator-1');
  const b = makeValidator('validator-2');
  const { db, set } = freshValidatorDb(a);
  addValidator(db, b);
  const { local, remote } = splitProposer(set, db, a, b);
  const genesis = getLatestBlock(db)!;
  return { db, set, a, b, local, remote, genesis };
}

/** Block 1 on genesis, as `opts` says (proven by the round-0 proposer unless told otherwise). */
function block1(db: ReturnType<typeof twoValidators>['db'], day = 1): IncomingBlockPayload {
  const genesis = getLatestBlock(db)!;
  return candidatePayload({ number: 1, previousHash: genesis.hash, day, parentStateRoot: computeStateRoot(db) });
}

describe('the block seed', () => {
  it("is the proposer's VRF output over the parent's seed, not the block hash", () => {
    const { db, remote } = twoValidators();
    const payload = proveTestBlock(db, block1(db));
    assert.equal(payload.proposerId, remote.accountId);
    const genesis = getLatestBlock(db)!;
    const beta = ecvrfVerify(
      hexToBytes(remote.vrfPublicKey),
      blockVrfAlpha(chainDomainFor(db), 1, 0, blockSeed(genesis)),
      hexToBytes(payload.vrfProof!),
    );
    assert.ok(beta, 'the proof verifies against the registered key');
    assert.equal(blockSeed(payload), bytesToHex(beta.slice(0, 32)));
    assert.notEqual(blockSeed(payload), payload.hash);
    assert.equal(blockSeed(genesis), genesis.hash, 'genesis has no proposer: its hash seeds block 1');
  });

  it('does not change with anything the proposer chooses (contents, timestamp)', () => {
    const { db } = twoValidators();
    const one = proveTestBlock(db, block1(db, 1));
    const other = proveTestBlock(db, { ...block1(db, 2), timestamp: one.timestamp + 7 });
    assert.notEqual(one.hash, other.hash, 'two different blocks');
    assert.equal(blockSeed(one), blockSeed(other), 'one seed: the proposer has nothing to try out');
  });

  it('is stored with the block and read back', () => {
    const v = makeValidator('validator-1');
    const chain = freshValidatorDb(v);
    const block = createBlock(chain.db, 1, [], null, null, { accountId: v.accountId, vrfSecretKey: v.vrfSecretKey });
    const stored = blockStore(chain.db).findByNumber(1)!;
    assert.equal(stored.proposerId, v.accountId);
    assert.equal(stored.vrfProof, block.vrfProof);
    assert.equal(blockSeed(stored), blockSeed(block));
    assert.equal(blockVrfProblem(chain.db, stored), null);
  });
});

describe('blockVrfProblem', () => {
  it('a proof published in a later round cannot claim round 0 (fifth review D2)', () => {
    // Before, the proof did not cover the round: the round-0 proposer's proof
    // from a block it proposed in a later round let anyone build a fresh block
    // claiming round 0, leaving that proposer's output as the seed.
    const { db, remote } = twoValidators();
    const honest = proveTestBlock(db, block1(db));
    const genesisSeed = blockSeed(getLatestBlock(db)!);
    const laterRoundProof = proveBlockVrf(remote.vrfSecretKey, chainDomainFor(db), 1, 3, genesisSeed);
    const claim = { ...honest, proposerRound: 0, vrfProof: laterRoundProof, parentSeed: null };
    for (const round of [1, 3, 9]) {
      assert.match(String(blockVrfProblem(db, claim, { round })), /does not verify/, `voted on in round ${round}`);
    }
    assert.equal(blockVrfProblem(db, honest, { round: 3 }), null, 'the real round-0 proof still passes in a later round (a re-proposal)');
  });

  it('accepts the honest proof and refuses every other', () => {
    const { db, local, remote } = twoValidators();
    const honest = proveTestBlock(db, block1(db));
    assert.equal(blockVrfProblem(db, honest), null);

    const bare = block1(db);
    assert.match(String(blockVrfProblem(db, bare)), /carries no proposer VRF proof/);
    assert.match(String(blockVrfProblem(db, { ...honest, vrfProof: null })), /come together/);

    // Naming the proposer, proven with someone else's key.
    const forged = proveTestBlock(db, block1(db), { proposer: { accountId: remote.accountId, vrfSecretKey: local.vrfSecretKey } });
    assert.match(String(blockVrfProblem(db, forged)), /does not verify/);

    // The proposer's own key, but over the wrong input: another height, round, chain, or parent seed.
    const genesisSeed = blockSeed(getLatestBlock(db)!);
    for (const proof of [
      proveBlockVrf(remote.vrfSecretKey, chainDomainFor(db), 2, 0, genesisSeed),
      proveBlockVrf(remote.vrfSecretKey, chainDomainFor(db), 1, 1, genesisSeed),
      proveBlockVrf(remote.vrfSecretKey, 'another-chain/00', 1, 0, genesisSeed),
      proveBlockVrf(remote.vrfSecretKey, chainDomainFor(db), 1, 0, 'ab'.repeat(32)),
    ]) {
      assert.match(String(blockVrfProblem(db, { ...honest, vrfProof: proof })), /does not verify/);
    }

    // Not a validator, or no longer an active one.
    const stranger = makeValidator('stranger');
    const byStranger = proveTestBlock(db, block1(db), { proposer: stranger });
    assert.match(String(blockVrfProblem(db, byStranger)), /not an active validator/);
    db.prepare('UPDATE validators SET is_active = 0 WHERE account_id = ?').run(remote.accountId);
    assert.match(String(blockVrfProblem(db, honest)), /not an active validator/);
  });

  it('in a round, only the proposer scheduled for the round the block names, and not before that round', () => {
    const { db, set, local, remote } = twoValidators();
    // The first round `local` (not the round-0 proposer) is scheduled for.
    const seed = blockSeed(getLatestBlock(db)!);
    let r = 1;
    while (selectProposer(set.listActive(), 1, seed, r)!.accountId !== local.accountId) r++;
    const byLocal = proveTestBlock(db, block1(db), { round: r });
    assert.equal(byLocal.proposerId, local.accountId);
    assert.match(String(blockVrfProblem(db, byLocal, { round: r - 1 })), new RegExp(`first proposed in round ${r}, after round ${r - 1}`));
    assert.equal(blockVrfProblem(db, byLocal, { round: r }), null);
    assert.equal(blockVrfProblem(db, byLocal, { round: r + 3 }), null, 'a later round may re-propose it');
    assert.equal(blockVrfProblem(db, byLocal), null, 'catch-up sync: the certificate already proves the vote');
    // The same proposer claiming round 0, which it was not scheduled for.
    const claimsZero = proveTestBlock(db, block1(db), { proposer: local });
    assert.match(String(blockVrfProblem(db, claimsZero, { round: r })), /not the scheduled proposer of round 0/);
    // The round-0 proposer claiming local's round.
    const wrongRound = proveTestBlock(db, block1(db), { proposer: remote, round: r });
    assert.match(String(blockVrfProblem(db, wrongRound, { round: r })), new RegExp(`not the scheduled proposer of round ${r}`));
  });

  it('a block first proposed after round 0 leaves the neutral seed, whoever proposed it', () => {
    const { db, set, local, remote } = twoValidators();
    const parentSeed = blockSeed(getLatestBlock(db)!);
    const round0 = proveTestBlock(db, block1(db));
    let r = 1;
    while (selectProposer(set.listActive(), 1, parentSeed, r)!.accountId !== local.accountId) r++;
    let q = 1;
    while (selectProposer(set.listActive(), 1, parentSeed, q)!.accountId !== remote.accountId) q++;
    const byLocal = proveTestBlock(db, block1(db), { round: r });
    const byRemote = proveTestBlock(db, block1(db), { round: q });
    assert.equal(byLocal.parentSeed, parentSeed);
    assert.equal(blockSeed(byLocal), neutralSeed(1, parentSeed));
    assert.equal(blockSeed(byRemote), blockSeed(byLocal), 'any later round, any proposer: the same seed');
    assert.notEqual(blockSeed(round0), blockSeed(byLocal), 'round 0 leaves its VRF output');
    // The parent seed it carries is checked against the parent, and is part of the hash.
    const forged = { ...byLocal, parentSeed: 'ab'.repeat(32) };
    forged.hash = computeBlockPayloadHash(forged);
    assert.match(String(blockVrfProblem(db, forged, { round: r })), /parentSeed is not the seed block 0 left/);
    assert.match(String(checkBlockContentIntegrity({ ...byLocal, parentSeed: 'ab'.repeat(32) }).error), /hash mismatch/i);
    assert.match(String(checkBlockContentIntegrity({ ...byLocal, parentSeed: null }).error), /carries its parent's seed/);
    assert.match(String(checkBlockContentIntegrity({ ...round0, parentSeed }).error), /only a block first proposed after round 0/);
    assert.match(String(checkBlockContentIntegrity({ ...round0, proposerRound: -1 }).error), /proposerRound is not a round number/);
    assert.match(String(checkBlockContentIntegrity({ ...round0, proposerRound: undefined }).error), /come together/);
  });

  it('the proof is part of the block hash', () => {
    const { db, local } = twoValidators();
    const honest = proveTestBlock(db, block1(db));
    assert.equal(checkBlockContentIntegrity(honest).valid, true);
    // Swap in another valid proof (another validator, scheduled in a later round) under the same hash.
    const other = proveTestBlock(db, block1(db), { proposer: local });
    const swapped = { ...honest, proposerId: other.proposerId, vrfProof: other.vrfProof };
    assert.match(String(checkBlockContentIntegrity(swapped).error), /hash mismatch/i);
    assert.match(String(checkBlockContentIntegrity({ ...honest, vrfProof: 'zz' }).error), /vrfProof/);
  });
});

/** A producer for `local` at genesis, its peer `remote` proposing height 1 round 0. */
function producerFor(env: ReturnType<typeof twoValidators>) {
  const peer = new BusPeer();
  const producer = new BftBlockProducer({
    db: env.db,
    peerManager: peer.asPeerManager(),
    validatorSet: env.set,
    localValidator: {
      accountId: env.local.accountId,
      publicKey: env.local.identity.publicKey,
      secretKey: env.local.identity.secretKey,
      vrfSecretKey: env.local.vrfSecretKey,
    },
    day: 1,
    clock: new ManualClock(),
    startupDelayMs: 0,
  });
  producers.push(producer);
  producer.start();
  return { peer, producer };
}

describe('the vote gate', () => {
  const prevoteFor = (env: ReturnType<typeof twoValidators>, payload: IncomingBlockPayload, proposer: TestValidator) => {
    const { peer } = producerFor(env);
    peer.deliverBlock(payload, proposer.accountId, proposer.identity.publicKey);
    peer.deliverProposal(proposalFrom(proposer, 1, 0, payload.hash, chainDomainFor(env.db)));
    return peer.votesBroadcast('prevote').at(-1)?.blockHash;
  };

  it('votes for the block its scheduled proposer proved', () => {
    const env = twoValidators();
    const honest = proveTestBlock(env.db, block1(env.db));
    assert.equal(prevoteFor(env, honest, env.remote), honest.hash);
  });

  it('votes NIL on a block with no proof', () => {
    const env = twoValidators();
    assert.equal(prevoteFor(env, block1(env.db), env.remote), null);
  });

  it('votes NIL on a proof made with another key', () => {
    const env = twoValidators();
    const forged = proveTestBlock(env.db, block1(env.db), {
      proposer: { accountId: env.remote.accountId, vrfSecretKey: env.local.vrfSecretKey },
    });
    assert.equal(prevoteFor(env, forged, env.remote), null);
  });

  it('votes NIL on a block naming a proposer not scheduled for this round', () => {
    // Proven by the local validator itself, which is not round 0's proposer:
    // a validator cannot slip in its own proof (and so its own seed) out of turn.
    const env = twoValidators();
    const outOfTurn = proveTestBlock(env.db, block1(env.db), { proposer: env.local });
    assert.equal(prevoteFor(env, outOfTurn, env.remote), null);
  });
});

describe('catch-up sync', () => {
  function follower() {
    const v = makeValidator('validator-1');
    const chain = freshValidatorDb(v);
    const consensus = new BFTConsensus({
      validatorSet: chain.set,
      localAccountId: 'follower',
      localNodePublicKey: generateNodeIdentity().publicKey,
    });
    return { ...chain, v, consensus };
  }

  it('refuses a block without a proof, and takes the proven one', () => {
    const { db, set, v, consensus } = follower();
    const bare = block1(db);
    const check = (p: IncomingBlockPayload) =>
      validateIncomingBlock(db, consensus, p, v.accountId, v.identity.publicKey, { bftValidatorSet: set, skipBlockTimestampWindow: true });
    assert.match(String(check(bare).error), /carries no proposer VRF proof/);
    assert.equal(check(proveTestBlock(db, block1(db))).valid, true);
  });
});

describe('the proof travels with the block', () => {
  it('a gossiped copy (unread fields stripped) still carries it, and the vote gate takes it', () => {
    const env = twoValidators();
    const honest = proveTestBlock(env.db, block1(env.db));
    // As peer.ts receives it: JSON over the wire, padded with fields gossip strips.
    const wire = JSON.parse(JSON.stringify({ ...honest, parentValidatorSnapshot: [], commitCertificate: { height: 1 } }));
    const gossiped = withoutUnreadBlockFields(wire) as IncomingBlockPayload;
    assert.equal(gossiped.proposerId, honest.proposerId);
    assert.equal(gossiped.vrfProof, honest.vrfProof);
    assert.equal(checkBlockContentIntegrity(gossiped).valid, true);
    const { peer } = producerFor(env);
    peer.deliverBlock(gossiped, env.remote.accountId, env.remote.identity.publicKey);
    peer.deliverProposal(proposalFrom(env.remote, 1, 0, gossiped.hash, chainDomainFor(env.db)));
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, honest.hash);
  });

  it('a synced copy (sync reply entry, as the continuation file carries block H) carries it and validates', () => {
    const v = makeValidator('validator-1');
    const source = freshValidatorDb(v);
    const follower = freshValidatorDb(v, source.db);
    const consensus = new BFTConsensus({ validatorSet: follower.set, localAccountId: 'follower', localNodePublicKey: generateNodeIdentity().publicKey });
    const check = (p: IncomingBlockPayload) =>
      validateIncomingBlock(follower.db, consensus, p, 'any-peer', '', {
        bftValidatorSet: follower.set,
        skipProducerCheck: true,
        skipBlockTimestampWindow: true,
        skipCertTimestampWindow: true,
      });
    for (let h = 1; h <= 2; h++) {
      appendCertifiedBlock(source, v);
      const entry = JSON.parse(JSON.stringify(syncBlockEntry(source.db, getBlock(source.db, h)!))) as IncomingBlockPayload;
      assert.equal(entry.proposerId, v.accountId, `block ${h} names its proposer on the wire`);
      assert.equal(entry.vrfProof, getBlock(source.db, h)!.vrfProof);
      assert.equal(check(entry).valid, true, check(entry).error);
      assert.match(String(check({ ...entry, vrfProof: undefined, proposerId: undefined }).error), /come together/i);
      assert.match(String(check({ ...entry, vrfProof: undefined, proposerId: undefined, proposerRound: undefined }).error), /hash mismatch|carries no proposer VRF proof/i);
      // Stored as sync stores it (its state effects are not the point here).
      blockStore(follower.db).insert(payloadToBlock(entry), false);
      blockStore(follower.db).saveCommitCertificate(h, entry.commitCertificate!);
      blockStore(follower.db).saveValidatorSnapshot(h, follower.set.listAll());
    }
    assert.equal(blockSeed(getBlock(follower.db, 2)!), blockSeed(getBlock(source.db, 2)!), 'the follower stores the same seed');
  });

  it('counts toward the block size limit', () => {
    const { db } = twoValidators();
    const honest = proveTestBlock(db, block1(db));
    const bare = { ...honest, proposerId: undefined, vrfProof: undefined };
    assert.ok(blockContentBytes(honest) - blockContentBytes(bare) >= 160 + honest.proposerId!.length);
  });
});

describe('proposer selection', () => {
  it("draws each height's proposer from the parent's VRF seed, and a producer proves its own blocks", () => {
    // Find a chain where the VRF seed and the old hash seed pick different
    // proposers for height 2, so this test tells the two apart.
    for (let attempt = 0; attempt < 40; attempt++) {
      const env = twoValidators();
      const { db, set, a, b } = env;
      const proposer1 = set.listActive().find((x) => x.accountId === env.remote.accountId)!;
      const block = createBlock(db, 1, [], null, null, {
        accountId: proposer1.accountId,
        vrfSecretKey: (proposer1.accountId === a.accountId ? a : b).vrfSecretKey,
      });
      blockStore(db).saveValidatorSnapshot(1, set.listAll());
      blockStore(db).saveCommitCertificate(1, certificateByAll(set, [a, b], 1, block.hash, chainDomainFor(db)));
      const byVrf = selectProposer(set.listActive(), 2, blockSeed(block), 0)!.accountId;
      const byHash = selectProposer(set.listActive(), 2, block.hash, 0)!.accountId;
      if (byVrf === byHash) continue;

      // The validator the VRF seed picks proposes height 2.
      const chosen = byVrf === a.accountId ? a : b;
      const peer = new BusPeer();
      const clock = new ManualClock();
      const producer = new BftBlockProducer({
        db,
        peerManager: peer.asPeerManager(),
        validatorSet: set,
        localValidator: { accountId: chosen.accountId, publicKey: chosen.identity.publicKey, secretKey: chosen.identity.secretKey, vrfSecretKey: chosen.vrfSecretKey },
        day: 1,
        clock,
        startupDelayMs: 0,
      });
      producers.push(producer);
      producer.start();
      clock.advance(0);
      const proposal = peer.sent.find((m) => m.type === 'proposal' && m.data.height === 2);
      assert.ok(proposal, 'the VRF-chosen validator proposes height 2');
      const own = peer.blocksBroadcast().find((p) => p.number === 2) as unknown as IncomingBlockPayload;
      assert.ok(own, 'and ships its block');
      assert.equal(own.proposerId, chosen.accountId);
      assert.equal(own.prevCommitCertHash, computeCertHash(blockStore(db).findCommitCertificate(1)!));
      assert.equal(blockVrfProblem(db, own, { round: 0 }), null, 'its own block carries a proof that verifies');
      return;
    }
    assert.fail('no chain in 40 tries where the two seeds differ');
  });
});
