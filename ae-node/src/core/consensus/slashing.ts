// Slashing: the economic consequence of a validator signing two conflicting
// votes.
//
// Equivocation (two different votes for the same block at the same height,
// round and step, e.g. a prevote for block A AND a prevote for block B) is the
// classic provably-malicious pattern in BFT consensus. VoteSet records it; the
// round controller hands it up; the node queues and gossips it; a block
// carries it (equivocation-evidence.ts); and every node applies it here:
//
//   1. verifyEquivocationEvidence: the two votes really are a slashable
//      double-sign. Pure, needs nothing but the votes.
//   2. slashValidator: in the block's transaction, take
//      `consensus.double_sign_slash_percent` of the validator's locked stake
//      into the fee pool (so total supply is conserved, the same rule the
//      court's burns follow), then take the validator out of the active set
//      and unlock whatever stake is left. The last active validator is never
//      removed: with no validators nobody can sign the block that would add
//      one back.
//
// Deterministic: every input comes from the block (its height and timestamp)
// and chain state. No wall clock, no random ids.

import { DatabaseSync } from 'node:sqlite';
import { runTransaction } from '../../db/connection.js';
import { getAccount, updateBalance } from '../account.js';
import { recordLog } from '../transaction.js';
import { addToFeePool } from '../fee-pool.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import { verifyVote, voteId, DEFAULT_CHAIN_DOMAIN } from './votes.js';
import { chainDomainFor } from './chain-domain.js';
import type { EquivocationEvidence } from './vote-aggregator.js';

export interface VerifyEvidenceResult {
  valid: boolean;
  reason?: string;
}

/**
 * Verify that an EquivocationEvidence really constitutes slashable
 * Byzantine behavior. All of these must hold:
 *
 *   1. Same voteId (kind, height, round, validator)
 *   2. Different block hashes. Two signatures over the SAME block (NIL counts
 *      as a block here) are not a double-sign: a validator that restarts and
 *      votes again for the block it already voted for signs a fresh
 *      timestamp, and that must never cost it its stake.
 *   3. Both votes claim the SAME validatorAccountId and validatorPublicKey
 *   4. Both signatures cryptographically verify, FOR THIS CHAIN: votes are
 *      signed over the chain domain (network id and genesis hash), so a vote
 *      from another network or an earlier genesis, where the same key may
 *      have voted at the same height and round, never pairs with one from
 *      here.
 *
 * Independent of any validator set, so anyone can check it. Whether that key
 * belonged to that validator at that height is checked by the caller against
 * the chain's record (equivocation-evidence.ts).
 */
export function verifyEquivocationEvidence(
  evidence: EquivocationEvidence,
  chainDomain: string = DEFAULT_CHAIN_DOMAIN,
): VerifyEvidenceResult {
  const a = evidence?.first;
  const b = evidence?.second;

  if (!a || !b) return { valid: false, reason: 'missing votes in evidence' };
  if (voteId(a) !== voteId(b)) {
    return {
      valid: false,
      reason: `voteIds differ: ${voteId(a)} vs ${voteId(b)}`,
    };
  }
  if (a.signature === b.signature) {
    return {
      valid: false,
      reason: 'identical signatures — duplicate vote, not equivocation',
    };
  }
  if ((a.blockHash ?? null) === (b.blockHash ?? null)) {
    return { valid: false, reason: 'both votes are for the same block; re-signing one vote is not equivocation' };
  }
  if (a.validatorAccountId !== b.validatorAccountId) {
    return { valid: false, reason: 'different validatorAccountId' };
  }
  if (a.validatorPublicKey !== b.validatorPublicKey) {
    return { valid: false, reason: 'different validatorPublicKey' };
  }
  // replayWindowSec=0 with nowSec equal to each vote's own timestamp: evidence
  // may be old by the time it lands, and only the signature matters. This also
  // keeps the check free of the wall clock.
  if (!verifyVote(a, { replayWindowSec: 0, nowSec: a.timestamp, chainDomain })) {
    return { valid: false, reason: 'first vote signature invalid' };
  }
  if (!verifyVote(b, { replayWindowSec: 0, nowSec: b.timestamp, chainDomain })) {
    return { valid: false, reason: 'second vote signature invalid' };
  }
  return { valid: true };
}

export interface SlashOptions {
  /** Timestamp for the audit log and the removal. Block timestamp on the apply path. */
  now?: number;
  /** Height of the block applying the slash; makes the audit reference identical on every node. */
  height?: number;
  /** Share of the validator's stake to slash, 0-100. Default 100. */
  slashPercent?: number;
  /**
   * The validator's node key at the evidence height, from the chain's
   * validator-set record. When omitted the currently registered key is used,
   * which is wrong once a validator has re-registered with new keys.
   */
  keyAtEvidenceHeight?: string;
  /** The chain the votes must be signed for. Defaults to this database's (chainDomainFor). */
  chainDomain?: string;
}

