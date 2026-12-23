import { DatabaseSync } from 'node:sqlite';
import { v4 as uuid } from 'uuid';
import { DAILY_SUPPORTIVE_POINTS } from '../core/constants.js';
import { getAccount, updateBalance } from '../core/account.js';
import { recordLog, deriveSpendValue } from '../core/transaction.js';
import { addToFeePool } from '../core/fee-pool.js';
import { runTransaction } from '../db/connection.js';
import { NotFoundError, ValidationError } from '../core/errors.js';
import { getProduct } from './products.js';
import { capTagSpends } from './payout-cap.js';
import { pausedProblem } from '../human/pause.js';
import type { SupportiveTag } from './types.js';

function rowToTag(row: Record<string, unknown>): SupportiveTag {
  return {
    id: row.id as string,
    accountId: row.account_id as string,
    day: row.day as number,
    productId: row.product_id as string,
    minutesUsed: row.minutes_used as number,
    pointsAllocated: BigInt(row.points_allocated as string),
    status: row.status as 'active' | 'finalized',
  };
}

export interface TagInput {
  productId: string;
  minutesUsed: number;
}

export function submitSupportiveTags(
  db: DatabaseSync,
  accountId: string,
  day: number,
  tags: TagInput[],
  // Chain-ordering (audit #16): a supportive_tag_submit operation supplies a
  // deterministic id per tag row (derived from the op signature + index) so
  // every node writes byte-identical rows. `rowIds[i]` pairs with `tags[i]`.
  // Omitted on the legacy path, which keeps random uuids.
  opts?: { rowIds?: string[] },
): SupportiveTag[] {
  if (tags.length === 0) return [];

  const acct = getAccount(db, accountId);
  if (!acct) throw new NotFoundError('Account not found');

  // Validate all products exist
  for (const tag of tags) {
    if (!getProduct(db, tag.productId)) throw new NotFoundError(`Product not found: ${tag.productId}`);
    if (tag.minutesUsed <= 0) throw new ValidationError('minutesUsed must be positive', 'INVALID_MINUTES');
  }

  const totalMinutes = tags.reduce((sum, t) => sum + t.minutesUsed, 0);

  // A day has 1,440 minutes. Cap the combined tagged time so a user can't claim
  // 10,000 minutes of supportive activity on a single day. The same user can
  // also have ambient tags up to 1,440 minutes — these two pools are tracked
  // separately because a person can simultaneously occupy a space (ambient)
  // and use durable goods (supportive).
  if (totalMinutes > 1440) {
    throw new ValidationError(`Total supportive minutes ${totalMinutes} exceeds the 1,440-minute daily cap`, 'MINUTES_CAP_EXCEEDED');
  }

  // Delete existing active tags for this account+day (re-submission replaces)
  db.prepare("DELETE FROM supportive_tags WHERE account_id = ? AND day = ? AND status = 'active'").run(accountId, day);

  const result: SupportiveTag[] = [];

  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    const share = BigInt(tag.minutesUsed) * DAILY_SUPPORTIVE_POINTS / BigInt(totalMinutes);
    const id = opts?.rowIds?.[i] ?? uuid();

    db.prepare(
      `INSERT INTO supportive_tags (id, account_id, day, product_id, minutes_used, points_allocated, status)
       VALUES (?, ?, ?, ?, ?, ?, 'active')`
    ).run(id, accountId, day, tag.productId, tag.minutesUsed, share.toString());

    result.push({
      id, accountId, day, productId: tag.productId,
      minutesUsed: tag.minutesUsed, pointsAllocated: share, status: 'active',
    });
  }

  return result;
}

export function getSupportiveTags(db: DatabaseSync, accountId: string, day: number): SupportiveTag[] {
  const rows = db.prepare(
    'SELECT * FROM supportive_tags WHERE account_id = ? AND day = ?'
  ).all(accountId, day) as Array<Record<string, unknown>>;
  return rows.map(rowToTag);
}

