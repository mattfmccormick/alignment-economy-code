// BFT consensus votes — the wire-level primitive that drives prevote and
// precommit rounds.
//
// A round of Tendermint-style consensus at height H runs:
//
//   1. Propose. The selected proposer broadcasts a candidate block.
//   2. Prevote. Every validator signs and broadcasts a Vote{kind: 'prevote'}
//      for either:
//        - the proposed block's hash (they accept it), OR
//        - null  (NIL — they reject the proposal or never saw it)
//   3. Precommit. After observing prevotes from 2/3+ of validators for the
//      same blockHash, every validator signs Vote{kind: 'precommit'} on
//      that hash. If 2/3+ prevotes did not converge, they precommit NIL
//      and the round bumps; the proposer for round+1 takes over.
//   4. Commit. Once 2/3+ precommits land for the same blockHash, the
//      block is final. The chain advances.
//
// What lives in this file: just the vote primitive — its shape, canonical
// signing bytes, sign/verify helpers, and a deduplication key. The
// machinery that COLLECTS votes, TALLIES them, and decides "did we hit
// quorum" lives in subsequent sessions on top of this primitive.
//
// Signing key: votes are signed with the validator's Ed25519 P2P / node-
// identity key (same key that signs handshakes and gossip from Session 8).
// Tendermint's "privValidator" key is conceptually separate to allow
// HSM-grade protection of the high-value voting key while letting the
// P2P key rotate freely; for Phase-3 prep we use the same key for both.
// Promoting voting to its own keypair is a follow-up session.
//
// Replay protection: a vote includes a Unix-second timestamp and is
// rejected if it falls outside ±replayWindowSec of the verifier's clock.
// Default window is 600s (10 min) — looser than the handshake window
// (300s / 5 min) because vote propagation through a partitioned network
// can be slow. The deduplication key voteId(vote) lets the aggregator
// reject duplicate (kind, height, round, validator) submissions
// regardless of timestamp.

import { ed25519 } from '@noble/curves/ed25519.js';
import { verifyEd25519 } from '../ed25519-strict.js';

export type VoteKind = 'prevote' | 'precommit';

