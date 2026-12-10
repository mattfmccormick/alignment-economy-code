// BFT block proposal — the wire-level "I propose block X for height H,
// round R" message that kicks off a consensus round.
//
// A round at height H runs:
//
//   propose  — selected proposer broadcasts a Proposal carrying the
//              block hash they're putting up for vote
//   prevote  — every validator broadcasts a prevote (Session 14)
//   precommit — every validator broadcasts a precommit (Session 14)
//   commit   — 2/3+ precommits → CommitCertificate (Session 16) → block
//              advances to height H+1
//
// The Proposal primitive is the third BFT wire message alongside the
// two Vote kinds. It's structured the same way (canonical payload, sign,
// verify with replay window, optional expectedPublicKey assertion) so
// receiver code that already handles votes can fan in proposals without
// learning a new pattern.
//
// What's NOT in this file: the round state machine that consumes
// proposals + votes and decides when to commit. That's a separate module
// so its rules can be tested without timers or network plumbing.
//
// Signing key: same Ed25519 P2P / node-identity key that signs handshakes
// (Session 8) and votes (Session 14). The proposal's proposerPublicKey
// is what an aggregator/round-controller uses to confirm the proposal
// came from the validator who was supposed to propose for this height.

import { ed25519 } from '@noble/curves/ed25519.js';
import { verifyEd25519 } from '../ed25519-strict.js';
import { DEFAULT_CHAIN_DOMAIN } from './votes.js';

