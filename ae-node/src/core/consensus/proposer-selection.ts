// Block proposer selection for Phase-3 BFT consensus.
//
// Two functions live here, sharing the same input shape but built on
// different sources of randomness:
//
//   1. selectProposer(validators, height, seed)
//      Deterministic, stake-weighted. Every node computes the same
//      proposer for the same (height, seed) — so when a follower
//      receives a block claiming to be from validator V at height H,
//      they can independently confirm "yes, V is the proposer for H."
//      Randomness comes from SHA-256(height || seed); seed is the
//      previous block hash (or any agreed-upon per-height value).
//      Family: Tendermint / Cosmos-SDK style.
//
//   2. selectProposerByVrf(validators, vrfOutputs)
//      Picks whichever validator submitted the lowest VRF value.
//      Inputs are gathered from the network — each validator computes
//      VRF_sign(height || seed, vrf_secret_key) privately and broadcasts
//      the proof + value. The proposer is whoever's value is smallest.
//      Family: Algorand-style commit-reveal. Adds unpredictability —
//      an outside observer can't predict the next proposer because
//      VRF outputs aren't computable without the secret key.
//
// Session 13 ships both. The deterministic path is what BFTConsensus
// will use first (it's simpler and Tendermint-correct). The VRF path is
// pre-built so a later session can swap in commit-reveal without
// having to redesign the proposer-selection layer.

import { sha256 } from '../crypto.js';
import type { ValidatorInfo } from './IValidatorSet.js';

/**
 * Deterministic accuracy-weighted proposer selection.
 *
 * Given a list of active validators, a block height, a round number, and a
 * per-height seed (the VRF output the previous block left, core/consensus/
 * block-vrf.ts), returns the
 * validator chosen to propose the block. Same inputs always return the
 * same validator.
 *
 * The selection weight is `proposerWeight` — the validator's proof-of-human
 * verification/jury accuracy (WP §8.4: chosen by accuracy, "not on capital
 * staked"), populated by the live validator set. Validators without a
 * populated `proposerWeight` (snapshot sets, raw test fixtures) fall back to
 * `stake`, so the formula is:
 *   P(V_i) = weight(V_i) / Σ weight,   weight(V) = V.proposerWeight ?? V.stake
 *
 * Weighting only affects WHICH validator proposes (a liveness/fairness
 * property). Finality safety is unaffected: quorum is by validator COUNT
 * (`quorumCount` = ⌊2N/3⌋+1), never by this weight.
 *
 * Why round matters: when a round NIL-times-out (proposer offline, partition,
 * etc.) the round controller advances to round+1 and re-selects. If the
 * round didn't influence selection, we'd just re-pick the same proposer and
 * loop forever. Including round in the hash input rotates the proposer on
 * every advance.
 *
 * Returns null only when the validator list is empty.
 */
export function selectProposer(
  validators: ValidatorInfo[],
  height: number,
  seed: string,
  round: number = 0,
): ValidatorInfo | null {
  const id = drawFromRoster(rosterOf(validators), height, seed, round);
  return id === null ? null : (validators.find((v) => v.accountId === id) ?? null);
}

/**
 * One validator a proposer draw can land on, with its weight, and the keys it
 * held when the roster was fixed (proposer-roster.ts: a drawn seat whose keys
 * have changed since has no proposal that round). The draw itself reads only
 * accountId and weight.
 */
export interface RosterEntry {
  accountId: string;
  weight: bigint;
  vrfPublicKey?: string;
  nodePublicKey?: string;
}

/** Roster entries for a validator list: weight = accuracy-derived proposerWeight when populated, else stake. */
export function rosterOf(validators: readonly ValidatorInfo[]): RosterEntry[] {
  return validators.map((v) => ({
    accountId: v.accountId,
    weight: v.proposerWeight ?? v.stake,
    vrfPublicKey: v.vrfPublicKey,
    nodePublicKey: v.nodePublicKey,
  }));
}

/**
 * Sort a roster by accountId (every node iterates in the same order) and
 * check its weights. Done once per roster, then reused for every round drawn
 * from it.
 */
export function sortRoster(entries: readonly RosterEntry[]): RosterEntry[] {
  const sorted = [...entries].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  for (const e of sorted) {
    if (e.weight < 0n) throw new Error(`Validator ${e.accountId} has negative weight; cannot select proposer`);
  }
  return sorted;
}

/**
 * The draw itself, on a roster sorted by sortRoster (pass `sorted: true`) or
 * not: the account id of the entry the hash of (height, round, seed) lands on,
 * walking cumulative weights. Null only for an empty roster.
 */
export function drawFromRoster(
  entries: readonly RosterEntry[],
  height: number,
  seed: string,
  round: number = 0,
  sorted = false,
): string | null {
  return drawEntryFromRoster(entries, height, seed, round, sorted)?.accountId ?? null;
}

/** drawFromRoster, returning the whole entry the draw lands on. */
export function drawEntryFromRoster(
  entries: readonly RosterEntry[],
  height: number,
  seed: string,
  round: number = 0,
  sorted = false,
): RosterEntry | null {
  if (entries.length === 0) return null;
  const list = sorted ? entries : sortRoster(entries);

  let totalWeight = 0n;
  for (const e of list) totalWeight += e.weight;
  if (totalWeight === 0n) {
    // Degenerate case: every validator has zero weight. Fall back to
    // round-robin (rotating by round to give every NIL recovery a fresh
    // proposer).
    return list[(height + round) % list.length];
  }

  // Hash (height, round, seed) → 256-bit value → modulo totalWeight.
  // SHA-256 is uniform enough that mod-bias on the high bits is negligible
  // for any realistic totalWeight.
  const hashHex = sha256(`${height}|${round}|${seed}`);
  const hashBig = BigInt('0x' + hashHex);
  const target = hashBig % totalWeight;

  // Walk the cumulative weight and pick the entry whose range covers `target`.
  let acc = 0n;
  for (const e of list) {
    acc += e.weight;
    if (target < acc) return e;
  }
  // Shouldn't reach here because target < totalWeight = acc-final, but
  // defensive fallback to the last entry.
  return list[list.length - 1];
}

/**
 * Pick the proposer based on submitted VRF values. The validator whose VRF
 * output is the smallest bigint wins.
 *
 * `vrfOutputs` maps accountId → VRF value (interpreted as a bigint, like
 * the output of Ed25519VrfProvider.proofToValue). Validators not present
 * in the map are skipped — that's how the protocol handles a validator
 * who failed to submit a VRF for this round (they don't compete).
 *
 * Returns null when no eligible validator submitted a value.
 *
 * Ties are broken by accountId ASCII-ascending (deterministic, but should
 * never happen with cryptographic VRF outputs).
 */
export function selectProposerByVrf(
  validators: ValidatorInfo[],
  vrfOutputs: ReadonlyMap<string, bigint>,
): ValidatorInfo | null {
  let winner: ValidatorInfo | null = null;
  let winnerValue: bigint | null = null;

  for (const v of validators) {
    const value = vrfOutputs.get(v.accountId);
    if (value === undefined) continue;
    if (
      winnerValue === null ||
      value < winnerValue ||
      (value === winnerValue && winner !== null && v.accountId < winner.accountId)
    ) {
      winner = v;
      winnerValue = value;
    }
  }
  return winner;
}
