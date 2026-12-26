// Sealed jury votes.
//
// A juror first posts only a commitment: sha256 of the vote and a secret salt.
// No node (and no other juror) can read the vote from it: there are two votes,
// so without the 256-bit salt a commitment says nothing. After voting closes
// the juror reveals the vote and the salt, and every node checks they hash to
// the commitment, so the vote cannot be changed after seeing others.
//
// The salt is derived, not stored: HMAC-SHA256 keyed with the juror's own
// private key over the case and round. The wallet recomputes it at reveal
// time from the key it already holds, so nothing secret has to be saved, and
// nobody without the key can derive it. ae-app/src/lib/court-ops.ts has the
// browser copy of both functions; they must stay byte-identical
// (tests/court-app-signing.test.ts checks).

import { createHmac } from 'node:crypto';
import { sha256 } from '../core/crypto.js';
import type { ChainBinding, JuryVote } from './court-operation.js';

export function computeVoteCommitment(
  binding: ChainBinding,
  caseId: string,
  round: number,
  jurorAccountId: string,
  vote: JuryVote,
  salt: string,
): string {
  return sha256(
    `ae.court.vote.v1|${binding.networkId}|${binding.genesisHash}|${caseId}|${round}|${jurorAccountId}|${vote}|${salt}`,
  );
}

/** The juror's salt for one case and round (64 hex). Used by tests and scripts; the wallet has its own copy. */
export function deriveVoteSalt(privateKeyHex: string, binding: ChainBinding, caseId: string, round: number): string {
  return createHmac('sha256', Buffer.from(privateKeyHex, 'hex'))
    .update(`ae.court.salt.v1|${binding.networkId}|${binding.genesisHash}|${caseId}|${round}`)
    .digest('hex');
}
