// What the life-fingerprint reports say, in sentences a miner reads at a
// glance: each signal as a short sentence with its number. The pages lay these
// out; keeping the wording here lets it be tested and kept consistent.
//
// A sentence may name accounts (ids): the page shows each in full under it,
// with a link to its own report. `tone` marks a sentence that points toward one
// person behind two accounts ('signal') or toward two people ('apart').

import type { AccountInsights, InsightDays, LeadSignal, RingInsights } from './api';

export interface Line {
  text: string;
  ids?: string[];
  tone?: 'signal' | 'apart';
}

export const WINDOWS: InsightDays[] = [30, 90, 180];

/** "?days=" from a page address, or 90. */
export function daysFrom(search: string): InsightDays {
  const n = Number(new URLSearchParams(search).get('days'));
  return (WINDOWS as number[]).includes(n) ? (n as InsightDays) : 90;
}

/** A whole number with its noun: "1 account", "3 accounts". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

/** A share from 0 to 1 as a whole percent. */
export function pct(share: number | null | undefined): string {
  return `${Math.round((share ?? 0) * 100)}%`;
}

/** A length of time in words: "under a minute", "25 minutes", "2 hours 10 minutes", "3 days". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return 'under a minute';
  const minutes = Math.round(s / 60);
  if (minutes < 60) return count(minutes, 'minute');
  if (s < 2 * 86_400) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m === 0 ? count(h, 'hour') : `${count(h, 'hour')} ${count(m, 'minute')}`;
  }
  return count(Math.round(s / 86_400), 'day');
}

/** What chance would give: "almost none expected", "about 0.3 expected", "about 12 expected". */
export function expectedText(expected: number): string {
  if (expected < 0.05) return 'almost none expected';
  const shown = expected < 10 ? String(Math.round(expected * 10) / 10) : String(Math.round(expected));
  return `about ${shown} expected`;
}

