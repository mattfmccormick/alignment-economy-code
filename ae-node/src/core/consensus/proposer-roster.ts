// The proposer roster: which validators a block's proposer is drawn from, and
// with what weights, fixed well before the blocks it is used for.
//
// Why. The proposer of height h (in round r) is the roster entry the hash of
// (h, r, seed(h-1)) lands on, walking the roster's weights
// (proposer-selection.ts drawFromRoster). seed(h-1) is the VRF output block h-1
// left (block-vrf.ts), which nobody can choose. If the roster were the live
// validator set after block h-1, the proposer of h-1 could still choose who
// proposes h: whatever it puts in its block that changes the set or a weight
// (a validator registration or deregistration, court or panel operations that
// move a miner's accuracy, which precommits its parent certificate lists, a
// timestamp that passes a deadline) changes the total weight, and any change
// re-randomizes the draw. Trying variants until the draw lands on a friend,
// and through that friend the next seed, steers the jury draw (court/jury.ts).
//
// So the roster changes once per epoch of PROPOSER_EPOCH_BLOCKS blocks, and
// each epoch uses the set as it stood at the end of the epoch before the
// previous one:
//
//   epoch of height h (h >= 1):  e(h) = floor((h - 1) / PROPOSER_EPOCH_BLOCKS)
//   roster height:               R(h) = max(0, (e(h) - 1) * PROPOSER_EPOCH_BLOCKS)
//   roster(h) = the active validators and their proposer weights after block
//               R(h) applied (R = 0: the set the chain started with)
//
// R(h) is at least PROPOSER_EPOCH_BLOCKS + 1 blocks before h. What goes into
// block h-1 (or any block after R(h)) cannot change the roster of h, and the
// seed of h-1 is fixed by its proposer's key, so the proposer of h is fixed by
// chain data nobody building block h-1 controls. A drawn validator that is no
// longer active at h simply has no proposal that round: every validator knows
// that at once and prevotes NIL without waiting out the propose timeout
// (round-controller.ts), and the next round draws again (from the same
// roster). Nobody is added to the roster mid-epoch, so a new validator first
// proposes one or two epochs after it joins (it votes from the block after it
// joins).
//
// Keys are part of the roster. Each entry records the VRF and node keys the
// seat held at R(h), and a drawn seat whose live keys differ from those has no
// proposal that round, exactly like an inactive one. Otherwise one block could
// deregister a roster member and register it again with a new VRF key, ground
// against the seed that block leaves: the seat keeps its roster place, its
// next block's seed is whatever the grinder picked, and through it the next
// proposer, without end. (Verifying the proof against the roster's key instead
// would also hold, but a seat that lost its old key would then make every
// other validator wait out a propose timeout whenever it is drawn; a key
// mismatch is visible in chain state, so everyone prevotes NIL at once.) A
// validator that registers again with new keys proposes again once a roster
// holds them, one or two epochs later; it votes throughout.
//
// From round PROPOSER_LIVE_ROUND on, a height's proposer is drawn from the
// live active set instead (with the same hash). A roster can hold a validator
// that is still active but whose machine is gone: on a chain that started with
// one validator and gained three more in its first blocks, that one is the
// only roster entry until block 33, and if it dies every round would have no
// proposer while offline removal needs blocks to happen. It also bounds the
// wait when most of the roster's weight has left. Every node agrees on
// (height, round), since rounds advance by votes, so the switch is
// deterministic; and the live set can only be reached after
// PROPOSER_LIVE_ROUND failed rounds that everyone sees. The live set is what
// block h-1 left, so its proposer could add a seat (or re-key one, or move a
// weight) to pick the proposer of those rounds; that is why a block first
// proposed after round 0 leaves a seed nobody chooses (block-vrf.ts), never
// its proposer's VRF output. Who proposes such a round still matters for
// which transactions go in, not for any draw.
//
// What is left. To change the roster of h, the proposer of block R(h) would
// have to know seed(h-1) while building R(h), which takes knowing the VRF
// outputs of every block from R(h)+1 to h-1: it would have to hold (or collude
// with whoever holds) every proposer turn in between, at least
// PROPOSER_EPOCH_BLOCKS of them in a row. What remains is giving up a round:
// the proposer of h-1 may withhold its block after seeing its own output
// (block-vrf.ts), or make the validator drawn for h unable to propose in
// block h-1 (say, by leaving its precommit out of the certificate h-1 seals,
// on the block where the liveness rule would then remove it, or, for a seat it
// controls, by registering it again with new keys). Either way the round has
// no proposer and the next round draws again from the same roster: one more
// draw per round given up, never a choice of who.
//
// There is no other escape to the live set: a roster whose validators have all
// left reaches it through PROPOSER_LIVE_ROUND quick NIL rounds. (Only an empty
// roster, which a chain that started with no validators has and which only
// tests build, uses the live set from round 0.) An earlier escape, taken while
// no roster validator was active, let block h-1 switch height h to the live
// set by deactivating the last one, re-opening the weight lever.
//
// Storage: proposer_rosters, one row per epoch boundary (heights that are a
// multiple of PROPOSER_EPOCH_BLOCKS, and the starting row), written at the end
// of that block's apply and pruned once no later height can read it, so the
// table holds at most three rows. It is consensus state (core/state-root.ts):
// every node writes the same rows from chain data, live, by catch-up sync and
// in the continuation path, and a node whose rows differ stops at the next
// state-root check instead of drawing different proposers.

