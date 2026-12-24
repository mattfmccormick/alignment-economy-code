import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import {
  decodeCloseCode,
  encodeCloseCode,
  encodeMeetingCode,
  signCloseProof,
  signMeeting,
  verifyHumanBytes,
  type MeetingAttestOp,
  type SameOwnerProofOp,
} from '../lib/human-ops';
import { TEST_DOMAIN, activeStatus, testCheck, testHumanAccount, testParty } from '../lib/human-test-fixtures';
import { ConfirmMeeting } from './ConfirmMeeting';
import { CloseAccount } from './CloseAccount';

// The two screens that countersign a code from another device: confirming a
// meeting with a miner, and closing a second account. Real keys and real
// signatures; only the node is pretend.

const miner = testParty(61);
const person = testParty(62);
const older = testParty(63);
const stranger = testParty(64);
const SUBJECT = 'c'.repeat(40);
/** The pair check's newer account: this wallet holds the older one, which the check names second. */
const NEWER = 'd'.repeat(40);
const now = () => Math.floor(Date.now() / 1000);

const wallet = vi.hoisted(() => ({ current: null as null | { accountId: string; publicKey: string; privateKey: string } }));
vi.mock('../lib/keys', () => ({ loadWallet: () => wallet.current }));
vi.mock('../hooks/useAccount', () => ({
  useAccount: () => ({ account: { earnedBalance: (25n * 100_000_000n).toString(), lockedBalance: '0' }, loading: false, error: null, refresh: () => {} }),
}));
vi.mock('../lib/api', () => ({
  api: {
    getContacts: vi.fn(async () => ({ success: true, data: { contacts: [] } })),
    getHumanStatus: vi.fn(),
    getHumanAccount: vi.fn(),
    getCheck: vi.fn(),
    getAccount: vi.fn(),
    sendHumanOperation: vi.fn(),
  },
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
  isSignatureRefused: () => false,
}));
const mockApi = vi.mocked(api);

const created: Record<string, number> = { [older.accountId]: 100, [miner.accountId]: 150, [person.accountId]: 200, [stranger.accountId]: 300 };
const keys: Record<string, string> = { [older.accountId]: older.publicKey, [miner.accountId]: miner.publicKey, [person.accountId]: person.publicKey, [stranger.accountId]: stranger.publicKey };

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  wallet.current = person;
  mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
  mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(person.accountId) });
  mockApi.getAccount.mockImplementation(async (id: string) =>
    keys[id]
      ? { success: true, data: { id, publicKey: keys[id], createdAt: created[id], isActive: true, type: 'individual', percentHuman: 100 } as never }
      : { success: false, data: {} as never, error: { code: 'NOT_FOUND', message: 'Account not found' } });
  mockApi.getCheck.mockResolvedValue({
    success: true,
    data: testCheck(SUBJECT, 'pair', NEWER, {
      people: [NEWER, person.accountId],
      seats: [{ subject: SUBJECT, seat: 0, accountId: miner.accountId, minerId: 'm-1', status: 'seated', seatedAt: now() - 60, deadline: now() + 3600, closedAt: null, verdict: null }],
    }),
  });
});
afterEach(() => cleanup());

function paste(label: string, code: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: 'Check the code' }));
}

