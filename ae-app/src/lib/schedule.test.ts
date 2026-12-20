import { describe, it, expect } from 'vitest';
import { dayOf, describeRule, formatDay, formatSchedule, isDue, nextDay, nextPayment, parseSchedule } from './schedule';
import type { RecurringTransferData } from './types';

// Noon EST on a date, so the network's day is that date.
const at = (date: string): number => Date.parse(`${date}T17:00:00Z`) / 1000;
const day = (date: string): number => dayOf(at(date));
const date = (d: number): string => new Date(d * 86_400_000).toISOString().slice(0, 10);

const row = (schedule: string, created: string, last: number | null = null): RecurringTransferData => ({
  id: 'r', from_id: 'me', to_id: 'you', amount: '100', point_type: 'earned', schedule,
  is_active: 1, created_at: at(created), last_executed_day: last,
});
const next = (schedule: string, from: string): string => date(nextDay(parseSchedule(schedule, 0)!, day(from)));

describe('the day a moment belongs to', () => {
  it('turns over at 4:00 AM EST, also in summer', () => {
    for (const d of ['2027-01-05', '2027-07-06']) {
      expect(date(dayOf(Date.parse(`${d}T08:59:59Z`) / 1000))).not.toBe(d);
      expect(date(dayOf(Date.parse(`${d}T09:00:00Z`) / 1000))).toBe(d);
    }
  });
});

describe('which days a schedule names', () => {
  it('every day and every Tuesday', () => {
    expect(next('daily', '2026-12-20')).toBe('2026-12-20');
    expect(next('weekly:2', '2026-12-20')).toBe('2026-12-22');
    expect(next('weekly:2', '2026-12-22')).toBe('2026-12-22');
  });

  it('the 1st Tuesday, also when the month starts on one', () => {
    expect(next('monthly-weekday:1:2', '2026-12-20')).toBe('2027-01-05');
    expect(next('monthly-weekday:1:2', '2027-01-06')).toBe('2027-02-02');
    expect(next('monthly-weekday:1:5', '2027-01-01')).toBe('2027-01-01'); // a Friday
    expect(next('monthly-weekday:1:5', '2027-01-02')).toBe('2027-02-05');
  });

  it('the last Friday, whether it is the 4th or the 5th', () => {
    expect(next('monthly-weekday:5:5', '2027-01-01')).toBe('2027-01-29');
    expect(next('monthly-weekday:5:5', '2027-02-01')).toBe('2027-02-26');
  });

  it('a date a short month does not have falls on its last day', () => {
    expect(next('monthly:31', '2027-02-01')).toBe('2027-02-28');
    expect(next('monthly:30', '2028-02-01')).toBe('2028-02-29');
    expect(next('monthly:15', '2027-02-16')).toBe('2027-03-15');
  });

  it('every rule finds a day from any start, for four years', () => {
    const all = ['daily', ...[0, 6].map((w) => `weekly:${w}`), ...[1, 29, 30, 31].map((d) => `monthly:${d}`),
      ...[1, 2, 3, 4, 5].flatMap((n) => [0, 1, 2, 3, 4, 5, 6].map((w) => `monthly-weekday:${n}:${w}`))];
    for (const s of all) {
      const rule = parseSchedule(s, 0)!;
      expect(formatSchedule(rule)).toBe(s);
      for (let d = day('2027-01-01'); d < day('2031-01-01'); d++) expect(nextDay(rule, d)).toBeGreaterThanOrEqual(d);
    }
  });

  it('old rows keep the day they were set up on', () => {
    expect(describeRule(parseSchedule('weekly', at('2026-12-20'))!)).toBe('Every Sunday');
    expect(describeRule(parseSchedule('monthly', at('2026-12-20'))!)).toBe('Every month on the 20th');
  });

  it('says it in words', () => {
    const say = (s: string) => describeRule(parseSchedule(s, 0)!);
    expect(['daily', 'weekly:2', 'monthly:22', 'monthly:11', 'monthly:31', 'monthly-weekday:1:2', 'monthly-weekday:5:5'].map(say)).toEqual([
      'Every day', 'Every Tuesday', 'Every month on the 22nd', 'Every month on the 11th',
      'Last day of every month', '1st Tuesday of every month', 'Last Friday of every month',
    ]);
    expect(formatDay(day('2027-01-05'), day('2026-12-20'))).toBe('Tue, Jan 5');
    expect(formatDay(day('2027-01-05'), day('2027-01-05'))).toBe('today');
  });
});

describe('whether a transfer is due', () => {
  // Chain day 7 is December 20, 2026.
  const due = (r: RecurringTransferData, on: string) => isDue(r, 7 + day(on) - day('2026-12-20'), day(on));

  it('a daily one is due once a day', () => {
    expect(due(row('daily', '2026-12-20'), '2026-12-20')).toBe(true);
    expect(due(row('daily', '2026-12-20', 7), '2026-12-20')).toBe(false);
    expect(due(row('daily', '2026-12-20', 7), '2026-12-21')).toBe(true);
  });

  it('a weekly one is not due every day (it was)', () => {
    const sent = row('weekly:2', '2026-12-20', 9); // sent on Tuesday the 22nd
    for (const d of ['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28']) expect(due(sent, d), d).toBe(false);
    expect(due(sent, '2026-12-29')).toBe(true);
  });

  it('the 1st Tuesday waits for it, and not for the one before it was set up', () => {
    const r = row('monthly-weekday:1:2', '2026-12-20');
    for (const d of ['2026-12-20', '2026-12-22', '2027-01-04']) expect(due(r, d), d).toBe(false);
    expect(due(r, '2027-01-05')).toBe(true);
  });

  it('a wallet that was closed on the day still sends it, once', () => {
    const r = row('monthly-weekday:1:2', '2026-12-20');
    expect(due(r, '2027-01-08')).toBe(true);
    expect(due(r, '2027-03-20')).toBe(true); // three missed days, one payment
    expect(due({ ...r, last_executed_day: 26 }, '2027-01-09')).toBe(false); // sent on the 8th
  });

  it('a schedule it does not know is never due', () => {
    for (const s of ['', 'yearly', 'weekly:7', 'weekly:', 'monthly:0', 'monthly:32', 'monthly-weekday:6:2', 'daily:1', 'weekly:2:3', 'weekly:1e0']) {
      expect(parseSchedule(s, 0), s).toBeNull();
      expect(due(row(s, '2026-12-20'), '2027-06-01'), s).toBe(false);
    }
  });

  it('names the next day', () => {
    const on = (r: RecurringTransferData) => date(nextPayment(r, 7, day('2026-12-20'))!);
    expect(on(row('daily', '2026-12-20'))).toBe('2026-12-20');
    expect(on(row('daily', '2026-12-20', 7))).toBe('2026-12-21');
    expect(on(row('monthly-weekday:1:2', '2026-12-20'))).toBe('2027-01-05');
    expect(nextPayment(row('yearly', '2026-12-20'), 7, day('2026-12-20'))).toBeNull();
  });
});
