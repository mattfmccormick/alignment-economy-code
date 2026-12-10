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
//      `consensus.double_sign_slash_percent` of every stake that was bonded
//      when the offense happened: the active stake if its seat began before
//      the offense height (validators.bonded_height), and every unbonding
//      record whose seat signed that height (unbonding.ts). The amount goes
//      into the fee pool (so total supply is conserved, the same rule the
//      court's burns follow). An active validator is then taken out of the set
//      and what is left of its stake stays locked until the evidence window
//      passes, but is not slashed again: stake is slashed for double-signing
//      once (see unbonding.ts). The last active validator is never removed:
//      with no validators nobody can sign the block that would add one back.
//      It keeps what the slash left, and its seat is marked slashed
//      (validators.double_sign_slashed), so more evidence against the same
//      seat takes nothing more from it, and that stake unbonds as 'slashed'
//      when the seat ends.
//
// Leaving the set is not a way out. Before unbonding existed, a validator that
// deregistered in block H, double-signed during H and had its stake back by
// the time the evidence landed lost nothing.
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
import { slashUnbonding, startUnbonding } from './unbonding.js';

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
  /**
   * Height of the block applying the slash; makes the audit reference identical
   * on every node, and is where the unbonding of any remaining stake starts.
   * Left out, the block after this node's head.
   */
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
  /**
   * When slashed: whether this slash took the validator out of the active set
   * (false for the last validator, and for one that had already left).
   */
  removed?: boolean;
}

/**
 * Has `accountId` been out of the active set at any height after `height`?
 * Read from the validator-set record the chain keeps (a snapshot is stored at
 * every height where the set changed, before that block's own changes). If so,
 * its current active stake, if any, was bonded after `height` and an offense
 * at `height` does not touch it: the stake that was at risk then is in an
 * unbonding record instead.
 */
function leftSetSince(db: DatabaseSync, accountId: string, height: number): boolean {
  const rows = db
    .prepare('SELECT validator_snapshot FROM blocks WHERE number > ? AND validator_snapshot IS NOT NULL ORDER BY number')
    .all(height) as Array<{ validator_snapshot: string }>;
  for (const row of rows) {
    let set: Array<{ accountId?: unknown; isActive?: unknown }>;
    try {
      set = JSON.parse(row.validator_snapshot) as Array<{ accountId?: unknown; isActive?: unknown }>;
    } catch {
      continue;
    }
    const v = Array.isArray(set) ? set.find((x) => x?.accountId === accountId) : undefined;
    if (!v || v.isActive !== true) return true;
  }
  return false;
}

function nextBlockHeight(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(number) AS n FROM blocks').get() as { n: number | null } | undefined;
  return (row?.n ?? 0) + 1;
}

/**
 * Slash a validator for proven equivocation.
 *
 * Atomic. Takes `slashPercent` of every stake that was bonded at the offense
 * height and has not been slashed for double-signing already (the active
 * stake, when its seat began before the offense and was not slashed already,
 * plus each unbonding record whose seat signed that height), capped at what is actually
 * locked, out of the locked balance and into the fee pool. Then, if
 * the validator is active and another validator remains, marks it inactive and
 * starts the unbonding of the rest of its active stake; the last active
 * validator stays, with its recorded stake reduced by the slash.
 *
 * Returns { slashed: false } with a reason, changing nothing, when the
 * evidence does not verify, names someone else, or nothing bonded at the
 * offense height is left to take (already slashed, or its unbonding already
 * released after the evidence window).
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
  const offenseHeight = evidence.first.height;

  // The active stake counts only if it was the stake bonded at the offense
  // (its seat began before the offense height) and this seat has not been
  // slashed for double-signing already (the last validator, kept on after an
  // earlier slash: stake is slashed once).
  const seat = validatorSet.findSeat(accountId) ?? { bondedHeight: 0, doubleSignSlashed: false };
  const seatCoversOffense = seat.bondedHeight < offenseHeight && !leftSetSince(db, accountId, offenseHeight);
  const activeAtRisk = validator.isActive && seatCoversOffense && !seat.doubleSignSlashed;
  let fromActive = activeAtRisk ? (validator.stake * basisPoints) / 10_000n : 0n;
  if (fromActive > account.lockedBalance) fromActive = account.lockedBalance;
  if (fromActive < 0n) fromActive = 0n;

  const removing = validator.isActive && validatorSet.activeCount() > 1;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const height = opts.height ?? nextBlockHeight(db);
  const ref = `${accountId}:${opts.height ?? now}`;

  let slash = 0n;
  runTransaction(db, () => {
    const fromUnbonding = slashUnbonding(db, accountId, offenseHeight, basisPoints, account.lockedBalance - fromActive);
    slash = fromActive + fromUnbonding;
    const lockedAfterSlash = account.lockedBalance - slash;
    if (slash > 0n) {
      updateBalance(db, accountId, 'locked_balance', lockedAfterSlash);
      addToFeePool(db, slash);
      // Its own change type: the stake moves to the fee pool and stays in
      // supply, so a supply audit must be able to tell it from a court burn.
      recordLog(
        db,
        accountId,
        'slash_to_fee_pool',
        'earned',
        slash,
        account.lockedBalance,
        lockedAfterSlash,
        `slash:${ref}`,
        now,
      );
    }
    if (removing) {
      // What is left of the active stake stays locked until the evidence
      // window passes. If this offense was committed with that stake, it has
      // now been slashed and is not slashed again ('slashed'). If the offense
      // predates the current seat (it left and came back), the seat's stake
      // was untouched and stays slashable for anything done in that seat
      // ('removed'). A seat slashed earlier (the last validator) stays
      // 'slashed'.
      const remaining = validator.stake - fromActive;
      const bonded = remaining <= 0n ? 0n : remaining > lockedAfterSlash ? lockedAfterSlash : remaining;
      validatorSet.markInactive(accountId, now);
      db.prepare('DELETE FROM validator_liveness WHERE account_id = ?').run(accountId);
      const reason = activeAtRisk || seat.doubleSignSlashed ? 'slashed' : 'removed';
      startUnbonding(db, accountId, bonded, height, reason, seat.bondedHeight);
    } else if (validator.isActive && fromActive > 0n) {
      // The last validator keeps the chain alive; it keeps only the stake the
      // slash left it, and the seat is marked slashed so further evidence
      // (another conflicting vote of the same fault) takes nothing more.
      db.prepare('UPDATE validators SET stake = ? WHERE account_id = ?').run((validator.stake - fromActive).toString(), accountId);
      validatorSet.markSeatSlashed(accountId);
    }
  });

  if (!validator.isActive && slash === 0n) {
    return { slashed: false, reason: 'already out of the active set, with nothing bonded from that height left to take' };
  }
  return { slashed: true, burnedAmount: slash, removed: removing };
}
