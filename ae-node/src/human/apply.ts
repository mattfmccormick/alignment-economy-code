// Applying proof-of-human operations, and the per-block sweep (rules
// 2026-12-23.1). Called by applyBlockOperations on the live and the catch-up
// path alike, after the review lane.
//
// An operation that breaks a rule at the block's time is skipped the same way
// on every node (each rule reads chain state and the block timestamp only).

import type { DatabaseSync } from 'node:sqlite';
import { humanOpTimeProblem, type HumanOperation } from './operations.js';
import { humanRulesActive, markHumanRulesSince } from './rules.js';
import {
  applyFlagOpen,
  applyFlagWithdraw,
  applyRecheckRequest,
  flagOpenProblem,
  flagWithdrawProblem,
  recheckRequestProblem,
  sweepFlags,
} from './flags.js';
import { applyMeeting, meetingProblem } from './meetings.js';
import { applyCanaryCommit, applyCanaryReveal, canaryCommitProblem, canaryRevealProblem, expireCanaries } from './canary.js';
import { applySameOwnerProof, sameOwnerProblem } from './same-owner.js';
import { applyPairVerdict, pairVerdictProblem, settlePairCheck } from './pair-check.js';
import { closeDraw, drawReadyChecks, expireSeats, type SeatEvents } from './seats.js';
import { contained } from './contain.js';

/** Why `op` cannot apply against this chain state at `atSec`, or null. Signatures are checked apart (block validation, admission). */
export function humanOperationProblem(db: DatabaseSync, op: HumanOperation, atSec: number): string | null {
  const time = humanOpTimeProblem(op, atSec);
  if (time) return time;
  switch (op.type) {
    case 'flag_open':
      return flagOpenProblem(db, op, atSec);
    case 'flag_withdraw':
      return flagWithdrawProblem(db, op);
    case 'recheck_request':
      return recheckRequestProblem(db, op, atSec);
    case 'meeting_attest':
      return meetingProblem(db, op, atSec);
    case 'pair_verdict':
      return pairVerdictProblem(db, op, atSec);
    case 'canary_commit':
      return canaryCommitProblem(db, op);
    case 'canary_reveal':
      return canaryRevealProblem(db, op, atSec);
    case 'same_owner_proof':
      return sameOwnerProblem(db, op);
  }
}

export interface HumanApplyResult {
  applied: boolean;
  /** Review panels this closed: this node's evidence files for them can go. */
  closedPanels: string[];
}

/** Apply one op at a block. Idempotent: a re-delivered op finds its rows already there and does nothing. */
export function applyHumanOperation(db: DatabaseSync, op: HumanOperation, ts: number, height: number): HumanApplyResult {
  if (humanOpTimeProblem(op, ts) !== null) return { applied: false, closedPanels: [] };
  switch (op.type) {
    case 'flag_open':
      return { applied: applyFlagOpen(db, op, ts, height), closedPanels: [] };
    case 'flag_withdraw': {
      const closed = applyFlagWithdraw(db, op, ts, height);
      return { applied: closed !== null, closedPanels: closed ?? [] };
    }
    case 'recheck_request':
      return { applied: applyRecheckRequest(db, op, ts, height), closedPanels: [] };
    case 'meeting_attest':
      return { applied: applyMeeting(db, op, ts, height), closedPanels: [] };
    case 'pair_verdict':
      return { applied: applyPairVerdict(db, op, ts, height), closedPanels: [] };
    case 'canary_commit':
      return { applied: applyCanaryCommit(db, op, ts, height), closedPanels: [] };
    case 'canary_reveal': {
      const closed = applyCanaryReveal(db, op, ts, height);
      return { applied: closed !== null, closedPanels: closed ?? [] };
    }
    case 'same_owner_proof': {
      const closed = applySameOwnerProof(db, op, ts, height);
      return { applied: closed !== null, closedPanels: closed ?? [] };
    }
  }
}

/**
 * At the start of every block once these rules hold, before any of its
 * operations: draw the checks whose seed is complete, from the state the
 * previous block left. Whoever makes this block knows the seed, so nothing it
 * carries may change who is drawn, or take the request back first. Returns
 * review panels it closed (nobody could be drawn).
 */
export function drawHuman(db: DatabaseSync, ts: number, height: number): string[] {
  if (!humanRulesActive(db)) return [];
  return onSeatEvents(db, drawReadyChecks(db, ts, height), ts, height);
}

function onSeatEvents(db: DatabaseSync, events: SeatEvents, ts: number, height: number): string[] {
  const closed: string[] = [];
  for (const s of events.sized) {
    if (s.size > 0) {
      db.prepare("UPDATE verification_panels SET target_reviews = ? WHERE id = ? AND status IN ('pending', 'in_progress')").run(s.size, s.subject);
    }
  }
  for (const subject of events.pairsOver) {
    // One that throws (the same on every computer) closes with no result, so it never comes back.
    if (!contained(db, `settling pair check ${subject}`, () => settlePairCheck(db, subject, ts, height, true))) {
      contained(db, `closing pair check ${subject}`, () => closeDraw(db, subject, ts));
    }
  }
  for (const d of events.exhausted) {
    // A pair check nobody could be drawn for, or with nobody left: over without a result.
    if (d.kind === 'pair') continue;
    const res = db
      .prepare("UPDATE verification_panels SET status = 'expired', completed_at = ? WHERE id = ? AND status IN ('pending', 'in_progress')")
      .run(ts, d.subject);
    if (Number(res.changes) > 0) closed.push(d.subject);
  }
  return closed;
}

/**
 * Every block once these rules hold, after its operations: pass missed seats
 * to alternates, close checks with no seat left, and fail flags nobody
 * answered in time. Returns review panels it closed.
 */
export function sweepHuman(db: DatabaseSync, ts: number, height: number): string[] {
  if (!humanRulesActive(db)) return [];
  markHumanRulesSince(db, ts);
  const closed = onSeatEvents(db, expireSeats(db, ts), ts, height);
  closed.push(...sweepFlags(db, ts, height));
  expireCanaries(db, ts);
  return closed;
}
