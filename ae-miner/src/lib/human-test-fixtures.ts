// Test data for the proof-of-human screens: real keys (so signatures really
// verify), the node's default settings, and flag, check and account rows in the
// shapes GET /human/... answers. Used only by tests.

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { bytesToHex } from './crypto';
import { deriveAccountId } from './registration';
import type { Check, CheckKind, Flag, HumanAccount, HumanSettings, HumanStatus } from './human-ops';

export function testParty(seed: number): { accountId: string; publicKey: string; privateKey: string } {
  const kp = ml_dsa65.keygen(new Uint8Array(32).fill(seed));
  const publicKey = bytesToHex(kp.publicKey);
  return { accountId: deriveAccountId(publicKey), publicKey, privateKey: bytesToHex(kp.secretKey) };
}

export const TEST_DOMAIN = { networkId: 'ae-test', genesisHash: 'f'.repeat(64) };

export const TEST_SETTINGS: HumanSettings = {
  flagDeposit: (4_320n * 100_000_000n).toString(),
  respondDays: 14,
  retryWaitDays: 7,
  passMark: 50,
  pairCheckHours: 72,
  pairClearDays: 365,
  reviewSeatHours: 72,
  recheckSeatHours: 48,
  holdDays: 180,
  fadePointsPerMonth: 10,
  finderFeeShare: 0.1,
  ticketWindowDays: 30,
  ticketCapPerDay: 5,
  canaryMakers: [],
  canaryWindow: 20,
  tier2CanaryPassRate: 0.85,
  leakBountyMinDays: 90,
};

export const activeStatus = (): HumanStatus => ({ active: true, since: 1_790_000_000, settings: TEST_SETTINGS });
export const inactiveStatus = (): HumanStatus => ({ active: false, since: null, settings: TEST_SETTINGS });

const now = () => Math.floor(Date.now() / 1000);

export function testFlag(over: Partial<Flag> = {}): Flag {
  return {
    id: '1'.repeat(40),
    kind: 'single',
    flaggerId: 'a'.repeat(40),
    targetId: 'b'.repeat(40),
    otherId: null,
    targetPaused: true,
    otherPaused: false,
    paidToTarget: '0',
    paidToOther: '0',
    nextCheckAt: null,
    evidenceHash: 'e'.repeat(64),
    deposit: TEST_SETTINGS.flagDeposit,
    quiet: false,
    status: 'open',
    openedAt: now() - 3600,
    openedHeight: 100,
    respondBy: now() + 13 * 86_400,
    settledAt: null,
    settledHeight: null,
    clearedAt: null,
    outcome: null,
    ...over,
  };
}

export function testCheck(subject: string, kind: CheckKind, accountId: string, over: Partial<Check> = {}): Check {
  return {
    draw: { subject, kind, accountId, flagId: null, seedHeight: 110, seatHours: 48, size: 1, drawnAt: now() - 600, drawnHeight: 111, status: 'open' },
    people: [accountId],
    seats: [],
    meetings: [],
    ...over,
  };
}

export function testHumanAccount(accountId: string, over: Partial<HumanAccount> = {}): HumanAccount {
  return {
    accountId,
    paused: null,
    flags: [],
    holdStart: now() - 10 * 86_400,
    renewBy: now() + 170 * 86_400,
    nextFadeAt: now() + 170 * 86_400,
    nextReviewAt: null,
    miner: null,
    pending: [],
    ...over,
  };
}
