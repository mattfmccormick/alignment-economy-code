// Rule changes on a running chain.
//
// A new version of the node may change how blocks apply (who can sit on a
// jury, say). Blocks made before the change must still apply exactly as they
// did, or a computer catching up from block 0 would come out different from
// the rest and could not follow. So a change does not start when a computer is
// updated. It starts at a block: the first one that carries the marker
// `rulesUpgrade`, naming the rules it moves the chain to (one of
// RULES_UPGRADES). The marker is part of the block hash. Applying that block
// records the switch (table chain_upgrades, in the state root once it holds a
// row), the same way on every node, and a rule that changed asks
// upgradeActive(db, version): it behaves the new way only from the next block
// on.
//
// Who puts the marker in: a proposer running the new version, once it can see
// that every computer on duty runs it too (the manners of the standing orders
// lane, core/standing-order.ts). A computer with an older version cannot check
// a block with the marker (it computes another hash) and votes NIL on it, then
// stops there until its owner updates it. Once the computers known to have the
// update are enough to make blocks on their own, the proposer still waits 12
// hours for the rest (counted from when it first saw that), then puts the
// marker in. Only manners: every updated node accepts the marker in any block,
// so any one updated proposer could switch early. A marker for rules the chain
// already has changes nothing.
//
// A chain that starts on this version switches in one of its first blocks, as
// soon as its computers are connected to each other.
//
// To add a rule change: bump CHAIN_RULES_VERSION (core/network-id.ts), keep the
// old version in its REPLAYED_UNCHANGED, append the new version here, and gate
// the new behaviour on upgradeActive(db, '<that version>').

import type { DatabaseSync } from 'node:sqlite';
import { quorumOf } from './consensus/quorum.js';

/** Every rules version a marker may name, oldest first. */
export const RULES_UPGRADES: readonly string[] = [
  '2026-12-21.1', // juries only from miners who still take part (the court, since closed)
  '2026-12-21.2', // fees only to miners whose computer is on duty (mining/rewards.ts)
  '2026-12-23.1', // proof of human: drawn reviewers, flags, test cases, pay per check, fade, two-key proofs (human/)
  '2027-01-01.1', // the add chain (people/): a new network; its rules hold from the first block, the marker only records it
];

/** The rules a proposer running this version moves the chain to. */
export const LATEST_RULES_UPGRADE = RULES_UPGRADES[RULES_UPGRADES.length - 1];

/** How long a proposer waits for computers on duty that still run an older version (as standing orders do). */
export const UPGRADE_WAIT_SEC = 12 * 3600;

const RULES_RE = /^(\d{4}-\d\d-\d\d)\.(\d{1,4})$/;

/** Order two rules versions ('2026-12-21.1'): negative when a is older. Throws on a malformed one. */
export function compareRules(a: string, b: string): number {
  const x = RULES_RE.exec(a);
  const y = RULES_RE.exec(b);
  if (!x || !y) throw new Error(`not a rules version: ${JSON.stringify(x ? b : a)}`);
  if (x[1] !== y[1]) return x[1] < y[1] ? -1 : 1;
  return Number(x[2]) - Number(y[2]);
}

/** The rules a peer's handshake version ('0.2.0+rules.2026-12-21.1') says it runs, or null. */
export function rulesOfVersion(version: string): string | null {
  const m = /\+rules\.(\d{4}-\d\d-\d\d\.\d{1,4})$/.exec(version);
  return m ? m[1] : null;
}

/** Does a node with this handshake version follow `rules`? */
export function runsRules(version: string, rules: string): boolean {
  const own = rulesOfVersion(version);
  return own !== null && compareRules(own, rules) >= 0;
}

/** The newest rules the chain has switched to by a marker, or null when it never has. */
export function chainRulesUpgrade(db: DatabaseSync): string | null {
  const rows = db.prepare('SELECT version FROM chain_upgrades').all() as Array<{ version: string }>;
  let newest: string | null = null;
  for (const { version } of rows) if (newest === null || compareRules(version, newest) > 0) newest = version;
  return newest;
}

