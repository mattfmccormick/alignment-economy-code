// Validator registration: lock stake, store keys, mark active.
//
// This is the protocol-level entry point for "an account wants to become a
// validator." It:
//
//   1. Verifies the account exists, is active, and has enough earnedBalance
//      to cover the stake.
//   2. Validates the supplied keys (correct hex length for Ed25519 32-byte
//      public keys).
//   3. Atomically:
//        - debits the stake from earnedBalance
//        - credits it to lockedBalance
//        - inserts a row into `validators`
//        - writes a transaction_log entry tagged 'vouch_lock' (re-using the
//          existing change-type vocabulary; we may add a dedicated
//          'validator_stake_lock' in a follow-up if the audit log gets
//          confused).
//
// The account must also hold a percent-human score of at least
// consensus.validator_min_percent_human: a validator seat belongs to a
// verified human, as a jury seat does.
//
// Deregister marks the validator inactive. Its stake does NOT come back at
// once: it stays locked and slashable for the double-sign evidence window and
// is released by block apply after that (unbonding.ts). Offline removal does
// the same. The row is not deleted either: keeping deregistered validators in
// the table preserves audit history and lets a future re-register reuse the
// same keys without a UNIQUE collision (when re-activating, the row is updated
// instead of inserted).

import { DatabaseSync } from 'node:sqlite';
import { runTransaction } from '../../db/connection.js';
import { getAccount, updateBalance } from '../account.js';
import { recordLog } from '../transaction.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import type { ValidatorInfo } from './IValidatorSet.js';
import { PRECISION } from '../constants.js';
import { jailProblem } from './jail.js';
import { frozenProblem } from '../../court/freeze.js';
import { getNumberParam } from '../../config/params.js';
import { startUnbonding, rebaseUnbonding } from './unbonding.js';
import { canonicalHexToBytes } from '../hex.js';
import { vrfPublicKeyProblem } from './ecvrf.js';

// Minimum stake to become a validator: 100 points.
//
// This used to be written `100_00n` on the assumption of 2-decimal fixed
// point, but PRECISION is 10^8, so the real floor was 0.0001 points and anyone
// with a fraction of a point could join the validator set. This is the
// parameter that makes flooding the set expensive, so it now says what it
// meant. It is a consensus parameter: every node must agree on it, and a
// chain started under the old value needs a fresh genesis.
export const MIN_VALIDATOR_STAKE: bigint = 100n * PRECISION;

/** The height of the block after this node's head. */
function nextBlockHeight(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(number) AS n FROM blocks').get() as { n: number | null } | undefined;
  return (row?.n ?? 0) + 1;
}

// Lower-case only: the one spelling a key has (core/hex.ts). Votes and
// proposals carry a validator's node key as lower-case hex and are matched to
// its seat by string, so a seat registered under an upper-case spelling could
// never vote (dead stake, and a halt once such seats hold a third), and the
// same key in another case slipped past the node-key and VRF-key uniqueness
// checks below.
function isHex32(s: unknown): boolean {
  return canonicalHexToBytes(s, 32) !== null;
}

export interface RegisterValidatorInput {
  /** Account ID staking. Must exist and be active. */
  accountId: string;
  /** Hex Ed25519 P2P-layer publicKey (32 bytes / 64 hex). */
  nodePublicKey: string;
  /** Hex Ed25519 VRF publicKey (32 bytes / 64 hex). */
  vrfPublicKey: string;
  /** How many fixed-precision points to lock as stake. >= MIN_VALIDATOR_STAKE. */
  stake: bigint;
  /** Override the timestamp (for tests / deterministic replays). */
  now?: number;
  /**
   * Height of the block the registration applies in, for the jail check. The
   * block lane passes the block being applied; left out, it is the block after
   * this node's head, which is what an API caller is asking about.
   */
  atHeight?: number;
}

/**
 * Every reason a validator registration cannot apply, or null when it can.
 *
 * Reads only chain state (balances, the validator table), so every node gives
 * the same answer for the same block. Used three ways: registerValidator
 * throws with it, the on-chain lane skips with it, and the propose-register
 * route rejects with it before queueing, so an operation that would only be
 * skipped never reaches a block in the first place.
 */
