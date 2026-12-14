// The block seed: every block after genesis names the round it was first
// proposed in and carries its proposer's ECVRF proof (core/consensus/ecvrf.ts,
// RFC 9381) over that round and the seed its parent left. A block first proposed in round 0
// leaves that proof's output as its seed; a block first proposed in any later
// round leaves a neutral seed derived from its parent's, which nobody chooses.
//
//     alpha(h)  = "ae-block-vrf-v2" | chain domain | h | r | seed(h-1)   r: the round it was first proposed in
//     proof(h)  = ECVRF_prove(proposer's VRF secret key, alpha(h))       in the block, folded into its hash
//     seed(h)   = first 32 bytes of ECVRF_proof_to_hash(proof(h))    hex, first proposed in round 0
//     seed(h)   = SHA-256("ae-block-seed-neutral-v1" | h | seed(h-1)) hex, first proposed in a later round
//     seed(0)   = the genesis hash
//
// A neutral block carries seed(h-1) itself (parentSeed, folded into its hash
// and checked against its parent), so every block's seed is a function of that
// block alone, however many neutral blocks precede it.
//
// Who uses it: proposer selection for height h+1 (the seed of block h picks
// the proposer from the epoch's fixed roster, proposer-roster.ts), the court's
// jury draw (court/jury.ts) and the fee lottery (mining/rewards.ts).
//
// Why a VRF and not the block hash or a signature: an ECVRF output is unique
// for a key and an input, so the proposer of block h can compute its seed
// before anyone else but cannot choose it. Nothing else in the block (its
// transactions, its timestamp, which precommits it seals) changes the seed.
// And since the roster the next proposer is drawn from was fixed epochs
// earlier (proposer-roster.ts), nothing in the block changes who proposes
// next either: nobody can try out block contents to pick the next proposer.
// (A proof itself can be re-randomized without changing its output, so
// nothing may ever be seeded by a block's hash or its proof bytes, only by
// this output.)
//
// Why only round 0 leaves a VRF output. From round PROPOSER_LIVE_ROUND on the
// proposer is drawn from the live set block h-1 left (proposer-roster.ts),
// which that block's proposer could shape: register a fresh seat (or re-key
// one) whose VRF key it ground against seed(h-1), so that seat's output at h
// picks the proposers of h+1, and so on. A group holding a third of the
// validators can make every earlier round fail by refusing to vote. If such a
// block's seed were its proposer's output, that grind would steer every seed
// and every jury. And had rounds 1 to PROPOSER_LIVE_ROUND - 1 kept their
// outputs, a group able to fail rounds could pick among the outputs of every
// round it let pass, up to one per round; with only round 0 counted, every
// later round leaves the same neutral seed.
//
// The proof covers the round, so a proof a validator makes when it proposes
// in a later round (published in that block) can never stand in for a round-0
// proof: without that, any later proposer could have built a fresh block
// claiming round 0 with it and so chosen that validator's output as the seed.
//
// What is left (bias by withholding), one bit per height: the seed of h is
// either the round-0 proposer's output or the neutral seed. The round-0
// proposer learns its output first and can refuse to propose (the height then
// gets the neutral seed); a later round may re-propose the round-0 block
// (Tendermint locking), which keeps its output. And once a round-0 block has
// been published and its round failed, its proof is public: any later
// proposer may build a fresh block that claims round 0 with that proof (the
// proof binds the height, round and parent seed, not the block's contents),
// so the proposers of later rounds can still pick between the two seeds.
// Removing that needs a proof-of-lock rule (a later round may claim round 0
// only by re-proposing a block that gathered a round-0 polka), which these
// rules do not have. A group holding a third of the
// validators can make round 0 fail at every height, so it picks one of the two
// at every height; a smaller group only at heights where it holds round 0.
// Both values are known before the choice (the neutral seed to everyone, its
// own output to the proposer), so a group that can fail rounds can plan
// several heights ahead, choosing among up to 2^k seeds k heights out, where k
// counts the heights it holds round 0 along the way. Each failed round is
// visible and costs a round.
//
// Checks, all reading chain data only:
//   - consensus (BftBlockProducer vote gate): the block names its proposer and
//     the round it was first proposed in, that round is not after the current
//     one, the proposer is the one scheduled for that round of this height,
//     the proof verifies against that validator's registered vrfPublicKey,
//     and a neutral block's parentSeed is its parent's seed;
//   - catch-up sync (block-validator.ts validateIncomingBlock): the proposer is
//     an active validator, the proof verifies and the parentSeed matches;
//     then, once the block's own commit certificate is checked
//     (network/sync.ts, and the continuation file's block), the same schedule
//     check as the vote gate, with the certificate's round as the current one.

