// Commit certificates — the cryptographic finality proof for a block.
//
// In Tendermint-style BFT, a block isn't truly committed until 2/3+ of the
// validator set has precommitted on its hash. A CommitCertificate bundles
// those precommit signatures so anyone — even a node that wasn't online
// during the voting round — can independently verify "yes, this block
// was finalized by the validator set we expect."
//
// Wire usage (Session 17+): every block ships a CommitCertificate proving
// the PREVIOUS block was finalized. That's what keeps chain history
// verifiable from any starting point: each block's certificate proves
// its parent is final, transitively all the way back to genesis.
//
// What this file gives you:
//
//   - CommitCertificate type
//   - buildCommitCertificate(voteSet) extracts the precommits that hit
//     quorum on a real (non-NIL) block
//   - verifyCommitCertificate(cert, validatorSet, opts) runs every
//     verification rule independently of the voting round that produced
//     the cert. This is the part a follower runs.
//
// Verification rules in order:
//   1. The certificate is well formed (certificateShapeProblem): exact
//      fields, whole numbers, lower-case hex of the right lengths, 1 to
//      MAX_CERT_PRECOMMITS precommits, every one of kind 'precommit'
//   2. No more precommits than active validators
//   3. Every precommit's height/round/blockHash matches the cert's
//   4. No duplicate validators in the bundle (one vote per validator)
//   5. Every precommit's validatorAccountId is in the active set
//   6. Every precommit's validatorPublicKey matches the validator's
//      registered nodePublicKey (no impersonation)
//   7. Every precommit's signature verifies, for THIS chain (the chain
//      domain: network id and genesis hash)
//   8. Distinct-validator count >= validatorSet.quorumCount()
//
// Failure on any rule returns { valid: false, error: '...' } so callers
// can log the specific reason instead of guessing.

import type { Vote } from './votes.js';
import { verifyVote, voteShapeProblem, normalizeVote, DEFAULT_CHAIN_DOMAIN } from './votes.js';
import type { IValidatorSet } from './IValidatorSet.js';
import { VoteSet } from './vote-aggregator.js';
import { sha256 } from '../crypto.js';

export interface CommitCertificate {
  height: number;
  round: number;
  blockHash: string;
  /** Precommit votes from distinct validators that together meet quorum. */
  precommits: Vote[];
}

export interface VerifyCertOpts {
  /** Replay window passed to verifyVote on each precommit. Default 600s. */
  replayWindowSec?: number;
  /** Override "now" for deterministic tests. */
  nowSec?: number;
  /**
   * Skip the per-vote replay window check. Useful when verifying
   * certificates attached to historical blocks during catch-up sync —
   * those votes are necessarily older than the window.
   */
  skipTimestampWindow?: boolean;
  /**
   * The chain the precommits must be signed for (chainDomainFor in
   * chain-domain.ts). Defaults to DEFAULT_CHAIN_DOMAIN, which only code
   * running consensus without a chain should rely on.
   */
  chainDomain?: string;
}

export interface CertVerifyResult {
  valid: boolean;
  error?: string;
  /** Distinct validators counted toward quorum (only when valid). */
  signers?: string[];
}

/** Most precommits a certificate may carry. Bounds the work one certificate can cost. */
export const MAX_CERT_PRECOMMITS = 1024;

const CERT_FIELDS: readonly string[] = ['height', 'round', 'blockHash', 'precommits'];
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Why `cert` is not a well-formed commit certificate, or null. Shape only: no
 * signatures, no validator set.
 *
 * Every certificate parsed from a peer goes through this (the seal check,
 * verifyCommitCertificate, catch-up sync, gossip admission) before anything
 * hashes or compares it. The exact fields and nothing else; whole numbers;
 * a 64-character lower-case hex block hash; 1 to MAX_CERT_PRECOMMITS
 * precommits, each a well-formed vote with only a vote's own fields
 * (voteShapeProblem). With this in front of computeCertHash, two certificates
 * that hash the same are the same certificate.
 */
