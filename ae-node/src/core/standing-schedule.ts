// Which days a standing order pays on. Same rules, and the same strings, as the
// wallet's picker (ae-app/src/lib/schedule.ts; tests/standing-orders.test.ts
// runs both over several years of days):
//
//   daily                  every day
//   weekly:2               every Tuesday (0 = Sunday)
//   monthly:15             the 15th; 29 to 31 mean the last day of a shorter month
//   monthly-weekday:1:2    the 1st Tuesday; 5 means the last one
//
// Days are the network's: a new one starts at 4:00 AM EST (09:00 UTC) all year.
// They are whole days since 1970, so no computer's time zone can shift them.

const DAY_SEC = 86_400;
const DAY_START_SEC = 9 * 3600;

/** The network's day a moment falls in. */
export const dayOf = (sec: number): number => Math.floor((sec - DAY_START_SEC) / DAY_SEC);

/** The latest moment up to `sec` at which standing orders pay: 4:00 AM EST, or 3:59 AM for what is left of a day. */
export function lastPayMoment(sec: number): number {
  const start = dayOf(sec) * DAY_SEC + DAY_START_SEC;
  const end = start + DAY_SEC - 60;
  return sec >= end ? end : start;
}

// One spelling per schedule: the text is signed, and stored as signed.
const DAILY = /^daily$/;
const WEEKLY = /^weekly:([0-6])$/;
const MONTHLY = /^monthly:([1-9]|[12][0-9]|3[01])$/;
const MONTHLY_WEEKDAY = /^monthly-weekday:([1-5]):([0-6])$/;

/** Does `schedule` name `day`? Null when it is not a schedule. */
export function schedulePays(schedule: string, day: number): boolean | null {
  if (DAILY.test(schedule)) return true;
  const d = new Date(day * DAY_SEC * 1000);
  const weekday = d.getUTCDay();
  const date = d.getUTCDate();
  const monthLength = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  let m = WEEKLY.exec(schedule);
  if (m) return weekday === Number(m[1]);
  m = MONTHLY.exec(schedule);
  if (m) return date === Math.min(Number(m[1]), monthLength);
  m = MONTHLY_WEEKDAY.exec(schedule);
  if (!m) return null;
  if (weekday !== Number(m[2])) return false;
  return m[1] === '5' ? date + 7 > monthLength : Math.ceil(date / 7) === Number(m[1]);
}

export const isSchedule = (schedule: unknown): schedule is string =>
  typeof schedule === 'string' && schedulePays(schedule, 0) !== null;