export function checkValidatorRegistration(
  db: DatabaseSync,
  input: Omit<RegisterValidatorInput, 'now'>,
): string | null {
  if (!isHex32(input.nodePublicKey)) return 'nodePublicKey must be 32 bytes as 64 lower-case hex characters';
  // A real VRF key, not only 64 hex characters: a validator holding a key that
  // is not a usable point could never prove a block (core/consensus/ecvrf.ts).
  const vrfKey = vrfPublicKeyProblem(input.vrfPublicKey);
  if (vrfKey) return vrfKey;
  if (typeof input.stake !== 'bigint' || input.stake < MIN_VALIDATOR_STAKE) {
    return `Validator stake ${input.stake} below minimum ${MIN_VALIDATOR_STAKE}`;
  }

  const account = getAccount(db, input.accountId);
  if (!account) return `Account not found: ${input.accountId}`;
  if (!account.isActive) return `Account is inactive: ${input.accountId}`;
  // A validator removed for double-signing or for being offline sits out
  // consensus.jail_blocks blocks first (jail.ts). Compared by block height, so
  // every node agrees.
  const jailed = jailProblem(db, input.accountId, input.atHeight ?? nextBlockHeight(db));
  if (jailed) return jailed;
  // A validator seat belongs to a verified human. Without this, a jailed
  // double-signer could fund a fresh account (only proof of work) and register
  // it with new keys straight away, so the jail would be keyed to nothing.
  // Percent-human is chain state, so every node gives the same answer.
  const minPercentHuman = getNumberParam(db, 'consensus.validator_min_percent_human');
  if (account.percentHuman < minPercentHuman) {
    return (
      `Account ${input.accountId} has a percent-human score of ${account.percentHuman}; a validator needs at ` +
      `least ${minPercentHuman}. A validator seat belongs to a verified human: get verified first.`
    );
  }

  // The court freeze (court/freeze.ts): a defendant cannot lock savings into a
  // validator stake (deregistering stays allowed: the stake returns to earned).
  const frozen = frozenProblem(db, input.accountId);
  if (frozen) return frozen;
  if (account.earnedBalance < input.stake) {
    return `Insufficient earned balance to stake: has ${account.earnedBalance}, needs ${input.stake}`;
  }

  const validatorSet = new SqliteValidatorSet(db);
  const existing = validatorSet.findByAccountId(input.accountId);
  if (existing?.isActive) return `Account ${input.accountId} is already a registered validator`;
  // A deregistered validator may come back (its row is reused). Its own old
  // keys are fine to reuse; another account's are not (both columns are UNIQUE).
  const nodeKeyOwner = validatorSet.findByNodePublicKey(input.nodePublicKey);
  if (nodeKeyOwner && nodeKeyOwner.accountId !== input.accountId) {
    return 'nodePublicKey already used by another validator';
  }
  const vrfKeyOwner = db
    .prepare('SELECT account_id FROM validators WHERE vrf_public_key = ?')
    .get(input.vrfPublicKey) as { account_id: string } | undefined;
  if (vrfKeyOwner && vrfKeyOwner.account_id !== input.accountId) {
    return 'vrfPublicKey already used by another validator';
  }
  return null;
}

/**
 * Register an account as a validator. Returns the freshly-created
 * ValidatorInfo. Throws if any precondition fails; caller decides how to
 * surface the error to the user.
 */