function shortDate(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/** Who they pay and who pays them. */
export function moneyLines(r: AccountInsights): Line[] {
  const out: Line[] = [];
  if (r.sent.count === 0 && r.received.count === 0) return [{ text: 'No payments in or out.' }];
  out.push({ text: `Paid ${count(r.uniqueRecipients, 'account')} and was paid by ${r.uniqueSenders.toLocaleString('en-US')}.` });
  if (r.topRecipientId && r.top1RecipientShare !== null) {
    out.push({
      text: `Sent ${pct(r.top1RecipientShare)} of their daily points to one account.`,
      ids: [r.topRecipientId],
      tone: r.top1RecipientShare >= 0.5 ? 'signal' : undefined,
    });
    if (r.top5RecipientShare !== null && r.uniqueRecipients > 5) {
      out.push({ text: `Sent ${pct(r.top5RecipientShare)} of their daily points to their five biggest recipients.` });
    }
  }
  if (r.daysAllDailyToOne > 0) {
    out.push({
      text: `On ${count(r.daysAllDailyToOne, 'day')}, sent at least 90% of the day's 1,440 daily points to one account.`,
      ids: r.daysAllDailyToOneRecipientId ? [r.daysAllDailyToOneRecipientId] : undefined,
      tone: 'signal',
    });
  }
  if (r.reciprocalShare !== null && r.uniqueRecipients > 0) {
    const back = Math.round(r.reciprocalShare * r.uniqueRecipients);
    out.push({ text: `${back.toLocaleString('en-US')} of the ${count(r.uniqueRecipients, 'account')} they paid also paid them.` });
  }
  if (r.unusedDailyShare !== null) out.push({ text: `Let ${pct(r.unusedDailyShare)} of their daily points expire unspent.` });
  if (r.standingOrders.paying > 0 || r.standingOrders.receiving > 0) {
    out.push({
      text: `Pays ${count(r.standingOrders.paying, 'recurring transfer')} and receives ${r.standingOrders.receiving.toLocaleString('en-US')}. They count as money here, never as timing.`,
    });
  }
  return out;
}

/** When they send. Recurring transfers never count here. */
export function timingLines(r: AccountInsights): Line[] {
  const out: Line[] = [];
  if (r.timedSends === 0) {
    return [{ text: 'Sent no payments of their own, so there is no timing to show. Recurring transfers are left out: the network pays them all at the start of the day.' }];
  }
  out.push({ text: `Based on ${count(r.timedSends, 'payment')} they sent themselves. Recurring transfers are left out: the network pays them all at the start of the day.` });
  out.push({ text: `Sent payments on ${count(r.activeDays, 'day')} of the last ${r.asOf.days}.` });
  if (r.sendTimeSpreadMinutes !== null) {
    out.push({
      text: `Their send times spread over about ${duration(r.sendTimeSpreadMinutes * 60)} of the day. A script that always sends at the same time shows close to none.`,
      tone: r.sendTimeSpreadMinutes < 15 && r.timedSends >= 10 ? 'signal' : undefined,
    });
  }
  if (r.shareWithin10MinOfMint !== null) {
    out.push({
      text: `${pct(r.shareWithin10MinOfMint)} of their daily-point payments went out within 10 minutes of the daily points arriving.`,
      tone: r.shareWithin10MinOfMint >= 0.5 ? 'signal' : undefined,
    });
  }
  if (r.lastActivityAt) out.push({ text: `Last sent a payment on ${shortDate(r.lastActivityAt)}.` });
  return out;
}

/** In person, human tags and places. */
export function presenceLines(r: AccountInsights): Line[] {
  const out: Line[] = [];
  out.push({
    text: r.inPersonCount === 0
      ? 'No in-person payments.'
      : `Made or took ${count(r.inPersonCount, 'in-person payment')}, with ${count(r.inPersonCounterparties, 'person', 'different people')}.`,
  });
  out.push({
    text: r.humanTagsReceived === 0
      ? 'Nobody marked them as human when paying them.'
      : `Marked as human by ${count(r.uniqueTaggers, 'person', 'people')} (${count(r.humanTagsReceived, 'time')}).`,
  });
  if (r.humanTagsGiven > 0) out.push({ text: `Marked others as human ${count(r.humanTagsGiven, 'time')}.` });
  out.push({
    text: r.distinctSpaces === 0
      ? 'No time recorded in any place.'
      : `Spent time in ${count(r.distinctSpaces, 'place')}${r.cities > 0 ? ` in ${count(r.cities, 'city', 'cities')}` : ''}, ${pct(r.topSpaceShare)} of it in one place.`,
  });
  return out;
}

/** The accounts that feed this one. */
export function ringLines(r: RingInsights): Line[] {
  if (r.feederCount === 0) return [{ text: 'No account sends most of its daily points here.' }];
  const out: Line[] = [
    {
      text: `${count(r.feederCount, 'account sends', 'accounts send')} most of their daily points here: ${pct(r.feederShareOfInflow)} of everything this account received.`,
      tone: r.feederCount >= 5 ? 'signal' : undefined,
    },
  ];
  if (r.feedersCreatedWithinHours !== null) {
    out.push({ text: `They were opened within ${duration(r.feedersCreatedWithinHours * 3600)} of each other.` });
  }
  return out;
}

/** One tripped lead signal as a sentence. */
export function signalText(s: LeadSignal): string {
  switch (s.signal) {
    case 'directTransfer':
      return `Money went between them ${count(s.value, 'time')}`;
    case 'sharedRecipients':
      return `Paid ${count(s.value, 'of the same account', 'of the same accounts')} (${pct(s.ratio)} overlap)`;
    case 'createdClose':
      return `Opened ${duration(s.value)} apart`;
    case 'sameSpaceSameDay':
      return `At the same place on the same day ${count(s.value, 'time')}`;
    case 'nearSimultaneous':
      return `Sent within a minute of each other ${count(s.value, 'time')}, ${expectedText(s.expected ?? 0)}`;
    case 'sameWeeklyPattern':
      return `Send at the same hours of the week (${Math.round(s.value * 100)} out of 100 alike)`;
    case 'seenTogether':
      return `Paid the same person in person within 10 minutes ${count(s.value, 'time')}`;
    default:
      // A signal from an older node (reviews, vouches and evidence files are gone).
      return String((s as { signal: string }).signal);
  }
}

/** Rotate a UTC hour-of-week pattern into this computer's time zone (whole hours). */
export function toLocalWeek(utc: number[], offsetMinutes = -new Date().getTimezoneOffset()): number[] {
  const shift = Math.round(offsetMinutes / 60);
  return utc.map((_, i) => utc[(((i - shift) % 168) + 168) % 168]);
}
