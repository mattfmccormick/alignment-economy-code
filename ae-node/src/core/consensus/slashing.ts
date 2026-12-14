// What counts as signing two different blocks.
//
// Two different votes of one computer for the same block height, round and step
// (a prevote for block A and one for block B) is the one thing in BFT voting
// that only cheating, or a copied key, explains. VoteSet records it; the round
// controller hands it up; the node queues and gossips it; a block carries it,
// and every node then takes the computer out of the voting and keeps it out for
// consensus.jail_blocks (equivocation-evidence.ts).
//
// It costs no points. The white paper puts no capital behind a seat, so there is
// none to take; what is lost is the part in keeping the record, and a seat
// belongs to a verified person, who cannot simply come back as another one.

import { verifyVote, voteId, DEFAULT_CHAIN_DOMAIN } from './votes.js';
import type { EquivocationEvidence } from './vote-aggregator.js';

export interface VerifyEvidenceResult {
  valid: boolean;
  reason?: string;
}

/**
 * Verify that an EquivocationEvidence really is a double-sign. All of these
 * must hold:
 *
 *   1. Same voteId (kind, height, round, validator)
 *   2. Different block hashes. Two signatures over the SAME block (NIL counts
 *      as a block here) are not a double-sign: a computer that restarts and
 *      votes again for the block it already voted for signs a fresh
 *      timestamp, and that must never cost it its seat.
 *   3. Both votes claim the SAME validatorAccountId and validatorPublicKey
 *   4. Both signatures cryptographically verify, FOR THIS CHAIN: votes are
 *      signed over the chain domain (network id and genesis hash), so a vote
 *      from another network or an earlier genesis, where the same key may
 *      have voted at the same height and round, never pairs with one from
 *      here.
 *
 * Independent of any validator set, so anyone can check it. Whether that key
 * belonged to that seat at that height is checked by the caller against the
 * chain's record (equivocation-evidence.ts).
 */
export function verifyEquivocationEvidence(
  evidence: EquivocationEvidence,
  chainDomain: string = DEFAULT_CHAIN_DOMAIN,
): VerifyEvidenceResult {
  const a = evidence?.first;
  const b = evidence?.second;

  if (!a || !b) return { valid: false, reason: 'missing votes in evidence' };
  if (voteId(a) !== voteId(b)) {
    return {
      valid: false,
      reason: `voteIds differ: ${voteId(a)} vs ${voteId(b)}`,
    };
  }
  if (a.signature === b.signature) {
    return {
      valid: false,
      reason: 'identical signatures — duplicate vote, not equivocation',
    };
  }
  if ((a.blockHash ?? null) === (b.blockHash ?? null)) {
    return { valid: false, reason: 'both votes are for the same block; re-signing one vote is not equivocation' };
  }
  if (a.validatorAccountId !== b.validatorAccountId) {
    return { valid: false, reason: 'different validatorAccountId' };
  }
  if (a.validatorPublicKey !== b.validatorPublicKey) {
    return { valid: false, reason: 'different validatorPublicKey' };
  }
  // replayWindowSec=0 with nowSec equal to each vote's own timestamp: evidence
  // may be old by the time it lands, and only the signature matters. This also
  // keeps the check free of the wall clock.
  if (!verifyVote(a, { replayWindowSec: 0, nowSec: a.timestamp, chainDomain })) {
    return { valid: false, reason: 'first vote signature invalid' };
  }
  if (!verifyVote(b, { replayWindowSec: 0, nowSec: b.timestamp, chainDomain })) {
    return { valid: false, reason: 'second vote signature invalid' };
  }
  return { valid: true };
}
