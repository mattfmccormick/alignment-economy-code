// Sample reports for the Mining tests (insights.test.ts and the Report and
// Leads page tests): a feeder-like account.

import type { AccountInsights } from './api';

export const ALICE = 'a'.repeat(40);
export const BOB = 'b'.repeat(40);
export const MINER = 'c'.repeat(40);

export function accountInsights(over: Partial<AccountInsights> = {}): AccountInsights {
  return {
    account: { id: ALICE, type: 'individual', percentHuman: 100, isActive: true, createdAt: 1_797_000_000, isMiner: false },
    asOf: { height: 100, timestamp: 1_798_000_000, days: 90, from: 1_790_224_000, to: 1_798_000_000 },
    ageDays: 12,
    activeDays: 10,
    lastActivityAt: 1_797_990_000,
    sent: { count: 20, amount: '2880000000000', daily: '2800000000000' },
    received: { count: 1, amount: '10000000000' },
    uniqueRecipients: 2,
    uniqueSenders: 1,
    top1RecipientShare: 0.9722,
    top5RecipientShare: 1,
    topRecipientId: BOB,
    reciprocalShare: 0.5,
    daysAllDailyToOne: 10,
    daysAllDailyToOneRecipientId: BOB,
    standingOrders: { paying: 1, receiving: 0 },
    standingPayments: { sent: 5, received: 0 },
    inPersonCount: 0,
    inPersonCounterparties: 0,
    humanTagsReceived: 0,
    uniqueTaggers: 0,
    humanTagsGiven: 0,
    timedSends: 15,
    hourOfWeek: new Array(168).fill(0),
    sendTimeSpreadMinutes: 3,
    shareWithin10MinOfMint: 1,
    unusedDailyShare: 0.02,
    distinctSpaces: 0,
    topSpaceShare: null,
    cities: 0,
    ...over,
  };
}
