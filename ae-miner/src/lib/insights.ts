// What the life-fingerprint reports say, in sentences a miner reads at a
// glance: each signal as a short sentence with its number. The pages lay these
// out; keeping the wording here lets it be tested and kept consistent.
//
// A sentence may name accounts (ids): the page shows each in full under it,
// with a link to its own report. `tone` marks a sentence that points toward one
// person behind two accounts ('signal') or toward two people ('apart').

import type { AccountInsights, InsightDays, LeadSignal, PairInsights, RingInsights } from './api';
import { displayPoints } from './formatting';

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

/** Proving human, vouches, age and court cases. */
export function trustLines(r: AccountInsights): Line[] {
  const out: Line[] = [];
  out.push({ text: `Opened ${count(r.ageDays, 'day')} ago, on ${shortDate(r.account.createdAt)}.` });
  if (r.panels === 0) out.push({ text: 'Never asked for a review to Prove Human.' });
  else {
    const reviewers = [...new Set(r.reviewers.map((x) => x.accountId))];
    out.push({
      text: `Asked for ${count(r.panels, 'review')} to Prove Human, scored by ${count(reviewers.length, 'miner')}${reviewers.length ? ':' : '.'}`,
      ids: reviewers,
    });
  }
  out.push({ text: `Vouched for by ${count(r.vouchesReceived, 'account')}. Vouches for ${count(r.vouchesGiven, 'account')}.` });
  if (r.flags.length === 0) out.push({ text: 'No court case names this account.' });
  for (const f of r.flags) {
    const what = f.caseType === 'duplicate_account' ? 'a second account' : 'not human';
    const where = f.role === 'defendant' ? 'Taken to court as' : 'Named in a court case as the other account, for';
    out.push({ text: `${where} ${what} on ${shortDate(f.filedAt)}: ${f.open ? 'still open' : `closed${f.outcome ? ` (${f.outcome.replace(/_/g, ' ')})` : ''}`}.`, tone: f.open ? 'signal' : undefined });
  }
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
  for (const s of r.feedersShareReviewer) {
    out.push({ text: `One miner scored ${s.feeders.toLocaleString('en-US')} of them:`, ids: [s.accountId] });
  }
  return out;
}

