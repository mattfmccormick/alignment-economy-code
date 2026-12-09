// Validator jail: a validator removed for double-signing or for being offline
// may not register again until `consensus.jail_blocks` blocks have passed.
//
// Without it, a removed validator could re-register in the very next block:
// an offline-removal would just churn the set, and a double-signer that kept
// some earned points could be back before anyone looked at what it did.
//
// Chain state only. Rows are written while applying a block (the slash in
// equivocation-evidence.ts, the removal in validator-liveness.ts) and the
// check compares block heights, so every node agrees on who is jailed at
// every height. The API refuses a jailed registration before queueing it; the
// block lane skips one that slips through.

import type { DatabaseSync } from 'node:sqlite';
import { getParam } from '../../config/params.js';

export type JailReason = 'double_sign' | 'downtime';

export interface JailRecord {
  accountId: string;
  jailedAtHeight: number;
  /** First height at which the validator may register again. */
  jailedUntilHeight: number;
  reason: JailReason;
}

/** The jail length in force, as a whole number of blocks (never negative). */
export function jailBlocks(db: DatabaseSync): number {
  const raw = getParam<number>(db, 'consensus.jail_blocks');
  // A genesis file may set a bounded param outside its range; never let that
  // turn into a negative or fractional height.
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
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

/**
 * Why `accountId` may not register as a validator in a block at `height`, or
 * null. A registration is allowed from the release height onward.
 */
export function jailProblem(db: DatabaseSync, accountId: string, height: number): string | null {
  const jail = getJail(db, accountId);
  if (!jail || height >= jail.jailedUntilHeight) return null;
  const why = jail.reason === 'double_sign' ? 'double-signing' : 'being offline';
  return (
    `Validator ${accountId} was removed for ${why} at block ${jail.jailedAtHeight} and may not ` +
    `register again until block ${jail.jailedUntilHeight}`
  );
}
