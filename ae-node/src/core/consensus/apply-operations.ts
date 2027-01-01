// Apply the signed operations a committed block carries, one at a time, and
// skip any that cannot apply instead of halting the chain.
//
// Why this exists
// ---------------
// A block's operations (account registrations, validator changes, miner
// sign-ups, tags, standing orders, the add chain's operations) are checked for a valid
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
import { runSavepoint, isLocalDatabaseFailure, LocalDatabaseFailure } from '../../db/connection.js';
import { logger } from '../../node/logger.js';
import {
  applyAccountRegistration,
  requiredRegistrationPowBits,
  maxRegistrationsPerBlock,
  type AccountRegistration,
} from '../account-registration.js';
import { applyValidatorChange, type ValidatorChange } from './validator-change.js';
import { settleSeats } from './seats.js';
import type { CommitCertificate } from './commit-certificate.js';
import { applyEquivocationEvidence, type EquivocationEvidence } from './equivocation-evidence.js';
import { applyParamChange, type ParamChange } from './param-change.js';
import { applyMinerOperation, type MinerOperation } from '../../mining/miner-operation.js';
import type { CourtOperation, PanelOperation, VouchOperation } from './closed-lanes.js';
import {
  applyTaggingOperation,
  orderTaggingOperationsForApply,
  type TaggingOperation,
} from '../../tagging/tagging-operation.js';
import { applyStandingOperation, orderStandingOperationsForApply, type StandingOperation } from '../standing-order.js';
import { applyRulesUpgrade } from '../rules-upgrade.js';
import { orderHumanOperationsForApply, type HumanOperation } from '../../human/operations.js';
import { applyHumanOperation, sweepHuman } from '../../human/apply.js';

