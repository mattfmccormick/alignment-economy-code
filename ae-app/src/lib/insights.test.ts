import { describe, it, expect } from 'vitest';
import type { LeadSignal, RingInsights } from './api';
import { BOB, accountInsights } from './insights.fixtures';
import {
  count,
  daysFrom,
  duration,
  expectedText,
  moneyLines,
  pct,
  presenceLines,
  ringLines,
  signalText,
  timingLines,
  toLocalWeek,
} from './insights';

// The reports speak in short sentences with their numbers, so a miner who is
// not technical can read them. These pin the wording of the signals that matter
// most, and that no sentence carries an em dash.

const texts = (lines: Array<{ text: string }>) => lines.map((l) => l.text);

const ALL_SIGNALS: LeadSignal[] = [
  { signal: 'directTransfer', value: 3 },
  { signal: 'sharedRecipients', value: 6, ratio: 0.75 },
  { signal: 'createdClose', value: 7200 },
  { signal: 'sameSpaceSameDay', value: 14 },
  { signal: 'nearSimultaneous', value: 4, expected: 1 },
  { signal: 'sameWeeklyPattern', value: 0.91 },
  { signal: 'seenTogether', value: 1 },
];
const signalsForAll = () => ALL_SIGNALS.map(signalText);

describe('report sentences', () => {
  it('says the numbers in words', () => {
    expect(count(1, 'account')).toBe('1 account');
    expect(count(3, 'account')).toBe('3 accounts');
    expect(count(2, 'person', 'people')).toBe('2 people');
    expect(pct(0.9722)).toBe('97%');
    expect(duration(20)).toBe('under a minute');
    expect(duration(25 * 60)).toBe('25 minutes');
    expect(duration(2 * 3600 + 600)).toBe('2 hours 10 minutes');
    expect(duration(3 * 86_400)).toBe('3 days');
    expect(expectedText(1)).toBe('about 1 expected');
    expect(expectedText(0.31)).toBe('about 0.3 expected');
    expect(expectedText(0.01)).toBe('almost none expected');
    expect(daysFrom('?days=30')).toBe(30);
    expect(daysFrom('?days=7')).toBe(90);
  });

  it('a feeder reads as most of its daily points to one account, by script', () => {
    const r = accountInsights();
    const money = moneyLines(r);
    expect(money).toContainEqual({ text: 'Sent 97% of their daily points to one account.', ids: [BOB], tone: 'signal' });
    expect(texts(money)).toContain("On 10 days, sent at least 90% of the day's 1,440 daily points to one account.");
    expect(texts(money)).toContain('Pays 1 recurring transfer and receives 0. They count as money here, never as timing.');
    const timing = timingLines(r);
    expect(texts(timing)[0]).toBe('Based on 15 payments they sent themselves. Recurring transfers are left out: the network pays them all at the start of the day.');
    expect(timing.find((l) => l.text.startsWith('100% of their daily-point payments'))?.tone).toBe('signal');
  });

  it('an account that signed nothing has no timing, and says why', () => {
    expect(texts(timingLines(accountInsights({ timedSends: 0 })))[0]).toMatch(/^Sent no payments of their own/);
  });

  it('says when there were no in-person payments', () => {
    expect(texts(presenceLines(accountInsights()))).toContain('No in-person payments.');
  });

  it('a ring says how many feed it and how close together they were opened', () => {
    const ring: RingInsights = {
      collector: accountInsights().account,
      asOf: accountInsights().asOf,
      inflow: { count: 120, amount: '1' },
      feeders: [],
      feederCount: 6,
      feederShareOfInflow: 0.99,
      feedersCreatedWithinHours: 1.7,
    };
    const lines = ringLines(ring);
    expect(lines[0]).toEqual({ text: '6 accounts send most of their daily points here: 99% of everything this account received.', tone: 'signal' });
    expect(texts(lines)).toContain('They were opened within 1 hour 42 minutes of each other.');
    expect(lines).toHaveLength(2);
  });

  it('every lead signal has a sentence', () => {
    expect(signalsForAll()).toEqual([
      'Money went between them 3 times',
      'Paid 6 of the same accounts (75% overlap)',
      'Opened 2 hours apart',
      'At the same place on the same day 14 times',
      'Sent within a minute of each other 4 times, about 1 expected',
      'Send at the same hours of the week (91 out of 100 alike)',
      'Paid the same person in person within 10 minutes 1 time',
    ]);
    // A signal an older node still sends (reviews, vouches, evidence files) shows by its name, never blank.
    expect(signalText({ signal: 'sharedReviewers', value: 1 } as unknown as LeadSignal)).toBe('sharedReviewers');
  });

  it('never writes an em dash', () => {
    const every = [
      ...moneyLines(accountInsights()),
      ...timingLines(accountInsights()),
      ...presenceLines(accountInsights()),
      ...signalsForAll().map((text) => ({ text })),
    ];
    expect(every.filter((l) => l.text.includes('\u2014'))).toEqual([]);
  });

  it('turns the UTC week into this computer\'s time zone', () => {
    const utc = new Array(168).fill(0);
    utc[5] = 7; // Sunday 05:00 UTC
    const eastern = toLocalWeek(utc, -300);
    expect(eastern[0]).toBe(7); // Sunday midnight, Eastern
    expect(toLocalWeek(utc, 0)).toEqual(utc);
    const tokyo = toLocalWeek(utc, 540);
    expect(tokyo[14]).toBe(7);
  });
});