import type { DatabaseSync } from 'node:sqlite';
import type { IValidatorSet, ValidatorInfo } from './IValidatorSet.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import { drawEntryFromRoster, rosterOf, sortRoster, type RosterEntry } from './proposer-selection.js';

/** Blocks per proposer epoch. */
export const PROPOSER_EPOCH_BLOCKS = 16;

/** The first round of a height whose proposer is drawn from the live active set (see the top of this file). */
export const PROPOSER_LIVE_ROUND = 8;

/** The height whose end state is the roster for `height` (see the top of this file). */
export function rosterHeightFor(height: number): number {
  const epoch = Math.floor((Math.max(1, height) - 1) / PROPOSER_EPOCH_BLOCKS);
  return Math.max(0, (epoch - 1) * PROPOSER_EPOCH_BLOCKS);
}

function encodeRoster(entries: readonly RosterEntry[]): string {
  return JSON.stringify(
    sortRoster(entries).map((e) => [e.accountId, e.weight.toString(), e.vrfPublicKey ?? '', e.nodePublicKey ?? '']),
  );
}

function decodeRoster(text: string): RosterEntry[] {
  return (JSON.parse(text) as Array<[string, string, string?, string?]>).map(([accountId, weight, vrfPublicKey, nodePublicKey]) => ({
    accountId,
    weight: BigInt(weight),
    // A row without keys (none exists on a chain under these rules) matches no seat.
    vrfPublicKey: vrfPublicKey ?? '',
    nodePublicKey: nodePublicKey ?? '',
  }));
}

/** The roster stored for `height`: the newest row at or before R(height), or null when there is none. */
export function storedProposerRoster(db: DatabaseSync, height: number): RosterEntry[] | null {
  const row = db
    .prepare('SELECT roster FROM proposer_rosters WHERE height <= ? ORDER BY height DESC LIMIT 1')
    .get(rosterHeightFor(height)) as { roster: string } | undefined;
  return row ? decodeRoster(row.roster) : null;
}

/**
 * The roster `height` draws its proposers from in rounds before
 * PROPOSER_LIVE_ROUND, sorted (see the top of this file): the stored one, or
 * the live set when none is stored yet (block 1 of a new chain, before the
 * starting row exists; it is the same set) or the stored one is empty.
 */
export function proposerRosterFor(db: DatabaseSync, validatorSet: IValidatorSet, height: number): RosterEntry[] {
  const stored = storedProposerRoster(db, height);
  if (stored && stored.length > 0) return sortRoster(stored);
  return liveRoster(validatorSet);
}

function liveRoster(validatorSet: IValidatorSet): RosterEntry[] {
  return sortRoster(rosterOf(validatorSet.listActive()));
}

/** Rosters one check reuses across rounds (filled as needed). */
export interface ScheduleCache {
  roster?: RosterEntry[];
  live?: RosterEntry[];
}

/**
 * The proposer scheduled for (height, round): the roster entry the draw lands
 * on, as the live set records it, or null when it is no longer active or its
 * keys are no longer the ones the roster holds (that round has no proposer),
 * or the roster is empty; from round PROPOSER_LIVE_ROUND on, the draw is from
 * the live active set. `seed` is the
 * seed block height - 1 left (block-vrf.ts blockSeed). Every check of who
 * proposes (the round controller, the vote gate, the gossip gate,
 * buffered-proposal pinning and catch-up sync) asks this, so they always
 * agree. `cache` lets one check reuse the rosters across rounds.
 */
export function scheduledProposer(
  db: DatabaseSync,
  validatorSet: IValidatorSet,
  height: number,
  seed: string,
  round: number,
  cache: ScheduleCache = {},
): ValidatorInfo | null {
  const roster =
    round >= PROPOSER_LIVE_ROUND
      ? (cache.live ??= liveRoster(validatorSet))
      : (cache.roster ??= proposerRosterFor(db, validatorSet, height));
  const entry = drawEntryFromRoster(roster, height, seed, round, true);
  if (entry === null) return null;
  const v = validatorSet.findByAccountId(entry.accountId);
  if (!v || !v.isActive) return null;
  return v.vrfPublicKey === entry.vrfPublicKey && v.nodePublicKey === entry.nodePublicKey ? v : null;
}

function writeRoster(db: DatabaseSync, height: number): void {
  const live = rosterOf(new SqliteValidatorSet(db).listActive());
  db.prepare('INSERT OR REPLACE INTO proposer_rosters (height, roster) VALUES (?, ?)').run(height, encodeRoster(live));
}

/**
 * First thing in a block's apply: on a chain with no roster yet (a new chain,
 * or a continuation, whose import clears the old chain's rows), record the set
 * as it stands as the roster at the parent's height. Reads chain tables only.
 */
export function ensureProposerRoster(db: DatabaseSync, height: number): void {
  if (db.prepare('SELECT 1 FROM proposer_rosters LIMIT 1').get()) return;
  writeRoster(db, Math.max(0, height - 1));
}

/**
 * Last thing in a block's apply (after the day cycle, before the state root):
 * an epoch boundary block records the set it leaves, and rows no later height
 * can read are deleted.
 */
export function recordProposerRoster(db: DatabaseSync, height: number): void {
  if (height > 0 && height % PROPOSER_EPOCH_BLOCKS === 0) writeRoster(db, height);
  const keep = db
    .prepare('SELECT MAX(height) AS h FROM proposer_rosters WHERE height <= ?')
    .get(rosterHeightFor(height + 1)) as { h: number | null };
  if (keep.h !== null) db.prepare('DELETE FROM proposer_rosters WHERE height < ?').run(keep.h);
}