/** A signed BFT vote. Travels over the network as a NetworkMessage payload. */
export interface Vote {
  kind: VoteKind;
  /** Block height this vote applies to. */
  height: number;
  /** Round number within the height. 0 = first attempt; bumps on view changes. */
  round: number;
  /**
   * The block hash the validator is voting on, OR null for a NIL vote.
   * NIL means "I don't accept any block this round." It's how a validator
   * signals timeout / proposer-failure / disagreement without abstaining.
   */
  blockHash: string | null;
  /** The voting validator's account id (the economic identity). */
  validatorAccountId: string;
  /** The voting validator's Ed25519 P2P / node-identity public key (32 bytes hex). */
  validatorPublicKey: string;
  /** Unix seconds when the vote was minted. */
  timestamp: number;
  /** Hex Ed25519 signature over canonicalVoteBytes(vote). */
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
 * The chain a consensus signature belongs to: the network id and the genesis
 * block hash. Folded into every vote and proposal signature, so a vote signed
 * on one chain never verifies on another. Without it, a validator that reuses
 * its key on a testnet, or across a fresh genesis, could be slashed on this
 * chain with a precommit from that other chain paired against one from here
 * (precommits are public: every block seals its parent's certificate).
 *
 * Production code derives it from the node's database (chainDomainFor in
 * chain-domain.ts). DEFAULT_CHAIN_DOMAIN only serves code and tests that run
 * consensus primitives without a chain.
 */
export const DEFAULT_CHAIN_DOMAIN = 'ae-unbound';

/**
 * Canonical bytes that get signed for a vote. Pipe-separated; a verifier
 * shape-checks every field first (voteShapeProblem), so no field can carry a
 * separator. The literal '<nil>' sentinel disambiguates a NIL vote from a vote
 * on a block whose hash happened to be the empty string. The chain domain
 * (see DEFAULT_CHAIN_DOMAIN) comes first.
 */
export function canonicalVoteBytes(v: Omit<Vote, 'signature'>, chainDomain: string = DEFAULT_CHAIN_DOMAIN): string {
  return [
    'ae-vote-v2',
    chainDomain,
    v.kind,
    v.height,
    v.round,
    v.blockHash ?? '<nil>',
    v.validatorAccountId,
    v.validatorPublicKey,
    v.timestamp,
  ].join('|');
}

/** The fields a vote has, and nothing else. */
const VOTE_FIELDS: readonly string[] = [
  'kind',
  'height',
  'round',
  'blockHash',
  'validatorAccountId',
  'validatorPublicKey',
  'timestamp',
  'signature',
];
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
/** Same rule the evidence lane applies to the account a vote names. */
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Why `v` is not a well-formed vote, or null. Types and ranges only (no
 * signature, no validator set): whole numbers for height (at least 1), round
 * and timestamp; lower-case hex of the exact length for the block hash (or
 * null), the key and the signature.
 *
 * Strict on purpose. A signature is checked over a string built from these
 * fields, so a looser check let a copy with round "0" instead of 0, or an id
 * wrapped as ["id"], read the same to the signature while comparing
 * differently everywhere else; and upper-case hex decodes to the same bytes as
 * lower-case, so one signature had many spellings. `allowExtraFields` keeps
 * the tolerance for unknown properties on votes arriving over the wire (a
 * relay can add one without changing what was signed); everything that keeps
 * votes stores only the vote's own fields (normalizeVote).
 */
export function voteShapeProblem(v: unknown, opts: { allowExtraFields?: boolean } = {}): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'vote is not an object';
  const o = v as Record<string, unknown>;
  if (!opts.allowExtraFields) {
    for (const k of Object.keys(o)) {
      if (!VOTE_FIELDS.includes(k)) return `vote has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
    }
  }
  if (o.kind !== 'prevote' && o.kind !== 'precommit') return 'vote kind must be prevote or precommit';
  if (typeof o.height !== 'number' || !Number.isSafeInteger(o.height) || o.height < 1) {
    return 'vote height must be a whole number of at least 1';
  }
  if (typeof o.round !== 'number' || !Number.isSafeInteger(o.round) || o.round < 0) {
    return 'vote round must be a whole number';
  }
  if (o.blockHash !== null && (typeof o.blockHash !== 'string' || !HEX64.test(o.blockHash))) {
    return 'vote blockHash must be null or 64 lower-case hex characters';
  }
  if (typeof o.validatorAccountId !== 'string' || !ACCOUNT_ID_RE.test(o.validatorAccountId)) {
    return 'vote validatorAccountId is not an account id';
  }
  if (typeof o.validatorPublicKey !== 'string' || !HEX64.test(o.validatorPublicKey)) {
    return 'vote validatorPublicKey must be 64 lower-case hex characters';
  }
  if (typeof o.timestamp !== 'number' || !Number.isSafeInteger(o.timestamp) || o.timestamp < 0) {
    return 'vote timestamp must be a whole number of seconds';
  }
  if (typeof o.signature !== 'string' || !HEX128.test(o.signature)) {
    return 'vote signature must be 128 lower-case hex characters';
  }
  return null;
}

/** A copy of `v` holding only a vote's own fields, in a fixed order. */
export function normalizeVote(v: Vote): Vote {
  return {
    kind: v.kind,
    height: v.height,
    round: v.round,
    blockHash: v.blockHash,
    validatorAccountId: v.validatorAccountId,
    validatorPublicKey: v.validatorPublicKey,
    timestamp: v.timestamp,
    signature: v.signature,
  };
}

export interface SignVoteInput {
  kind: VoteKind;
  height: number;
  round: number;
  blockHash: string | null;
  validatorAccountId: string;
  validatorPublicKey: string;
  /** Hex Ed25519 secret key (32 bytes hex). */
  validatorSecretKey: string;
  /** Override timestamp (for tests / deterministic replays). */
  now?: number;
  /** The chain this vote is for (chainDomainFor). Defaults to DEFAULT_CHAIN_DOMAIN. */
  chainDomain?: string;
}

/** Construct + sign a vote. */
export function signVote(input: SignVoteInput): Vote {
  const sk = hexToBytes(input.validatorSecretKey);
  if (sk.length !== 32) {
    throw new Error(`Vote signing key must be 32 bytes, got ${sk.length}`);
  }
  const unsigned: Omit<Vote, 'signature'> = {
    kind: input.kind,
    height: input.height,
    round: input.round,
    blockHash: input.blockHash,
    validatorAccountId: input.validatorAccountId,
    validatorPublicKey: input.validatorPublicKey,
    timestamp: input.now ?? Math.floor(Date.now() / 1000),
  };
  const payload = canonicalVoteBytes(unsigned, input.chainDomain ?? DEFAULT_CHAIN_DOMAIN);
  const sig = ed25519.sign(new TextEncoder().encode(payload), sk);
  return { ...unsigned, signature: bytesToHex(sig) };
}

export interface VerifyVoteOpts {
  /** Window in seconds: vote.timestamp must be within ±this of `nowSec`. */
  replayWindowSec?: number;
  /** Override "now" (for deterministic tests). Defaults to Date.now()/1000. */
  nowSec?: number;
  /**
   * Optional: when set, the vote's validatorPublicKey must equal this. Used
   * by aggregators that already know which key they expect (e.g. they
   * looked up the validator and want to confirm the vote was signed by
   * that validator and not someone else with a known accountId).
   */
  expectedPublicKey?: string;
  /** The chain the vote must be signed for (chainDomainFor). Defaults to DEFAULT_CHAIN_DOMAIN. */
  chainDomain?: string;
}

/**
 * Verify a vote's shape, signature and timestamp window. Returns `false` for
 * any failure mode, never throws on malformed input. Unknown extra properties
 * are tolerated (they are not signed); see voteShapeProblem.
 */
export function verifyVote(vote: Vote, opts: VerifyVoteOpts = {}): boolean {
  try {
    if (voteShapeProblem(vote, { allowExtraFields: true }) !== null) return false;

    const replayWindow = opts.replayWindowSec ?? 600;
    const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - vote.timestamp) > replayWindow) return false;

    if (opts.expectedPublicKey && opts.expectedPublicKey !== vote.validatorPublicKey) return false;

    const payload = canonicalVoteBytes(vote, opts.chainDomain ?? DEFAULT_CHAIN_DOMAIN);
    return verifyEd25519(hexToBytes(vote.signature), new TextEncoder().encode(payload), hexToBytes(vote.validatorPublicKey));
  } catch {
    return false;
  }
}

/**
 * Deduplication key: two votes with the same id are considered "the same
 * vote" by the aggregator regardless of their timestamps or signatures.
 * This catches double-voting attempts; in Tendermint, a validator who
 * submits two different votes with the same (kind, height, round) is
 * provably malicious and gets slashed. Slashing lives in a future
 * session — this just exposes the key.
 */
export function voteId(v: Vote): string {
  return `${v.kind}:${v.height}:${v.round}:${v.validatorAccountId}`;
}