import type { DatabaseSync } from 'node:sqlite';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ecvrfProofToHash, ecvrfProve, ecvrfPublicKey, ecvrfVerify, ECVRF_PROOF_BYTES } from './ecvrf.js';
import { canonicalHexToBytes } from '../hex.js';
import { blockStore } from '../block.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import type { IValidatorSet } from './IValidatorSet.js';
import { chainDomainFor } from './chain-domain.js';
import { scheduledProposer } from './proposer-roster.js';
import { sha256 } from '../crypto.js';

export const BLOCK_VRF_TAG = 'ae-block-vrf-v2';

/** Tag of the seed a block first proposed after round 0 leaves. */
export const BLOCK_NEUTRAL_SEED_TAG = 'ae-block-seed-neutral-v1';

/** The last round whose blocks leave their proposer's VRF output as their seed (see the top of this file). */
export const VRF_SEED_LAST_ROUND = 0;

/**
 * The highest round a block may name (bounds the hash input). Votes for a later
 * round are refused, so a height that got there could never end: it has to be
 * out of reach. A million was not, and four billion neither: on a network of two
 * or three, a faulty validator can take the others 10,000 rounds further with
 * every failed one (MAX_LONE_JOIN in bft-driver.ts), and make 30 fail a second.
 * At that pace this takes a century. Still small enough to count on from
 * exactly (Number.MAX_SAFE_INTEGER is nine times as much).
 * (Raised in December 2026 under the same CHAIN_RULES_VERSION: no block was ever
 * made in a round between the two.)
 */
export const MAX_PROPOSER_ROUND = 1_000_000_000_000_000;

const SEED_RE = /^[0-9a-f]{64}$/;

// What a proposerId may look like. Account ids are 40 hex characters on a
// real chain; this only bounds what goes into the block hash (short, and no
// separator characters). Whether it names an active validator is checked by
// blockVrfProblem.
const PROPOSER_ID_RE = /^[0-9a-z][0-9a-z-]{0,63}$/;

/** The block fields this module adds. */
export interface BlockVrfFields {
  /**
   * Account id of the validator whose proof the block carries: the proposer
   * scheduled for the round the block was first proposed in. It need not be
   * the validator that proposed it in the round it committed in (a later
   * round's proposer may re-propose an earlier round's block, proof
   * included, as Tendermint locking requires), so it must never be used to
   * reward or blame anyone for a block.
   */
  proposerId?: string | null;
  /**
   * The round the block was first proposed in: proposerId was the proposer
   * scheduled for it. Kept when a later round re-proposes the block.
   */
  proposerRound?: number | null;
  /** Its ECVRF proof (80 bytes, lower-case hex) over alpha(h). */
  vrfProof?: string | null;
  /** On a block first proposed after round 0 only: the seed its parent left (its own seed derives from it). */
  parentSeed?: string | null;
}

/** What a proposer puts in a block: its id, the round, its proof, and for a neutral block the parent's seed. */
export interface BlockVrf {
  proposerId: string;
  proposerRound: number;
  vrfProof: string;
  parentSeed?: string | null;
}

/** Does a block first proposed in this round leave a neutral seed? */
export function leavesNeutralSeed(round: number): boolean {
  return round > VRF_SEED_LAST_ROUND;
}

/** The seed a block first proposed after round 0 leaves at `height`. */
export function neutralSeed(height: number, parentSeed: string): string {
  return sha256(`${BLOCK_NEUTRAL_SEED_TAG}|${height}|${parentSeed}`);
}

/** The hash part these fields add to a block (block.ts computeBlockHash), or '' without them. */
export function blockVrfHashPart(vrf: BlockVrf | null): string {
  if (!vrf) return '';
  return `|vrf:${vrf.proposerId}:${vrf.proposerRound}:${vrf.vrfProof}${vrf.parentSeed ? `:${vrf.parentSeed}` : ''}`;
}

/** The fields as a BlockVrf, or null when the block has none (genesis). */
export function blockVrfOf(b: BlockVrfFields): BlockVrf | null {
  if (!b.proposerId || !b.vrfProof || typeof b.proposerRound !== 'number') return null;
  return { proposerId: b.proposerId, proposerRound: b.proposerRound, vrfProof: b.vrfProof, parentSeed: b.parentSeed ?? null };
}

/**
 * The seed a block leaves for the next height: its VRF output when it was
 * first proposed in round 0, the neutral seed when later, or its hash for a
 * block without a proof (genesis; and test chains built by hand, since every
 * block after genesis on a real chain must carry one).
 */
export function blockSeed(block: { hash: string; number: number } & BlockVrfFields): string {
  if (block.vrfProof) {
    if (typeof block.proposerRound === 'number' && leavesNeutralSeed(block.proposerRound)) {
      return block.parentSeed ? neutralSeed(block.number, block.parentSeed) : block.hash;
    }
    const beta = proofOutput(block.vrfProof);
    if (beta) return bytesToHex(beta.slice(0, 32));
  }
  return block.hash;
}