export type OperationLane =
  | 'account_registration'
  | 'validator_change'
  | 'vouch'
  | 'miner'
  | 'panel'
  | 'tagging'
  | 'seats'
  | 'evidence'
  | 'param_change'
  | 'court'
  | 'standing_order'
  | 'rules_upgrade'
  | 'human';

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
      throw new LocalDatabaseFailure('could not roll back a failed operation; the database cannot continue safely');
    });
    return true;
  } catch (err) {
    // A failure of THIS machine (disk full, I/O error, out of memory, a locked
    // or corrupt database) is not a property of the operation, so other nodes
    // will not hit it. Skipping would silently put this node out of step with
    // the rest; rethrow so the block fails here and the node halts loudly
    // instead, the same "halt rather than diverge" rule the commit path uses.
    if (isLocalDatabaseFailure(err)) throw err;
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

/**
 * Skip every operation of a closed lane (core/consensus/closed-lanes.ts):
 * vouches, verification panels and the court, which the add chain replaced.
 * A block may still carry them; every node skips them the same way and writes
 * nothing, as the code that used to apply them did on the add chain.
 */
function skipClosedLane(db: DatabaseSync, lane: OperationLane, ops: unknown[] | null | undefined, height: number, why: string): void {
  for (const op of asList(ops)) {
    applyOrSkip(db, lane, () => shortRef(op), height, () => {
      throw new Error(why);
    });
  }
}

/**
 * Account registrations go first in a block (a new account can be paid in it).
 *
 * Block validation refuses a block over the per-block cap; past the cap this
 * still skips, identically on every node, in case one ever commits anyway.
 */
export function applyBlockAccountRegistrations(
  db: DatabaseSync,
  regs: AccountRegistration[],
  blockTimestampSec: number,
  height: number,
): void {
  const list = asList(regs);
  if (list.length === 0) return;
  const cap = maxRegistrationsPerBlock(db);
  // The difficulty for this block, read once before any of its registrations
  // is written (block validation reads it at the same point).
  const powBits = requiredRegistrationPowBits(db, blockTimestampSec);
  list.forEach((reg, i) => {
    applyOrSkip(db, 'account_registration', () => `account ${String(reg?.accountId).slice(0, 12)}`, height, () => {
      if (i >= cap) throw new Error(`past the cap of ${cap} account registrations per block`);
      return applyAccountRegistration(db, reg, blockTimestampSec, powBits, height);
    });
  });
}

export interface BlockOperations {
  validatorChanges?: ValidatorChange[];
  evidence?: EquivocationEvidence[] | null;
  /** Closed (closed-lanes.ts): every one is skipped. */
  vouchOperations?: VouchOperation[];
  minerOperations?: MinerOperation[];
  /** Closed (closed-lanes.ts): every one is skipped. */
  panelOperations?: PanelOperation[];
  taggingOperations?: TaggingOperation[];
  /** Closed (closed-lanes.ts): every one is skipped. */
  courtOperations?: CourtOperation[] | null;
  /** Standing orders set, changed or stopped (core/standing-order.ts), applied in the order they were signed. */
  standingOperations?: StandingOperation[] | null;
  /** The rules this block switches the chain to (core/rules-upgrade.ts), recorded last: they hold from the next block on. */
  rulesUpgrade?: string | null;
  /** The add chain's operations (human/operations.ts), applied in the order they were signed. */
  humanOperations?: HumanOperation[] | null;
  /**
   * The parent block's commit certificate, as sealed into this block's hash.
   * Read last, to record which computers signed (seats.ts settleSeats).
   */
  parentCertificate?: CommitCertificate | null;
}

/**
 * Apply every non-transaction operation lane in the fixed protocol order.
 * Called by the live commit path (BftBlockProducer) and the catch-up sync path
 * (runner) so the two can never drift apart again.
 *
 * Order matters and is the same on every node:
 *   1. double-sign evidence: jail
 *   2. the closed court lane: every operation skipped
 *   3. validator changes: computers enrolled, going on duty, going off
 *   4. the closed vouch lane: skipped
 *   5. miner sign-ups
 *   6. the closed panel lane: skipped; then the add chain's operations, in
 *      the order they were signed, and its sweep (cases out of time, paused
 *      accounts nobody added back, bounties; human/apply.ts). Before tags and
 *      standing orders, so a pause holds those in its block
 *   7. tags, in canonical order (matches the sorted hash, so a proposer cannot
 *      fork followers by shipping two orderings that hash the same)
 *      then standing orders, in the order they were signed. The payments they
 *      make are the day cycle's, after this whole list
 *   8. the seats: who signed the parent block, and who votes from the next
 *      block on (seats.ts settleSeats). Last, so it sees what the rest of the
 *      block did: a new miner, a computer going off.
 *   9. the block's rules marker, if any (core/rules-upgrade.ts). After all the
 *      rest, so new rules hold from the next block on, never halfway through.
 *
 * Protocol parameter changes are not here: they go through
 * applyBlockParamChanges after the block's fee distribution.
 */
export function applyBlockOperations(
  db: DatabaseSync,
  ops: BlockOperations,
  blockTimestampSec: number,
  height: number,
): void {
  for (const ev of asList(ops.evidence)) {
    applyOrSkip(
      db,
      'evidence',
      () => `double-sign by ${String(ev?.first?.validatorAccountId).slice(0, 12)} at ${String(ev?.first?.height)}`,
      height,
      () => applyEquivocationEvidence(db, ev, height),
    );
  }
  skipClosedLane(db, 'court', ops.courtOperations, height, 'the court is closed: flags go up the add chain');
  for (const change of asList(ops.validatorChanges)) {
    applyOrSkip(db, 'validator_change', () => shortRef(change), height, () =>
      applyValidatorChange(db, change, blockTimestampSec, height),
    );
  }
  skipClosedLane(db, 'vouch', ops.vouchOperations, height, 'vouches are switched off on the add chain');
  for (const op of asList(ops.minerOperations)) {
    applyOrSkip(db, 'miner', () => shortRef(op), height, () => applyMinerOperation(db, op, blockTimestampSec));
  }
  skipClosedLane(db, 'panel', ops.panelOperations, height, 'verification reviews are switched off on the add chain');
  for (const op of orderHumanOperationsForApply(asList(ops.humanOperations ?? []))) {
    applyOrSkip(db, 'human', () => shortRef(op), height, () => applyHumanOperation(db, op, blockTimestampSec, height));
  }
  // Every block: cases and pauses run out with the clock.
  applyOrSkip(db, 'human', 'add chain sweep', height, () => sweepHuman(db, blockTimestampSec, height));
  for (const op of orderTaggingOperationsForApply(asList(ops.taggingOperations))) {
    applyOrSkip(db, 'tagging', () => shortRef(op), height, () => applyTaggingOperation(db, op, blockTimestampSec));
  }
  for (const op of orderStandingOperationsForApply(asList(ops.standingOperations ?? []))) {
    applyOrSkip(db, 'standing_order', () => shortRef(op), height, () => applyStandingOperation(db, op, blockTimestampSec));
  }
  // Every block: computers go quiet with the chain's height, not with anything
  // a block carries.
  applyOrSkip(db, 'seats', 'who votes next', height, () => settleSeats(db, ops.parentCertificate, height, blockTimestampSec));
  if (ops.rulesUpgrade) {
    applyOrSkip(db, 'rules_upgrade', () => `rules ${String(ops.rulesUpgrade).slice(0, 20)}`, height, () =>
      applyRulesUpgrade(db, ops.rulesUpgrade, height),
    );
  }
}

/**
 * Apply a block's protocol parameter changes. Runs after every operation lane
 * and the fee distribution, in both the live commit path and catch-up sync, so
 * none of them runs under a value the block itself changed. The chain-driven
 * day cycle runs AFTER this step on both paths, so a day boundary in the same
 * block already uses the new value.
 *
 * Approvals are counted against everyone whose computer was on duty within the
 * last 30 days (seats.ts rulesElectorate), never one that first came on duty in
 * this very block. See param-change.ts.
 */
export function applyBlockParamChanges(
  db: DatabaseSync,
  changes: ParamChange[] | null | undefined,
  blockTimestampSec: number,
  height: number,
): void {
  for (const change of asList(changes ?? [])) {
    applyOrSkip(
      db,
      'param_change',
      () => `param ${String(change?.key).slice(0, 60)} proposal ${String(change?.proposalId).slice(0, 12)}`,
      height,
      () => applyParamChange(db, change, height, blockTimestampSec),
    );
  }
}