export function registerValidator(
  db: DatabaseSync,
  input: RegisterValidatorInput,
): ValidatorInfo {
  const problem = checkValidatorRegistration(db, input);
  if (problem) throw new Error(problem);

  const account = getAccount(db, input.accountId)!;
  const validatorSet = new SqliteValidatorSet(db);
  const returning = validatorSet.findByAccountId(input.accountId) !== null;

  const now = input.now ?? Math.floor(Date.now() / 1000);
  const newEarned = account.earnedBalance - input.stake;
  const newLocked = account.lockedBalance + input.stake;

  runTransaction(db, () => {
    updateBalance(db, input.accountId, 'earned_balance', newEarned);
    updateBalance(db, input.accountId, 'locked_balance', newLocked);
    // bondedHeight: the block that seats it (genesis passes 0). The seat signs
    // from the next block on, and a double-sign slash takes only stake whose
    // seat covered the offense height (unbonding.ts).
    const row = {
      accountId: input.accountId,
      nodePublicKey: input.nodePublicKey,
      vrfPublicKey: input.vrfPublicKey,
      stake: input.stake,
      registeredAt: now,
      bondedHeight: input.atHeight ?? nextBlockHeight(db),
    };
    if (returning) validatorSet.reactivate(row);
    else validatorSet.insert(row);
    // A returning validator (say, one removed for being offline) starts its
    // liveness record fresh; otherwise its old "last signed" time would get
    // it removed again on the very next block. See validator-liveness.ts.
    db.prepare('DELETE FROM validator_liveness WHERE account_id = ?').run(input.accountId);
    // Audit-log the stake lock. Re-uses the 'vouch_lock' change type, which
    // already means "earned points locked by a protocol action". The reference
    // is built from the account and timestamp (not a random id) so the log is
    // identical on every node that applies this registration.
    recordLog(
      db,
      input.accountId,
      'vouch_lock',
      'earned',
      input.stake,
      account.earnedBalance,
      newEarned,
      `validator-register:${input.accountId}:${now}`,
      now,
    );
  });

  const fresh = validatorSet.findByAccountId(input.accountId);
  if (!fresh) throw new Error('Validator registration succeeded but row not found (race?)');
  return fresh;
}

export interface DeregisterValidatorInput {
  accountId: string;
  /** Override the timestamp (for tests). */
  now?: number;
  /**
   * Height of the block the deregistration applies in: the stake's unbonding
   * starts here. The block lane passes the block being applied; left out, it
   * is the block after this node's head.
   */
  atHeight?: number;
}

/**
 * Every reason a deregistration cannot apply, or null when it can. Chain state
 * only, same three uses as checkValidatorRegistration.
 *
 * The last active validator cannot leave. With no validators, nobody can sign
 * a block, so nobody can ever sign the block that would add one back: the
 * chain would stop for good. Better to refuse the one operation.
 */
export function checkValidatorDeregistration(db: DatabaseSync, accountId: string): string | null {
  const validatorSet = new SqliteValidatorSet(db);
  const validator = validatorSet.findByAccountId(accountId);
  if (!validator) return `Account is not a validator: ${accountId}`;
  if (!validator.isActive) return `Validator is already deregistered: ${accountId}`;
  if (validatorSet.activeCount() <= 1) {
    return 'The last active validator cannot deregister; the chain would have nobody to sign blocks';
  }
  // Found not human, and kept seated only so the set stays above the
  // liveness floor: the court removes it, and takes its bonded stake, as soon
  // as that is safe (court/settlement.ts removeConvictedValidators). Leaving
  // on its own would walk the stake out through unbonding.
  if (db.prepare('SELECT 1 FROM court_validator_removals WHERE account_id = ?').get(accountId)) {
    return 'The court found this validator not human; it is removed, and its stake taken, as soon as enough other validators are active';
  }
  const account = getAccount(db, accountId);
  if (!account) return `Account vanished: ${accountId}`;
  if (account.lockedBalance < validator.stake) {
    return `Locked balance underflow during deregister (stake=${validator.stake}, locked=${account.lockedBalance})`;
  }
  return null;
}

/**
 * Deregister a validator: mark the row inactive and start the stake's
 * unbonding (unbonding.ts). The stake stays in the locked balance, and can
 * still be slashed for a double-sign from while it was bonded, until
 * consensus.evidence_max_age_blocks blocks have passed; block apply then moves
 * it back to earned. Throws if the account isn't a currently-active validator.
 */