export function certificateShapeProblem(cert: unknown): string | null {
  if (cert === null || typeof cert !== 'object' || Array.isArray(cert)) return 'cert is not an object';
  const o = cert as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!CERT_FIELDS.includes(k)) return `cert has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
  }
  if (typeof o.height !== 'number' || !Number.isSafeInteger(o.height) || o.height < 1) {
    return 'cert height must be a whole number of at least 1';
  }
  if (typeof o.round !== 'number' || !Number.isSafeInteger(o.round) || o.round < 0) {
    return 'cert round must be a whole number';
  }
  if (typeof o.blockHash !== 'string' || !HEX64.test(o.blockHash)) {
    return 'cert blockHash must be 64 lower-case hex characters';
  }
  if (!Array.isArray(o.precommits) || o.precommits.length === 0) {
    return 'cert precommits must be a non-empty array';
  }
  if (o.precommits.length > MAX_CERT_PRECOMMITS) {
    return `cert carries ${o.precommits.length} precommits, more than ${MAX_CERT_PRECOMMITS}`;
  }
  for (let i = 0; i < o.precommits.length; i++) {
    const problem = voteShapeProblem(o.precommits[i]);
    if (problem) return `precommit ${i}: ${problem}`;
    const v = o.precommits[i] as Vote;
    if (v.kind !== 'precommit') return `precommit ${i}: vote kind ${v.kind} is not 'precommit'`;
  }
  return null;
}

/**
 * Construct a CommitCertificate from a VoteSet that has reached quorum on
 * a real block. Returns null if the VoteSet is the wrong kind, has no
 * committed block (only NIL or no quorum), or otherwise can't be turned
 * into a cert.
 */
export function buildCommitCertificate(voteSet: VoteSet): CommitCertificate | null {
  if (voteSet.kind !== 'precommit') return null;
  const blockHash = voteSet.committedBlockHash();
  if (blockHash === null) return null;

  // Pull only the precommits that voted for the committed hash. Non-
  // matching votes (NIL, or precommits on a different hash) don't go in.
  // Each is copied down to a vote's own fields: a relay can add properties to
  // a vote without breaking its signature, and a certificate carrying one
  // would fail the shape check on every node it reaches.
  const matching = voteSet
    .allVotes()
    .filter((v) => v.blockHash === blockHash)
    .map(normalizeVote)
    .sort((a, b) => compareStrings(a.validatorAccountId, b.validatorAccountId));
  if (matching.length === 0) return null;

  return {
    height: voteSet.height,
    round: voteSet.round,
    blockHash,
    precommits: matching,
  };
}

/**
 * The same certificate with precommits added that came in after it was made.
 *
 * A node has its certificate the moment a quorum signed, so the slowest
 * validator's signature is never in it. Who signed is also how the chain knows
 * which computers are there (seats.ts settleSeats), so whoever builds the next
 * block adds the ones that arrived in the meantime. `late` were admitted by the
 * gossip gate (signature checked); `signers` is the set recorded for the height.
 */
export function withLatePrecommits(cert: CommitCertificate, late: Iterable<Vote>, signers: IValidatorSet): CommitCertificate {
  const precommits = [...cert.precommits];
  const have = new Set(precommits.map((v) => v.validatorAccountId));
  for (const vote of late) {
    if (vote.kind !== 'precommit' || vote.height !== cert.height || vote.round !== cert.round || vote.blockHash !== cert.blockHash) continue;
    if (have.has(vote.validatorAccountId) || precommits.length >= MAX_CERT_PRECOMMITS) continue;
    const v = signers.findByAccountId(vote.validatorAccountId);
    if (!v?.isActive || v.nodePublicKey !== vote.validatorPublicKey) continue;
    have.add(vote.validatorAccountId);
    precommits.push(normalizeVote(vote));
  }
  if (precommits.length === cert.precommits.length) return cert;
  precommits.sort((a, b) => compareStrings(a.validatorAccountId, b.validatorAccountId));
  return { ...cert, precommits };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic hash of a CommitCertificate.
 *
 * Used by computeBlockHash (via the next block's prevCommitCertHash field)
 * to fold the cert into chain history. Once sealed, a cert cannot be swapped
 * on a stored block without invalidating every descendant block's hash.
 *
 * Canonical: the certificate must pass certificateShapeProblem (throws
 * otherwise), then every field of the certificate and of every precommit is
 * encoded as typed JSON, precommits in a fixed order (by validator, then by
 * their encoding, since observers receive votes in different orders). The
 * old encoding joined fields with ':' and '|' without type checks, so a copy
 * with a precommit's round as the string "0", or its validator id wrapped as
 * ["id"], hashed the same as the real certificate but failed verification:
 * one junk copy relayed under a real block's hash could get every honest
 * candidate refused or a bad certificate stored.
 *
 * The output is a 64-char hex SHA-256 digest, same shape as a block hash.
 */
export function computeCertHash(cert: CommitCertificate): string {
  const problem = certificateShapeProblem(cert);
  if (problem) throw new Error(`malformed commit certificate: ${problem}`);
  const votes = cert.precommits
    .map((v) => ({
      id: v.validatorAccountId,
      enc: JSON.stringify([
        v.kind,
        v.height,
        v.round,
        v.blockHash,
        v.validatorAccountId,
        v.validatorPublicKey,
        v.timestamp,
        v.signature,
      ]),
    }))
    .sort((a, b) => compareStrings(a.id, b.id) || compareStrings(a.enc, b.enc))
    .map((v) => v.enc);
  return sha256(`ae-commit-cert-v2\n${JSON.stringify([cert.height, cert.round, cert.blockHash])}\n${votes.join('\n')}`);
}

/**
 * Verify a CommitCertificate against a validator set. Each precommit is
 * checked independently; an invalid one is enough to fail the whole cert.
 */
export function verifyCommitCertificate(
  cert: CommitCertificate,
  validatorSet: IValidatorSet,
  opts: VerifyCertOpts = {},
): CertVerifyResult {
  const shape = certificateShapeProblem(cert);
  if (shape) return { valid: false, error: shape };

  // More precommits than active validators can only mean duplicates or
  // strangers, both of which fail below; refusing early bounds the work.
  const activeCount = validatorSet.listActive().length;
  if (cert.precommits.length > activeCount) {
    return {
      valid: false,
      error: `cert carries ${cert.precommits.length} precommits but there are ${activeCount} active validators`,
    };
  }

  const seenValidators = new Set<string>();
  const replayWindowSec = opts.replayWindowSec ?? 600;
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const chainDomain = opts.chainDomain ?? DEFAULT_CHAIN_DOMAIN;

  for (const v of cert.precommits) {
    if (v.height !== cert.height) {
      return {
        valid: false,
        error: `vote height ${v.height} != cert height ${cert.height}`,
      };
    }
    if (v.round !== cert.round) {
      return {
        valid: false,
        error: `vote round ${v.round} != cert round ${cert.round}`,
      };
    }
    if (v.blockHash !== cert.blockHash) {
      return {
        valid: false,
        error: `vote blockHash mismatch (precommit on different block or NIL)`,
      };
    }

    // No duplicate validators (checked before the signature, so a padded
    // certificate costs one signature check per distinct validator at most).
    if (seenValidators.has(v.validatorAccountId)) {
      return {
        valid: false,
        error: `duplicate precommit from validator ${v.validatorAccountId}`,
      };
    }

    // Validator membership + key binding
    const validator = validatorSet.findByAccountId(v.validatorAccountId);
    if (!validator) {
      return {
        valid: false,
        error: `validator ${v.validatorAccountId} is not in the active set`,
      };
    }
    if (!validator.isActive) {
      return {
        valid: false,
        error: `validator ${v.validatorAccountId} is inactive`,
      };
    }
    if (validator.nodePublicKey !== v.validatorPublicKey) {
      return {
        valid: false,
        error: `vote publicKey does not match registered nodePublicKey for ${v.validatorAccountId}`,
      };
    }

    // Cryptographic signature check
    const sigOpts: Parameters<typeof verifyVote>[1] = opts.skipTimestampWindow
      ? // Pass a window of effectively-infinity by setting nowSec = vote.timestamp
        { replayWindowSec: 0, nowSec: v.timestamp, expectedPublicKey: validator.nodePublicKey, chainDomain }
      : { replayWindowSec, nowSec, expectedPublicKey: validator.nodePublicKey, chainDomain };
    if (!verifyVote(v, sigOpts)) {
      return { valid: false, error: `precommit signature/replay check failed for ${v.validatorAccountId}` };
    }
    seenValidators.add(v.validatorAccountId);
  }

  // Quorum
  const quorum = validatorSet.quorumCount();
  if (seenValidators.size < quorum) {
    return {
      valid: false,
      error: `cert has ${seenValidators.size} signatures, quorum is ${quorum}`,
    };
  }

  return { valid: true, signers: Array.from(seenValidators).sort() };
}
