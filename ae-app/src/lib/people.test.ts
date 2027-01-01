// The app's invite codes, case ids and op text must match the node byte for
// byte (ae-node people/invites.ts, human/operations.ts), or every invite and
// flag made here is refused. The expected values below were computed by the
// node's own functions for the same inputs.

import { describe, expect, it } from 'vitest';
import {
  caseIdOf,
  dateText,
  daysLeftText,
  formatInviteCode,
  inviteIdOf,
  inviteIdOfCode,
  inviteKeyOf,
  inviteLink,
  newInviteCode,
  normalizeInviteCode,
  peopleCanonical,
  pointsText,
  signInviteUse,
  signInviteCreate,
} from './people';

const domain = { networkId: 'ae-test-people', genesisHash: 'ab'.repeat(32) };
const NODE = {
  code: '7K3M9QXR2HTV8WNB4CDF',
  key: '6cef0aeaf2cf3f7c87006db2a3f3c0541e5520c8437ce777ae1e3e56a6e70767',
  id: '964d7abff55cd25e9d993dcbe162bc3ca48dd3ef',
  use: '03d323b36a1f62d7ec89f4d1f318cb4b002befa42780bcc7f60158467b0e1801afbf37943f5e2b673ef9bf36d4c00a9325b48e9626b808e06881967fabd48c0f',
  canonical: '["flag_open","1111111111111111111111111111111111111111","2222222222222222222222222222222222222222","cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",1767225600]',
  caseId: 'abf1150571e3616235b9793ba5d933f2e5bd172e',
  // signInviteCreate(code, domain, '1' x 40) and humanCanonical of an invite_create, from the node.
  proof: 'dc70e02f723225be0f58a146fa1e755c53299be9e37acfe469d671019e23921890e5056a79ae584e217b5cc2738a338e1c23a39d6d07f4375075b686284c6602',
  inviteCanonical: `["invite_create","${'1'.repeat(40)}","${'c'.repeat(64)}","${'d'.repeat(128)}",1767225600]`,
};
const flag = { type: 'flag_open' as const, accountId: '1'.repeat(40), targetId: '2'.repeat(40), noteHash: 'c'.repeat(64), timestamp: 1767225600 };

describe('invite codes match the node', () => {
  it('gives the same key, id and use signature as the node for the same code', () => {
    const code = normalizeInviteCode('7k3m-9qxr 2htv-8wnb-4cdf');
    expect(code).toBe(NODE.code);
    expect(inviteKeyOf(NODE.code)).toBe(NODE.key);
    expect(inviteIdOf(NODE.key)).toBe(NODE.id);
    expect(inviteIdOfCode(NODE.code)).toBe(NODE.id);
    expect(signInviteUse(NODE.code, domain, '3'.repeat(40), 'individual')).toBe(NODE.use);
    expect(signInviteCreate(NODE.code, domain, '1'.repeat(40))).toBe(NODE.proof);
    expect(
      peopleCanonical({ type: 'invite_create', accountId: '1'.repeat(40), inviteKey: 'c'.repeat(64), inviteProof: 'd'.repeat(128), timestamp: 1767225600 }),
    ).toBe(NODE.inviteCanonical);
  });

  it('gives the same op text and case id as the node', () => {
    expect(peopleCanonical(flag)).toBe(NODE.canonical);
    expect(caseIdOf(flag, domain)).toBe(NODE.caseId);
  });

  it('refuses a code of the wrong length or with letters it never uses', () => {
    expect(normalizeInviteCode('7K3M9QXR2HTV8WNB4CD')).toBeNull();
    expect(normalizeInviteCode('7K3M9QXR2HTV8WNB4CDFX')).toBeNull();
    expect(normalizeInviteCode('UUUUUUUUUUUUUUUUUUUU')).toBeNull();
  });

  it('makes a fresh 20-character code each time, shown in groups of five', () => {
    const a = newInviteCode();
    const b = newInviteCode();
    expect(a).not.toBe(b);
    expect(normalizeInviteCode(a)).toHaveLength(20);
    expect(formatInviteCode(a)).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  });

  it('builds a link the app opens at Create Account, with the code filled in', () => {
    expect(inviteLink('7k3m-9qxr-2htv-8wnb-4cdf', 'https://app.example/')).toBe('https://app.example/#/onboarding?invite=7K3M9QXR2HTV8WNB4CDF');
  });
});

describe('people text helpers', () => {
  it('shows points in whole numbers and days left plainly', () => {
    expect(pointsText('144000000000')).toBe('1,440');
    expect(pointsText(null)).toBe('0');
    expect(daysLeftText(1000 + 3 * 86_400, 1000)).toMatch(/3 days/);
    expect(dateText(null)).toBe('');
  });
});
