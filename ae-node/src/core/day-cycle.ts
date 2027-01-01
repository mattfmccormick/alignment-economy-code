import { DatabaseSync } from 'node:sqlite';
import {
  DAILY_ACTIVE_POINTS,
  DAILY_SUPPORTIVE_POINTS,
  DAILY_AMBIENT_POINTS,
  TARGET_EARNED_PER_PERSON,
} from './constants.js';
import {
  getAllAccounts,
  getActiveIndividuals,
  countActiveParticipants,
  getTotalEarnedPool,
  updateBalance,
} from './account.js';
import { recordLog, transactionStore } from './transaction.js';
import { cycleStateStore } from './stores/SqliteCycleStateStore.js';
import { isLocalDatabaseFailure, runTransaction } from '../db/connection.js';
import { rebalanceVouchLocks, rebaseVouchStakes } from '../verification/vouching.js';
import { rebaseCourtStakes } from '../court/stakes.js';
import { owedOf, rebaseCaseDeposits, setOwed } from '../people/cases.js';
import { releaseBounties } from '../people/pots.js';
import { endOfDayPay } from '../people/node-bonus.js';
import { finalizeSupportiveTags } from '../tagging/supportive.js';
import { finalizeAmbientTags } from '../tagging/ambient.js';
import { runStandingOrders } from './standing-order.js';
import { logger } from '../node/logger.js';
import type { CyclePhase, RebaseEvent } from './types.js';

// --------------- Day cycle state ---------------


export function getCycleState(db: DatabaseSync): { currentDay: number; cyclePhase: CyclePhase; phaseStartedAt: number } {
  return cycleStateStore(db).getState();
}

// `nowSec` is the block's timestamp when the chain drives the cycle, so the
// phase time (like every ledger row the cycle writes) is the same on every
// node. The wall-clock default is for tests and the admin day-advance only.
function setPhase(db: DatabaseSync, phase: CyclePhase, nowSec: number = Math.floor(Date.now() / 1000)): void {
  cycleStateStore(db).setPhase(phase, nowSec);
}

function advanceDay(db: DatabaseSync): void {
  cycleStateStore(db).advanceDay();
}

// --------------- STEP 1: Expire unspent daily allocations ---------------
//
// Only individual accounts ever receive daily allocations (active/supportive/
// ambient). Companies, governments, and ai_bot accounts always have zero in
// those buckets â€” iterating over them and zeroing-zero is wasted work that
// scales with account count. We pre-filter at the SQL level to only touch
// rows that actually have non-zero daily balances.

/**
 * Pay out every account's supportive and ambient tags for the current day.
 *
 * Two of the white paper's four point types run through here. Supportive points
 * flow to the makers of the durable goods a person actually used; ambient
 * points flow to the owners of the spaces they actually occupied. Both are
 * "the economy noticing where you spent your day."
 *
 * `finalizeSupportiveTags` and `finalizeAmbientTags` existed, were correct, and
 * were covered by tests â€” but nothing in `ae-node/src` ever called them. The
 * only callers were the tests themselves, so on a live network a user could tag
 * their chair and their office all day and the points simply expired at 03:59
 * along with everything else. Two of the four point types never reached anyone.
 *
 * This runs at the top of the cycle, BEFORE expireDaily, because finalization
 * debits the very supportive/ambient balances that expiry zeroes. Reverse the
 * order and every tag silently pays out nothing.
 *
 * Per-account failures are contained: one malformed tag row must not stop the
 * whole network's day from rolling over. The account is logged and skipped, its
 * balance then expires normally like an untagged one.
 *
 * Each finalizer pays out only what the tagger actually holds, so no account's
 * tags can create points (see finalizeSupportiveTags). Credits land on
 * recipients' earned balances and the caps read supportive/ambient balances, so
 * one account's payout cannot change what another account may spend.
 *
 * `nowSec` stamps the ledger rows. The chain-driven cycle passes the block
 * timestamp; the wall clock is only the fallback for the legacy timer path.
 */
