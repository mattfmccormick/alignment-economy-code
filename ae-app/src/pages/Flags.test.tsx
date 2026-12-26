import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createHash } from 'node:crypto';
import { api } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import { verifyHumanBytes, type FlagOpenOp, type FlagWithdrawOp } from '../lib/human-ops';
import { TEST_DOMAIN, activeStatus, inactiveStatus, testCheck, testFlag, testHumanAccount, testParty } from '../lib/human-test-fixtures';
import { Flags } from './Flags';
import { FlagAccount } from './FlagAccount';
import { FlagDetail } from './FlagDetail';

// The wallet's Flags pages: the list (flags on this account and flags it
// filed), flagging an account (deposit shown before anything is sent, any full
// account number accepted), and a flag's own page (checks with every drawn
// miner in full, and taking a flag back).

const me = testParty(51);
const target = testParty(52);
const second = testParty(53);
const miner = testParty(54);

vi.mock('../lib/keys', () => ({ loadWallet: () => ({ accountId: me.accountId, publicKey: me.publicKey, privateKey: me.privateKey }) }));
vi.mock('../hooks/useAccount', () => ({
  useAccount: () => ({ account: { earnedBalance: (10_000n * 100_000_000n).toString(), lockedBalance: '0' }, loading: false, error: null, refresh: () => {} }),
}));
vi.mock('../lib/api', () => ({
  api: {
    getContacts: vi.fn(async () => ({ success: true, data: { contacts: [] } })),
    getHumanStatus: vi.fn(),
    getHumanAccount: vi.fn(),
    listFlags: vi.fn(),
    getFlag: vi.fn(),
    sendHumanOperation: vi.fn(),
  },
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
  isSignatureRefused: () => false,
}));
const mockApi = vi.mocked(api);

function at(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/flags" element={<Flags />} />
        <Route path="/flags/new" element={<FlagAccount />} />
        <Route path="/flags/:id" element={<FlagDetail />} />
        <Route path="/court" element={<p>court page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  localStorage.clear();
  mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
  mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId) });
});
afterEach(() => cleanup());

describe('the Flags list', () => {
  it('splits flags on this account from flags it filed, with Flag an account at the top', async () => {
    mockApi.listFlags.mockResolvedValue({
      success: true,
      data: { flags: [testFlag({ id: '2'.repeat(40), flaggerId: me.accountId, targetId: target.accountId }), testFlag({ id: '3'.repeat(40), targetId: me.accountId })] },
    });
    at('/flags');
    expect(await screen.findByText('On this account')).toBeTruthy();
    expect(screen.getByText('Filed by you')).toBeTruthy();
    expect(screen.getByText(target.accountId)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Flag an account' })).toBeTruthy();
    expect(screen.getByText(/locks a deposit of 4,320.00/)).toBeTruthy();
    expect(mockApi.listFlags).toHaveBeenCalledWith({ account: me.accountId });
  });

  it('keeps Flag an account with an empty list, and says flags have not started before the switch', async () => {
    mockApi.listFlags.mockResolvedValue({ success: true, data: { flags: [] } });
    at('/flags');
    expect(await screen.findByText('No flags on this account.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Flag an account' })).toBeTruthy();
    cleanup();
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: inactiveStatus() });
    at('/flags');
    expect(await screen.findByText(/Flags start when the network switches/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Flag an account' })).toBeNull();
  });
});

