// One draw, one flag: each in its own savepoint (rules 2026-12-23.1). The
// block's draws and its flag sweep run inside a savepoint of their own already
// (core/consensus/apply-operations.ts applyOrSkip), so one that threw the same
// way on every computer would undo all of them, every block, and stop proof of
// human for everyone. Here it undoes only itself, the same on every computer,
// and the rest go on. A failure of this computer's own database still stops the
// block, as applyOrSkip does: skipping it would leave this computer out of step.

import type { DatabaseSync } from 'node:sqlite';
import { isLocalDatabaseFailure, LocalDatabaseFailure, runSavepoint } from '../db/connection.js';
import { logger } from '../node/logger.js';

/** Run `fn` in a savepoint. False (and its writes undone) if it threw. */
export function contained(db: DatabaseSync, label: string, fn: () => void): boolean {
  try {
    runSavepoint(db, fn, () => {
      throw new LocalDatabaseFailure('could not roll back a failed proof-of-human step; the database cannot continue safely');
    });
    return true;
  } catch (err) {
    if (isLocalDatabaseFailure(err)) throw err;
    logger.warn('human', `Skipped ${label}: ${err instanceof Error ? err.message : String(err)}. Every computer skips it the same way.`);
    return false;
  }
}