/**
 * Pay out one account's supportive tags for `day`, then burn whatever supportive
 * balance is left.
 *
 * Conservation is the rule everything here serves: the makers, the fee pool and
 * the burns together receive exactly the supportive balance the tagger held,
 * never more. Concretely:
 *   - What each tag may spend is capped at what the tagger actually holds now
 *     (capTagSpends; scaled down proportionally if they hold less than the tags
 *     claim, for example because they already sent some points in a
 *     transaction). The old code paid the full claim and clamped the debit at
 *     zero, which invented the shortfall.
 *   - The debit equals the sum of what the tags spent, exactly. No clamp.
 *   - The percentHuman multiplier is the same one transactions use
 *     (deriveSpendValue): the maker gets spend * percentHuman / 100 minus the
 *     fee, and the discounted part burns as burn_unverified.
 *   - A tag whose product has no maker, or whose maker account is missing or
 *     inactive, burns its whole spend. So does any balance no tag spent.
 * Returned: `transferred` is value that reached makers (fee included), `fees`
 * is the fee part of it, `burned` is everything else that left the balance.
 * transferred + burned always equals the supportive balance held at the start.
 *
 * Tags are processed in id order, so every node writes the same rows in the
 * same order. `nowSec` stamps the ledger rows; the chain-driven day cycle passes
 * the block timestamp so nodes do not depend on their own clocks.
 */
export function finalizeSupportiveTags(
  db: DatabaseSync,
  accountId: string,
  day: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): {
  transferred: bigint;
  burned: bigint;
  fees: bigint;
} {
  // A flagged account's tags pay nobody (human/pause.ts): its points expire.
  const tags = pausedProblem(db, accountId)
    ? []
    : (db.prepare(
        "SELECT * FROM supportive_tags WHERE account_id = ? AND day = ? AND status = 'active' ORDER BY id ASC"
      ).all(accountId, day) as Array<Record<string, unknown>>).map(rowToTag);

  let totalTransferred = 0n;
  let totalBurned = 0n;
  let totalFees = 0n;

  runTransaction(db, () => {
    // A tag row's account is protected by a foreign key, so this cannot happen
    // on a healthy database. If it does, fail this account loudly (the day
    // cycle contains it) rather than guess.
    const acct = getAccount(db, accountId);
    if (!acct) throw new NotFoundError(`Tagger account not found: ${accountId}`);

    const held = acct.supportiveBalance > 0n ? acct.supportiveBalance : 0n;
    const spends = capTagSpends(tags.map((t) => t.pointsAllocated), held);
    let spent = 0n;
    let burnedUnverified = 0n;

    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      const spend = spends[i];
      spent += spend;

      // percentHuman applies here exactly as it does to a transaction: only
      // spend * percentHuman / 100 can reach the maker and the fee pool, and the
      // rest burns. Without it an unverified account's daily mint could pump
      // value to a colluding "maker". (Non-individual senders pass at full
      // value in deriveSpendValue, but only individuals are ever minted daily
      // points, so for tags this is always the individual rule.)
      const value = deriveSpendValue(spend, 'supportive', acct.type, acct.percentHuman);
      totalBurned += value.burnedUnverified;
      burnedUnverified += value.burnedUnverified;

      const product = getProduct(db, tag.productId);
      // Re-read the maker for every tag: the same maker can appear on several.
      const maker = product?.manufacturerId ? getAccount(db, product.manufacturerId) : null;

      if (maker && maker.isActive) {
        if (value.netAmount > 0n) {
          const before = maker.earnedBalance;
          const after = before + value.netAmount;
          updateBalance(db, maker.id, 'earned_balance', after);
          recordLog(db, maker.id, 'tx_receive', 'earned', value.netAmount, before, after, tag.id, nowSec);
        }
        if (value.fee > 0n) addToFeePool(db, value.fee);
        totalTransferred += value.effectiveAmount;
        totalFees += value.fee;
      } else {
        // No maker to receive the verified part: it burns.
        totalBurned += value.effectiveAmount;
      }

      db.prepare("UPDATE supportive_tags SET status = 'finalized' WHERE id = ?").run(tag.id);
    }

    // Debit exactly what the tags spent. capTagSpends guarantees spent <= held.
    const afterSpend = held - spent;
    if (spent > 0n) {
      updateBalance(db, accountId, 'supportive_balance', afterSpend);
      recordLog(db, accountId, 'tx_send', 'supportive', spent, held, afterSpend, 'supportive_finalize', nowSec);
    }
    if (burnedUnverified > 0n) {
      recordLog(db, accountId, 'burn_unverified', 'supportive', burnedUnverified, held, afterSpend, 'supportive_finalize', nowSec);
    }

    // Burn whatever no tag spent (untagged share, rounding remainder).
    if (afterSpend > 0n) {
      updateBalance(db, accountId, 'supportive_balance', 0n);
      recordLog(db, accountId, 'burn_expire', 'supportive', afterSpend, afterSpend, 0n, 'supportive_expire', nowSec);
      totalBurned += afterSpend;
    }
  });

  return { transferred: totalTransferred, burned: totalBurned, fees: totalFees };
}
