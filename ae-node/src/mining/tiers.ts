﻿// Miner tier evaluation.
//
// Tier decides the fee split (mining/rewards.ts pays Tier 1 and Tier 2 from
// separate pools), so a miner's tier is consensus state: every node must reach
// the same tier for the same miner at the same height, or two nodes pay
// different accounts out of the fee pool and their balances fork.
//
// The rules (December 2026):
//   - Any active miner is Tier 1. There is no uptime or "online" requirement.
//   - A miner whose percentHuman falls below 50 is deactivated, unless they
//     were admitted below the floor under the bootstrap exemption and have not
//     reached 50 since.
//   - Tier 2 needs all of: percentHuman at or above the same floor of 50 (so a
//     miner still riding the bootstrap exemption stays Tier 1), composite
//     accuracy at or above `mining.tier2_accuracy_threshold`, jury attendance
//     at or above `mining.tier2_jury_attendance_required` (100%), and no
//     unfinished verification assignment.
//   - A Tier 2 miner who stops meeting any of those drops back to Tier 1.
//
// Uptime is gone, on purpose. It came from self-reported heartbeats
// (POST /miners/heartbeat) kept in a node-local table: no client sent them, so
// nobody reached Tier 2 honestly, a script could fake a month of them in hours,
// and each node only saw the heartbeats posted to it, so two nodes would have
// computed different tiers the moment anyone used it. Uptime was only ever
// meant as a "this node is online" rule, which says nothing about whether a
// miner verifies people well, and juries no longer depend on tier at all
// (court/court.ts selectJury seats verified humans).
//
// Where each input comes from
// ---------------------------
//   percentHuman, bootstrap flag, the miner set and current tier: chain-applied
//     (panel, vouch and miner operation lanes, plus this evaluation itself).
//     One exception: a final guilty verdict can demote a Tier 2 miner
//     (court/court.ts applyAccuracyImpact), and the court is node-local.
//   jury attendance and jury accuracy (miner_jury_service), and verification
//     accuracy and assignment completion (miner_verification_assignments):
//     written by the court (recordJuryService, applyAccuracyImpact), which is
//     still node-local. They agree across nodes today only because a network
//     with more than one active validator refuses new court cases
//     (COURT_NOT_ON_CHAIN in court/court.ts), so on such a network every node
//     holds the same (empty) court records. When the court moves on chain these
//     tables must be written by that chain path, never by a route. The legacy
//     FIFO queue (mining/fifo-queue.ts assignMinersToPanel) also writes
//     assignments, but nothing in production calls it since panels moved on
//     chain (verification/panel-operation.ts), and the day cycle's deadline
//     sweep (expireOverdueAssignments) only marks rows already there.
//   thresholds: protocol_params. Every node seeds the same defaults; a node
//     whose operator edits a param by hand computes different tiers (params
//     have no on-chain governance yet).
//
// Time: the caller passes the block timestamp of the day boundary, and every
// write here (deactivation time, tier change time, the tier change log row and
// its id) uses it, so a node replaying the boundary during catch-up sync, days
// later, writes exactly what the live nodes wrote. Nothing here reads the wall
// clock.

