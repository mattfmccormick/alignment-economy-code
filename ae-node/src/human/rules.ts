// When the proof-of-human rules hold (docs/proof-of-human-plan.md).
//
// They switch on at one block, the same on every node (core/rules-upgrade.ts),
// and hold from the block after it. Before that, every path here does nothing
// and a block carrying proof-of-human operations is refused, so a computer
// still on older rules and an updated one agree on every block up to the switch.

import type { DatabaseSync } from 'node:sqlite';
import { upgradeActive } from '../core/rules-upgrade.js';
import { HUMAN_SINCE } from '../config/governance.js';

/** The rules version these rules start with. */
export const HUMAN_RULES = HUMAN_SINCE;

/** Do the proof-of-human rules hold for the block applying now? */
export function humanRulesActive(db: DatabaseSync): boolean {
  return upgradeActive(db, HUMAN_RULES);
}

/**
 * The timestamp of the first block these rules applied to, or null before
 * (human_meta, written by that block's sweep). Chain state, so the same on
 * every node whatever history it kept.
 */
export function humanRulesSince(db: DatabaseSync): number | null {
  const row = db.prepare("SELECT value FROM human_meta WHERE key = 'since'").get() as { value: string } | undefined;
  return row ? Number(row.value) : null;
}

/** Record the first block these rules applied to. Once. */
export function markHumanRulesSince(db: DatabaseSync, blockTimestampSec: number): void {
  db.prepare("INSERT OR IGNORE INTO human_meta (key, value) VALUES ('since', ?)").run(String(blockTimestampSec));
}

export const DAY_SEC = 86_400;
