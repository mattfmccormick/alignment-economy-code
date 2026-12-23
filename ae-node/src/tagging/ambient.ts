import { DatabaseSync } from 'node:sqlite';
import { v4 as uuid } from 'uuid';
import { DAILY_AMBIENT_POINTS } from '../core/constants.js';
import { getAccount, updateBalance } from '../core/account.js';
import { recordLog, deriveSpendValue, calculateFee } from '../core/transaction.js';
import { addToFeePool } from '../core/fee-pool.js';
import { runTransaction } from '../db/connection.js';
import { NotFoundError, ValidationError } from '../core/errors.js';
import { getSpace, getSpaceAncestors } from './spaces.js';
import { capTagSpends } from './payout-cap.js';
import { pausedProblem } from '../human/pause.js';
import type { AmbientTag } from './types.js';

function rowToTag(row: Record<string, unknown>): AmbientTag {
  return {
    id: row.id as string,
    accountId: row.account_id as string,
    day: row.day as number,
    spaceId: row.space_id as string,
    minutesOccupied: row.minutes_occupied as number,
    pointsAllocated: BigInt(row.points_allocated as string),
    status: row.status as 'active' | 'finalized',
  };
}

export interface AmbientTagInput {
  spaceId: string;
  minutesOccupied: number;
}

export function submitAmbientTags(
  db: DatabaseSync,
  accountId: string,
  day: number,
  tags: AmbientTagInput[],
  // Chain-ordering (audit #16): deterministic id per tag row on the
  // ambient_tag_submit apply path; random uuids on the legacy path.
  opts?: { rowIds?: string[] },
): AmbientTag[] {
  if (tags.length === 0) return [];

  const acct = getAccount(db, accountId);
  if (!acct) throw new NotFoundError('Account not found');

  for (const tag of tags) {
    if (!getSpace(db, tag.spaceId)) throw new NotFoundError(`Space not found: ${tag.spaceId}`);
    if (tag.minutesOccupied <= 0) throw new ValidationError('minutesOccupied must be positive', 'INVALID_MINUTES');
  }

  const totalMinutes = tags.reduce((sum, t) => sum + t.minutesOccupied, 0);

  // A day has 1,440 minutes. The combined ambient occupancy can't exceed it
  // — you can only be in one place at a time. Tracked separately from the
  // supportive cap because a person can simultaneously occupy a space and
  // use a durable good.
  if (totalMinutes > 1440) {
    throw new ValidationError(`Total ambient minutes ${totalMinutes} exceeds the 1,440-minute daily cap`, 'MINUTES_CAP_EXCEEDED');
  }

  // Delete existing active tags for re-submission
  db.prepare("DELETE FROM ambient_tags WHERE account_id = ? AND day = ? AND status = 'active'").run(accountId, day);

  const result: AmbientTag[] = [];

  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    const share = BigInt(tag.minutesOccupied) * DAILY_AMBIENT_POINTS / BigInt(totalMinutes);
    const id = opts?.rowIds?.[i] ?? uuid();

    db.prepare(
      `INSERT INTO ambient_tags (id, account_id, day, space_id, minutes_occupied, points_allocated, status)
       VALUES (?, ?, ?, ?, ?, ?, 'active')`
    ).run(id, accountId, day, tag.spaceId, tag.minutesOccupied, share.toString());

    result.push({
      id, accountId, day, spaceId: tag.spaceId,
      minutesOccupied: tag.minutesOccupied, pointsAllocated: share, status: 'active',
    });
  }

  return result;
}

export function getAmbientTags(db: DatabaseSync, accountId: string, day: number): AmbientTag[] {
  const rows = db.prepare(
    'SELECT * FROM ambient_tags WHERE account_id = ? AND day = ?'
  ).all(accountId, day) as Array<Record<string, unknown>>;
  return rows.map(rowToTag);
}

/**
 * One level's share of an ambient tag.
 *
 * `collected` is what this level took in: the full tag value for the tagged
 * space itself, or its collection cut for an ancestor. `amount` is what it keeps
 * after the level above takes its own cut out of it. The `amount`s of all levels
 * add up to exactly the value distributed, never more. `fee` is the transaction
 * fee on `amount`, charged if the level's owner is paid.
 */
