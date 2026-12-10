// Consensus signatures name their chain, and certificates hash canonically
// (December 2026, consensus hardening after the second review).
//
// 1. Commit-certificate hashing joined fields with ':' and '|' and checked no
//    types, so a copy of a real certificate with a precommit's round as the
//    string "0", or its validator id wrapped as ["id"], hashed exactly like
//    the real one while failing verification. Relayed under a real block's
//    hash, one such copy could get honest candidates refused or a bad
//    certificate stored. Now every certificate is shape-checked wherever it is
//    parsed and hashed as typed JSON.
//
// 14. Vote and proposal signatures did not cover the network or the genesis.
//    A validator reusing its key on a testnet, or across a fresh genesis, could
//    be slashed here with a precommit from that other chain paired with one
//    from this chain. Now every signature folds in "<networkId>/<genesisHash>"
//    and every verifier checks against this chain's.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  canonicalVoteBytes,
  signVote,
  verifyVote,
  voteShapeProblem,
  DEFAULT_CHAIN_DOMAIN,
  type Vote,
} from '../src/core/consensus/votes.js';
import { signProposal, verifyProposal } from '../src/core/consensus/proposal.js';
import {
  certificateShapeProblem,
  computeCertHash,
  verifyCommitCertificate,
  buildCommitCertificate,
  type CommitCertificate,
} from '../src/core/consensus/commit-certificate.js';
import { VoteSet } from '../src/core/consensus/vote-aggregator.js';
import { verifyEquivocationEvidence, slashValidator } from '../src/core/consensus/slashing.js';
import {
  evidenceAdmissionProblem,
  evidenceProblem,
  type EquivocationEvidence,
} from '../src/core/consensus/equivocation-evidence.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { getLatestBlock } from '../src/core/block.js';
import { checkParentCertificateSeal } from '../src/network/block-validator.js';
import { makeValidator, freshValidatorDb } from './helpers/bft-chain.js';
import { addValidator, candidatePayload, certificateByAll } from './helpers/consensus-harness.js';
import { makeNetwork, openNode, networkDomain, commitOnAll } from './helpers/lane-chain.js';
import { genesisBlockHash } from '../src/node/genesis-config.js';

