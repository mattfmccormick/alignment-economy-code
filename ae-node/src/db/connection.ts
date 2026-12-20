import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from './schema.js';

let db: DatabaseSync | null = null;

export function getDb(path: string = ':memory:'): DatabaseSync {
  if (!db) {
    db = new DatabaseSync(path);
    // Durability stack:
    //   journal_mode=WAL → multiple readers + one writer; commits append to WAL
    //   synchronous=NORMAL → fsync the WAL on every commit. NORMAL (not FULL)
    //                        is the recommended pairing with WAL: committed data
    //                        survives power loss; only the rare un-checkpointed
    //                        WAL tail can be lost on crash, and it gets replayed
    //                        on next open.
    //   foreign_keys=ON   → enforce relational integrity
    //   busy_timeout      → wait up to 5s before erroring on a locked DB
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    initializeSchema(db);
  }
  return db;
}

// Force-merge the WAL into the main DB file. Call before taking a file-level
// backup (e.g., before an S3 snapshot of the .db file) so the snapshot is
// self-contained and a restore doesn't depend on copying the .wal/.shm files.
export function checkpointWAL(database: DatabaseSync = db!): void {
  database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

export function resetDb(): void {
  closeDb();
}

// Helper: run a function inside BEGIN/COMMIT with ROLLBACK on error
// Supports nesting: if already in a transaction, just run the function directly
const txDepth = new WeakMap<DatabaseSync, number>();

export function runTransaction<T>(
  database: DatabaseSync,
  fn: () => T,
  onRollbackFailure?: (rollbackError: unknown) => never,
): T {
  const depth = txDepth.get(database) ?? 0;
  if (depth > 0) {
    // Already in a transaction, just run the function
    txDepth.set(database, depth + 1);
    try {
      const result = fn();
      txDepth.set(database, depth);
      return result;
    } catch (e) {
      txDepth.set(database, depth);
      throw e;
    }
  }

  txDepth.set(database, 1);
  try {
    database.exec('BEGIN');
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (e) {
    try {
      database.exec('ROLLBACK');
    } catch (rollbackError) {
      // SQLite has already rolled the whole transaction back itself (disk
      // full, I/O error, out of memory), or never began one (BEGIN failed on
      // a busy database). Either way this is the machine, not the data. The
      // ROLLBACK's own error ("no transaction is active", a generic code)
      // used to replace the real one, so a disk-full error looked like a
      // data error and the caller skipped the item on this node only.
      if (onRollbackFailure) onRollbackFailure(rollbackError);
      throw new LocalDatabaseFailure(
        `Transaction failed and could not be rolled back: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
    throw e;
  } finally {
    // In a finally, so no failure path can leave the depth stuck at 1. A stuck
    // depth made every later runTransaction in the process skip BEGIN, so
    // blocks would have applied with no atomicity at all.
    txDepth.set(database, 0);
  }
}

// Run fn so that a throw undoes ONLY fn's writes, not the caller's.
//
// runTransaction nests by simply running the inner function, so a throw inside
// it unwinds all the way out and rolls back everything, including work the
// outer transaction had already done. That is right for "one block applies or
// none of it does", and wrong for "skip this one operation and keep the rest of
// the block". A SAVEPOINT gives the second behaviour: on a throw the database
// goes back to exactly where it was when fn started, then the error is
// re-thrown for the caller to handle. Outside any transaction this is just
// runTransaction.
let savepointSeq = 0;
export function runSavepoint<T>(
  database: DatabaseSync,
  fn: () => T,
  onRollbackFailure?: (rollbackError: unknown) => never,
): T {
  const depth = txDepth.get(database) ?? 0;
  if (depth === 0) return runTransaction(database, fn, onRollbackFailure);

  const name = `ae_sp_${++savepointSeq}`;
  database.exec(`SAVEPOINT ${name}`);
  txDepth.set(database, depth + 1);
  try {
    const result = fn();
    txDepth.set(database, depth);
    database.exec(`RELEASE ${name}`);
    return result;
  } catch (e) {
    txDepth.set(database, depth);
    try {
      database.exec(`ROLLBACK TO ${name}`);
      database.exec(`RELEASE ${name}`);
    } catch (rollbackError) {
      // SQLite may already have rolled back the whole transaction (disk full,
      // I/O error, out of memory), taking the savepoint with it. The caller
      // must not carry on as if only this step failed.
      if (onRollbackFailure) onRollbackFailure(rollbackError);
      throw new LocalDatabaseFailure('A step failed and could not be rolled back; the database cannot continue safely', { cause: rollbackError });
    }
    throw e;
  }
}

/** The database cannot continue safely (for example a savepoint could not be rolled back). */
export class LocalDatabaseFailure extends Error {}

// SQLite result codes that describe this machine, not the data: busy, locked,
// out of memory, read-only, I/O error, corrupt, disk full, cannot open, not a
// database. (Extended codes carry the primary code in the low byte.) Used by
// the block operation lanes (core/consensus/apply-operations.ts) and the miner
// tier sweep.
const LOCAL_SQLITE_CODES = new Set([5, 6, 7, 8, 10, 11, 13, 14, 26]);
const LOCAL_SQLITE_MESSAGES =
  /database is locked|database table is locked|out of memory|attempt to write a readonly database|disk I.O error|database disk image is malformed|database or disk is full|unable to open database file|file is not a database/i;

/**
 * True when an error is a failure of THIS machine's database rather than a
 * property of the data being processed.
 *
 * A deterministic state machine that contains per-item failures (skip this one,
 * carry on with the rest) must rethrow these. Every node hits a data error the
 * same way, so they all skip together; a disk-full or locked-database error
 * happens on one machine only, and skipping it would leave that node quietly
 * out of step with the others.
 */
export function isLocalDatabaseFailure(err: unknown): boolean {
  if (err instanceof LocalDatabaseFailure) return true;
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof code === 'number' && LOCAL_SQLITE_CODES.has(code & 0xff)) return true;
  // The message fallback applies to SQLite's own errors only: an application
  // error whose message happens to quote one of these phrases (from an
  // operation's fields, say) must not be mistaken for a local failure.
  if ((err as { code?: unknown } | null)?.code !== 'ERR_SQLITE_ERROR') return false;
  const msg = err instanceof Error ? err.message : String(err);
  return LOCAL_SQLITE_MESSAGES.test(msg);
}