export function deregisterValidator(
  db: DatabaseSync,
  input: DeregisterValidatorInput,
): void {
  const problem = checkValidatorDeregistration(db, input.accountId);
  if (problem) throw new Error(problem);

  const validatorSet = new SqliteValidatorSet(db);
  const validator = validatorSet.findByAccountId(input.accountId)!;

  const now = input.now ?? Math.floor(Date.now() / 1000);
  const height = input.atHeight ?? nextBlockHeight(db);

  const locked = getAccount(db, input.accountId)?.lockedBalance ?? 0n;
  // Capped at what is actually locked, like the offline removal below.
  const bonded = locked < validator.stake ? locked : validator.stake;

  runTransaction(db, () => {
    validatorSet.markInactive(input.accountId, now);
    startSeatUnbonding(db, validatorSet, input.accountId, bonded, height, 'deregister');
  });
}

/**
 * Start the unbonding of a seat that is ending, carrying the seat's start
 * height so a later slash knows which offenses this stake was bonded for. A
 * seat already slashed for double-signing (the last validator, kept on after a
 * slash) unbonds as 'slashed': stake is slashed for double-signing once.
 */
function startSeatUnbonding(
  db: DatabaseSync,
  validatorSet: SqliteValidatorSet,
  accountId: string,
  amount: bigint,
  height: number,
  reason: 'deregister' | 'offline',
): void {
  const seat = validatorSet.findSeat(accountId);
  startUnbonding(db, accountId, amount, height, seat?.doubleSignSlashed ? 'slashed' : reason, seat?.bondedHeight ?? 0);
}

/**
 * Take a validator out of the active set because it stopped signing blocks
 * (see validator-liveness.ts). Unlike deregisterValidator this needs no
 * signature from the validator, since an offline machine cannot sign, and it
 * does not apply the last-validator rule because the liveness check keeps its
 * own floor. There is no penalty, but the stake unbonds like any departure
 * (unbonding.ts): it stays locked and slashable for the evidence window, so a
 * validator cannot double-sign and then go quiet to get its stake back.
 *
 * Runs only while applying a committed block, with the block's timestamp as
 * `now` and its height as `height`, so every node writes the same rows.
 * Returns false when the account is not an active validator (nothing to do).
 */
export function removeOfflineValidator(db: DatabaseSync, accountId: string, now: number, height: number): boolean {
  const validatorSet = new SqliteValidatorSet(db);
  const validator = validatorSet.findByAccountId(accountId);
  if (!validator || !validator.isActive) return false;
  const account = getAccount(db, accountId);

  runTransaction(db, () => {
    validatorSet.markInactive(accountId, now);
    if (!account) return;
    // What is actually locked, capped at the stake. Genesis validators may
    // have been seated without a lock, and this must never fail halfway.
    const bonded = account.lockedBalance < validator.stake ? account.lockedBalance : validator.stake;
    startSeatUnbonding(db, validatorSet, accountId, bonded, height, 'offline');
  });
  return true;
}

/**
 * Scale every active validator's recorded stake, and every unbonding amount,
 * by the daily rebase ratio.
 *
 * A validator's stake sits inside its locked balance, and the rebase scales
 * locked balances. The stake record did not move with it, so after the first
 * rebase below 1 the record was larger than what was actually locked and
 * every deregistration was refused ("locked balance underflow") forever.
 * Unbonding amounts sit in the locked balance too, for the same reason.
 * Rounded down like the balance itself, so a record never exceeds the lock.
 * Runs inside the rebase transaction, in account order, on every node.
 */
export function rebaseValidatorStakes(db: DatabaseSync, targetTotal: bigint, preRebaseTotal: bigint): void {
  if (preRebaseTotal <= 0n || targetTotal < 0n) return;
  const rows = db
    .prepare('SELECT account_id, stake FROM validators WHERE is_active = 1 ORDER BY account_id')
    .all() as Array<{ account_id: string; stake: string }>;
  const update = db.prepare('UPDATE validators SET stake = ? WHERE account_id = ?');
  for (const row of rows) {
    update.run(((BigInt(row.stake) * targetTotal) / preRebaseTotal).toString(), row.account_id);
  }
  rebaseUnbonding(db, targetTotal, preRebaseTotal);
}
