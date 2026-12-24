import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createHash } from 'node:crypto';
import { api, ApiError } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import { verifyHumanBytes, type FlagOpenOp, type FlagWithdrawOp } from '../lib/human-ops';
import { TEST_DOMAIN, activeStatus, testCheck, testFlag, testParty } from '../lib/human-test-fixtures';
import Flags from './Flags';
import FlagAccount from './FlagAccount';
import FlagDetail from './FlagDetail';

// The miner's Flags pages: every flag on the network with a status filter,
// flagging an account (deposit shown before sending), and a flag's own page.

const me = testParty(91);
const target = testParty(92);
const other = testParty(93);
const drawn = testParty(94);

vi.mock('../lib/keys', () => ({ loadMinerWallet: () => ({ accountId: me.accountId, privateKey: me.privateKey, publicKey: me.publicKey }) }));
vi.mock('../lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/api')>();
  return {
    errorText: real.errorText,
    ApiError: real.ApiError,
    isSignatureRefused: real.isSignatureRefused,
    getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
    resetChainDomain: vi.fn(),
    api: {
      getContacts: vi.fn(), getHumanStatus: vi.fn(), listFlags: vi.fn(), getFlag: vi.fn(), getAccount: vi.fn(), sendHumanOperation: vi.fn(),
    },
  };
});
const mockApi = vi.mocked(api);

function at(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/flags" element={<Flags />} />
        <Route path="/flags/new" element={<FlagAccount />} />
        <Route path="/flags/:id" element={<FlagDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  localStorage.clear();
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
  mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
  mockApi.getAccount.mockResolvedValue({ success: true, data: { earnedBalance: (9_000n * 100_000_000n).toString() } as never });
});
afterEach(() => cleanup());