/** Has the chain switched to these rules (or newer ones) in a block before the one applying now? */
export function upgradeActive(db: DatabaseSync, rules: string): boolean {
  const level = chainRulesUpgrade(db);
  return level !== null && compareRules(level, rules) >= 0;
}

/**
 * upgradeActive for a step that runs after a block's operations (the fee
 * payout): the marker is applied last among the operations, so upgradeActive
 * is already true there in the switch block itself. This asks whether the
 * switch was recorded in an earlier block than `height`, so the switch block
 * still runs the old way, as for everything else.
 */
export function upgradeActiveBefore(db: DatabaseSync, rules: string, height: number): boolean {
  const rows = db.prepare('SELECT version, height FROM chain_upgrades').all() as Array<{ version: string; height: number }>;
  return rows.some((r) => compareRules(r.version, rules) >= 0 && r.height < height);
}

/** Why a block's marker is malformed, or null (absent is fine). Payload only, so every node agrees. */
export function rulesUpgradeShapeProblem(marker: unknown): string | null {
  if (marker === undefined || marker === null) return null;
  if (typeof marker !== 'string' || !RULES_UPGRADES.includes(marker)) {
    return `rulesUpgrade ${JSON.stringify(marker).slice(0, 40)} names no rules this node knows (is it out of date?)`;
  }
  return null;
}

/** Record a block's marker, last of everything the block applies. One the chain already has changes nothing. */
export function applyRulesUpgrade(db: DatabaseSync, marker: string | null | undefined, height: number): void {
  if (marker === undefined || marker === null) return;
  const problem = rulesUpgradeShapeProblem(marker);
  if (problem) throw new Error(problem);
  if (upgradeActive(db, marker)) return;
  db.prepare('INSERT INTO chain_upgrades (version, height) VALUES (?, ?)').run(marker, height);
}

/** A computer on duty, and what this node knows of its version: null when not connected to it. */
export interface DutyRules {
  votes: boolean;
  /** Runs older rules than the upgrade? null: not known. */
  outdated: boolean | null;
}

export interface UpgradeReadiness {
  /**
   * done     the chain runs these rules already
   * open     the next block this node proposes carries the marker
   * waiting  enough computers have the update; the marker waits for the rest (12 hours at most)
   * blocked  too few have it: the others would refuse the block
   */
  state: 'done' | 'open' | 'waiting' | 'blocked';
  /** The rules the marker would name. */
  rules: string;
  /** Computers on duty, and how many of those we are connected to run an older version. */
  computers: number;
  outdated: number;
}

/**
 * Should the next block this node proposes carry the marker? `enoughSinceSec`
 * is when this node first saw the computers known to have the update be enough
 * on their own, without a break since (null: not yet; the caller keeps it from
 * `updatedEnough`, node-local, so only manners), `nowSec` this node's clock.
 */
export function upgradeReadiness(
  db: DatabaseSync,
  onDuty: DutyRules[],
  enoughSinceSec: number | null,
  nowSec: number,
): UpgradeReadiness & { updatedEnough: boolean } {
  const rules = LATEST_RULES_UPGRADE;
  const outdated = onDuty.filter((c) => c.outdated === true).length;
  // Would these be enough to make blocks, of those that vote and of all who could come to?
  const enough = (which: (c: DutyRules) => boolean): boolean =>
    [onDuty, onDuty.filter((c) => c.votes)].every((all) => all.filter(which).length >= quorumOf(all.length));
  const updatedEnough = enough((c) => c.outdated === false);
  const answer = (state: UpgradeReadiness['state']) => ({ state, rules, computers: onDuty.length, outdated, updatedEnough });
  if (upgradeActive(db, rules)) return answer('done');
  if (onDuty.every((c) => c.outdated === false)) return answer('open');
  if (!enough((c) => c.outdated !== true)) return answer('blocked');
  if (!updatedEnough || enoughSinceSec === null || nowSec - enoughSinceSec < UPGRADE_WAIT_SEC) return answer('waiting');
  return answer('open');
}
