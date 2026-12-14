// What counts as signing two different blocks (core/consensus/slashing.ts): the
// two votes are for the same height, round and step, from the same computer, for
// different blocks, and both signatures verify. What happens to the computer is
// in double-sign-slashing.test.ts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { signVote } from '../src/core/consensus/votes.js';
import { verifyEquivocationEvidence } from '../src/core/consensus/slashing.js';
import type { EquivocationEvidence } from '../src/core/consensus/vote-aggregator.js';

const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);

function setupValidator(): { accountId: string; identity: ReturnType<typeof generateNodeIdentity> } {
  return { accountId: 'val-slash', identity: generateNodeIdentity() };
}

/** Build two equivocating prevotes for the same (height, round, validator). */
function makeEquivocation(
  identity: ReturnType<typeof generateNodeIdentity>,
  accountId: string,
  height: number,
  round: number,
): EquivocationEvidence {
  const first = signVote({
    kind: 'prevote',
    height,
    round,
    blockHash: HASH_A,
    validatorAccountId: accountId,
    validatorPublicKey: identity.publicKey,
    validatorSecretKey: identity.secretKey,
  });
  const second = signVote({
    kind: 'prevote',
    height,
    round,
    blockHash: HASH_B, // <-- different
    validatorAccountId: accountId,
    validatorPublicKey: identity.publicKey,
    validatorSecretKey: identity.secretKey,
  });
  return { first, second };
}

describe('Phase 41: what a double-sign is', () => {
  // ── verifyEquivocationEvidence ──────────────────────────────────────

  it('valid equivocation: same voteId, different signed bytes, both signatures verify', () => {
    const env = setupValidator();
    const evidence = makeEquivocation(env.identity, env.accountId, 5, 0);
    const result = verifyEquivocationEvidence(evidence);
    assert.equal(result.valid, true, result.reason);
  });

  it('rejects evidence with different voteIds', () => {
    const env = setupValidator();
    // Different rounds → different voteIds
    const evidence: EquivocationEvidence = {
      first: signVote({
        kind: 'prevote', height: 5, round: 0, blockHash: HASH_A,
        validatorAccountId: env.accountId,
        validatorPublicKey: env.identity.publicKey,
        validatorSecretKey: env.identity.secretKey,
      }),
      second: signVote({
        kind: 'prevote', height: 5, round: 1, blockHash: HASH_B,
        validatorAccountId: env.accountId,
        validatorPublicKey: env.identity.publicKey,
        validatorSecretKey: env.identity.secretKey,
      }),
    };
    const result = verifyEquivocationEvidence(evidence);
    assert.equal(result.valid, false);
    assert.match(result.reason ?? '', /voteIds differ/);
  });

  it('rejects evidence with identical signatures (duplicate, not equivocation)', () => {
    const env = setupValidator();
    const v = signVote({
      kind: 'prevote', height: 5, round: 0, blockHash: HASH_A,
      validatorAccountId: env.accountId,
      validatorPublicKey: env.identity.publicKey,
      validatorSecretKey: env.identity.secretKey,
    });
    const result = verifyEquivocationEvidence({ first: v, second: v });
    assert.equal(result.valid, false);
    assert.match(result.reason ?? '', /identical signatures/);
  });

  it('rejects evidence where the two votes are from different validators', () => {
    const a = generateNodeIdentity();
    const b = generateNodeIdentity();
    const evidence: EquivocationEvidence = {
      first: signVote({
        kind: 'prevote', height: 5, round: 0, blockHash: HASH_A,
        validatorAccountId: 'alice',
        validatorPublicKey: a.publicKey,
        validatorSecretKey: a.secretKey,
      }),
      second: signVote({
        kind: 'prevote', height: 5, round: 0, blockHash: HASH_B,
        validatorAccountId: 'bob',
        validatorPublicKey: b.publicKey,
        validatorSecretKey: b.secretKey,
      }),
    };
    const result = verifyEquivocationEvidence(evidence);
    assert.equal(result.valid, false);
    // voteId encodes the validator, so different validators trip the
    // voteIds-differ check before the explicit accountId check
    assert.match(result.reason ?? '', /voteIds differ|different validatorAccountId/);
  });

  it('rejects evidence with a tampered signature (cryptographic check fails)', () => {
    const env = setupValidator();
    const evidence = makeEquivocation(env.identity, env.accountId, 5, 0);
    // Flip one byte of the second signature
    const tamperedSig =
      evidence.second.signature.slice(0, -2) +
      ((parseInt(evidence.second.signature.slice(-2), 16) ^ 0x01).toString(16).padStart(2, '0'));
    evidence.second = { ...evidence.second, signature: tamperedSig };
    const result = verifyEquivocationEvidence(evidence);
    assert.equal(result.valid, false);
    assert.match(result.reason ?? '', /signature invalid/);
  });

});
