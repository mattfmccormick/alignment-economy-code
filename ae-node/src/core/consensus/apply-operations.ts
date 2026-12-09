// Apply the signed operations a committed block carries, one at a time, and
// skip any that cannot apply instead of halting the chain.
//
// Why this exists
// ---------------
// A block's operations (account registrations, validator changes, vouches,
// miner sign-ups, verification panels, tags) are checked for a valid
// signature before validators vote, but nobody checks before the vote that
// each one can actually APPLY. So a validly signed operation that fails at
// apply (a validator registration from an account with no balance, a miner
// sign-up below the percent-human floor, a former miner signing up again and
// hitting a UNIQUE constraint) used to throw inside the block's database
// transaction. That rolled the whole committed block back on every node, left
// the operation in the proposer's queue, and repeated on every retry: the
// chain stopped for good, and one of the triggers needed no login at all.
//
// Each lane's apply function now checks its own preconditions and skips
// (that is the designed path). This module is the backstop for anything those
// checks miss: every operation runs inside its own SAVEPOINT, so a throw undoes
// only that operation's writes and the rest of the block applies normally.
//
// Why a skip is safe for consensus
// --------------------------------
// Every honest node applies the same block to the same prior state, so an
// operation that throws on one node throws on all of them, and they all skip
// it. The state root recorded after each block is the cross-check if that ever
// stops being true. Skipped operations still leave the proposer's queue,
// because the "applied" callbacks drain by what the block carried, so a bad
// operation is tried exactly once instead of forever.
//
// Transactions are NOT routed through here. They have their own pre-vote dry
// run (dryRunBlockTransactions), so a transaction that fails at commit means
// this node's balances disagree with the network's, and halting is the honest
// response to that.

import type { DatabaseSync } from 'node:sqlite';
import { runSavepoint } from '../../db/connection.js';
import { logger } from '../../node/logger.js';
import { applyAccountRegistration, type AccountRegistration } from '../account-registration.js';
import { applyValidatorChange, type ValidatorChange } from './validator-change.js';
import { applyValidatorLiveness } from './validator-liveness.js';
import type { CommitCertificate } from './commit-certificate.js';
import { applyVouchOperation, type VouchOperation } from '../../verification/vouch-operation.js';
import { applyMinerOperation, type MinerOperation } from '../../mining/miner-operation.js';
import { applyPanelOperation, type PanelOperation } from '../../verification/panel-operation.js';
import {
  applyTaggingOperation,
  orderTaggingOperationsForApply,
  type TaggingOperation,
} from '../../tagging/tagging-operation.js';

export type OperationLane =
  | 'account_registration'
  | 'validator_change'
  | 'vouch'
  | 'miner'
  | 'panel'
  | 'tagging'
  | 'validator_liveness';

/**
 * Run one operation's apply inside a savepoint. Returns true if it applied
 * (or was a deliberate no-op), false if it threw and was rolled back.
 */
export function applyOrSkip(
  db: DatabaseSync,
  lane: OperationLane,
  ref: string | (() => string),
  height: number,
  fn: () => unknown,
): boolean {
  try {
    runSavepoint(db, fn, () => {
      throw new LocalFailureError('could not roll back a failed operation; the database cannot continue safely');
    });
    return true;
  } catch (err) {
    // A failure of THIS machine (disk full, I/O error, out of memory, a locked
    // or corrupt database) is not a property of the operation, so other nodes
    // will not hit it. Skipping would silently put this node out of step with
    // the rest; rethrow so the block fails here and the node halts loudly
    // instead, the same "halt rather than diverge" rule the commit path uses.
    if (isLocalFailure(err)) throw err;
    let label = '?';
    try {
      label = typeof ref === 'function' ? ref() : ref;
    } catch {
      /* a label is only for the log */
    }
    logger.warn(
      'bft',
      `Skipped a ${lane} operation (${label}) in block ${height}: ` +
        `${err instanceof Error ? err.message : String(err)}. ` +
        `Every node skips it the same way; the rest of the block applied.`,
    );
    return false;
  }
}

// SQLite result codes that describe this machine, not the operation: busy,
// locked, out of memory, read-only, I/O error, corrupt, disk full, cannot open,
// not a database. (Extended codes carry the primary code in the low byte.)
const LOCAL_SQLITE_CODES = new Set([5, 6, 7, 8, 10, 11, 13, 14, 26]);
const LOCAL_SQLITE_MESSAGES =
  /database is locked|database table is locked|out of memory|attempt to write a readonly database|disk I.O error|database disk image is malformed|database or disk is full|unable to open database file|file is not a database/i;