/** Three validators and a real certificate for block 1 at the default domain. */
function realCertificate() {
  const a = makeValidator('validator-1');
  const b = makeValidator('validator-2');
  const c = makeValidator('validator-3');
  const { db, set } = freshValidatorDb(a);
  addValidator(db, b);
  addValidator(db, c);
  const genesis = getLatestBlock(db)!;
  const block1 = candidatePayload({ number: 1, previousHash: genesis.hash });
  const cert = certificateByAll(set, [a, b, c], 1, block1.hash);
  return { db, set, a, b, c, genesis, block1, cert };
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

describe('commit certificates hash canonically and are shape-checked', () => {
  it('a copy with a precommit round as a string, or an id wrapped in an array, no longer shares the real hash', () => {
    const { cert } = realCertificate();
    const roundAsString = clone(cert) as unknown as { precommits: Array<Record<string, unknown>> };
    roundAsString.precommits[0].round = '0';
    const wrappedId = clone(cert) as unknown as { precommits: Array<Record<string, unknown>> };
    wrappedId.precommits[1].validatorAccountId = [cert.precommits[1].validatorAccountId];

    for (const junk of [roundAsString, wrappedId]) {
      const copy = junk as unknown as CommitCertificate;
      assert.ok(certificateShapeProblem(copy), 'the copy is malformed');
      assert.throws(() => computeCertHash(copy), /malformed commit certificate/, 'and has no hash at all');
    }
    // The real one still hashes, and only to its own hash.
    assert.match(computeCertHash(cert), /^[0-9a-f]{64}$/);
  });

  it('a block cannot ship a malformed copy of the certificate it seals', () => {
    const { cert, block1 } = realCertificate();
    const honest = candidatePayload({ number: 2, previousHash: block1.hash, parentCertificate: cert });
    assert.equal(checkParentCertificateSeal(honest).valid, true);
    const copy = clone(cert) as unknown as { precommits: Array<Record<string, unknown>> };
    copy.precommits[0].round = '0';
    const swapped = { ...honest, parentCertificate: copy as unknown as CommitCertificate };
    const seal = checkParentCertificateSeal(swapped);
    assert.equal(seal.valid, false);
    assert.match(seal.error ?? '', /malformed parent certificate/);
  });

  it('the precommit order does not change the hash; any changed field does', () => {
    const { cert } = realCertificate();
    const reversed = { ...cert, precommits: [...cert.precommits].reverse() };
    assert.equal(computeCertHash(reversed), computeCertHash(cert));
    const otherTime = clone(cert);
    otherTime.precommits[0].timestamp += 1;
    assert.notEqual(computeCertHash(otherTime), computeCertHash(cert));
  });

  it('verification refuses extra fields, upper-case hex and more precommits than validators', () => {
    const { cert, set } = realCertificate();
    assert.equal(verifyCommitCertificate(cert, set, { skipTimestampWindow: true }).valid, true);

    const extraOnCert = { ...clone(cert), note: 'hi' } as unknown as CommitCertificate;
    assert.match(verifyCommitCertificate(extraOnCert, set).error ?? '', /unexpected field/);

    const extraOnVote = clone(cert);
    (extraOnVote.precommits[0] as unknown as Record<string, unknown>).relayHint = 'x';
    assert.match(verifyCommitCertificate(extraOnVote, set).error ?? '', /unexpected field/);

    const upper = clone(cert);
    upper.precommits[0].signature = upper.precommits[0].signature.toUpperCase();
    assert.match(verifyCommitCertificate(upper, set).error ?? '', /lower-case hex/);

    const padded = clone(cert);
    padded.precommits.push(clone(cert.precommits[0]));
    assert.match(
      verifyCommitCertificate(padded, set, { skipTimestampWindow: true }).error ?? '',
      /3 active validators/,
    );
  });

  it('an upper-case spelling of a valid vote signature no longer verifies', () => {
    const v = makeValidator('validator-1');
    const vote = signVote({
      kind: 'prevote',
      height: 1,
      round: 0,
      blockHash: 'ab'.repeat(32),
      validatorAccountId: v.accountId,
      validatorPublicKey: v.identity.publicKey,
      validatorSecretKey: v.identity.secretKey,
    });
    assert.equal(verifyVote(vote), true);
    assert.equal(verifyVote({ ...vote, signature: vote.signature.toUpperCase() }), false);
    assert.equal(verifyVote({ ...vote, round: '0' as unknown as number }), false);
    assert.ok(voteShapeProblem({ ...vote, height: 0 }));
  });

  it('the vote aggregator keeps only a vote\'s own fields, so its certificate is well formed', () => {
    const { set, a, b, c, block1 } = realCertificate();
    const vs = new VoteSet('precommit', 1, 0, set);
    for (const v of [a, b, c]) {
      const vote = signVote({
        kind: 'precommit',
        height: 1,
        round: 0,
        blockHash: block1.hash,
        validatorAccountId: v.accountId,
        validatorPublicKey: v.identity.publicKey,
        validatorSecretKey: v.identity.secretKey,
      });
      // A relay added a property; the signature does not cover it.
      assert.equal(vs.addVote({ ...vote, relayHint: 'x' } as unknown as Vote).status, 'added');
    }
    const built = buildCommitCertificate(vs)!;
    assert.equal(certificateShapeProblem(built), null);
    assert.equal('relayHint' in vs.allVotes()[0], false);
  });
});

describe('vote and proposal signatures are bound to the chain', () => {
  const v = makeValidator('validator-1');
  const vote = (chainDomain?: string, blockHash = 'ab'.repeat(32)) =>
    signVote({
      kind: 'precommit',
      height: 3,
      round: 0,
      blockHash,
      validatorAccountId: v.accountId,
      validatorPublicKey: v.identity.publicKey,
      validatorSecretKey: v.identity.secretKey,
      chainDomain,
    });

  it('a vote verifies only for the chain it was signed for', () => {
    const here = `ae-main/${'11'.repeat(32)}`;
    const otherNetwork = `ae-testnet/${'11'.repeat(32)}`;
    const otherGenesis = `ae-main/${'22'.repeat(32)}`;
    const signed = vote(here);
    assert.equal(verifyVote(signed, { chainDomain: here }), true);
    assert.equal(verifyVote(signed, { chainDomain: otherNetwork }), false);
    assert.equal(verifyVote(signed, { chainDomain: otherGenesis }), false);
    assert.equal(verifyVote(signed), false, 'nor for no chain at all');
    assert.ok(canonicalVoteBytes(signed, here).includes(here));
  });

  it('a proposal verifies only for the chain it was signed for', () => {
    const here = `ae-main/${'11'.repeat(32)}`;
    const p = signProposal({
      height: 3,
      round: 0,
      blockHash: 'cd'.repeat(32),
      proposerAccountId: v.accountId,
      proposerPublicKey: v.identity.publicKey,
      proposerSecretKey: v.identity.secretKey,
      chainDomain: here,
    });
    assert.equal(verifyProposal(p, { chainDomain: here }), true);
    assert.equal(verifyProposal(p, { chainDomain: `ae-testnet/${'11'.repeat(32)}` }), false);
    assert.equal(verifyProposal(p), false);
  });

  it('a certificate signed on another chain does not verify here', () => {
    const { db, set, a, b, c, block1 } = realCertificate();
    const here = chainDomainFor(db);
    assert.equal(here, `ae-local/${getLatestBlock(db)!.hash}`, 'network id, then the genesis block hash');
    const foreign = certificateByAll(set, [a, b, c], 1, block1.hash, `ae-testnet/${getLatestBlock(db)!.hash}`);
    const local = certificateByAll(set, [a, b, c], 1, block1.hash, here);
    assert.equal(verifyCommitCertificate(local, set, { skipTimestampWindow: true, chainDomain: here }).valid, true);
    const r = verifyCommitCertificate(foreign, set, { skipTimestampWindow: true, chainDomain: here });
    assert.equal(r.valid, false);
    assert.match(r.error ?? '', /signature/);
  });

  it('double-sign evidence from another network or another genesis is refused, and slashes nobody', () => {
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    commitOnAll([db]); // block 1: the height the votes are for
    const offender = net.keystores[1];
    const here = networkDomain(net);
    assert.equal(chainDomainFor(db), here);

    const pairFor = (chainDomain: string): EquivocationEvidence => {
      const sign = (blockHash: string) =>
        signVote({
          kind: 'precommit',
          height: 1,
          round: 0,
          blockHash,
          validatorAccountId: offender.accountId,
          validatorPublicKey: offender.publicKey,
          validatorSecretKey: offender.secretKey,
          now: 1_790_000_100,
          chainDomain,
        });
      return { first: sign('aa'.repeat(32)), second: sign('bb'.repeat(32)) };
    };

    // The same key voted at the same height and round on a testnet...
    const otherNetwork = pairFor(`ae-testnet/${genesisBlockHash(net.spec)}`);
    // ...and on this network before a fresh genesis.
    const otherGenesis = pairFor(`${net.spec.networkId}/${'99'.repeat(32)}`);
    // One vote from here, one from elsewhere: still not a pair.
    const mixed: EquivocationEvidence = { first: pairFor(here).first, second: otherNetwork.second };

    for (const ev of [otherNetwork, otherGenesis, mixed]) {
      assert.equal(verifyEquivocationEvidence(ev, here).valid, false);
      assert.match(evidenceProblem(db, ev, 2) ?? '', /signature invalid/);
      assert.match(evidenceAdmissionProblem(db, ev) ?? '', /signature invalid/);
      const slash = slashValidator(db, offender.accountId, ev);
      assert.equal(slash.slashed, false);
    }
    assert.equal(new SqliteValidatorSet(db).findByAccountId(offender.accountId)?.isActive, true);

    // The control: the same pair signed for this chain is real evidence.
    assert.equal(evidenceProblem(db, pairFor(here), 2), null);
  });

  it('pure tests without a chain use a fixed default domain', () => {
    assert.equal(verifyVote(vote(undefined), { chainDomain: DEFAULT_CHAIN_DOMAIN }), true);
  });
});