function proofOutput(proofHex: string): Uint8Array | null {
  const pi = canonicalHexToBytes(proofHex, ECVRF_PROOF_BYTES);
  return pi ? ecvrfProofToHash(pi) : null;
}

/** The input the proposer of block `height`, first proposed in `round`, proves over. */
export function blockVrfAlpha(chainDomain: string, height: number, round: number, parentSeed: string): Uint8Array {
  return new TextEncoder().encode(`${BLOCK_VRF_TAG}|${chainDomain}|${height}|${round}|${parentSeed}`);
}

/** The seed block `height - 1` left on this database, or null when that block is missing. */
export function parentSeedFor(db: DatabaseSync, height: number): string | null {
  const parent = blockStore(db).findByNumber(height - 1);
  return parent ? blockSeed(parent) : null;
}

/** Prove block `height`, first proposed in `round` (proposer side). */
export function proveBlockVrf(vrfSecretKeyHex: string, chainDomain: string, height: number, round: number, parentSeed: string): string {
  const sk = canonicalHexToBytes(vrfSecretKeyHex, 32);
  if (!sk) throw new Error('VRF secret key must be 32 bytes of lower-case hex');
  return bytesToHex(ecvrfProve(sk, blockVrfAlpha(chainDomain, height, round, parentSeed)));
}

/** The VRF public key this secret key makes, or null when the secret is not 32 bytes of lower-case hex. */
export function vrfPublicKeyOf(vrfSecretKeyHex: string | undefined): string | null {
  const sk = vrfSecretKeyHex === undefined ? null : canonicalHexToBytes(vrfSecretKeyHex, 32);
  return sk ? bytesToHex(ecvrfPublicKey(sk)) : null;
}

/** Does this VRF secret key belong to this registered public key? */
export function vrfKeyMatches(vrfSecretKeyHex: string, vrfPublicKeyHex: string): boolean {
  const sk = canonicalHexToBytes(vrfSecretKeyHex, 32);
  return sk !== null && bytesToHex(ecvrfPublicKey(sk)) === vrfPublicKeyHex;
}

/**
 * Whether this node can prove blocks for this seat: an active seat whose node
 * key is this node's needs the VRF secret key that makes its registered
 * vrfPublicKey. Null when nothing is wrong, or when the check does not apply:
 * no seat or an inactive one (an observer, or a validator that left), or a
 * seat registered with another node key (this database predates the seat
 * being registered again with this key file's keys, and will learn the new
 * keys as it syncs; or this is a standby machine for the seat). Otherwise the
 * node cannot propose (BftBlockProducer votes but never proposes), and
 * `fatal` says it is the only active validator, so no block could ever be
 * made: once it has caught up with the network (nothing it syncs could still
 * change that), it stops consensus. While catching up it only warns, since
 * the state it replays may be older than its key file.
 */
export function vrfKeyStartProblem(
  seat: { isActive: boolean; vrfPublicKey: string; nodePublicKey: string; accountId: string } | null,
  localNodePublicKey: string,
  vrfSecretKeyHex: string | undefined,
  activeValidators: number,
): { fatal: boolean; message: string } | null {
  if (!seat || !seat.isActive || seat.nodePublicKey !== localNodePublicKey) return null;
  const fatal = activeValidators <= 1;
  const what = !vrfSecretKeyHex
    ? 'its key file has no usable VRF key pair (the "vrf" entry is missing or was ignored as malformed; see the log above)'
    : !vrfKeyMatches(vrfSecretKeyHex, seat.vrfPublicKey)
      ? 'the VRF key in its key file is not the one registered for that seat'
      : null;
  if (!what) return null;
  const message =
    `This node runs as validator ${seat.accountId}, but ${what}, so it cannot prove a block. ` +
    (fatal
      ? 'It is the only active validator, so no block could ever be made: once it has caught up with the network it stops ' +
        'consensus. Restore the key file this validator was set up with and restart.'
      : 'It will vote but never propose: every round that draws it fails, and the other validators wait out a propose ' +
        'timeout each time. Restore the key file this validator was set up with and restart, or register this validator ' +
        'again with the keys in this key file (it proposes again once a proposer roster holds them, one or two epochs later).');
  return { fatal, message };
}

/** Can this local validator prove blocks for its seat right now? (See vrfKeyStartProblem.) */
export function canProveForSeat(
  seat: { isActive: boolean; vrfPublicKey: string } | null,
  vrfSecretKeyHex: string | undefined,
): boolean {
  return seat !== null && seat.isActive && vrfSecretKeyHex !== undefined && vrfKeyMatches(vrfSecretKeyHex, seat.vrfPublicKey);
}

