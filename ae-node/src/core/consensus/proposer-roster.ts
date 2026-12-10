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
// longer active at h simply has no proposal that round: validators time out and
// vote NIL, and the next round draws again (from the same roster). Nobody is
// added to the roster mid-epoch, so a new validator first proposes one or two
// epochs after it joins (it votes from the block after it joins).
//
// What is left. To change the roster of h, the proposer of block R(h) would
// have to know seed(h-1) while building R(h), which takes knowing the VRF
// outputs of every block from R(h)+1 to h-1: it would have to hold (or collude
// with whoever holds) every proposer turn in between, at least
// PROPOSER_EPOCH_BLOCKS of them in a row. What remains is giving up a round:
// the proposer of h-1 may withhold its block after seeing its own output
// (block-vrf.ts), or make the validator drawn for h inactive in block h-1 (say,
// by leaving its precommit out of the certificate h-1 seals, on the block
// where the liveness rule would then remove it). Either way the round has no
// proposer and the next round draws again from the same roster: one more
// draw per round given up, never a choice of who.
//
// One escape: when no validator of the stored roster is active any more
// (every one of them left within two epochs; or a chain that started with no
// validators, which only tests build), the draw uses the live set, since a
// roster of departed validators could never propose and the chain would stop.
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
import { drawFromRoster, rosterOf, sortRoster, type RosterEntry } from './proposer-selection.js';

/** Blocks per proposer epoch. */
export const PROPOSER_EPOCH_BLOCKS = 16;

/** The height whose end state is the roster for `height` (see the top of this file). */
export function rosterHeightFor(height: number): number {
  const epoch = Math.floor((Math.max(1, height) - 1) / PROPOSER_EPOCH_BLOCKS);
  return Math.max(0, (epoch - 1) * PROPOSER_EPOCH_BLOCKS);
}

function encodeRoster(entries: readonly RosterEntry[]): string {
  return JSON.stringify(sortRoster(entries).map((e) => [e.accountId, e.weight.toString()]));
}

function decodeRoster(text: string): RosterEntry[] {
  return (JSON.parse(text) as Array<[string, string]>).map(([accountId, weight]) => ({ accountId, weight: BigInt(weight) }));
}

/** The roster stored for `height`: the newest row at or before R(height), or null when there is none. */
export function storedProposerRoster(db: DatabaseSync, height: number): RosterEntry[] | null {
  const row = db
    .prepare('SELECT roster FROM proposer_rosters WHERE height <= ? ORDER BY height DESC LIMIT 1')
    .get(rosterHeightFor(height)) as { roster: string } | undefined;
  return row ? decodeRoster(row.roster) : null;
}

/**
 * The roster `height` draws its proposers from, sorted (see the top of this
 * file): the stored one, or the live set when none is stored yet (block 1 of a
 * new chain, before the starting row exists; it is the same set) or none of the
 * stored validators is active any more.
 */
export function proposerRosterFor(db: DatabaseSync, validatorSet: IValidatorSet, height: number): RosterEntry[] {
  const stored = storedProposerRoster(db, height);
  if (stored && stored.some((e) => validatorSet.findByAccountId(e.accountId)?.isActive === true)) return sortRoster(stored);
  return sortRoster(rosterOf(validatorSet.listActive()));
}

/**
 * The proposer scheduled for (height, round): the roster entry the draw lands
 * on, as the live set records it, or null when it is no longer active (that
 * round has no proposer) or the roster is empty. `seed` is the seed block
 * height - 1 left (block-vrf.ts blockSeed). Every check of who proposes (the
 * round controller, the vote gate, the gossip gate, buffered-proposal pinning
 * and catch-up sync) asks this, so they always agree.
 */
export function scheduledProposer(
  db: DatabaseSync,
  validatorSet: IValidatorSet,
  height: number,
  seed: string,
  round: number,
  roster: readonly RosterEntry[] = proposerRosterFor(db, validatorSet, height),
): ValidatorInfo | null {
  const id = drawFromRoster(roster, height, seed, round, true);
  if (id === null) return null;
  const v = validatorSet.findByAccountId(id);
  return v && v.isActive ? v : null;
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