describe('the Flags list', () => {
  it('asks the node for the chosen status and keeps Flag an account in view', async () => {
    mockApi.listFlags.mockResolvedValue({ success: true, data: { flags: [testFlag({ targetId: target.accountId })] } });
    at('/flags');
    expect(await screen.findByText(target.accountId)).toBeTruthy();
    expect(mockApi.listFlags).toHaveBeenLastCalledWith({});
    expect(screen.getByRole('link', { name: 'Flag an account' })).toBeTruthy();
    expect(screen.getByText('Locks 4,320.00 earned points')).toBeTruthy();

    mockApi.listFlags.mockResolvedValue({ success: true, data: { flags: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Passed' }));
    await waitFor(() => expect(mockApi.listFlags).toHaveBeenLastCalledWith({ status: 'passed' }));
    expect(await screen.findByText('No flag is passed.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Flag an account' })).toBeTruthy();
  });

  it('says so when the flags cannot be loaded', async () => {
    mockApi.listFlags.mockRejectedValue(new ApiError('nope', 500, 'INTERNAL', { message: 'Something broke on the node' }));
    at('/flags');
    expect(await screen.findByText('Something broke on the node')).toBeTruthy();
  });
});

describe('flagging an account', () => {
  it('fills in a pair from a lead, shows the deposit, and sends a flag signed by this miner', async () => {
    mockApi.sendHumanOperation.mockResolvedValue({ success: true, data: { status: 'pending' } });
    mockApi.getFlag.mockRejectedValue(new ApiError('Flag not found', 404, 'NOT_FOUND', { message: 'Flag not found' }));
    at(`/flags/new?target=${target.accountId}&other=${other.accountId}`);
    expect(((await screen.findByLabelText('First account')) as HTMLInputElement).value).toBe(target.accountId);
    expect((screen.getByLabelText('Second account') as HTMLInputElement).value).toBe(other.accountId);
    fireEvent.change(screen.getByLabelText('What did you see?'), { target: { value: 'Both pay the same shops at the same minute.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next: see the deposit' }));
    expect(await screen.findByText('Deposit: 4,320.00 earned points')).toBeTruthy();
    expect(mockApi.sendHumanOperation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Flag it and lock the deposit' }));
    await waitFor(() => expect(mockApi.sendHumanOperation).toHaveBeenCalledTimes(1));
    const op = mockApi.sendHumanOperation.mock.calls[0][0] as FlagOpenOp;
    expect(op).toMatchObject({ type: 'flag_open', accountId: me.accountId, targetId: target.accountId, otherId: other.accountId });
    expect(op.evidenceHash).toBe(createHash('sha256').update('Both pay the same shops at the same minute.', 'utf8').digest('hex'));
    expect(verifyHumanBytes(op, op.signature, me.publicKey, TEST_DOMAIN)).toBe(true);
  });

  it('refuses a cut-off account number and shows the network reason', async () => {
    mockApi.sendHumanOperation.mockRejectedValue(new ApiError('refused', 400, 'HUMAN_OPERATION_REFUSED', { message: 'that account already has a live flag' }));
    at('/flags/new');
    fireEvent.change(await screen.findByLabelText('The account'), { target: { value: target.accountId.slice(0, 12) } });
    fireEvent.change(screen.getByLabelText('What did you see?'), { target: { value: 'Same face on two accounts.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next: see the deposit' }));
    expect(screen.getAllByText('An account number is 40 characters. This one has 12.').length).toBeGreaterThan(0);
    expect(mockApi.sendHumanOperation).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('The account'), { target: { value: target.accountId } });
    fireEvent.click(screen.getByRole('button', { name: 'Next: see the deposit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Flag it and lock the deposit' }));
    expect(await screen.findByText('That account already has a live flag.')).toBeTruthy();
  });
});

describe("a flag's page", () => {
  const subject = '9'.repeat(40);
  const flag = testFlag({ id: '5'.repeat(40), flaggerId: me.accountId, targetId: target.accountId });
  const check = testCheck(subject, 'recheck', target.accountId, {
    seats: [{ subject, seat: 0, accountId: drawn.accountId, minerId: 'm-2', status: 'seated', seatedAt: 1, deadline: Math.floor(Date.now() / 1000) + 3600, closedAt: null }],
  });

  it('shows the drawn miner in full, and takes the flag back after a confirm step', async () => {
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag, checks: [check] } });
    mockApi.sendHumanOperation.mockResolvedValue({ success: true, data: { status: 'pending' } });
    at(`/flags/${flag.id}`);
    expect(await screen.findByText(drawn.accountId)).toBeTruthy();
    // Once miners are drawn it cannot be taken back (that would re-roll them), even after the check ends.
    expect(screen.getByText(/so it can no longer be taken back/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Take back' })).toBeNull();
    cleanup();
    // A check nobody could be drawn for does not stop it.
    const empty = { ...check, draw: { ...check.draw, status: 'closed' as const, size: 0 }, seats: [] };
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag, checks: [empty] } });
    at(`/flags/${flag.id}`);
    expect(await screen.findByRole('button', { name: 'Take back' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Back to flags/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Take back' }));
    expect(screen.getByText(/goes to the flagged account, for their trouble/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, take it back' }));
    await waitFor(() => expect(mockApi.sendHumanOperation).toHaveBeenCalledTimes(1));
    const op = mockApi.sendHumanOperation.mock.calls[0][0] as FlagWithdrawOp;
    expect(op).toMatchObject({ type: 'flag_withdraw', accountId: me.accountId, flagId: flag.id });
    expect(verifyHumanBytes(op, op.signature, me.publicKey, TEST_DOMAIN)).toBe(true);
  });

  it('shows the refusal and keeps the flag when taking back fails, and no Take back on a flag filed by someone else', async () => {
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag, checks: [] } });
    mockApi.sendHumanOperation.mockRejectedValue(new ApiError('refused', 400, 'HUMAN_OPERATION_REFUSED', { message: 'only the flagger can take a flag back' }));
    at(`/flags/${flag.id}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Take back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, take it back' }));
    expect(await screen.findByText('Only the flagger can take a flag back.')).toBeTruthy();
    cleanup();
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag: { ...flag, flaggerId: other.accountId }, checks: [] } });
    at(`/flags/${flag.id}`);
    expect(await screen.findByText(/has not asked for a re-check yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Take back' })).toBeNull();
  });
});