function isLocalFailure(err: unknown): boolean {
  if (err instanceof LocalFailureError) return true;
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof code === 'number' && LOCAL_SQLITE_CODES.has(code & 0xff)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return LOCAL_SQLITE_MESSAGES.test(msg);
}

/** Thrown when a savepoint cannot even be rolled back: the database is not in a state to continue. */
class LocalFailureError extends Error {}

/**
 * A short label for log lines. Ops arrive from peers and may carry fields of
 * any type (a vouch with an extra numeric "accountId" passes every signature
 * check, because the signature covers only the fields the op defines), so
 * nothing here may assume a type. It also runs inside applyOrSkip's try: a
 * throw while building a log label once halted every node.
 */
function shortRef(op: unknown): string {
  const o = (op ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  const who = str(o.accountId) ?? str(o.voucherId) ?? '?';
  const sig = str(o.signature)?.slice(0, 12) ?? '?';
  return `${str(o.type) ?? 'op'} by ${who.slice(0, 12)} sig ${sig}`;
}

/** A lane that is not an array is treated as empty (block validation already refuses it). */
function asList<T>(v: T[] | null | undefined): T[] {
  return Array.isArray(v) ? v : [];
}

/** Account registrations go first in a block (a new account can be paid in it). */
export function applyBlockAccountRegistrations(
  db: DatabaseSync,
  regs: AccountRegistration[],
  blockTimestampSec: number,
  height: number,
): void {
  for (const reg of asList(regs)) {
    applyOrSkip(db, 'account_registration', () => `account ${String(reg?.accountId).slice(0, 12)}`, height, () =>
      applyAccountRegistration(db, reg, blockTimestampSec),
    );
  }
}

export interface BlockOperations {
  validatorChanges?: ValidatorChange[];
  vouchOperations?: VouchOperation[];
  minerOperations?: MinerOperation[];
  panelOperations?: PanelOperation[];
  taggingOperations?: TaggingOperation[];
  /**
   * The parent block's commit certificate, as sealed into this block's hash.
   * Read last, to record which validators signed and remove any that have
   * been offline too long (validator-liveness.ts).
   */
  parentCertificate?: CommitCertificate | null;
}

/**
 * Apply every non-transaction operation lane in the fixed protocol order.
 * Called by the live commit path (BftBlockProducer) and the catch-up sync path
 * (runner) so the two can never drift apart again.
 *
 * Order matters and is the same on every node:
 *   1. validator changes (after transactions, so stakes see settled balances)
 *   2. vouches
 *   3. miner sign-ups (before panels, which read the miner set)
 *   4. verification panels
 *   5. tags, in canonical order (matches the sorted hash, so a proposer cannot
 *      fork followers by shipping two orderings that hash the same)
 *   6. validator liveness: who signed the parent block, and removal of any
 *      validator silent for a full day (after the block's own validator
 *      changes, so a validator that deregistered here is not also removed)
 */
export function applyBlockOperations(
  db: DatabaseSync,
  ops: BlockOperations,
  blockTimestampSec: number,
  height: number,
): void {
  for (const change of asList(ops.validatorChanges)) {
    applyOrSkip(db, 'validator_change', () => shortRef(change), height, () =>
      applyValidatorChange(db, change, blockTimestampSec),
    );
  }
  for (const op of asList(ops.vouchOperations)) {
    applyOrSkip(db, 'vouch', () => shortRef(op), height, () => applyVouchOperation(db, op, blockTimestampSec));
  }
  for (const op of asList(ops.minerOperations)) {
    applyOrSkip(db, 'miner', () => shortRef(op), height, () => applyMinerOperation(db, op, blockTimestampSec));
  }
  for (const op of asList(ops.panelOperations)) {
    applyOrSkip(db, 'panel', () => shortRef(op), height, () => applyPanelOperation(db, op, blockTimestampSec));
  }
  for (const op of orderTaggingOperationsForApply(asList(ops.taggingOperations))) {
    applyOrSkip(db, 'tagging', () => shortRef(op), height, () => applyTaggingOperation(db, op, blockTimestampSec));
  }
  if (ops.parentCertificate) {
    const cert = ops.parentCertificate;
    applyOrSkip(db, 'validator_liveness', `parent cert ${cert.height}`, height, () =>
      applyValidatorLiveness(db, cert, height, blockTimestampSec),
    );
  }
}