/** A signed BFT block proposal. */
export interface Proposal {
  /** Block height being proposed for. */
  height: number;
  /** Round number within the height (bumps on view changes). */
  round: number;
  /**
   * The hash of the proposed block. Unlike Vote, a Proposal cannot be NIL —
   * "I have no block to propose" isn't a thing; the round simply times out
   * and proposer rotates.
   */
  blockHash: string;
  /** The proposing validator's account id. */
  proposerAccountId: string;
  /** The proposing validator's Ed25519 P2P / node-identity public key (32 bytes hex). */
  proposerPublicKey: string;
  /** Unix seconds when the proposal was minted. */
  timestamp: number;
  /** Hex Ed25519 signature over canonicalProposalBytes(proposal). */
  signature: string;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) out[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Canonical bytes that get signed for a proposal. Pipe-separated, same
 * shape as canonicalVoteBytes. The literal 'proposal' tag in the prefix
 * ensures the signed bytes can never collide with a vote's canonical
 * payload — defense-in-depth against domain-confusion attacks.
 */
export function canonicalProposalBytes(
  p: Omit<Proposal, 'signature'>,
  chainDomain: string = DEFAULT_CHAIN_DOMAIN,
): string {
  return [
    'ae-proposal-v2',
    chainDomain,
    p.height,
    p.round,
    p.blockHash,
    p.proposerAccountId,
    p.proposerPublicKey,
    p.timestamp,
  ].join('|');
}

export interface SignProposalInput {
  height: number;
  round: number;
  blockHash: string;
  proposerAccountId: string;
  proposerPublicKey: string;
  /** Hex Ed25519 secret key (32 bytes hex). */
  proposerSecretKey: string;
  /** Override timestamp (for tests / deterministic replays). */
  now?: number;
  /** The chain this proposal is for (chainDomainFor in chain-domain.ts). Defaults to DEFAULT_CHAIN_DOMAIN. */
  chainDomain?: string;
}

/** Construct + sign a proposal. */
export function signProposal(input: SignProposalInput): Proposal {
  const sk = hexToBytes(input.proposerSecretKey);
  if (sk.length !== 32) {
    throw new Error(`Proposal signing key must be 32 bytes, got ${sk.length}`);
  }
  if (typeof input.blockHash !== 'string' || input.blockHash.length === 0) {
    throw new Error('Proposal blockHash must be a non-empty string');
  }
  const unsigned: Omit<Proposal, 'signature'> = {
    height: input.height,
    round: input.round,
    blockHash: input.blockHash,
    proposerAccountId: input.proposerAccountId,
    proposerPublicKey: input.proposerPublicKey,
    timestamp: input.now ?? Math.floor(Date.now() / 1000),
  };
  const payload = canonicalProposalBytes(unsigned, input.chainDomain ?? DEFAULT_CHAIN_DOMAIN);
  const sig = ed25519.sign(new TextEncoder().encode(payload), sk);
  return { ...unsigned, signature: bytesToHex(sig) };
}

export interface VerifyProposalOpts {
  /** Window in seconds: proposal.timestamp must be within ±this of `nowSec`. Default 600s. */
  replayWindowSec?: number;
  /** Override "now" (for deterministic tests). Defaults to Date.now()/1000. */
  nowSec?: number;
  /**
   * Optional: when set, the proposal's proposerPublicKey must equal this.
   * Used by round-controllers that already know which key they expect for
   * the current proposer.
   */
  expectedPublicKey?: string;
  /** The chain the proposal must be signed for. Defaults to DEFAULT_CHAIN_DOMAIN. */
  chainDomain?: string;
}

/** The fields a proposal has, and nothing else. */
const PROPOSAL_FIELDS: readonly string[] = [
  'height',
  'round',
  'blockHash',
  'proposerAccountId',
  'proposerPublicKey',
  'timestamp',
  'signature',
];
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
/** Same rule votes and the evidence lane apply to an account id. */
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Why `p` is not a well-formed proposal, or null. Types and ranges only (no
 * signature, no validator set): whole numbers for height (at least 1), round
 * and timestamp; an account id; lower-case hex of the exact length for the
 * block hash, the key and the signature. With `allowExtraFields` false (the
 * default), any other property is refused too.
 *
 * Strict on purpose, and run before anything is built from the fields. The
 * signed bytes join the fields with '|', and an array joins like its contents:
 * blockHash ["abc"] (or [["abc"]]) gave the same bytes as "abc". The gossip
 * gate keyed its signature cache on those bytes, so a copy with an array block
 * hash (which fails verification) cached "invalid" under the real proposal's
 * key, and every later real copy was refused as provably invalid.
 */
export function proposalShapeProblem(p: unknown, opts: { allowExtraFields?: boolean } = {}): string | null {
  if (p === null || typeof p !== 'object' || Array.isArray(p)) return 'proposal is not an object';
  const o = p as Record<string, unknown>;
  if (!opts.allowExtraFields) {
    for (const k of Object.keys(o)) {
      if (!PROPOSAL_FIELDS.includes(k)) return `proposal has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
    }
  }
  if (typeof o.height !== 'number' || !Number.isSafeInteger(o.height) || o.height < 1) {
    return 'proposal height must be a whole number of at least 1';
  }
  if (typeof o.round !== 'number' || !Number.isSafeInteger(o.round) || o.round < 0) {
    return 'proposal round must be a whole number';
  }
  if (typeof o.blockHash !== 'string' || !HEX64.test(o.blockHash)) {
    return 'proposal blockHash must be 64 lower-case hex characters';
  }
  if (typeof o.proposerAccountId !== 'string' || !ACCOUNT_ID_RE.test(o.proposerAccountId)) {
    return 'proposal proposerAccountId is not an account id';
  }
  if (typeof o.proposerPublicKey !== 'string' || !HEX64.test(o.proposerPublicKey)) {
    return 'proposal proposerPublicKey must be 64 lower-case hex characters';
  }
  if (typeof o.timestamp !== 'number' || !Number.isSafeInteger(o.timestamp) || o.timestamp < 0) {
    return 'proposal timestamp must be a whole number of seconds';
  }
  if (typeof o.signature !== 'string' || !HEX128.test(o.signature)) {
    return 'proposal signature must be 128 lower-case hex characters';
  }
  return null;
}

/** A copy of `p` holding only a proposal's own fields, in a fixed order. */
export function normalizeProposal(p: Proposal): Proposal {
  return {
    height: p.height,
    round: p.round,
    blockHash: p.blockHash,
    proposerAccountId: p.proposerAccountId,
    proposerPublicKey: p.proposerPublicKey,
    timestamp: p.timestamp,
    signature: p.signature,
  };
}

/**
 * Verify a proposal's signature, key shape, and timestamp window. Returns
 * `false` for any failure mode — never throws on malformed input.
 */
export function verifyProposal(proposal: Proposal, opts: VerifyProposalOpts = {}): boolean {
  try {
    // Whole numbers and exact lower-case hex, like votes (voteShapeProblem):
    // the signature covers a string built from these fields, so a looser check
    // let differently-typed copies read the same to the signature. Unknown
    // extra properties are tolerated here (they are not signed); the gossip
    // gate refuses them.
    if (proposalShapeProblem(proposal, { allowExtraFields: true }) !== null) return false;

    const replayWindow = opts.replayWindowSec ?? 600;
    const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - proposal.timestamp) > replayWindow) return false;

    if (opts.expectedPublicKey && opts.expectedPublicKey !== proposal.proposerPublicKey) return false;

    const pk = hexToBytes(proposal.proposerPublicKey);
    if (pk.length !== 32) return false;
    const sig = hexToBytes(proposal.signature);
    if (sig.length !== 64) return false;

    const payload = canonicalProposalBytes(proposal, opts.chainDomain ?? DEFAULT_CHAIN_DOMAIN);
    return verifyEd25519(sig, new TextEncoder().encode(payload), pk);
  } catch {
    return false;
  }
}

/**
 * Deduplication key. Two proposals with the same id are considered "the
 * same proposal slot" — the proposer for (height, round). Two proposals
 * with the same id but different signed contents (typically: different
 * blockHash) is provable proposer-equivocation, the analog of the
 * double-vote case. The round controller will use this to detect
 * misbehaving proposers; slashing logic ships in a future session.
 */
export function proposalId(p: Proposal): string {
  return `proposal:${p.height}:${p.round}:${p.proposerAccountId}`;
}