export interface HierarchyDistribution {
  spaceId: string;
  spaceName: string;
  entityId: string | null;
  collected: bigint;
  amount: bigint;
  fee: bigint;
}

/**
 * A collection rate (a 0-100 percentage, stored as REAL) in basis points.
 * Clamped to 0-10000 so a bad row can never make a level take more than it was
 * given or a negative cut. The multiply and Math.round on a double are fully
 * specified by the language, so every node gets the same integer.
 */
function collectionRateBps(rate: number): bigint {
  if (!Number.isFinite(rate) || rate <= 0) return 0n;
  if (rate >= 100) return 10_000n;
  return BigInt(Math.round(rate * 100));
}

/**
 * Split `totalPoints` between a tagged space and the spaces above it.
 *
 * The rule: every ancestor with a collection rate takes that percentage of what
 * the nearest collecting level below it took in, and the cut comes OUT of that
 * level's share. So for a room in a building (30%) in a city (10%):
 *   building collects 30% of the room's value, and the room keeps 70%;
 *   city collects 10% of the building's collection, and the building keeps the
 *   other 90% of it.
 * Every level keeps its share minus the cut above it, so the shares always add
 * up to exactly `totalPoints`.
 *
 * This keeps the cut sizes the hierarchy always used ("each parent takes its
 * collection rate from what the child received"). What changed is where the
 * cut comes from. The old code paid the room the full amount and then paid
 * every ancestor its cut on top, so a nested space paid out more than 100% of
 * what the tagger spent.
 *
 * Other rules:
 *   - An ancestor with a 0% rate takes nothing and is passed over; the next
 *     ancestor's cut comes from the nearest level below it that did collect.
 *   - The walk climbs at most MAX_SPACE_HIERARCHY_ANCESTORS levels (see
 *     getSpaceAncestors). Levels above that get nothing from this tag.
 *   - Rounding: each cut rounds down to a whole base unit, so any fraction of a
 *     base unit stays with the level the cut was taken from (the lower one).
 *     Nothing is lost and nothing is added.
 *   - A level with no owner account still takes its cut; the caller burns it.
 *   - If the tagged space itself does not exist, nothing is distributed and the
 *     caller burns the whole amount.
 *
 * Pure bigint math over chain-ordered space rows, walked nearest-first, so every
 * node computes the same split.
 */
export function distributeAmbientThroughHierarchy(
  db: DatabaseSync,
  spaceId: string,
  totalPoints: bigint,
): HierarchyDistribution[] {
  const space = getSpace(db, spaceId);
  if (!space) return [];

  const levels: HierarchyDistribution[] = [{
    spaceId: space.id,
    spaceName: space.name,
    entityId: space.entityId,
    collected: totalPoints,
    amount: totalPoints,
    fee: 0n,
  }];

  // Index of the nearest level below that took something in. The next cut is a
  // percentage of what it collected and is subtracted from what it keeps.
  let collector = 0;
  for (const ancestor of getSpaceAncestors(db, spaceId)) {
    const bps = collectionRateBps(ancestor.collectionRate);
    if (bps === 0n) continue;
    const below = levels[collector];
    const cut = (below.collected * bps) / 10_000n;
    if (cut === 0n) continue;
    below.amount -= cut;
    levels.push({
      spaceId: ancestor.id,
      spaceName: ancestor.name,
      entityId: ancestor.entityId,
      collected: cut,
      amount: cut,
      fee: 0n,
    });
    collector = levels.length - 1;
  }

  for (const level of levels) level.fee = calculateFee(level.amount);
  return levels;
}

/**
 * Pay out one account's ambient tags for `day`, then burn whatever ambient
 * balance is left.
 *
 * Same conservation rule as finalizeSupportiveTags: the space owners, the fee
 * pool and the burns together receive exactly the ambient balance the tagger
 * held, never more.
 *   - What each tag may spend is capped at what the tagger holds now
 *     (capTagSpends, proportional scale-down). No debit clamp.
 *   - The percentHuman multiplier is the transaction one (deriveSpendValue).
 *     Only the verified part of a tag's spend enters the hierarchy; the rest
 *     burns as burn_unverified.
 *   - The verified part is split across the space and its ancestors by
 *     distributeAmbientThroughHierarchy, whose shares add up exactly.
 *   - A level whose owner is missing, inactive or unset burns its share.
 * transferred + burned always equals the ambient balance held at the start.
 *
 * Tags are processed in id order; `nowSec` stamps the ledger rows (the block
 * timestamp when the chain drives the day cycle).
 */
