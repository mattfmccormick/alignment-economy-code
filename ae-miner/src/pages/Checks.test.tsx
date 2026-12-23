import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import { decodeMeetingCode, verifyHumanBytes, type MySeat } from '../lib/human-ops';
import { TEST_DOMAIN, activeStatus, inactiveStatus, testCheck, testHumanAccount, testParty } from '../lib/human-test-fixtures';
import Checks from './Checks';

// My checks: the seats the network drew this miner for. A review opens the
// scoring screen; a pair check signs the meeting at that moment as a code.

const me = testParty(81);
const person = testParty(82);
const now = () => Math.floor(Date.now() / 1000);

vi.mock('../lib/keys', () => ({ loadMinerWallet: () => ({ accountId: me.accountId, privateKey: me.privateKey, publicKey: me.publicKey }) }));
vi.mock('../lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/api')>();
  return {
    errorText: real.errorText,
    ApiError: real.ApiError,
    getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
    api: { getContacts: vi.fn(), getHumanStatus: vi.fn(), getHumanAccount: vi.fn(), getCheck: vi.fn() },
  };
});
const mockApi = vi.mocked(api);

const seat = (over: Partial<MySeat>): MySeat => ({
  subject: 'p'.repeat(40), seat: 0, accountId: me.accountId, minerId: 'm-1', status: 'seated',
  seatedAt: now() - 60, deadline: now() + 3600, closedAt: null, kind: 'review', personId: person.accountId, flagId: null,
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
    expect(screen.getByRole('link', { name: 'Open the review' }).getAttribute('href')).toBe(`/verify?panel=${'p'.repeat(40)}`);
    expect(screen.getByRole('link', { name: 'See the flag' }).getAttribute('href')).toBe(`/flags/${'f'.repeat(40)}`);
  });

  it('for a pair check, signs the meeting now and shows it as a code the person can countersign', async () => {
    const subject = `pair:${'c'.repeat(40)}:${person.accountId}`;
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { miner: miner([seat({ kind: 'pair', subject })]) }) });
    mockApi.getCheck.mockResolvedValue({ success: true, data: testCheck(subject, 'pair', person.accountId) });
    show();
    expect(await screen.findByText(/within 60 seconds of each other/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Meet in person' }));
    expect(screen.getByRole('button', { name: '← Back to my checks' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign the meeting now' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show the code as text' }));
    const text = (screen.getByLabelText('Meeting code') as HTMLTextAreaElement).value;
    const read = decodeMeetingCode(text);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.code.op).toMatchObject({ type: 'meeting_attest', accountId: me.accountId, subject, personId: person.accountId, personSignature: '' });
    expect(verifyHumanBytes(read.code.op, read.code.op.signature, me.publicKey, TEST_DOMAIN)).toBe(true);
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
