// Applying the add chain's operations, and its per-block sweep
// (docs/add-chain-plan.md). Called by applyBlockOperations on the live and the
// catch-up path alike.
//
// An operation that breaks a rule at the block's time is skipped the same way
// on every node (each rule reads chain state and the block timestamp only).

import type { DatabaseSync } from 'node:sqlite';
import { chainDomain } from '../core/chain-domain.js';
import { humanOpId, humanOpTimeProblem, type HumanOperation } from './operations.js';
import { applyInviteCancel, applyInviteCreate, inviteCancelProblem, inviteCreateProblem } from '../people/invites.js';
import { applyReadd, readdProblem } from '../people/adds.js';
import {
  applyCaseAnswer,
  applyFlagOpen,
  applyFlagWithdraw,
  caseAnswerProblem,
  flagOpenProblem,
  flagWithdrawProblem,
  getCase,
  rerouteCasesOf,
  sweepCases,
} from '../people/cases.js';
import { closeAccount, sweepWaiting } from '../people/close.js';
import { payBounties } from '../people/pots.js';

/** The id of the case a flag opens. */
export function caseIdOf(db: DatabaseSync, op: HumanOperation): string {
  return humanOpId(op, chainDomain(db), 'people.case.v1');
}

/** Why `op` cannot apply against this chain state at `atSec`, or null. Signatures are checked apart (block validation, admission). */
export function humanOperationProblem(db: DatabaseSync, op: HumanOperation, atSec: number): string | null {
  const time = humanOpTimeProblem(op, atSec);
  if (time) return time;
  switch (op.type) {
    case 'invite_create':
      return inviteCreateProblem(db, op.accountId, op.inviteKey, op.inviteProof, atSec);
    case 'invite_cancel':
      return inviteCancelProblem(db, op.accountId, op.inviteId);
    case 'flag_open':
      return getCase(db, caseIdOf(db, op)) ? 'this flag is already on the chain' : flagOpenProblem(db, op.accountId, op.targetId, atSec);
    case 'flag_withdraw':
      return flagWithdrawProblem(db, op.accountId, op.caseId);
    case 'case_answer':
      return caseAnswerProblem(db, op.accountId, op.caseId);
    case 'readd':
      return readdProblem(db, op.accountId, op.targetId, atSec);
  }
}


const closeFake = (db: DatabaseSync, ts: number, height: number) => (accountId: string, reason: string, ref: string) => {
  closeAccount(db, accountId, reason, ref, ts, height);
};

/** Apply one op at a block. Idempotent: a re-delivered op finds its rows already there and does nothing. */
export function applyHumanOperation(db: DatabaseSync, op: HumanOperation, ts: number, height: number): boolean {
  if (humanOpTimeProblem(op, ts) !== null) return false;
  let applied = false;
  switch (op.type) {
    case 'invite_create':
      applied = applyInviteCreate(db, op.accountId, op.inviteKey, op.inviteProof, ts);
      break;
    case 'invite_cancel':
      applied = applyInviteCancel(db, op.accountId, op.inviteId);
      break;
    case 'flag_open':
      applied = applyFlagOpen(db, caseIdOf(db, op), op.accountId, op.targetId, op.noteHash, ts, height);
      break;
    case 'flag_withdraw':
      applied = applyFlagWithdraw(db, op.accountId, op.caseId, ts, height);
      break;
    case 'case_answer':
      applied = applyCaseAnswer(db, op.accountId, op.caseId, op.answer, ts, height, { closeFake: closeFake(db, ts, height) });
      break;
    case 'readd':
      applied = applyReadd(db, op.accountId, op.targetId, ts, height);
      if (applied) rerouteCasesOf(db, op.targetId, ts);
      break;
  }
  return applied;
}

/**
 * Every block, after its operations: cases whose decider ran out of time go one
 * step up, paused accounts nobody added back in time close, and waiting
 * bounties take what the finder pot holds.
 */
export function sweepHuman(db: DatabaseSync, ts: number, height: number): void {
  sweepCases(db, ts);
  sweepWaiting(db, ts, height);
  payBounties(db, ts);
}