/** Shape of the fields on a wire payload, or null when they are fine (all absent counts as fine here). */
export function blockVrfShapeProblem(payload: BlockVrfFields): string | null {
  const { proposerId, vrfProof, proposerRound, parentSeed } = payload;
  const hasId = proposerId !== undefined && proposerId !== null;
  const hasProof = vrfProof !== undefined && vrfProof !== null;
  const hasRound = proposerRound !== undefined && proposerRound !== null;
  if (hasId !== hasProof || hasId !== hasRound) return 'proposerId, proposerRound and vrfProof come together';
  if (hasId && (typeof proposerId !== 'string' || !PROPOSER_ID_RE.test(proposerId))) return 'proposerId is not an account id (1 to 64 lower-case letters, digits or hyphens)';
  if (hasProof && !canonicalHexToBytes(vrfProof, ECVRF_PROOF_BYTES)) return `vrfProof is not ${ECVRF_PROOF_BYTES} bytes of lower-case hex`;
  if (hasRound && (typeof proposerRound !== 'number' || !Number.isSafeInteger(proposerRound) || proposerRound < 0 || proposerRound > MAX_PROPOSER_ROUND)) {
    return `proposerRound is not a round number (0 to ${MAX_PROPOSER_ROUND})`;
  }
  const hasParentSeed = parentSeed !== undefined && parentSeed !== null;
  const neutral = hasRound && leavesNeutralSeed(proposerRound as number);
  if (hasParentSeed !== neutral) {
    return neutral ? 'a block first proposed after round 0 carries its parent\'s seed (parentSeed)' : 'only a block first proposed after round 0 carries parentSeed';
  }
  if (hasParentSeed && (typeof parentSeed !== 'string' || !SEED_RE.test(parentSeed))) return 'parentSeed is not 64 lower-case hex characters';
  return null;
}

export interface BlockVrfCheckOptions {
  /**
   * The consensus round this block is being voted on in (or, after the fact,
   * the round its certificate is from). When given, the round the block names
   * must not be after it, and the proposer it names must be the one scheduled
   * for that round at this height; validateIncomingBlock leaves it out.
   */
  round?: number;
  /**
   * The validator set the block was proposed under (the live set, with this
   * database's head at the block's parent). Defaults to this database's.
   */
  validatorSet?: IValidatorSet;
}

/**
 * Check a block's proposer and VRF proof against this database, which must
 * hold the chain up to the block's parent. Every block after genesis must
 * carry both. Returns null when the block passes.
 */
export function blockVrfProblem(
  db: DatabaseSync,
  payload: BlockVrfFields & { number: number },
  opts: BlockVrfCheckOptions = {},
): string | null {
  if (payload.number < 1) return null;
  const shape = blockVrfShapeProblem(payload);
  if (shape) return shape;
  const vrf = blockVrfOf(payload);
  if (!vrf) return `block ${payload.number} carries no proposer VRF proof`;
  const parentSeed = parentSeedFor(db, payload.number);
  if (parentSeed === null) return `block ${payload.number - 1} is not stored here, so the VRF input is unknown`;
  if (leavesNeutralSeed(vrf.proposerRound) && vrf.parentSeed !== parentSeed) {
    return `block ${payload.number}: its parentSeed is not the seed block ${payload.number - 1} left`;
  }
  const set = opts.validatorSet ?? new SqliteValidatorSet(db);
  const proposer = set.findByAccountId(vrf.proposerId);
  if (!proposer || !proposer.isActive) return `block ${payload.number} names ${vrf.proposerId}, not an active validator`;
  if (opts.round !== undefined) {
    // The round it names: drawn from the epoch's fixed roster (keys
    // included), and from round PROPOSER_LIVE_ROUND on from the live set
    // (proposer-roster.ts).
    if (vrf.proposerRound > opts.round) {
      return `block ${payload.number} says it was first proposed in round ${vrf.proposerRound}, after round ${opts.round}`;
    }
    if (scheduledProposer(db, set, payload.number, parentSeed, vrf.proposerRound)?.accountId !== vrf.proposerId) {
      return `block ${payload.number} names ${vrf.proposerId}, who is not the scheduled proposer of round ${vrf.proposerRound}`;
    }
  }
  const pk = canonicalHexToBytes(proposer.vrfPublicKey, 32);
  const pi = canonicalHexToBytes(vrf.vrfProof, ECVRF_PROOF_BYTES)!;
  if (!pk || !ecvrfVerify(pk, blockVrfAlpha(chainDomainFor(db), payload.number, vrf.proposerRound, parentSeed), pi)) {
    return `block ${payload.number}: the VRF proof does not verify against ${vrf.proposerId}'s registered VRF key`;
  }
  return null;
}