import { DatabaseSync } from 'node:sqlite';
import { getParam, getNumberParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { NotFoundError } from '../core/errors.js';
import { runSavepoint, isLocalDatabaseFailure, LocalDatabaseFailure } from '../db/connection.js';
import { courtRunsOnThisNetwork } from '../court/court.js';
import { getMiner, setMinerTier, deactivateMiner, getActiveMiners, miningStore } from './registration.js';
import { getCompositeAccuracy, getJuryAttendanceRate, getCompletedAssignments } from './accuracy.js';
import { logger } from '../node/logger.js';

/** The percentHuman a miner needs to stay active (outside the bootstrap exemption) and to hold Tier 2. */
const MINER_PERCENT_HUMAN_FLOOR = 50;

export interface TierEvaluation {
  minerId: string;
  currentTier: 1 | 2;
  newTier: 1 | 2;
  changed: boolean;
  reason: string;
  metrics: {
    compositeAccuracy: number;
    juryAttendance: number;
    allAssignmentsComplete: boolean;
    percentHuman: number;
  };
}

/**
 * Re-evaluate one active miner's tier at a day boundary.
 *
 * `blockTimestampSec` is the timestamp of the block that crossed the boundary.
 * It is the only clock this function uses.
 */
export function evaluateMinerTier(
  db: DatabaseSync,
  minerId: string,
  blockTimestampSec: number,
): TierEvaluation {
  const miner = getMiner(db, minerId);
  if (!miner || !miner.isActive) {
    throw new NotFoundError(`Active miner not found: ${minerId}`);
  }

  const acct = getAccount(db, miner.accountId);
  if (!acct) throw new NotFoundError(`Miner account not found: ${miner.accountId}`);

  // A miner who has reached the floor under their own steam has graduated:
  // clear the bootstrap flag so the exemption cannot shield them later if their
  // score falls again. The grace period ends at real verification, not never.
  if (miner.bootstrapAdmitted && acct.percentHuman >= MINER_PERCENT_HUMAN_FLOOR) {
    miningStore(db).clearBootstrapAdmitted(minerId);
  }

  // Force-deactivate if percentHuman is below 50, unless this miner was
  // ADMITTED below it under the bootstrap exemption and has not graduated yet.
  //
  // registerMiner lets the first `mining.bootstrap_miner_count` miners join
  // below the floor, because a new network cannot raise a score without a
  // panel, run a panel without a miner, or have a miner without a score. This
  // function did not know that exemption existed and revoked it the moment it
  // ran: a bootstrap miner registered at percentHuman 0 was deactivated on the
  // next evaluation, and the miner app said only "Not registered as a miner",
  // with no mention of a score, a threshold, or a route back.
  //
  // The check is on the RECORDED admission reason, not on how many miners
  // happen to be active now. Counting the window instead would also exempt a
  // miner who cleared the floor long ago and has since fallen below it (the
  // opposite of what should happen), and that is precisely the case phase4's
  // "force-deactivates miner when percentHuman drops below 50" pins.
  if (acct.percentHuman < MINER_PERCENT_HUMAN_FLOOR && !miner.bootstrapAdmitted) {
    deactivateMiner(db, minerId, `percentHuman dropped to ${acct.percentHuman}`, blockTimestampSec);
    return {
      minerId, currentTier: miner.tier, newTier: miner.tier,
      changed: false, reason: 'Deactivated: percentHuman below 50',
      metrics: { compositeAccuracy: 0, juryAttendance: 0, allAssignmentsComplete: false, percentHuman: acct.percentHuman },
    };
  }

  const tier2AccuracyThreshold = getNumberParam(db, 'mining.tier2_accuracy_threshold') * 100;
  const juryAttendanceRequired = getParam<number>(db, 'mining.tier2_jury_attendance_required');

  // Court-written inputs: see the header. The court tables are node-local, so
  // on a network with more than one validator they are ignored (read as "no
  // record yet") rather than letting one node's leftover single-validator
  // cases change tiers, and with them the fee split, on that node alone.
  const courtInputsTrusted = courtRunsOnThisNetwork(db);
  const compositeAccuracy = courtInputsTrusted ? getCompositeAccuracy(db, minerId) : 100;
  const juryAttendance = courtInputsTrusted ? getJuryAttendanceRate(db, minerId) : 1;
  const assignments = courtInputsTrusted ? getCompletedAssignments(db, minerId) : { completed: 0, total: 0 };
  const allAssignmentsComplete = assignments.total === 0 || assignments.completed === assignments.total;

  const metrics = {
    compositeAccuracy,
    juryAttendance,
    allAssignmentsComplete,
    percentHuman: acct.percentHuman,
  };

  // The floor applies to Tier 2 too. Only a bootstrap-admitted miner can be
  // active below it, and the exemption exists to get a new network started,
  // not to hand an unverified miner the larger share of fees.
  const meetsFloor = acct.percentHuman >= MINER_PERCENT_HUMAN_FLOOR;
  const meetsTier2 = meetsFloor
    && juryAttendance >= juryAttendanceRequired
    && allAssignmentsComplete
    && compositeAccuracy >= tier2AccuracyThreshold;

  let newTier: 1 | 2 = miner.tier;
  let reason = 'No change';

  if (miner.tier === 2 && !meetsTier2) {
    newTier = 1;
    if (!meetsFloor) reason = `Demoted: percentHuman ${acct.percentHuman} below ${MINER_PERCENT_HUMAN_FLOOR}`;
    else if (juryAttendance < juryAttendanceRequired) reason = 'Demoted: missed jury duty';
    else if (!allAssignmentsComplete) reason = 'Demoted: unfinished verification assignments';
    else reason = `Demoted: accuracy ${compositeAccuracy.toFixed(1)}% below threshold`;
  } else if (miner.tier === 1 && meetsTier2) {
    newTier = 2;
    reason = 'Promoted: meets all Tier 2 requirements';
  }

  const changed = newTier !== miner.tier;
  if (changed) {
    setMinerTier(db, minerId, newTier, reason, blockTimestampSec);
  }

  return { minerId, currentTier: miner.tier, newTier, changed, reason, metrics };
}

/**
 * Re-evaluate every active miner's tier. Runs once per day cycle, at the block
 * that crosses the day boundary (core/day-cycle.ts runExpireAndRebase), with
 * that block's timestamp.
 *
 * Miners are visited in account-id order (getActiveMiners), and each one is
 * evaluated in its own savepoint. If one miner's evaluation throws, its partial
 * writes roll back, it keeps its current tier until tomorrow, and the rest of
 * the network's rollover carries on. The same input throws the same way on
 * every node, so they all skip it together.
 *
 * A failure of this machine (disk full, I/O error, a locked database) is
 * different: other nodes will not hit it, so skipping would leave this node
 * quietly holding different tiers. That rethrows, and the day cycle fails here
 * loudly instead.
 */
export function runMinerTierEvaluation(
  db: DatabaseSync,
  blockTimestampSec: number,
): { evaluated: number; changed: TierEvaluation[]; failed: number } {
  const changed: TierEvaluation[] = [];
  let evaluated = 0;
  let failed = 0;

  // A miner whose account was deactivated (a final guilty verdict, say) loses
  // its seat here, at the boundary, with the block's timestamp. Until now its
  // miner row stayed active: still drawn for panels and juries, still paid
  // fees into a closed account. getActiveMiners already hides such miners from
  // every reader in the meantime.
  for (const minerId of miningStore(db).findActiveMinerIdsWithInactiveAccounts()) {
    deactivateMiner(db, minerId, 'account deactivated', blockTimestampSec);
  }

  for (const miner of getActiveMiners(db)) {
    try {
      const result = runSavepoint(
        db,
        () => evaluateMinerTier(db, miner.id, blockTimestampSec),
        (rollbackError) => {
          throw new LocalDatabaseFailure(
            `could not roll back a failed tier evaluation; the database cannot continue safely: ${String(rollbackError)}`,
          );
        },
      );
      evaluated++;
      if (result.changed) changed.push(result);
    } catch (err) {
      if (isLocalDatabaseFailure(err)) throw err;
      failed++;
      logger.error(
        'mining',
        `Tier evaluation failed for miner ${miner.id}; it keeps tier ${miner.tier} for now. ` +
          `${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  if (changed.length > 0 || failed > 0) {
    logger.info(
      'mining',
      `Tier evaluation: ${evaluated} miner(s) checked, ${changed.length} changed` +
        (failed > 0 ? `, ${failed} failed` : ''),
    );
  }

  return { evaluated, changed, failed };
}