describe('flagging an account', () => {
  it('takes any full account number, shows the deposit, then sends a flag whose evidence is the note fingerprint', async () => {
    mockApi.sendHumanOperation.mockResolvedValue({ success: true, data: { status: 'pending' } });
    mockApi.getFlag.mockResolvedValue({ success: false, data: {} as never, error: { code: 'NOT_FOUND', message: 'Flag not found' } });
    at('/flags/new');
    fireEvent.change(await screen.findByLabelText('The account'), { target: { value: target.accountId.toUpperCase() } });
    fireEvent.change(screen.getByLabelText('What did you see?'), { target: { value: 'Same photo as another account.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next: see the deposit' }));
    expect(await screen.findByText('Deposit: 4,320.00 earned points')).toBeTruthy();
    expect(mockApi.sendHumanOperation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Flag it and lock the deposit' }));
    await waitFor(() => expect(mockApi.sendHumanOperation).toHaveBeenCalledTimes(1));
    const op = mockApi.sendHumanOperation.mock.calls[0][0] as FlagOpenOp;
    expect(op).toMatchObject({ type: 'flag_open', accountId: me.accountId, targetId: target.accountId, otherId: null });
    expect(op.evidenceHash).toBe(createHash('sha256').update('Same photo as another account.', 'utf8').digest('hex'));
    expect(verifyHumanBytes(op, op.signature, me.publicKey, TEST_DOMAIN)).toBe(true);
    expect(await screen.findByText(/Waiting for this flag/)).toBeTruthy();
  });

  it('refuses this account, two of the same account, a short note, and shows the network reason', async () => {
    mockApi.sendHumanOperation.mockResolvedValue({ success: false, data: { status: '' }, error: { code: 'HUMAN_OPERATION_REFUSED', message: 'this account passed a re-check recently and is protected from new flags for now' } });
    at('/flags/new');
    fireEvent.change(await screen.findByLabelText('The account'), { target: { value: me.accountId } });
    fireEvent.change(screen.getByLabelText('What did you see?'), { target: { value: 'A long enough note.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next: see the deposit' }));
    expect(screen.getByText('That is your own account.')).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/One person with two accounts/));
    fireEvent.change(screen.getByLabelText('First account'), { target: { value: target.accountId } });
    fireEvent.change(screen.getByLabelText('Second account'), { target: { value: target.accountId } });
    fireEvent.click(screen.getByRole('button', { name: 'Next: see the deposit' }));
    expect(screen.getByText('Name two different accounts.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Second account'), { target: { value: second.accountId } });
    fireEvent.change(screen.getByLabelText('What did you see?'), { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next: see the deposit' }));
    expect(screen.getByText('Say in a few words what you saw.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('What did you see?'), { target: { value: 'Both accounts pay the same shops.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next: see the deposit' }));
    expect(await screen.findByText(/drawn miners meet both accounts and say whether they are one person or two/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Flag it and lock the deposit' }));
    expect(await screen.findByText('This account passed a re-check recently and is protected from new flags for now.')).toBeTruthy();
    expect((mockApi.sendHumanOperation.mock.calls[0][0] as FlagOpenOp).otherId).toBe(second.accountId);
  });
});

describe("a flag's page", () => {
  const subject = '9'.repeat(40);
  const flag = testFlag({ id: '4'.repeat(40), flaggerId: me.accountId, targetId: target.accountId });
  const check = testCheck(subject, 'recheck', target.accountId, {
    seats: [{ subject, seat: 0, accountId: miner.accountId, minerId: 'm-1', status: 'seated', seatedAt: 1, deadline: Math.floor(Date.now() / 1000) + 3600, closedAt: null, verdict: null }],
  });

  it('lists each check with the drawn miner in full, and the flagger can take the flag back', async () => {
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag, checks: [check] } });
    mockApi.sendHumanOperation.mockResolvedValue({ success: true, data: { status: 'pending' } });
    at(`/flags/${flag.id}`);
    expect(await screen.findByText(miner.accountId)).toBeTruthy();
    // Once miners are drawn it cannot be taken back (that would re-roll them), even after the check ends.
    expect(screen.getByText(/so it can no longer be taken back/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Take back' })).toBeNull();
    cleanup();
    // A check nobody could be drawn for does not stop it.
    const empty = { ...check, draw: { ...check.draw, status: 'closed' as const, size: 0 }, seats: [] };
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag, checks: [empty] } });
    at(`/flags/${flag.id}`);
    expect(await screen.findByRole('button', { name: 'Take back' })).toBeTruthy();
    expect(screen.getByText('Re-check')).toBeTruthy();
    expect(screen.getByText('4,320.00 earned points')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Take back' }));
    expect(screen.getByText(/goes to the flagged account, for their trouble/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, take it back' }));
    await waitFor(() => expect(mockApi.sendHumanOperation).toHaveBeenCalledTimes(1));
    expect(mockApi.sendHumanOperation.mock.calls[0][0] as FlagWithdrawOp).toMatchObject({ type: 'flag_withdraw', accountId: me.accountId, flagId: flag.id });
  });

  it('offers no Take back to someone who did not file it, nor on a settled flag', async () => {
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag: { ...flag, flaggerId: second.accountId }, checks: [] } });
    at(`/flags/${flag.id}`);
    expect(await screen.findByText(/has been asked for yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Take back' })).toBeNull();
    cleanup();
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag: { ...flag, status: 'passed', settledAt: 1_790_000_000, outcome: 're-check passed at 80%' }, checks: [] } });
    at(`/flags/${flag.id}`);
    expect(await screen.findByText('Re-check passed at 80%.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Take back' })).toBeNull();
  });
});
