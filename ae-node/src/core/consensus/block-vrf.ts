// The block seed: every block after genesis carries its proposer's ECVRF proof
// (core/consensus/ecvrf.ts, RFC 9381) over the seed its parent left, and its
// output is the seed this block leaves for the next one.
//
//     alpha(h)  = "ae-block-vrf-v1" | chain domain | h | seed(h-1)
//     proof(h)  = ECVRF_prove(proposer's VRF secret key, alpha(h))   in the block, folded into its hash
//     seed(h)   = first 32 bytes of ECVRF_proof_to_hash(proof(h))      hex
//     seed(0)   = the genesis hash
//
// Who uses it: proposer selection for height h+1 (the seed of block h picks
// the proposer, BftBlockProducer proposerSeedFor) and the court's jury draw
// (court/jury.ts).
//
// Why a VRF and not the block hash or a signature: an ECVRF output is unique
// for a key and an input, so the proposer of block h can compute its seed
// before anyone else but cannot choose it. Nothing else in the block (its
// transactions, its timestamp, which precommits it seals) changes the seed,
// and because the next proposer is picked from this seed too, nobody can try
// out block contents to pick who proposes next.
//
// What is left (bias by withholding): the proposer of block h learns seed(h)
// first and can refuse to propose, so the round passes to another validator
// whose output is different. Each refusal costs a round (and the refuser's
// turn), and buys one more draw, never a choice of outcome. A group of
// colluding validators gets at most one extra draw per round it is scheduled
// to propose and skips. Proposers of later rounds of the same height can
// also re-propose an earlier round's block (its proof is public by then), so
// the options at a height are the outputs of that height's scheduled
// proposers so far.
//
// Checks, both reading chain data only:
//   - consensus (BftBlockProducer vote gate): the block names its proposer, the
//     proposer is the one scheduled for some round of this height up to the
//     current one, and the proof verifies against that validator's registered
//     vrfPublicKey;
//   - catch-up sync (block-validator.ts validateIncomingBlock): the proposer is
//     an active validator and the proof verifies (the certificate shows the
//     validators already checked the schedule).

import type { DatabaseSync } from 'node:sqlite';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ecvrfProofToHash, ecvrfProve, ecvrfPublicKey, ecvrfVerify, ECVRF_PROOF_BYTES } from './ecvrf.js';
import { canonicalHexToBytes } from '../hex.js';
import { blockStore } from '../block.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import type { IValidatorSet } from './IValidatorSet.js';
import { chainDomainFor } from './chain-domain.js';
import { selectProposer } from './proposer-selection.js';

export const BLOCK_VRF_TAG = 'ae-block-vrf-v1';

// What a proposerId may look like. Account ids are 40 hex characters on a
// real chain; this only bounds what goes into the block hash (short, and no
// separator characters). Whether it names an active validator is checked by
// blockVrfProblem.
const PROPOSER_ID_RE = /^[0-9a-z][0-9a-z-]{0,63}$/;

/** The two block fields this module adds. */
export interface BlockVrfFields {
  /** Account id of the validator that proposed the block. */
  proposerId?: string | null;
  /** Its ECVRF proof (80 bytes, lower-case hex) over alpha(h). */
  vrfProof?: string | null;
}

/**
 * The seed a block leaves for the next height: its VRF output, or its hash for
 * a block without a proof (genesis; and test chains built by hand, since every
 * block after genesis on a real chain must carry one).
 */
export function blockSeed(block: { hash: string; vrfProof?: string | null }): string {
  if (block.vrfProof) {
    const beta = proofOutput(block.vrfProof);
    if (beta) return bytesToHex(beta.slice(0, 32));
  }
  return block.hash;
}

function proofOutput(proofHex: string): Uint8Array | null {
  const pi = canonicalHexToBytes(proofHex, ECVRF_PROOF_BYTES);
  return pi ? ecvrfProofToHash(pi) : null;
}

