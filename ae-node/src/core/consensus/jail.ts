// Jail: a computer caught signing two different blocks stays off duty until
// `consensus.jail_blocks` blocks have passed (about 30 days by default).
//
// Being offline is not an offense: a computer that was switched off comes back
// on duty as soon as it is running again (seats.ts).
//
// Chain state only. Rows are written while applying a block
// (equivocation-evidence.ts) and the check compares block heights, so every node
// agrees on who is jailed at every height.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../../config/params.js';

export type JailReason = 'double_sign';

export interface JailRecord {
  accountId: string;
  jailedAtHeight: number;
  /** First height at which its computer may go on duty again. */
  jailedUntilHeight: number;
  reason: JailReason;
}

/** The jail length in force, as a whole number of blocks (never negative). */
export function jailBlocks(db: DatabaseSync): number {
  // Clamped to a whole number in range, so never a negative or fractional height.
  return getNumberParam(db, 'consensus.jail_blocks');
}

/**
 * Jail a validator from `height` for the current jail length. A second
 * offence never shortens a jail already running. Returns the release height.
 */
export function jailValidator(db: DatabaseSync, accountId: string, height: number, reason: JailReason): number {
  const until = height + jailBlocks(db);
  db.prepare(
    `INSERT INTO validator_jail (account_id, jailed_at_height, jailed_until_height, reason)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       jailed_at_height = excluded.jailed_at_height,
       jailed_until_height = MAX(validator_jail.jailed_until_height, excluded.jailed_until_height),
       reason = excluded.reason`,
  ).run(accountId, height, until, reason);
  return getJail(db, accountId)?.jailedUntilHeight ?? until;
}

export function getJail(db: DatabaseSync, accountId: string): JailRecord | null {
  const row = db
    .prepare('SELECT account_id, jailed_at_height, jailed_until_height, reason FROM validator_jail WHERE account_id = ?')
    .get(accountId) as
    | { account_id: string; jailed_at_height: number; jailed_until_height: number; reason: JailReason }
    | undefined;
  if (!row) return null;
  return {
    accountId: row.account_id,
    jailedAtHeight: row.jailed_at_height,
    jailedUntilHeight: row.jailed_until_height,
    reason: row.reason,
  };
}

/** Why `accountId`'s computer may not be on duty in a block at `height`, or null. */
export function jailProblem(db: DatabaseSync, accountId: string, height: number): string | null {
  const jail = getJail(db, accountId);
  if (!jail || height >= jail.jailedUntilHeight) return null;
  return `Its computer signed two different blocks at block ${jail.jailedAtHeight}; it may go on duty again from block ${jail.jailedUntilHeight}`;
}
