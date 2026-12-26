import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../../lib/api';
import { resetContactsForTest } from '../../lib/contacts';
import { decodeMeetingCode, verifyHumanBytes, type MySeat, type PairVerdictOp } from '../../lib/human-ops';
import { TEST_DOMAIN, activeStatus, inactiveStatus, testCheck, testHumanAccount, testParty } from '../../lib/human-test-fixtures';
import Checks from './Checks';

// My checks: the seats the network drew this miner for. A review opens the
// scoring screen; a pair check meets both accounts (each meeting signed at that
// moment as a code), then sends the miner's answer: one person or two.

const me = testParty(81);
const person = testParty(82);
const other = testParty(83);
const now = () => Math.floor(Date.now() / 1000);

vi.mock('../../lib/keys', () => ({ loadWallet: () => ({ accountId: me.accountId, privateKey: me.privateKey, publicKey: me.publicKey }) }));
const mockedApi = vi.hoisted(() => ({ getContacts: vi.fn(), getHumanStatus: vi.fn(), getHumanAccount: vi.fn(), getCheck: vi.fn(), sendHumanOperation: vi.fn() }));
vi.mock('../../lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/api')>();
  return {
    errorText: real.errorText,
    ApiError: real.ApiError,
    getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
    api: mockedApi, strictApi: mockedApi,
  };
});
const mockApi = vi.mocked(api);

const seat = (over: Partial<MySeat>): MySeat => ({
  subject: 'p'.repeat(40), seat: 0, accountId: me.accountId, minerId: 'm-1', status: 'seated',
  seatedAt: now() - 60, deadline: now() + 3600, closedAt: null, verdict: null, kind: 'review', personId: person.accountId, otherId: null, flagId: null,
  ...over,
});
const miner = (seats: MySeat[]) => ({
  minerId: 'm-1', tier: 2, seats, canaries: { graded: 0, passed: 0, window: 20, rate: null, passing: true }, lotteryTickets: 0,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
  mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
});
afterEach(() => cleanup());

const show = () => render(<MemoryRouter><Checks /></MemoryRouter>);

describe('My checks', () => {
  it('lists each seat with the person in full, and a review opens its scoring screen', async () => {
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { miner: miner([seat({ kind: 'recheck', flagId: 'f'.repeat(40) })]) }) });
    show();
    expect(await screen.findByText('Re-check')).toBeTruthy();
    expect(screen.getByText(person.accountId)).toBeTruthy();
    expect(screen.getByText(/^Due /)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the review' }).getAttribute('href')).toBe(`/mining/reviews?panel=${'p'.repeat(40)}`);
    expect(screen.getByRole('link', { name: 'See the flag' }).getAttribute('href')).toBe(`/flags/${'f'.repeat(40)}`);
  });

  const pairSeat = (subject: string) => seat({ kind: 'pair', subject, personId: person.accountId, otherId: other.accountId, flagId: 'f'.repeat(40) });
  const pairCheck = (subject: string, meetings: Array<{ personId: string }> = []) =>
    testCheck(subject, 'pair', person.accountId, {
      people: [person.accountId, other.accountId],
      seats: [{ subject, seat: 0, accountId: me.accountId, minerId: 'm-1', status: 'seated', seatedAt: now() - 60, deadline: now() + 3600, closedAt: null, verdict: null }],
      meetings: meetings.map((m, i) => ({ id: String(i).repeat(40), subject, minerAccountId: me.accountId, personId: m.personId, metAt: now() - 120, height: 120 + i })),
    });

  it('for a pair check, lists both accounts and signs a meeting with one of them now, as a code that person can countersign', async () => {
    const subject = 'c'.repeat(40);
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { miner: miner([pairSeat(subject)]) }) });
    mockApi.getCheck.mockResolvedValue({ success: true, data: pairCheck(subject) });
    show();
    expect(await screen.findByText(/flagged as one person with two accounts/)).toBeTruthy();
    expect(screen.getByText(person.accountId)).toBeTruthy();
    expect(screen.getByText(other.accountId)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open the pair check' }));
    expect(await screen.findByText(/Your answer opens once both meetings are on the network/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Two different people' })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Meet this person' })[1]);
    expect(screen.getByRole('button', { name: '← Back to the pair check' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign the meeting now' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show the code as text' }));
    const text = (screen.getByLabelText('Meeting code') as HTMLTextAreaElement).value;
    const read = decodeMeetingCode(text);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.code.op).toMatchObject({ type: 'meeting_attest', accountId: me.accountId, subject, personId: other.accountId, personSignature: '' });
    expect(verifyHumanBytes(read.code.op, read.code.op.signature, me.publicKey, TEST_DOMAIN)).toBe(true);
  });

  it('for a pair check, once both meetings are on the network, asks for the answer, confirms it, then signs and sends it', async () => {
    const subject = 'c'.repeat(40);
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { miner: miner([pairSeat(subject)]) }) });
    mockApi.getCheck.mockResolvedValue({ success: true, data: pairCheck(subject, [{ personId: person.accountId }, { personId: other.accountId }]) });
    mockApi.sendHumanOperation.mockResolvedValue({ success: true, data: { status: 'pending' } });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Open the pair check' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Two different people' }));
    expect(screen.getByText(/You cannot change it once it is sent/)).toBeTruthy();
    expect(mockApi.sendHumanOperation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send my answer' }));
    await waitFor(() => expect(mockApi.sendHumanOperation).toHaveBeenCalledTimes(1));
    const op = mockApi.sendHumanOperation.mock.calls[0][0] as PairVerdictOp;
    expect(op).toMatchObject({ type: 'pair_verdict', accountId: me.accountId, subject, verdict: 'two' });
    expect(verifyHumanBytes(op, op.signature, me.publicKey, TEST_DOMAIN)).toBe(true);
    expect(await screen.findByText(/Sent: Two different people/)).toBeTruthy();
  });

  it('says so with no seats, and that checks have not started before the switch', async () => {
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { miner: miner([]) }) });
    show();
    expect(await screen.findByText(/Nothing to do right now/)).toBeTruthy();
    cleanup();
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: inactiveStatus() });
    show();
    expect(await screen.findByText(/Checks start when the network switches/)).toBeTruthy();
  });

  it('says when the node cannot be reached', async () => {
    mockApi.getHumanAccount.mockRejectedValue(new Error('offline'));
    show();
    await waitFor(() => expect(screen.getByText(/Could not reach the node/)).toBeTruthy());
  });
});
