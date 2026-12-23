// Sample reports for the miner app's tests (insights.test.ts and the Report,
// Compare and Leads page tests): a feeder-like account and a same-person pair.

import type { AccountInsights, PairInsights } from './api';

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
    panels: 1,
    reviewers: [{ accountId: MINER, panelId: 'p1', score: 100, scoredAt: 1_797_100_000 }],
    vouchesReceived: 0,
    vouchesGiven: 0,
    flags: [],
    ...over,
  };
}

export function pairInsights(over: Partial<PairInsights> = {}): PairInsights {
  return {
    a: accountInsights().account,
    b: { ...accountInsights().account, id: BOB },
    asOf: accountInsights().asOf,
    aToB: { count: 1, amount: '20000000000' },
    bToA: { count: 0, amount: '0' },
    shareOfOutflow: { a: 0.04, b: 0 },
    sharedRecipients: { count: 6, overlapRatio: 1, aCount: 6, bCount: 6, top: [] },
    sharedSenders: { count: 0, overlapRatio: 0, aCount: 0, bCount: 1, top: [] },
    sharedReviewers: [MINER],
    sharedVouchers: [],
    vouchEachOther: false,
    sharedEvidenceFile: 1,
    sharedSpaces: 1,
    sameSpaceSameDay: 30,
    createdGapSeconds: 7200,
    timedSends: { a: 30, b: 30 },
    hourOfWeekCorrelation: 0.97,
    nearSimultaneous: 4,
    expectedNearSimultaneous: 1,
    seenApart: 0,
    seenTogether: 0,
    ...over,
  };
}