export function finalizeAmbientTags(
  db: DatabaseSync,
  accountId: string,
  day: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): {
  transferred: bigint;
  burned: bigint;
  fees: bigint;
  distributions: HierarchyDistribution[];
} {
  // A flagged account's tags pay nobody (human/pause.ts): its points expire.
  const tags = pausedProblem(db, accountId)
    ? []
    : (db.prepare(
        "SELECT * FROM ambient_tags WHERE account_id = ? AND day = ? AND status = 'active' ORDER BY id ASC"
      ).all(accountId, day) as Array<Record<string, unknown>>).map(rowToTag);

  let totalTransferred = 0n;
  let totalBurned = 0n;
  let totalFees = 0n;
  const allDistributions: HierarchyDistribution[] = [];

  runTransaction(db, () => {
    // Protected by a foreign key; see finalizeSupportiveTags.
    const acct = getAccount(db, accountId);
    if (!acct) throw new NotFoundError(`Tagger account not found: ${accountId}`);

    const held = acct.ambientBalance > 0n ? acct.ambientBalance : 0n;
    const spends = capTagSpends(tags.map((t) => t.pointsAllocated), held);
    let spent = 0n;
    let burnedUnverified = 0n;

    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      const spend = spends[i];
      spent += spend;

      // The percentHuman multiplier applies BEFORE the hierarchy split, the same
      // sybil guard as the supportive path: only the verified part of the spend
      // flows to the space and its ancestors.
      const value = deriveSpendValue(spend, 'ambient', acct.type, acct.percentHuman);
      totalBurned += value.burnedUnverified;
      burnedUnverified += value.burnedUnverified;

      const distributions = distributeAmbientThroughHierarchy(db, tag.spaceId, value.effectiveAmount);
      allDistributions.push(...distributions);

      let distributed = 0n;
      for (const dist of distributions) {
        distributed += dist.amount;
        if (dist.amount === 0n) continue;
        // Re-read the owner for every level: one account can own several.
        const owner = dist.entityId ? getAccount(db, dist.entityId) : null;
        if (owner && owner.isActive) {
          const net = dist.amount - dist.fee;
          if (net > 0n) {
            const before = owner.earnedBalance;
            const after = before + net;
            updateBalance(db, owner.id, 'earned_balance', after);
            recordLog(db, owner.id, 'tx_receive', 'earned', net, before, after, tag.id, nowSec);
          }
          if (dist.fee > 0n) addToFeePool(db, dist.fee);
          totalTransferred += dist.amount;
          totalFees += dist.fee;
        } else {
          // Nobody to receive this level's share: it burns.
          totalBurned += dist.amount;
        }
      }
      // Anything the hierarchy could not place (only when the tagged space is
      // missing) burns too, so the spend is always fully accounted for.
      totalBurned += value.effectiveAmount - distributed;

      db.prepare("UPDATE ambient_tags SET status = 'finalized' WHERE id = ?").run(tag.id);
    }

    // Debit exactly what the tags spent. capTagSpends guarantees spent <= held.
    const afterSpend = held - spent;
    if (spent > 0n) {
      updateBalance(db, accountId, 'ambient_balance', afterSpend);
      recordLog(db, accountId, 'tx_send', 'ambient', spent, held, afterSpend, 'ambient_finalize', nowSec);
    }
    if (burnedUnverified > 0n) {
      recordLog(db, accountId, 'burn_unverified', 'ambient', burnedUnverified, held, afterSpend, 'ambient_finalize', nowSec);
    }

    // Burn whatever no tag spent (untagged share, rounding remainder).
    if (afterSpend > 0n) {
      updateBalance(db, accountId, 'ambient_balance', 0n);
      recordLog(db, accountId, 'burn_expire', 'ambient', afterSpend, afterSpend, 0n, 'ambient_expire', nowSec);
      totalBurned += afterSpend;
    }
  });

  return { transferred: totalTransferred, burned: totalBurned, fees: totalFees, distributions: allDistributions };
}