export interface SlashResult {
  slashed: boolean;
  reason?: string;
  /** When slashed: the amount taken from the stake and moved into the fee pool. */
  burnedAmount?: bigint;
  /** When slashed: whether the validator left the active set (false only for the last validator). */
  removed?: boolean;
}

/**
 * Slash a validator for proven equivocation.
 *
 * Atomic. Takes `slashPercent` of the recorded stake (capped at what is
 * actually locked) out of the locked balance and into the fee pool. Then, if
 * another validator remains active, marks this one inactive and unlocks the
 * rest of its stake to its earned balance; the last active validator stays,
 * with its recorded stake reduced by the slash.
 *
 * Returns { slashed: false } with a reason, changing nothing, when the
 * evidence does not verify, names someone else, or the validator is not
 * active (already removed: nothing to take, and no double punishment).
 */
export function slashValidator(
  db: DatabaseSync,
  accountId: string,
  evidence: EquivocationEvidence,
  opts: SlashOptions = {},
): SlashResult {
  const ev = verifyEquivocationEvidence(evidence, opts.chainDomain ?? chainDomainFor(db));
  if (!ev.valid) return { slashed: false, reason: ev.reason };
  if (evidence.first.validatorAccountId !== accountId) {
    return {
      slashed: false,
      reason: `evidence is for ${evidence.first.validatorAccountId}, not ${accountId}`,
    };
  }

  const validatorSet = new SqliteValidatorSet(db);
  const validator = validatorSet.findByAccountId(accountId);
  if (!validator) {
    return { slashed: false, reason: `validator not registered: ${accountId}` };
  }
  if (!validator.isActive) {
    return { slashed: false, reason: 'already inactive' };
  }
  const expectedKey = opts.keyAtEvidenceHeight ?? validator.nodePublicKey;
  if (expectedKey !== evidence.first.validatorPublicKey) {
    return {
      slashed: false,
      reason: 'evidence publicKey does not match registered nodePublicKey (the validator key on record)',
    };
  }

  const account = getAccount(db, accountId);
  if (!account) {
    return { slashed: false, reason: `account vanished: ${accountId}` };
  }

  // A genesis file may set the percent outside its governance bounds, so
  // clamp, and work in basis points to keep the arithmetic in bigint.
  const pct = opts.slashPercent ?? 100;
  const basisPoints = BigInt(Math.round(Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 100)) * 100));
  let slash = (validator.stake * basisPoints) / 10_000n;
  if (slash > account.lockedBalance) slash = account.lockedBalance;
  if (slash < 0n) slash = 0n;

  const removing = validatorSet.activeCount() > 1;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const ref = `${accountId}:${opts.height ?? now}`;

  runTransaction(db, () => {
    const lockedAfterSlash = account.lockedBalance - slash;
    if (slash > 0n) {
      updateBalance(db, accountId, 'locked_balance', lockedAfterSlash);
      addToFeePool(db, slash);
      // 'court_burn' is the existing change type for "stake taken by protocol
      // enforcement"; the amount goes to the fee pool, like the court's burns.
      recordLog(db, accountId, 'court_burn', 'earned', slash, account.lockedBalance, lockedAfterSlash, `slash:${ref}`, now);
    }
    if (removing) {
      // What is left of the stake goes back to earned, as on any removal.
      const remaining = validator.stake - slash;
      const unlock = remaining <= 0n ? 0n : remaining > lockedAfterSlash ? lockedAfterSlash : remaining;
      validatorSet.markInactive(accountId, now);
      db.prepare('DELETE FROM validator_liveness WHERE account_id = ?').run(accountId);
      if (unlock > 0n) {
        const newEarned = account.earnedBalance + unlock;
        updateBalance(db, accountId, 'earned_balance', newEarned);
        updateBalance(db, accountId, 'locked_balance', lockedAfterSlash - unlock);
        recordLog(db, accountId, 'vouch_unlock', 'earned', unlock, account.earnedBalance, newEarned, `slash-removal:${ref}`, now);
      }
    } else {
      // The last validator keeps the chain alive; it keeps only the stake the
      // slash left it.
      db.prepare('UPDATE validators SET stake = ? WHERE account_id = ?').run((validator.stake - slash).toString(), accountId);
    }
  });

  return { slashed: true, burnedAmount: slash, removed: removing };
}