export function finalizeDailyTags(
  db: DatabaseSync,
  nowSec: number = Math.floor(Date.now() / 1000),
): {
  accounts: number;
  transferred: bigint;
  burned: bigint;
  fees: bigint;
  failed: number;
} {
  const day = getCycleState(db).currentDay;

  // Union of everyone with at least one active tag of either kind today. Most
  // accounts on a young network have none, so this is far cheaper than walking
  // the whole account table.
  // ORDER BY account_id so the finalize order is identical on every node. Cross
  // -account credits are additive (commutative) so order does not change today's
  // balances, but this removes a latent fork trap if a non-commutative step is
  // ever added, and matches the deterministic-iteration discipline the rebase
  // and miner-store paths already follow (audit #16).
  const rows = db
    .prepare(
      `SELECT account_id FROM supportive_tags WHERE day = ? AND status = 'active'
       UNION
       SELECT account_id FROM ambient_tags WHERE day = ? AND status = 'active'
       ORDER BY account_id ASC`,
    )
    .all(day, day) as Array<{ account_id: string }>;

  let transferred = 0n;
  let burned = 0n;
  let fees = 0n;
  let failed = 0;

  for (const { account_id: accountId } of rows) {
    try {
      const s = finalizeSupportiveTags(db, accountId, day, nowSec);
      const a = finalizeAmbientTags(db, accountId, day, nowSec);
      transferred += s.transferred + a.transferred;
      burned += s.burned + a.burned;
      fees += s.fees + a.fees;
    } catch (err) {
      // This computer's own trouble (a full disk) stops the block, as everywhere.
      if (isLocalDatabaseFailure(err)) throw err;
      failed++;
      logger.error(
        'cycle',
        `Tag finalization failed for account ${accountId} on day ${day}; ` +
          `its balances will expire unpaid. ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  if (rows.length > 0) {
    logger.info(
      'cycle',
      `Finalized tags for ${rows.length} account(s) on day ${day}: ` +
        `${transferred} transferred, ${burned} burned, ${fees} to fee pool` +
        (failed > 0 ? `, ${failed} failed` : ''),
    );
  }

  return { accounts: rows.length, transferred, burned, fees, failed };
}

export function expireDaily(db: DatabaseSync, nowSec: number = Math.floor(Date.now() / 1000)): void {
  setPhase(db, 'expiring', nowSec);
  const now = nowSec;
  const refId = `expire-day-${getCycleState(db).currentDay}`;

  // Pull only accounts with at least one non-zero daily balance. This skips
  // the entire company/government/bot population plus inactive individuals
  // who haven't been minted yet today, e.g., 0%-human accounts.
  const rows = db
    .prepare(
      `SELECT id, active_balance, supportive_balance, ambient_balance FROM accounts
       WHERE active_balance != '0' OR supportive_balance != '0' OR ambient_balance != '0'`,
    )
    .all() as Array<{
      id: string;
      active_balance: string;
      supportive_balance: string;
      ambient_balance: string;
    }>;

  runTransaction(db, () => {
    for (const row of rows) {
      const active = BigInt(row.active_balance);
      const supportive = BigInt(row.supportive_balance);
      const ambient = BigInt(row.ambient_balance);
      if (active > 0n) {
        recordLog(db, row.id, 'burn_expire', 'active', active, active, 0n, refId, now);
        updateBalance(db, row.id, 'active_balance', 0n);
      }
      if (supportive > 0n) {
        recordLog(db, row.id, 'burn_expire', 'supportive', supportive, supportive, 0n, refId, now);
        updateBalance(db, row.id, 'supportive_balance', 0n);
      }
      if (ambient > 0n) {
        recordLog(db, row.id, 'burn_expire', 'ambient', ambient, ambient, 0n, refId, now);
        updateBalance(db, row.id, 'ambient_balance', 0n);
      }
    }
  });
}

// --------------- STEP 2: Mint daily allocations ---------------
//
// IDEMPOTENT: If the node crashes mid-mint, resumeCycle() re-invokes mintDaily.
// We check the transaction_log per account for an existing mint entry on this
// day's reference_id and skip accounts already credited. This is the safety
// guarantee that prevents double-allocation, which would otherwise debase
// every account in the network.

export function mintDaily(db: DatabaseSync, nowSec: number = Math.floor(Date.now() / 1000)): void {
  setPhase(db, 'minting', nowSec);
  const now = nowSec;
  const eligible = getActiveIndividuals(db);
  const state = getCycleState(db);
  const refId = `mint-day-${state.currentDay}`;

  // Pre-fetch the set of accounts that have already received THIS day's mint.
  // Single query, faster than per-account lookups, and idempotent on resume.
  const alreadyMinted = transactionStore(db).findLogAccountIds(refId, 'mint');

  // The miner exclusion that used to live here was removed (audit #6).
  //
  // It skipped minting to any account in the local `miners` table, on the
  // policy that a verifier earns from the fee pool instead of drawing a daily
  // allocation. The problem is that miner registration is NODE-LOCAL and not
  // replicated on the chain, so the `miners` table differs between nodes. Two
  // nodes therefore minted to DIFFERENT sets of accounts at the day boundary
  // and their ledgers diverged - a silent fork, on the first day after any
  // miner registered anywhere. Minting to every active individual is
  // deterministic (getActiveIndividuals is pure chain state) and so is strictly
  // better than forking. The policy is worth keeping, but only once miner
  // status is itself chain-replicated (the proper fix); until then the daily
  // mint must not read node-local state.
  //
  // The add chain (docs/add-chain-plan.md): a paused account (waiting for
  // someone to add it again) gets nothing, and an adder that owes daily points
  // for a fake it added gets that much less of its 1,440 until it is paid.
  const paused = new Set(
    (db.prepare("SELECT account_id FROM adds WHERE status = 'waiting'").all() as Array<{ account_id: string }>).map((r) => r.account_id),
  );
  runTransaction(db, () => {
    for (const acct of eligible) {
      if (alreadyMinted.has(acct.id)) continue; // resumed: skip, already credited
      if (paused.has(acct.id)) continue;

      const owed = owedOf(db, acct.id);
      const kept = owed < DAILY_ACTIVE_POINTS ? owed : DAILY_ACTIVE_POINTS;
      if (kept > 0n) {
        setOwed(db, acct.id, owed - kept);
        // What it just paid backs that much of the bounties for its fakes.
        releaseBounties(db, acct.id, kept);
      }
      const daily = DAILY_ACTIVE_POINTS - kept;
      updateBalance(db, acct.id, 'active_balance', daily);
      recordLog(db, acct.id, 'mint', 'active', daily, 0n, daily, refId, now);

      updateBalance(db, acct.id, 'supportive_balance', DAILY_SUPPORTIVE_POINTS);
      recordLog(db, acct.id, 'mint', 'supportive', DAILY_SUPPORTIVE_POINTS, 0n, DAILY_SUPPORTIVE_POINTS, refId, now);

      updateBalance(db, acct.id, 'ambient_balance', DAILY_AMBIENT_POINTS);
      recordLog(db, acct.id, 'mint', 'ambient', DAILY_AMBIENT_POINTS, 0n, DAILY_AMBIENT_POINTS, refId, now);
    }
  });

  setPhase(db, 'active', nowSec);
}

// --------------- STEP 4: Rebase ---------------
//
// IDEMPOTENT: If the node crashes mid-rebase, resumeCycle() re-invokes rebase().
// Two challenges to handle correctly:
//   1) The multiplier is derived from preRebaseTotal. On resume, some accounts
//      have already had their balances multiplied, so recalculating from the
//      current pool would give the WRONG multiplier and silently corrupt every
//      remaining account's share. Fix: persist preRebaseTotal/targetTotal in
//      rebase_events and look them up on resume instead of recomputing.
//   2) Accounts that already have a rebase log entry for this day must be
//      skipped on resume to avoid being multiplied twice.
//
// PRECISION: We use direct rational arithmetic â€” newBalance = (oldBalance *
// targetTotal) / preRebaseTotal â€” instead of a scaled fixed-point multiplier.
// This loses at most 1 storage unit per account to integer truncation. We
// then run a dust-distribution pass that hands each lost unit back to a
// participant (sorted by account_id for determinism), restoring exact
// conservation: sum(post-rebase earned + locked) == targetTotal.
//
// All updates plus the rebase_events row commit in ONE transaction so either
// the whole rebase lands or none of it does.

export function rebase(db: DatabaseSync, nowSec: number = Math.floor(Date.now() / 1000)): RebaseEvent | null {
  setPhase(db, 'rebasing', nowSec);
  const state = getCycleState(db);
  const now = nowSec;
  const refId = `rebase-day-${state.currentDay}`;

  // Did we already start rebasing this day? If so, reuse the stored snapshot.
  const existing = db.prepare(
    `SELECT participant_count, pre_rebase_total, target_total, rebase_multiplier, post_rebase_total
     FROM rebase_events WHERE day = ?`
  ).get(state.currentDay) as
    | { participant_count: number; pre_rebase_total: string; target_total: string; rebase_multiplier: number; post_rebase_total: string }
    | undefined;

  let participantCount: number;
  let preRebaseTotal: bigint;
  let targetTotal: bigint;

  if (existing) {
    // Today's rebase already finished. The balance updates and the
    // rebase_events row commit in one transaction, so a stored snapshot means
    // every balance was rebased. Re-running the account loop here (the old
    // "resume" path, reachable when anything after the commit threw and the
    // trigger fired again) rescaled a second time every locked balance whose
    // account had no earned points, because only accounts with earned points
    // leave the 'rebase' log row the loop skips on. The court and vouch stakes
    // inside those balances were not rescaled again, so the two drifted apart
    // and the next burn or withdrawal threw.
    const postRebaseTotal = getTotalEarnedPool(db);
    db.prepare(`UPDATE rebase_events SET post_rebase_total = ? WHERE day = ?`)
      .run(postRebaseTotal.toString(), state.currentDay);
    setPhase(db, 'idle', nowSec);
    return {
      day: state.currentDay,
      participantCount: existing.participant_count,
      preRebaseTotal: BigInt(existing.pre_rebase_total),
      targetTotal: BigInt(existing.target_total),
      rebaseMultiplier: existing.rebase_multiplier,
      postRebaseTotal,
    };
  } else {
    // First run. Compute fresh.
    preRebaseTotal = getTotalEarnedPool(db);
    participantCount = countActiveParticipants(db);

    if (preRebaseTotal === 0n || participantCount === 0) {
      setPhase(db, 'idle', nowSec);
      return null;
    }

    targetTotal = TARGET_EARNED_PER_PERSON * BigInt(participantCount);
  }

  // Set of accounts already rebased this day, so we skip them on resume.
  const alreadyRebased = transactionStore(db).findLogAccountIds(refId, 'rebase');

  // Rebase ALL accounts in a deterministic order (account_id ASC) so the dust
  // distribution can be computed identically by every node and on every resume.
  const accounts = getAllAccounts(db).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  runTransaction(db, () => {
    let postRebaseSum = 0n;
    const rebasedRows: Array<{ id: string; newEarned: bigint; newLocked: bigint }> = [];

    // On a crash-resume, already-rebased accounts must have their CURRENT
    // (post-crash) balances read back for the conservation accounting. Build
    // that lookup once, not once per account: the old code called
    // getAllAccounts(db).find(...) inside the loop, which is O(n^2) and turned
    // resume into minutes at 10k accounts and hours at 100k. Only built when a
    // resume actually happened, so the normal path pays nothing.
    const freshById =
      alreadyRebased.size > 0
        ? new Map(getAllAccounts(db).map((x) => [x.id, x]))
        : null;

    for (const acct of accounts) {
      if (alreadyRebased.has(acct.id)) {
        const fresh = freshById!.get(acct.id)!;
        postRebaseSum += fresh.earnedBalance + fresh.lockedBalance;
        continue;
      }

      // Direct rational rebase. Loses at most 1 storage unit per balance to
      // integer division â€” recovered below in the dust pass.
      const newEarned = preRebaseTotal === 0n ? 0n : (acct.earnedBalance * targetTotal) / preRebaseTotal;
      const newLocked = preRebaseTotal === 0n ? 0n : (acct.lockedBalance * targetTotal) / preRebaseTotal;

      if (acct.earnedBalance > 0n || newEarned !== acct.earnedBalance) {
        recordLog(db, acct.id, 'rebase', 'earned', newEarned - acct.earnedBalance, acct.earnedBalance, newEarned, refId, now);
        updateBalance(db, acct.id, 'earned_balance', newEarned);
      }
      if (acct.lockedBalance > 0n || newLocked !== acct.lockedBalance) {
        updateBalance(db, acct.id, 'locked_balance', newLocked);
      }

      rebasedRows.push({ id: acct.id, newEarned, newLocked });
      postRebaseSum += newEarned + newLocked;
    }

    // Court stakes are recorded as nominal amounts at filing/seating time and
    // are paid out of locked_balance, which the loop above just rescaled. Move
    // them by the same ratio, in the same transaction, or the verdict later
    // subtracts a figure that no longer matches what is locked â€” driving
    // balances negative when the multiplier is below 1, and stranding locked
    // value when it is above.
    //
    // A finished rebase returns early above, so this runs exactly once per
    // day, in the same transaction as the balance rescale it has to match.
    if (!existing) {
      rebaseCourtStakes(db, targetTotal, preRebaseTotal);
      // Vouch stakes sit in locked_balance too; same reason, same gate.
      rebaseVouchStakes(db, targetTotal, preRebaseTotal);
      // So do flag deposits (human/flags.ts). None before the proof-of-human rules.
      rebaseCaseDeposits(db, targetTotal, preRebaseTotal);
    }

    // Dust pass. Conservation requires sum == targetTotal. Distribute any
    // missing units one-at-a-time to accounts in the deterministic order,
    // preferring accounts with non-zero earned balance so we don't materialize
    // earned-out-of-thin-air for accounts that had nothing.
    let dust = targetTotal - postRebaseSum;
    if (dust > 0n) {
      for (const row of rebasedRows) {
        if (dust === 0n) break;
        if (row.newEarned === 0n) continue;
        const adjusted = row.newEarned + 1n;
        updateBalance(db, row.id, 'earned_balance', adjusted);
        recordLog(db, row.id, 'rebase', 'earned', 1n, row.newEarned, adjusted, `${refId}-dust`, now);
        row.newEarned = adjusted;
        dust -= 1n;
      }
    }
    // If we still have dust (e.g., zero non-zero earned holders), drop it. The
    // total stays internally consistent â€” only TARGET drift, no balance loss.

    // Snapshot for resume + audit. Inside the same transaction so either both
    // the balance updates and this row commit, or neither does.
    if (!existing) {
      db.prepare(
        `INSERT INTO rebase_events (day, participant_count, pre_rebase_total, target_total, rebase_multiplier, post_rebase_total)
         VALUES (?, ?, ?, ?, ?, '0')`
      ).run(
        state.currentDay,
        participantCount,
        preRebaseTotal.toString(),
        targetTotal.toString(),
        Number(targetTotal) / Number(preRebaseTotal),
      );
    }
  });

  // Update postRebaseTotal after commit (informational, not used by resume).
  const postRebaseTotal = getTotalEarnedPool(db);
  db.prepare(
    `UPDATE rebase_events SET post_rebase_total = ? WHERE day = ?`
  ).run(postRebaseTotal.toString(), state.currentDay);

  const multiplierFloat = preRebaseTotal === 0n ? 1 : Number(targetTotal) / Number(preRebaseTotal);

  const event: RebaseEvent = {
    day: state.currentDay,
    participantCount,
    preRebaseTotal,
    targetTotal,
    rebaseMultiplier: multiplierFloat,
    postRebaseTotal,
  };

  setPhase(db, 'idle', nowSec);
  return event;
}

// --------------- Day-cycle schedule (UTC-anchored) ---------------
//
// White paper schedule (and CLAUDE.md known-issue #23):
//   08:59 UTC (3:59 AM EST): runExpireAndRebase()
//     - Expires every account's unspent daily allocation.
//     - Applies the daily rebase to every Earned/Locked balance.
//     - Sets phase = 'between_cycles' (the "blackout minute").
//   09:00 UTC (4:00 AM EST): runMintAndAdvance()
//     - Advances currentDay (N -> N+1).
//     - Mints fresh allocations on the new day's refId.
//     - Sets phase = 'active'.
//
// Splitting these two operations is what gives us the blackout minute the
// white paper defines: a brief window where daily-point txs cannot land
// because every account's daily balances are zero. The phase guard in
// processTransaction enforces this.

// `blockTimestampSec` is the committing block's timestamp when the chain drives
// the cycle (applyChainDayCycle). Tag payouts stamp their ledger rows with it.
//
// `boundarySec` is the moment of the schedule this step stands for. One block
// can make up several missed days, so the block's own time does not say which
// day is ending; standing orders need to know.
export function runExpireAndRebase(db: DatabaseSync, blockTimestampSec?: number, boundarySec?: number, height?: number): RebaseEvent | null {
  finalizeDailyTags(db, blockTimestampSec); // pay supportive/ambient BEFORE expiry zeroes them
  // Court deadlines are not here: the on-chain court steps every block from
  // the block timestamp (court/sweep.ts, run by applyBlockOperations).
  //
  // The block's timestamp, not this computer's clock: a node replaying this
  // day boundary during catch-up sync must expire exactly what the live nodes
  // expired. The wall clock is only the fallback for the legacy timer path.
  const nowSec = blockTimestampSec ?? Math.floor(Date.now() / 1000);
  // The add chain (people/node-bonus.ts): the day's node bonus, then the
  // drawing from the miner pot, both before the rebase so what they pay is
  // rebased like all Earned points. Reviews, score fades and miner tiers are
  // gone with % human (docs/add-chain-plan.md).
  endOfDayPay(db, getCycleState(db).currentDay, nowSec, height ?? 0);
  // "Whatever is left at the end of the day" goes out before it would expire,
  // and arrives before the rebase.
  runStandingOrders(db, 'end', boundarySec ?? nowSec, nowSec);
  expireDaily(db, nowSec);                  // phase: expiring
  const event = rebase(db, nowSec);         // phase: rebasing
  rebalanceVouchLocks(db);                  // WP v2: percentage-based locks scale with balance
  setPhase(db, 'between_cycles', nowSec);   // blackout: daily-point txs blocked
  return event;
}

export function runMintAndAdvance(db: DatabaseSync, nowSec: number = Math.floor(Date.now() / 1000), boundarySec?: number): void {
  advanceDay(db);                   // currentDay++ inside same intent group
  mintDaily(db, nowSec);            // phase: minting, then active
  runStandingOrders(db, 'start', boundarySec ?? nowSec, nowSec);
}

// Combined: run the full cycle in one shot. Used by tests and by the
// catch-up path. In production runtime, use the two phased calls scheduled
// at 08:59 UTC and 09:00 UTC respectively.
export function runDayCycle(db: DatabaseSync): RebaseEvent | null {
  const event = runExpireAndRebase(db);
  runMintAndAdvance(db);
  return event;
}

// Resume after a crash. The chain drives the cycle (applyChainDayCycle), and
// it now runs inside the committing block's transaction, so a crash rolls the
// whole block back and the cycle can only rest in 'active', 'idle' or
// 'between_cycles'. 'between_cycles' is the ordinary blackout minute, not a
// crash state: the next block past the boundary mints. Resume must therefore
// do nothing for it. It used to mint at once, and since only
// applyChainDayCycle advances the schedule, the next block then expired,
// rebased and minted a second time: a node restarted during the blackout
// minute ran an extra day and split from the network.
//
// The mid-step phases can only come from a database written before the cycle
// joined the block transaction. For those, finish just the interrupted step,
// stamped with the newest block's timestamp, and leave scheduling to the next
// block, except after a mint, whose schedule advance belongs to the same step.
export function resumeCycle(db: DatabaseSync, blockTimestampSec?: number): RebaseEvent | null {
  const state = getCycleState(db);
  const nowSec = blockTimestampSec ?? Math.floor(Date.now() / 1000);

  switch (state.cyclePhase) {
    case 'idle':
    case 'active':
    case 'between_cycles':
      return null;

    case 'expiring':
      // Every step before the rebase is idempotent on its day refId.
      return runExpireAndRebase(db, nowSec);

    case 'rebasing': {
      // Rebase reuses the stored multiplier on resume.
      const e = rebase(db, nowSec);
      rebalanceVouchLocks(db);
      setPhase(db, 'between_cycles', nowSec);
      return e;
    }

    case 'minting': {
      // The day was already advanced; mintDaily skips accounts already credited.
      mintDaily(db, nowSec);
      const nextAt = getNextCycleAt(db);
      if (nextAt !== null && nowSec >= nextAt + 60) setNextCycleAt(db, nextAt + 86400, nowSec);
      return null;
    }

    default:
      return null;
  }
}

/** Phases that mean a cycle step was interrupted (see resumeCycle). */
export function isInterruptedCyclePhase(phase: CyclePhase): boolean {
  return phase === 'expiring' || phase === 'rebasing' || phase === 'minting';
}

// --------------- UTC scheduling helpers ---------------
//
// The cycle is anchored to a fixed global UTC clock (UTC-5, no DST shift).
// 3:59 AM EST = 08:59 UTC year-round. This is a protocol decision: every
// node, in every timezone, fires the cycle at the same instant.

const CYCLE_HOUR_UTC = 8;
const CYCLE_MINUTE_UTC = 59;

/** Returns the next 08:59 UTC strictly in the future, in unix seconds. */
export function nextCycleAtUtc(nowMs: number = Date.now()): number {
  const d = new Date(nowMs);
  // Build a candidate at 08:59:00 UTC of today.
  d.setUTCHours(CYCLE_HOUR_UTC, CYCLE_MINUTE_UTC, 0, 0);
  // If we've already passed today's window, jump to tomorrow.
  if (d.getTime() <= nowMs) d.setUTCDate(d.getUTCDate() + 1);
  return Math.floor(d.getTime() / 1000);
}

const NEXT_CYCLE_KEY = 'cycle.next_cycle_at_utc';

/** Persisted "when should the next runExpireAndRebase fire (unix sec UTC)." */
export function getNextCycleAt(db: DatabaseSync): number | null {
  const row = db.prepare(
    'SELECT value FROM protocol_params WHERE key = ?'
  ).get(NEXT_CYCLE_KEY) as { value: string } | undefined;
  return row ? parseInt(row.value, 10) : null;
}

export function setNextCycleAt(db: DatabaseSync, ts: number, nowSec: number = Math.floor(Date.now() / 1000)): void {
  const now = nowSec;
  db.prepare(
    `INSERT INTO protocol_params (key, value, updated_at, updated_by, signature)
     VALUES (?, ?, ?, NULL, NULL)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(NEXT_CYCLE_KEY, String(ts), now);
}

// --------------- Chain-driven day cycle ---------------
//
// A wall-clock timer firing the cycle at 08:59 / 09:00 UTC (the retired
// single-authority mode did this) does not work with more than one node:
// every validator has its own setTimeout, and they'd each apply the cycle to their local
// DB at slightly different points relative to other transactions, causing
// state divergence between validators.
//
// The fix is to drive the cycle off block timestamps instead of wall
// clocks. Every validator, after committing a block, runs the same pure
// predicate over (block.timestamp, cycleState, nextCycleAt) and applies
// the same cycle phase if it fires. Identical inputs â†’ identical
// post-state â†’ no divergence.
//
// The block timestamp is set by the proposer. Clock skew between
// validators is bounded by BFT consensus rules (proposers from divergent
// clocks would have their proposals rejected on timestamp grounds in a
// future hardening session); for now we trust block.timestamp as the
// canonical "time when this block landed."
//
// Predicates are split per phase so the catch-up logic naturally handles
// "blockchain was offline for 3 days" â€” each block whose timestamp
// crosses a UTC anchor advances the cycle by one phase, and the next
// block picks up the next phase. Eventually the chain catches up.

/**
 * Returns true iff a block with this timestamp should trigger the
 * 08:59 UTC expire+rebase phase: the cycle is currently in 'active' or
 * 'idle' (i.e. nothing is in flight) AND the block's timestamp has
 * reached or passed the scheduled anchor.
 */
export function shouldTriggerExpireAndRebase(
  blockTimestampSec: number,
  cyclePhase: CyclePhase,
  nextCycleAt: number,
): boolean {
  if (cyclePhase !== 'active' && cyclePhase !== 'idle') return false;
  return blockTimestampSec >= nextCycleAt;
}

/**
 * Returns true iff a block with this timestamp should trigger the
 * 09:00 UTC mint+advance phase: the cycle is currently parked in the
 * 'between_cycles' blackout AND the block's timestamp is at least 60
 * seconds past the original 08:59 anchor.
 *
 * Why 60s: the white paper's blackout minute. Daily-point txs are
 * blocked between expire+rebase and mint+advance.
 */
export function shouldTriggerMintAndAdvance(
  blockTimestampSec: number,
  cyclePhase: CyclePhase,
  nextCycleAt: number,
): boolean {
  if (cyclePhase !== 'between_cycles') return false;
  return blockTimestampSec >= nextCycleAt + 60;
}

/**
 * Apply the chain-driven day cycle for a freshly-committed block.
 *
 * Called from BftBlockProducer.onCommit after the block + cert have
 * landed. Reads the current cycle state, evaluates both predicates, and
 * fires whichever phases the block's timestamp has crossed.
 *
 * LOOPS until the predicates stop firing. This is what makes catch-up
 * work: if the chain was offline for 3 days, the first block back has
 * a timestamp far in the future of the stored nextCycleAt. The loop
 * applies expire+rebase for day N, mint+advance into day N+1, sets
 * nextCycleAt += 86400, then re-checks â€” and the predicate fires again
 * for day N+1. Eventually the chain has applied every missed day and
 * the loop exits.
 *
 * Each iteration is bounded by the existing pure cycle functions, all
 * of which are idempotent on their daily refIds. Returns the count of
 * phases fired, for telemetry.
 */
export function applyChainDayCycle(
  db: DatabaseSync,
  blockTimestampSec: number,
  height?: number,
): { expirePhasesRan: number; mintPhasesRan: number } {
  const initialNextAt = getNextCycleAt(db);

  // First-block bootstrap: anchor the schedule on the very first chain
  // tick rather than running the cycle immediately.
  if (initialNextAt === null) {
    setNextCycleAt(db, nextCycleAtUtc(blockTimestampSec * 1000), blockTimestampSec);
    return { expirePhasesRan: 0, mintPhasesRan: 0 };
  }

  let expirePhasesRan = 0;
  let mintPhasesRan = 0;

  // Bound the loop defensively. In normal operation it iterates once or
  // twice per block; even a 30-day downtime catch-up only takes 30
  // iterations. 1000 is "no-runaway" insurance against an unforeseen
  // bug that fails to advance the schedule.
  for (let guard = 0; guard < 1000; guard++) {
    const cycleState = getCycleState(db);
    const nextAt = getNextCycleAt(db);
    if (nextAt === null) break;

    if (shouldTriggerExpireAndRebase(blockTimestampSec, cycleState.cyclePhase, nextAt)) {
      runExpireAndRebase(db, blockTimestampSec, nextAt, height);
      expirePhasesRan++;
      continue;
    }

    if (shouldTriggerMintAndAdvance(blockTimestampSec, cycleState.cyclePhase, nextAt)) {
      runMintAndAdvance(db, blockTimestampSec, nextAt + 60);
      // Advance the schedule by 24h so the predicate fires correctly for
      // the next day.
      setNextCycleAt(db, nextAt + 86400, blockTimestampSec);
      mintPhasesRan++;
      continue;
    }

    // Neither predicate fires â€” caught up.
    break;
  }

  return { expirePhasesRan, mintPhasesRan };
}
