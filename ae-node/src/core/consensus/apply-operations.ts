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
import { runSavepoint, isLocalDatabaseFailure, LocalDatabaseFailure } from '../../db/connection.js';
import { logger } from '../../node/logger.js';
import {
  applyAccountRegistration,
  requiredRegistrationPowBits,
  maxRegistrationsPerBlock,
  type AccountRegistration,
} from '../account-registration.js';
import { applyValidatorChange, type ValidatorChange } from './validator-change.js';
import { applyValidatorLiveness } from './validator-liveness.js';
import type { CommitCertificate } from './commit-certificate.js';
import { applyEquivocationEvidence, type EquivocationEvidence } from './equivocation-evidence.js';
import { applyParamChange, type ParamChange } from './param-change.js';
import { releaseMaturedUnbonding } from './unbonding.js';
import { applyVouchOperation, type VouchOperation } from '../../verification/vouch-operation.js';
import { applyMinerOperation, type MinerOperation } from '../../mining/miner-operation.js';
import {
  applyPanelOperation,
  expireOverduePanels,
  MAX_PANEL_CREATES_PER_BLOCK,
  type PanelOperation,
} from '../../verification/panel-operation.js';
import { purgeEvidenceAfterBlock } from '../../verification/evidence-files.js';
import {
  applyTaggingOperation,
  orderTaggingOperationsForApply,
  type TaggingOperation,
} from '../../tagging/tagging-operation.js';
import type { CourtOperation } from '../../court/court-operation.js';
import { applyCourtOperation, pruneClosedCaseArguments } from '../../court/case-apply.js';
import { newCourtSweepBudget, openCaseIdsInOrder, stepCourtCase } from '../../court/sweep.js';
import { collectJurorShortfalls, pruneScoreDrops } from '../../court/jury.js';
import { removeConvictedValidators } from '../../court/settlement.js';
import { isCourtPoolOperation, MAX_COURT_POOL_OPS_PER_BLOCK } from '../../court/court-operation.js';

export type OperationLane =
  | 'account_registration'
  | 'validator_change'
  | 'vouch'
  | 'miner'
  | 'panel'
  | 'tagging'
  | 'validator_liveness'
  | 'evidence'
  | 'validator_unbonding'
  | 'param_change'
  | 'court';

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

/**
 * Delete evidence files this node hosts for the panels this block closed
 * (verification/evidence-files.ts). A local side effect, not consensus: it
 * writes only the separate evidence database, which no block, state root or
 * vote reads, so nodes with different files still agree on everything else.
 * Driven by the block's own closures (never a scan of every panel) and free
 * when this node holds no files. A failure here, the evidence disk full
 * included, is logged and never stops the chain: the files are retried by the
 * orphan sweep.
 */
function purgeLocalEvidence(db: DatabaseSync, closedPanelIds: string[], blockTimestampSec: number, height: number): void {
  try {
    purgeEvidenceAfterBlock(db, closedPanelIds, blockTimestampSec);
  } catch (err) {
    logger.warn(
      'evidence',
      `Could not delete closed-review evidence files after block ${height}: ` +
        `${err instanceof Error ? err.message : String(err)}. The orphan sweep retries them within a minute.`,
    );
  }
}

/** A lane that is not an array is treated as empty (block validation already refuses it). */
function asList<T>(v: T[] | null | undefined): T[] {
  return Array.isArray(v) ? v : [];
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
      return applyAccountRegistration(db, reg, blockTimestampSec, powBits);
    });
  });
}

