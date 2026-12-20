import type { RecurringTransferData } from './types';

// When a recurring transfer goes out.
//
// The schedule is stored on the row as one string:
//   daily                  every day
//   weekly:2               every Tuesday (0 = Sunday)
//   monthly:15             the 15th; 29 to 31 mean the last day of a shorter month
//   monthly-weekday:1:2    the 1st Tuesday; 5 means the last one
// Rows from before December 2026 say just "weekly" or "monthly". They repeat the
// day they were set up on.
//
// Days are the network's: a new one starts at 4:00 AM EST (09:00 UTC) all year.
// They are counted as whole days since 1970 so no time zone can shift them.

export type Rule =
  | { every: 'day' }
  | { every: 'week'; weekday: number }
  | { every: 'month'; date: number }
  | { every: 'month-weekday'; nth: number; weekday: number };

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** `date: 31` is the last day of every month, `nth: 5` the last of that weekday. */
export const LAST_DATE = 31;
export const LAST_NTH = 5;

const DAY_SEC = 86_400;
const DAY_START_SEC = 9 * 3600;
/** The longest wait between two payments is 35 days (a 5th-week "last Tuesday"). */
const LONGEST_GAP = 40;

/** The network's day a moment falls in. */
export const dayOf = (sec: number): number => Math.floor((sec - DAY_START_SEC) / DAY_SEC);
/** How far into its day a moment is, in seconds. */
export const secondsIntoDay = (sec: number): number => sec - DAY_START_SEC - dayOf(sec) * DAY_SEC;

function calendar(day: number): { weekday: number; date: number; length: number } {
  const d = new Date(day * DAY_SEC * 1000);
  return {
    weekday: d.getUTCDay(),
    date: d.getUTCDate(),
    length: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(),
  };
}

const within = (n: number, low: number, high: number): boolean => Number.isInteger(n) && n >= low && n <= high;

/** Null for a schedule this wallet does not know: it must never guess when to move money. */
export function parseSchedule(schedule: string, createdAtSec: number): Rule | null {
  const [kind, ...rest] = schedule.split(':');
  const n = rest.map((r) => (/^\d+$/.test(r) ? Number(r) : NaN));
  const created = calendar(dayOf(createdAtSec));
  if (kind === 'daily' && n.length === 0) return { every: 'day' };
  if (kind === 'weekly' && n.length === 0) return { every: 'week', weekday: created.weekday };
  if (kind === 'weekly' && n.length === 1 && within(n[0], 0, 6)) return { every: 'week', weekday: n[0] };
  if (kind === 'monthly' && n.length === 0) return { every: 'month', date: created.date };
  if (kind === 'monthly' && n.length === 1 && within(n[0], 1, LAST_DATE)) return { every: 'month', date: n[0] };
  if (kind === 'monthly-weekday' && n.length === 2 && within(n[0], 1, LAST_NTH) && within(n[1], 0, 6)) {
    return { every: 'month-weekday', nth: n[0], weekday: n[1] };
  }
  return null;
}

export function formatSchedule(rule: Rule): string {
  if (rule.every === 'day') return 'daily';
  if (rule.every === 'week') return `weekly:${rule.weekday}`;
  if (rule.every === 'month') return `monthly:${rule.date}`;
  return `monthly-weekday:${rule.nth}:${rule.weekday}`;
}

export function ordinal(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

export function describeRule(rule: Rule): string {
  if (rule.every === 'day') return 'Every day';
  if (rule.every === 'week') return `Every ${WEEKDAYS[rule.weekday]}`;
  if (rule.every === 'month') return rule.date === LAST_DATE ? 'Last day of every month' : `Every month on the ${ordinal(rule.date)}`;
  return `${rule.nth === LAST_NTH ? 'Last' : ordinal(rule.nth)} ${WEEKDAYS[rule.weekday]} of every month`;
}

/** Does the rule name this day? */
export function falls(rule: Rule, day: number): boolean {
  if (rule.every === 'day') return true;
  const c = calendar(day);
  if (rule.every === 'week') return c.weekday === rule.weekday;
  if (rule.every === 'month') return c.date === Math.min(rule.date, c.length);
  if (c.weekday !== rule.weekday) return false;
  return rule.nth === LAST_NTH ? c.date + 7 > c.length : Math.ceil(c.date / 7) === rule.nth;
}

/** The first day from `day` on that the rule names. */
export function nextDay(rule: Rule, day: number): number {
  for (let d = day; d <= day + LONGEST_GAP; d++) if (falls(rule, d)) return d;
  throw new Error('no such day'); // every rule names a day at least every 35 days
}

/**
 * Whether the transfer should go out now: a day it names has come since it was
 * set up and since it last went out. A wallet that was closed on the day sends
 * it when it is opened next. Several missed days are still one payment.
 *
 * `last_executed_day` counts the chain's days, so it is turned into a date by
 * how many chain days ago it was.
 */
export function isDue(t: RecurringTransferData, currentDay: number, today: number): boolean {
  const rule = parseSchedule(t.schedule, t.created_at);
  if (!rule) return false;
  const settled = settledThrough(t, currentDay, today);
  for (let d = today; d > settled && d > today - LONGEST_GAP; d--) if (falls(rule, d)) return true;
  return false;
}

/** The last day there is nothing left to pay for. */
function settledThrough(t: RecurringTransferData, currentDay: number, today: number): number {
  const beforeItExisted = dayOf(t.created_at) - 1;
  if (t.last_executed_day == null) return beforeItExisted;
  return Math.max(beforeItExisted, today - (currentDay - t.last_executed_day));
}

/** The day the transfer goes out next, today included. Null for an unknown schedule. */
export function nextPayment(t: RecurringTransferData, currentDay: number, today: number): number | null {
  const rule = parseSchedule(t.schedule, t.created_at);
  if (!rule) return null;
  if (isDue(t, currentDay, today)) return today;
  return nextDay(rule, Math.max(today, settledThrough(t, currentDay, today)) + 1);
}

/** "Tue, Jan 5", or "today". */
export function formatDay(day: number, today: number): string {
  if (day === today) return 'today';
  return new Date(day * DAY_SEC * 1000).toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  });
}