/** The input the proposer of block `height` proves over. */
export function blockVrfAlpha(chainDomain: string, height: number, parentSeed: string): Uint8Array {
  return new TextEncoder().encode(`${BLOCK_VRF_TAG}|${chainDomain}|${height}|${parentSeed}`);
}

/** The seed block `height - 1` left on this database, or null when that block is missing. */
export function parentSeedFor(db: DatabaseSync, height: number): string | null {
  const parent = blockStore(db).findByNumber(height - 1);
  return parent ? blockSeed(parent) : null;
}

/** Prove block `height` (proposer side). */
export function proveBlockVrf(vrfSecretKeyHex: string, chainDomain: string, height: number, parentSeed: string): string {
  const sk = canonicalHexToBytes(vrfSecretKeyHex, 32);
  if (!sk) throw new Error('VRF secret key must be 32 bytes of lower-case hex');
  return bytesToHex(ecvrfProve(sk, blockVrfAlpha(chainDomain, height, parentSeed)));
}

/** Does this VRF secret key belong to this registered public key? */
export function vrfKeyMatches(vrfSecretKeyHex: string, vrfPublicKeyHex: string): boolean {
  const sk = canonicalHexToBytes(vrfSecretKeyHex, 32);
  return sk !== null && bytesToHex(ecvrfPublicKey(sk)) === vrfPublicKeyHex;
}

/** Shape of the two fields on a wire payload, or null when they are fine (absent counts as fine here). */
export function blockVrfShapeProblem(payload: BlockVrfFields): string | null {
  const { proposerId, vrfProof } = payload;
  const hasId = proposerId !== undefined && proposerId !== null;
  const hasProof = vrfProof !== undefined && vrfProof !== null;
  if (hasId !== hasProof) return 'proposerId and vrfProof come together';
  if (hasId && (typeof proposerId !== 'string' || !PROPOSER_ID_RE.test(proposerId))) return 'proposerId is not an account id (1 to 64 lower-case letters, digits or hyphens)';
  if (hasProof && !canonicalHexToBytes(vrfProof, ECVRF_PROOF_BYTES)) return `vrfProof is not ${ECVRF_PROOF_BYTES} bytes of lower-case hex`;
  return null;
}

export interface BlockVrfCheckOptions {
  /**
   * The consensus round this block is being voted on in. When given, the
   * proposer it names must be the one scheduled for some round from 0 up to
   * this one at this height; catch-up sync leaves it out.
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
  if (!payload.proposerId || !payload.vrfProof) return `block ${payload.number} carries no proposer VRF proof`;
  const parentSeed = parentSeedFor(db, payload.number);
  if (parentSeed === null) return `block ${payload.number - 1} is not stored here, so the VRF input is unknown`;
  const set = opts.validatorSet ?? new SqliteValidatorSet(db);
  const proposer = set.findByAccountId(payload.proposerId);
  if (!proposer || !proposer.isActive) return `block ${payload.number} names ${payload.proposerId}, not an active validator`;
  if (opts.round !== undefined) {
    const active = set.listActive();
    let scheduled = false;
    for (let r = 0; r <= opts.round && !scheduled; r++) {
      scheduled = selectProposer(active, payload.number, parentSeed, r)?.accountId === payload.proposerId;
    }
    if (!scheduled) return `block ${payload.number} names ${payload.proposerId}, who is not the scheduled proposer of any round up to ${opts.round}`;
  }
  const pk = canonicalHexToBytes(proposer.vrfPublicKey, 32);
  const pi = canonicalHexToBytes(payload.vrfProof, ECVRF_PROOF_BYTES)!;
  if (!pk || !ecvrfVerify(pk, blockVrfAlpha(chainDomainFor(db), payload.number, parentSeed), pi)) {
    return `block ${payload.number}: the VRF proof does not verify against ${payload.proposerId}'s registered VRF key`;
  }
  return null;
}