export interface BlockOperations {
  validatorChanges?: ValidatorChange[];
  evidence?: EquivocationEvidence[] | null;
  vouchOperations?: VouchOperation[];
  minerOperations?: MinerOperation[];
  panelOperations?: PanelOperation[];
  taggingOperations?: TaggingOperation[];
  /** Signed court operations (court/court-operation.ts), applied in shipped order. */
  courtOperations?: CourtOperation[] | null;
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
 *   1. double-sign evidence: slash, remove, jail. First, so a validator that
 *      tries to deregister in the same block it is caught is slashed before
 *      its stake unlocks (its deregistration then skips: it is already out)
 *   2. court operations, in shipped order. Before every lane that could move
 *      a defendant's savings, so the freeze holds from the filing block on
 *      (a vouch pulled in the filing block is held, a validator stake refused)
 *   3. validator changes (after transactions, so stakes see settled balances)
 *   3. vouches
 *   4. miner sign-ups (before panels, which read the miner set)
 *   5. verification panels, then the deadline sweep (expired panels) and
 *      deletion of this node's evidence files for closed panels (local only)
 *   6. tags, in canonical order (matches the sorted hash, so a proposer cannot
 *      fork followers by shipping two orderings that hash the same)
 *   7. the court sweep: every case whose deadline this block passes takes its
 *      next step (jury draw, end of voting, verdict, settlement), one case per
 *      savepoint
 *   8. validator liveness: who signed the parent block, and removal of any
 *      validator silent for a full day (after the block's own validator
 *      changes, so a validator that deregistered here is not also removed)
 *   8. unbonding release: stake of validators that left the set more than
 *      consensus.evidence_max_age_blocks ago goes back to earned
 *      (unbonding.ts). Any order would do (evidence that could still slash a
 *      record and the release of that record can never both apply in one
 *      block), but last reads plainly: nothing is released in the block that
 *      could still have slashed it.
 *   9. juror stake shortfalls (court/jury.ts): what miners' juror seats lack
 *      or owe is taken from the earned they hold now, after everything this
 *      block paid or released to them.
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
      () => applyEquivocationEvidence(db, ev, height, blockTimestampSec),
    );
  }
  let courtPoolOps = 0;
  for (const op of asList(ops.courtOperations ?? [])) {
    // Block validation refuses a block over the cap; past it this still
    // skips, identically on every node, in case one ever commits.
    const overCap = isCourtPoolOperation(op as { type?: unknown } | null) && ++courtPoolOps > MAX_COURT_POOL_OPS_PER_BLOCK;
    applyOrSkip(db, 'court', () => shortRef(op), height, () => {
      if (overCap) throw new Error(`past the cap of ${MAX_COURT_POOL_OPS_PER_BLOCK} filings, trial demands and appeals per block`);
      return applyCourtOperation(db, op, blockTimestampSec, height);
    });
  }
  for (const change of asList(ops.validatorChanges)) {
    applyOrSkip(db, 'validator_change', () => shortRef(change), height, () =>
      applyValidatorChange(db, change, blockTimestampSec, height),
    );
  }
  for (const op of asList(ops.vouchOperations)) {
    applyOrSkip(db, 'vouch', () => shortRef(op), height, () => applyVouchOperation(db, op, blockTimestampSec, height));
  }
  for (const op of asList(ops.minerOperations)) {
    applyOrSkip(db, 'miner', () => shortRef(op), height, () => applyMinerOperation(db, op, blockTimestampSec));
  }
  // Panels this block closes (completed, withdrawn, expired): their evidence
  // files on this node go once the lane has applied.
  const closedPanels: string[] = [];
  let panelCreates = 0;
  for (const op of asList(ops.panelOperations)) {
    // Block validation refuses a block over the create cap; past it this
    // still skips, identically on every node, in case one ever commits.
    const isCreate = (op as { type?: unknown } | null)?.type === 'panel_create';
    const overCap = isCreate && ++panelCreates > MAX_PANEL_CREATES_PER_BLOCK;
    applyOrSkip(db, 'panel', () => shortRef(op), height, () => {
      if (overCap) throw new Error(`past the cap of ${MAX_PANEL_CREATES_PER_BLOCK} verification requests per block`);
      const closed = applyPanelOperation(db, op, blockTimestampSec);
      if (closed) closedPanels.push(closed);
    });
  }
  // Every block, not only blocks carrying panel ops: a panel's deadline passes
  // with the clock, so the first block past it closes the panel on every node.
  applyOrSkip(db, 'panel', 'panel deadline sweep', height, () => {
    closedPanels.push(...expireOverduePanels(db, blockTimestampSec));
  });
  purgeLocalEvidence(db, closedPanels, blockTimestampSec, height);
  for (const op of orderTaggingOperationsForApply(asList(ops.taggingOperations))) {
    applyOrSkip(db, 'tagging', () => shortRef(op), height, () => applyTaggingOperation(db, op, blockTimestampSec));
  }
  // Every block: court deadlines pass with the clock, like panel deadlines.
  const courtBudget = newCourtSweepBudget();
  for (const caseId of openCaseIdsInOrder(db)) {
    applyOrSkip(db, 'court', `court case ${caseId.slice(0, 12)} deadline step`, height, () =>
      stepCourtCase(db, caseId, blockTimestampSec, height, courtBudget),
    );
  }
  applyOrSkip(db, 'court', 'court argument pruning', height, () => pruneClosedCaseArguments(db, blockTimestampSec));
  applyOrSkip(db, 'court', 'court score drop pruning', height, () => pruneScoreDrops(db));
  // A validator found not human leaves the set once that is safe (after this
  // block's validator changes, so a validator joining here counts; before
  // liveness, which reads the set this leaves).
  applyOrSkip(db, 'court', 'court validator removals', height, () => removeConvictedValidators(db, blockTimestampSec, ops.parentCertificate));
  if (ops.parentCertificate) {
    const cert = ops.parentCertificate;
    applyOrSkip(db, 'validator_liveness', `parent cert ${cert.height}`, height, () =>
      applyValidatorLiveness(db, cert, height, blockTimestampSec),
    );
  }
  // Every block: an unbonding window ends with the chain's height, not with
  // anything a block carries.
  applyOrSkip(db, 'validator_unbonding', 'unbonding release', height, () =>
    releaseMaturedUnbonding(db, height, blockTimestampSec),
  );
  // Last: juror stakes that fall short take the earned their miners now hold,
  // including what this block paid them or released to them (court/jury.ts).
  applyOrSkip(db, 'court', 'juror stake shortfalls', height, () => collectJurorShortfalls(db, blockTimestampSec, height));
}

/**
 * Apply a block's protocol parameter changes. Runs after every operation lane
 * and the fee distribution, in both the live commit path and catch-up sync, so
 * none of them runs under a value the block itself changed. The chain-driven
 * day cycle runs AFTER this step on both paths, so a day boundary in the same
 * block already uses the new value.
 *
 * Approvals are counted against the validator set of the PARENT block (the
 * set that signed this block, recorded before any of this block's validator
 * changes, evidence or removals), never the set as this block leaves it: an
 * account that registers in this block cannot approve a change in it. See
 * param-change.ts.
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
