// What an account held on each past day, read back from the balance log.
//
// There is no table of daily balances. The log (transaction_log) holds every
// change with the balance before it, so the balance at the end of a day is the
// one before the first change after that day. Read only: nothing here touches
// chain state, so it can change without a rules switch.
//
// Three things about the log decide how it has to be read:
//
//   - Order. Many changes carry the same second (every standing order pays in
//     one block), so rows are read in the order they were written (rowid),
//     never by time.
//   - Time. A payment's row carries the moment it was signed, which can fall
//     before a rebase that was applied ahead of it. A row therefore never
//     counts for an earlier day than the row before it.
//   - Meaning. A send, its fee and its burn are three rows about one change,
//     all with the same balances before and after. A burned stake and a court
//     fee came out of the locked balance: their before/after are not earned
//     balances.
import type { DatabaseSync } from 'node:sqlite';

/** A day starts at 08:59 UTC, when the daily points expire and the rebase runs. */
const DAY_START_SEC = 8 * 3600 + 59 * 60;
/** Days shown at most: about a year. */
const MAX_DAYS = 365;

const PART_OF_A_SEND = new Set(['fee', 'burn_unverified']);
const OUT_OF_LOCKED = new Set(['vouch_burn', 'court_burn', 'court_fee_to_fee_pool']);

export function historyDay(timestampSec: number): number {
  return Math.floor((timestampSec - DAY_START_SEC) / 86_400);
}

/** The calendar date most of that day falls on, as YYYY-MM-DD. */
export function historyDate(day: number): string {
  return new Date((DAY_START_SEC + day * 86_400 + 43_200) * 1000).toISOString().slice(0, 10);
}

function firstDay(createdAt: number, today: number): number {
  return Math.min(today, Math.max(historyDay(createdAt), today - (MAX_DAYS - 1)));
}

export interface BalanceDay {
  day: number;
  date: string;
  /** Earned points when the day started and when it ended (now, for today). */
  start: bigint;
  end: bigint;
  /** What moved it, one entry per kind, signed. Always adds up to end - start. */
  changes: Array<{ type: string; amount: bigint }>;
}

/** An account's earned points day by day, oldest first, today last. */
export function balanceHistory(
  db: DatabaseSync,
  account: { id: string; earnedBalance: bigint; createdAt: number },
  nowSec: number,
): BalanceDay[] {
  const rows = db
    .prepare(
      `SELECT change_type, balance_before, balance_after, timestamp FROM transaction_log
        WHERE account_id = ? AND point_type = 'earned' ORDER BY rowid`,
    )
    .all(account.id) as Array<{ change_type: string; balance_before: string; balance_after: string; timestamp: number }>;

  const today = historyDay(nowSec);
  const byDay = new Map<number, { start: bigint; changes: Map<string, bigint> }>();
  let day = -Infinity;
  for (const r of rows) {
    if (PART_OF_A_SEND.has(r.change_type) || OUT_OF_LOCKED.has(r.change_type)) continue;
    day = Math.min(today, Math.max(day, historyDay(r.timestamp)));
    const before = BigInt(r.balance_before);
    let d = byDay.get(day);
    if (!d) byDay.set(day, (d = { start: before, changes: new Map() }));
    d.changes.set(r.change_type, (d.changes.get(r.change_type) ?? 0n) + BigInt(r.balance_after) - before);
  }

  const days: BalanceDay[] = [];
  let end = account.earnedBalance;
  for (let k = today; k >= firstDay(account.createdAt, today); k--) {
    const d = byDay.get(k);
    const start = d?.start ?? end;
    const changes = [...(d?.changes ?? [])].filter(([, amount]) => amount !== 0n).map(([type, amount]) => ({ type, amount }));
    // Payments older than the node keeps are trimmed from the log. The balances
    // still hold; what is missing is named rather than left out.
    const missing = end - start - changes.reduce((sum, c) => sum + c.amount, 0n);
    if (missing !== 0n) changes.push({ type: 'other', amount: missing });
    days.push({ day: k, date: historyDate(k), start, end, changes });
    end = start;
  }
  return days.reverse();
}

export interface ShareDay {
  day: number;
  date: string;
  percentOfEconomy: number;
}

/**
 * An account's part of everyone's earned and locked points day by day, oldest
 * first. Walks the whole log back from the balances of now, once.
 *
 * Locked balances have no rows of their own: a lock and an unlock show in the
 * earned ones, and a rebase scales locked points without a row, so that is
 * undone with the day's own ratio (rebase_events). A stake lost in court goes
 * to the other side without a row on the loser, so for the days that case was
 * open the loser's share leaves the stake out.
 */
export function shareHistory(db: DatabaseSync, account: { id: string; createdAt: number }, nowSec: number): ShareDay[] {
  const today = historyDay(nowSec);
  const state = new Map<string, { earned: bigint; locked: bigint }>();
  for (const a of db.prepare('SELECT id, earned_balance, locked_balance FROM accounts').all() as Array<{
    id: string;
    earned_balance: string;
    locked_balance: string;
  }>) {
    state.set(a.id, { earned: BigInt(a.earned_balance), locked: BigInt(a.locked_balance) });
  }
  const rebases = new Map(
    (
      db.prepare('SELECT day, pre_rebase_total, target_total FROM rebase_events').all() as Array<{
        day: number;
        pre_rebase_total: string;
        target_total: string;
      }>
    ).map((r) => [`rebase-day-${r.day}`, { before: BigInt(r.pre_rebase_total), after: BigInt(r.target_total) }]),
  );
  const rows = db
    .prepare(
      `SELECT account_id, change_type, amount, balance_before, reference_id, timestamp FROM transaction_log
        WHERE point_type = 'earned' ORDER BY rowid`,
    )
    .all() as Array<{ account_id: string; change_type: string; amount: string; balance_before: string; reference_id: string; timestamp: number }>;
  const dayOf: number[] = [];
  let latest = -Infinity;
  for (const r of rows) dayOf.push((latest = Math.min(today, Math.max(latest, historyDay(r.timestamp)))));

  const share = (): number => {
    let total = 0n;
    for (const b of state.values()) total += b.earned + b.locked;
    const mine = state.get(account.id);
    // Eight digits: a small share still moves from day to day.
    return total > 0n && mine ? Number(((mine.earned + mine.locked) * 100_000_000n) / total) / 1_000_000 : 0;
  };

  const days: ShareDay[] = [];
  let i = rows.length - 1;
  for (let k = today; k >= firstDay(account.createdAt, today); k--) {
    days.push({ day: k, date: historyDate(k), percentOfEconomy: share() });
    for (; i >= 0 && dayOf[i] === k; i--) {
      const r = rows[i];
      const b = state.get(r.account_id);
      if (!b || PART_OF_A_SEND.has(r.change_type)) continue;
      const amount = BigInt(r.amount);
      if (OUT_OF_LOCKED.has(r.change_type)) {
        b.locked += amount;
        continue;
      }
      b.earned = BigInt(r.balance_before);
      if (r.change_type === 'vouch_lock') b.locked = b.locked > amount ? b.locked - amount : 0n;
      else if (r.change_type === 'vouch_unlock') b.locked += amount;
      else if (r.change_type === 'rebase') {
        // One ratio for everybody, undone once, at the rebase's last row.
        const ratio = rebases.get(r.reference_id);
        if (ratio && ratio.after > 0n) {
          for (const s of state.values()) s.locked = (s.locked * ratio.before + ratio.after - 1n) / ratio.after;
          rebases.delete(r.reference_id);
        }
      }
    }
  }
  return days.reverse();
}