describe('Confirm a meeting', () => {
  const meetingCode = (personId = person.accountId) =>
    encodeMeetingCode(signMeeting({ accountId: miner.accountId, subject: SUBJECT, personId, timestamp: now() }, miner.privateKey, TEST_DOMAIN), TEST_DOMAIN);

  it('shows the miner in full, then countersigns the meeting and sends it', async () => {
    mockApi.sendHumanOperation.mockResolvedValue({ success: true, data: { status: 'pending' } });
    render(<MemoryRouter><ConfirmMeeting /></MemoryRouter>);
    paste('Or paste the code', meetingCode());
    expect(await screen.findByText(miner.accountId)).toBeTruthy();
    expect(screen.getByText('Pair check of this account')).toBeTruthy();
    expect(screen.getByText(/Each miner drawn meets both accounts/)).toBeTruthy();
    expect(mockApi.sendHumanOperation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm we met' }));
    await waitFor(() => expect(mockApi.sendHumanOperation).toHaveBeenCalledTimes(1));
    const op = mockApi.sendHumanOperation.mock.calls[0][0] as MeetingAttestOp;
    expect(op).toMatchObject({ type: 'meeting_attest', accountId: miner.accountId, personId: person.accountId, subject: SUBJECT });
    expect(verifyHumanBytes(op, op.signature, miner.publicKey, TEST_DOMAIN)).toBe(true);
    expect(verifyHumanBytes(op, op.personSignature, person.publicKey, TEST_DOMAIN)).toBe(true);
    expect(await screen.findByText(/The meeting counts once the next block carries it/)).toBeTruthy();
  });

  it('refuses a second code from a miner who already met this account on the check', async () => {
    mockApi.getCheck.mockResolvedValue({
      success: true,
      data: testCheck(SUBJECT, 'pair', NEWER, {
        people: [NEWER, person.accountId],
        seats: [{ subject: SUBJECT, seat: 0, accountId: miner.accountId, minerId: 'm-1', status: 'seated', seatedAt: now() - 60, deadline: now() + 3600, closedAt: null, verdict: null }],
        meetings: [{ id: 'm'.repeat(40), subject: SUBJECT, minerAccountId: miner.accountId, personId: person.accountId, metAt: now() - 30, height: 120 }],
      }),
    });
    render(<MemoryRouter><ConfirmMeeting /></MemoryRouter>);
    paste('Or paste the code', meetingCode());
    expect(await screen.findByText(/already has a meeting with you/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm we met' })).toBeNull();
  });

  it('refuses a code from a miner whose time on the check has run out', async () => {
    mockApi.getCheck.mockResolvedValue({
      success: true,
      data: testCheck(SUBJECT, 'pair', NEWER, {
        people: [NEWER, person.accountId],
        seats: [{ subject: SUBJECT, seat: 0, accountId: miner.accountId, minerId: 'm-1', status: 'seated', seatedAt: now() - 72 * 3600, deadline: now() - 700, closedAt: null, verdict: null }],
      }),
    });
    render(<MemoryRouter><ConfirmMeeting /></MemoryRouter>);
    paste('Or paste the code', meetingCode());
    expect(await screen.findByText(/time on this check has run out/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm we met' })).toBeNull();
  });

  it('refuses a code for another account and sends nothing', async () => {
    render(<MemoryRouter><ConfirmMeeting /></MemoryRouter>);
    paste('Or paste the code', meetingCode(stranger.accountId));
    expect(await screen.findByText(/not this one/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm we met' })).toBeNull();
    expect(mockApi.sendHumanOperation).not.toHaveBeenCalled();
  });
});

describe('Close a second account', () => {
  it('on the older wallet: makes a code signed by the older account that names the newer one', async () => {
    wallet.current = older;
    render(<MemoryRouter><CloseAccount /></MemoryRouter>);
    fireEvent.click(await screen.findByText('This wallet has the older account, the one I keep'));
    fireEvent.change(screen.getByLabelText('The newer account, the one to close'), { target: { value: person.accountId } });
    fireEvent.click(screen.getByRole('button', { name: 'Make the code' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show the code as text' }));
    const text = (await screen.findByLabelText('Closing code')) as HTMLTextAreaElement;
    const read = decodeCloseCode(text.value);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.code.op).toMatchObject({ olderId: older.accountId, newerId: person.accountId, accountId: older.accountId, newerSignature: '' });
    expect(verifyHumanBytes(read.code.op, read.code.op.olderSignature, older.publicKey, TEST_DOMAIN)).toBe(true);
  });

  it('on the older wallet: refuses an account older than this one', async () => {
    wallet.current = person;
    render(<MemoryRouter><CloseAccount /></MemoryRouter>);
    fireEvent.click(await screen.findByText('This wallet has the older account, the one I keep'));
    fireEvent.change(screen.getByLabelText('The newer account, the one to close'), { target: { value: older.accountId } });
    fireEvent.click(screen.getByRole('button', { name: 'Make the code' }));
    expect(await screen.findByText(/That account is older than this one/)).toBeTruthy();
  });

  it('on the newer wallet: warns it closes for good, waits for the tick box, then countersigns', async () => {
    mockApi.sendHumanOperation.mockResolvedValue({ success: true, data: { status: 'pending' } });
    const code = encodeCloseCode(signCloseProof({ olderId: older.accountId, newerId: person.accountId, timestamp: now() }, older.privateKey, TEST_DOMAIN), TEST_DOMAIN);
    render(<MemoryRouter><CloseAccount /></MemoryRouter>);
    fireEvent.click(await screen.findByText('This wallet has the newer account, the one to close'));
    paste('Or paste the code', code);
    expect(await screen.findByText('This closes this account for good')).toBeTruthy();
    expect(screen.getByText(/is taken back from the older account/)).toBeTruthy();
    expect(screen.getByText(older.accountId)).toBeTruthy();
    const close = screen.getByRole('button', { name: 'Close this account for good' }) as HTMLButtonElement;
    expect(close.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/I own both accounts/));
    fireEvent.click(close);
    await waitFor(() => expect(mockApi.sendHumanOperation).toHaveBeenCalledTimes(1));
    const op = mockApi.sendHumanOperation.mock.calls[0][0] as SameOwnerProofOp;
    expect(verifyHumanBytes(op, op.olderSignature, older.publicKey, TEST_DOMAIN)).toBe(true);
    expect(verifyHumanBytes(op, op.newerSignature, person.publicKey, TEST_DOMAIN)).toBe(true);
    expect(await screen.findByText(/This account closes once the next block carries it/)).toBeTruthy();
  });

  it('on the newer wallet: refuses a code that names another account', async () => {
    const code = encodeCloseCode(signCloseProof({ olderId: older.accountId, newerId: stranger.accountId, timestamp: now() }, older.privateKey, TEST_DOMAIN), TEST_DOMAIN);
    render(<MemoryRouter><CloseAccount /></MemoryRouter>);
    fireEvent.click(await screen.findByText('This wallet has the newer account, the one to close'));
    paste('Or paste the code', code);
    expect(await screen.findByText(/not this one/)).toBeTruthy();
    expect(mockApi.sendHumanOperation).not.toHaveBeenCalled();
  });
});