/** Everything two accounts have in common, in the order a miner weighs it. */
export function pairLines(r: PairInsights): Array<{ title: string; lines: Line[] }> {
  const sentence = (n: number, amount: string, share: number | null, from: string, to: string) =>
    n === 0 ? `${from} sent ${to} nothing.` : `${from} sent ${to} ${displayPoints(amount)} points in ${count(n, 'payment')} (${pct(share)} of what ${from} sent).`;
  const union = (o: PairInsights['sharedRecipients']) => o.aCount + o.bCount - o.count;

  const money: Line[] = [
    { text: sentence(r.aToB.count, r.aToB.amount, r.shareOfOutflow.a, 'A', 'B'), tone: r.aToB.count > 0 ? 'signal' : undefined },
    { text: sentence(r.bToA.count, r.bToA.amount, r.shareOfOutflow.b, 'B', 'A'), tone: r.bToA.count > 0 ? 'signal' : undefined },
    {
      text: r.sharedRecipients.count === 0
        ? 'They paid none of the same accounts.'
        : `Paid ${count(r.sharedRecipients.count, 'of the same account', 'of the same accounts')} (${r.sharedRecipients.count} of the ${union(r.sharedRecipients)} either one paid, ${pct(r.sharedRecipients.overlapRatio)}).`,
      tone: r.sharedRecipients.count >= 5 && (r.sharedRecipients.overlapRatio ?? 0) >= 0.5 ? 'signal' : undefined,
    },
    {
      text: r.sharedSenders.count === 0
        ? 'None of the same accounts paid them both.'
        : `Were paid by ${count(r.sharedSenders.count, 'of the same account', 'of the same accounts')} (${pct(r.sharedSenders.overlapRatio)} of everyone who paid either one).`,
    },
  ];

  const timing: Line[] = [
    { text: `Based on ${count(r.timedSends.a, 'payment')} A sent and ${count(r.timedSends.b, 'payment')} B sent themselves. Recurring transfers are left out.` },
    {
      text: r.nearSimultaneous === 0
        ? `Never sent within a minute of each other (${expectedText(r.expectedNearSimultaneous)}).`
        : `Sent within a minute of each other ${count(r.nearSimultaneous, 'time')}, ${expectedText(r.expectedNearSimultaneous)}.`,
      tone: r.nearSimultaneous >= 3 && r.nearSimultaneous >= 3 * r.expectedNearSimultaneous ? 'signal' : undefined,
    },
    {
      text: r.hourOfWeekCorrelation === null
        ? 'Too few payments to compare their weekly pattern.'
        : r.hourOfWeekCorrelation <= 0
          ? 'Their weekly sending patterns are not alike: they send at different hours.'
          : `How alike their weekly sending pattern is: ${Math.round(r.hourOfWeekCorrelation * 100)} out of 100.`,
      tone: r.hourOfWeekCorrelation !== null && r.hourOfWeekCorrelation >= 0.8 && Math.min(r.timedSends.a, r.timedSends.b) >= 10 ? 'signal' : undefined,
    },
  ];

  const inPerson: Line[] = [
    r.seenApart > 0
      ? { text: `Seen apart ${count(r.seenApart, 'time')}: paid in person at two different places within 10 minutes of each other. One person cannot be in two places.`, tone: 'apart' }
      : { text: 'Never seen apart (paying in person at two different places within 10 minutes).' },
    {
      text: r.seenTogether === 0 ? 'Never paid the same person in person within 10 minutes of each other.' : `Paid the same person in person within 10 minutes of each other ${count(r.seenTogether, 'time')}.`,
      tone: r.seenTogether > 0 ? 'signal' : undefined,
    },
  ];

  const trust: Line[] = [
    { text: `Opened ${duration(r.createdGapSeconds)} apart.`, tone: r.createdGapSeconds <= 86_400 ? 'signal' : undefined },
    r.sharedReviewers.length === 0
      ? { text: 'No miner scored both.' }
      : { text: `Scored by ${count(r.sharedReviewers.length, 'of the same miner', 'of the same miners')}:`, ids: r.sharedReviewers, tone: 'signal' },
    r.sharedVouchers.length === 0
      ? { text: 'Nobody vouches for both.' }
      : { text: `Vouched for by ${count(r.sharedVouchers.length, 'of the same account', 'of the same accounts')}:`, ids: r.sharedVouchers, tone: 'signal' },
    { text: r.vouchEachOther ? 'One vouches for the other.' : 'Neither vouches for the other.', tone: r.vouchEachOther ? 'signal' : undefined },
    {
      text: r.sharedEvidenceFile === 0 ? 'No evidence file in common.' : `Used ${count(r.sharedEvidenceFile, 'of the same evidence file', 'of the same evidence files')} to Prove Human.`,
      tone: r.sharedEvidenceFile > 0 ? 'signal' : undefined,
    },
    {
      text: r.sharedSpaces === 0
        ? 'Spent time in none of the same places.'
        : `Spent time in ${count(r.sharedSpaces, 'of the same place', 'of the same places')}, at the same place on the same day ${count(r.sameSpaceSameDay, 'time')}.`,
      tone: r.sameSpaceSameDay > 0 ? 'signal' : undefined,
    },
  ];

  return [
    { title: 'Money', lines: money },
    { title: 'Timing', lines: timing },
    { title: 'In person', lines: inPerson },
    { title: 'Proving human, vouches and places', lines: trust },
  ];
}

/** One tripped lead signal as a sentence. */
export function signalText(s: LeadSignal): string {
  switch (s.signal) {
    case 'directTransfer':
      return `Money went between them ${count(s.value, 'time')}`;
    case 'sharedRecipients':
      return `Paid ${count(s.value, 'of the same account', 'of the same accounts')} (${pct(s.ratio)} overlap)`;
    case 'sharedReviewers':
      return s.value === 1 ? 'Scored by the same miner' : `Scored by ${s.value} of the same miners`;
    case 'createdClose':
      return `Opened ${duration(s.value)} apart`;
    case 'vouchEachOther':
      return 'One vouches for the other';
    case 'sharedVouchers':
      return s.value === 1 ? 'Vouched for by the same account' : `Vouched for by ${s.value} of the same accounts`;
    case 'sharedEvidenceFile':
      return s.value === 1 ? 'Used the same evidence file' : `Used ${s.value} of the same evidence files`;
    case 'sameSpaceSameDay':
      return `At the same place on the same day ${count(s.value, 'time')}`;
    case 'nearSimultaneous':
      return `Sent within a minute of each other ${count(s.value, 'time')}, ${expectedText(s.expected ?? 0)}`;
    case 'sameWeeklyPattern':
      return `Send at the same hours of the week (${Math.round(s.value * 100)} out of 100 alike)`;
    case 'seenTogether':
      return `Paid the same person in person within 10 minutes ${count(s.value, 'time')}`;
  }
}

/** Rotate a UTC hour-of-week pattern into this computer's time zone (whole hours). */
export function toLocalWeek(utc: number[], offsetMinutes = -new Date().getTimezoneOffset()): number[] {
  const shift = Math.round(offsetMinutes / 60);
  return utc.map((_, i) => utc[(((i - shift) % 168) + 168) % 168]);
}
