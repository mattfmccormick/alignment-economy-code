import { describe, it, expect } from 'vitest';
import { reviewCloseCode, reviewMeetingCode } from './human';
import { encodeCloseCode, encodeMeetingCode, signCloseProof, signMeeting } from './human-ops';
import { TEST_DOMAIN, testCheck, testParty } from './human-test-fixtures';

// What the wallet checks before it countersigns a code from another device.

const miner = testParty(31);
const person = testParty(32);
const stranger = testParty(33);
const now = Math.floor(Date.now() / 1000);
const SUBJECT = 'd'.repeat(40);

const accounts: Record<string, { publicKey: string; createdAt: number }> = {
  [miner.accountId]: { publicKey: miner.publicKey, createdAt: 100 },
  [person.accountId]: { publicKey: person.publicKey, createdAt: 200 },
  [stranger.accountId]: { publicKey: stranger.publicKey, createdAt: 300 },
};
const getAccount = async (id: string) =>
  accounts[id] ? { success: true, data: accounts[id] } : { success: false, data: { publicKey: '', createdAt: 0 }, error: { code: 'NOT_FOUND', message: 'Account not found' } };

function meetingCode(over: { personId?: string; timestamp?: number; signer?: typeof miner } = {}) {
  const op = signMeeting(
    { accountId: miner.accountId, subject: SUBJECT, personId: over.personId ?? person.accountId, timestamp: over.timestamp ?? now },
    (over.signer ?? miner).privateKey,
    TEST_DOMAIN,
  );
  return encodeMeetingCode(op, TEST_DOMAIN);
}

const seated = testCheck(SUBJECT, 'review', person.accountId, {
  seats: [{ subject: SUBJECT, seat: 0, accountId: miner.accountId, minerId: 'm-1', status: 'seated', seatedAt: now - 60, deadline: now + 3600, closedAt: null, verdict: null }],
});
const getCheck = (check = seated) => async () => ({ success: true, data: check });

describe('checking a meeting code', () => {
  it('takes a fresh code for this account from a miner seated on an open check of it', async () => {
    const r = await reviewMeetingCode(meetingCode(), { me: person.accountId, domain: TEST_DOMAIN, now, getCheck: getCheck(), getAccount });
    expect(r.ok).toBe(true);
  });

  it('refuses a code for someone else, an old code, a miner with no seat, a closed check, and a forged signature', async () => {
    const ctx = { me: person.accountId, domain: TEST_DOMAIN, now, getCheck: getCheck(), getAccount };
    expect(await reviewMeetingCode(meetingCode({ personId: stranger.accountId }), ctx)).toMatchObject({ ok: false, problem: expect.stringContaining('not this one') });
    expect(await reviewMeetingCode(meetingCode({ timestamp: now - 3600 }), ctx)).toMatchObject({ ok: false, problem: expect.stringContaining('ran out') });
    expect(await reviewMeetingCode(meetingCode(), { ...ctx, getCheck: getCheck({ ...seated, seats: [] }) })).toMatchObject({ ok: false, problem: expect.stringContaining('not a miner drawn') });
    expect(await reviewMeetingCode(meetingCode(), { ...ctx, getCheck: getCheck({ ...seated, draw: { ...seated.draw, status: 'closed' } }) })).toMatchObject({ ok: false, problem: expect.stringContaining('finished') });
    expect(await reviewMeetingCode(meetingCode({ signer: stranger }), ctx)).toMatchObject({ ok: false, problem: expect.stringContaining('does not check out') });
    expect(await reviewMeetingCode(meetingCode(), { ...ctx, domain: { ...TEST_DOMAIN, networkId: 'ae-other' } })).toMatchObject({ ok: false, problem: expect.stringContaining('another Alignment Economy network') });
  });
});

describe('checking a closing code', () => {
  const code = (olderId: string, newerId: string, signer = miner, timestamp = now) =>
    encodeCloseCode(signCloseProof({ olderId, newerId, timestamp }, signer.privateKey, TEST_DOMAIN), TEST_DOMAIN);

  it('takes a code from the older account that names this one as the newer', async () => {
    const r = await reviewCloseCode(code(miner.accountId, person.accountId), { me: person.accountId, domain: TEST_DOMAIN, now, getAccount });
    expect(r.ok).toBe(true);
  });

  it('refuses a code made on this account, one for another account, one from a newer account, and a forged one', async () => {
    const ctx = { me: person.accountId, domain: TEST_DOMAIN, now, getAccount };
    expect(await reviewCloseCode(code(person.accountId, miner.accountId, person), ctx)).toMatchObject({ ok: false, problem: expect.stringContaining('made on this account') });
    expect(await reviewCloseCode(code(miner.accountId, stranger.accountId), ctx)).toMatchObject({ ok: false, problem: expect.stringContaining('not this one') });
    expect(await reviewCloseCode(code(stranger.accountId, person.accountId, stranger), ctx)).toMatchObject({ ok: false, problem: expect.stringContaining('older of the two') });
    expect(await reviewCloseCode(code(miner.accountId, person.accountId, stranger), ctx)).toMatchObject({ ok: false, problem: expect.stringContaining('does not check out') });
  });
});
