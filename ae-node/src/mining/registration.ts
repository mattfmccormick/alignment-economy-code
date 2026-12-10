// Miner registration business logic.
//
// All persistence goes through IMiningStore (../core/stores/IMiningStore.ts).
// The functions here keep their existing (db, ...) signatures so callers don't
// have to migrate; internally each one constructs the store from the db handle.

import { DatabaseSync } from 'node:sqlite';
import { v4 as uuid } from 'uuid';
import { getAccount } from '../core/account.js';
import { sha256 } from '../core/crypto.js';
import { NotFoundError, ValidationError, ConflictError } from '../core/errors.js';
import { getNumberParam } from '../config/params.js';
import { SqliteMiningStore } from '../core/stores/SqliteMiningStore.js';
import type { IMiningStore } from '../core/stores/IMiningStore.js';
import type { Miner } from './types.js';

export function miningStore(db: DatabaseSync): IMiningStore {
  return new SqliteMiningStore(db);
}

/**
 * Every reason this account cannot become a miner right now, or null.
 *
 * Shared by registerMiner (throws with it), the on-chain miner lane (skips with
 * it) and the API (rejects with it before queueing). Before this, the lane only
 * checked "already a miner", so a sign-up below the percent-human floor, or a
 * former miner signing up again (the miners table allows one row per account),
 * threw at commit and halted the chain on every node.
 */
export function checkMinerRegistration(db: DatabaseSync, accountId: string): { code: string; message: string } | null {
  const acct = getAccount(db, accountId);
  if (!acct) return { code: 'NOT_FOUND', message: `Account not found: ${accountId}` };
  if (acct.type !== 'individual') return { code: 'NOT_INDIVIDUAL', message: 'Only individual accounts can become miners' };
  if (!acct.isActive) return { code: 'ACCOUNT_INACTIVE', message: 'This account is deactivated and cannot become a miner' };

  const store = miningStore(db);
  if (store.findMinerByAccountId(accountId)) {
    return { code: 'MINER_EXISTS', message: 'Account already has an active miner' };
  }

  // Bootstrap window: the first `mining.bootstrap_miner_count` miners bypass
  // the percentHuman floor.
  //
  // This used to exempt only the very first miner, which left the network with
  // no way to grow: raising a score requires a completed verification panel, a
  // panel requires an assigned miner, and a miner required a score. Person two
  // onward was permanently locked out, so a real network could never have more
  // than one verifier and every applicant after the first had nobody
  // independent to review them.
  //
  // Exempting a small window instead lets a network seat enough reviewers to
  // run its first genuine panel, after which the floor applies normally. The
  // count is a governed parameter so an operator can tighten it.
  const bootstrapCount = getNumberParam(db, 'mining.bootstrap_miner_count');
  const active = store.countActiveMiners();
  if (active >= bootstrapCount && acct.percentHuman < 50) {
    return {
      code: 'PERCENT_HUMAN_TOO_LOW',
      message:
        `percentHuman ${acct.percentHuman} is below the minimum of 50. ` +
        `This network already has ${active} miner(s), so the ` +
        `bootstrap exemption no longer applies. Request a verification panel and ` +
        `get reviewed before registering as a miner.`,
    };
  }
  return null;
}

export function registerMiner(
  db: DatabaseSync,
  accountId: string,
  // Deterministic overrides for the chain-ordered path (audit #5/#6/#7): when a
  // registration rides a block, every node must store the miner with the SAME id
  // and timestamp, or the miners table (and every fee split and panel assignment
  // after it) diverges. The block supplies both. Omitted on the legacy direct
  // path (tests, seeding), which keeps uuid()/Date.now().
  opts?: { id?: string; now?: number },
): Miner {
  const problem = checkMinerRegistration(db, accountId);
  if (problem) {
    if (problem.code === 'NOT_FOUND') throw new NotFoundError(problem.message);
    if (problem.code === 'MINER_EXISTS') throw new ConflictError(problem.message, problem.code);
    throw new ValidationError(problem.message, problem.code);
  }
  const acct = getAccount(db, accountId)!;
  const store = miningStore(db);

  // A former miner coming back keeps its original row and id: account_id is
  // UNIQUE, and accuracy history and past panel assignments point at that id.
  const prior = store.findAnyMinerByAccountId(accountId);

  const id = prior?.id ?? opts?.id ?? uuid();
  const now = opts?.now ?? Math.floor(Date.now() / 1000);

  // Record WHETHER the exemption was actually used, not merely that it existed.
  // The tier evaluator needs to tell "admitted below the floor on purpose" from
  // "cleared the floor once and has since fallen below it" — the first should
  // keep mining, the second should be deactivated. Inferring it later is
  // impossible, so it is written down here.
  const bootstrapAdmitted = acct.percentHuman < 50;

  if (prior) store.reactivateMiner(prior.id, now, bootstrapAdmitted);
  else store.insertMiner({ id, accountId, tier: 1, registeredAt: now, bootstrapAdmitted });

  return {
    id,
    accountId,
    tier: 1,
    isActive: true,
    registeredAt: now,
    deactivatedAt: null,
    bootstrapAdmitted,
  };
}

export function getMiner(db: DatabaseSync, minerId: string): Miner | null {
  return miningStore(db).findMinerById(minerId);
}

export function getMinerByAccount(db: DatabaseSync, accountId: string): Miner | null {
  return miningStore(db).findMinerByAccountId(accountId);
}

export function getActiveMiners(db: DatabaseSync, tier?: 1 | 2): Miner[] {
  return miningStore(db).findActiveMiners(tier);
}

export function deactivateMiner(
  db: DatabaseSync,
  minerId: string,
  _reason: string,
  nowOverride?: number,
): void {
  miningStore(db).deactivateMiner(minerId, nowOverride ?? Math.floor(Date.now() / 1000));
}

export function setMinerTier(
  db: DatabaseSync,
  minerId: string,
  newTier: 1 | 2,
  reason: string,
  // The block timestamp, on every consensus path (the day-cycle tier
  // evaluation, a court settlement run from the day cycle). The change time and
  // the log row's id then come from the block, so every node writes the same
  // row. Omitted only by tests and setup scripts, which keep the wall clock and
  // a random id.
  atSec?: number,
): void {
  const store = miningStore(db);
  const miner = store.findMinerById(minerId);
  if (!miner) throw new NotFoundError(`Miner not found: ${minerId}`);
  if (miner.tier === newTier) return;

  const now = atSec ?? Math.floor(Date.now() / 1000);
  const id = atSec === undefined
    ? uuid()
    : sha256(`miner.tier-change.v1|${minerId}|${miner.tier}|${newTier}|${atSec}`).slice(0, 40);
  store.setMinerTier(minerId, newTier);
  store.recordTierChange({
    id,
    minerId,
    fromTier: miner.tier,
    toTier: newTier,
    reason,
    timestamp: now,
  });
}
