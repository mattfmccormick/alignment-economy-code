import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { api, ApiError } from '../../lib/api';
import { resetContactsForTest } from '../../lib/contacts';
import { resetMiningForTest } from '../../lib/mining';
import { activeStatus, testFlag, testParty } from '../../lib/human-test-fixtures';
import { Flags } from '../../pages/Flags';
import { FlagAccount } from '../../pages/FlagAccount';

// Flags for a miner: under the flags on this account and the ones it filed,
// every flag on the network with a status filter (the miner app's Flags list).
// Someone who is not a miner does not get the list.

const me = testParty(91);
const target = testParty(92);
const other = testParty(93);

vi.mock('../../lib/keys', () => ({ loadWallet: () => ({ accountId: me.accountId, privateKey: me.privateKey, publicKey: me.publicKey }) }));
const mockedApi = vi.hoisted(() => ({ getContacts: vi.fn(), getHumanStatus: vi.fn(), listFlags: vi.fn(), getMinerStatus: vi.fn(), getAccount: vi.fn() }));
vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  api: mockedApi,
  strictApi: mockedApi,
}));
const mockApi = vi.mocked(api);

const at = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/flags" element={<Flags />} />
        <Route path="/flags/new" element={<FlagAccount />} />
      </Routes>
    </MemoryRouter>,
  );
const minerAnswer = (isMiner: boolean) =>
  ({ success: true, data: isMiner ? { isMiner, miner: { id: 'm', accountId: me.accountId, tier: 1, isActive: true, registeredAt: 1, deactivatedAt: null } } : { isMiner, miner: null } }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  resetMiningForTest();
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
  mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
});
afterEach(() => cleanup());

describe('every flag on the network, for a miner', () => {
  it('asks the node for the chosen status and keeps Flag an account in view', async () => {
    mockApi.getMinerStatus.mockResolvedValue(minerAnswer(true));
    mockApi.listFlags.mockImplementation(async (q: { account?: string } = {}) =>
      ({ success: true, data: { flags: q.account ? [] : [testFlag({ targetId: target.accountId })] } }) as never);
    at('/flags');
    expect(await screen.findByText('Every flag on the network')).toBeTruthy();
    expect(await screen.findByText(target.accountId)).toBeTruthy();
    expect(mockApi.listFlags).toHaveBeenCalledWith({});
    expect(screen.getByRole('link', { name: 'Flag an account' })).toBeTruthy();

    mockApi.listFlags.mockResolvedValue({ success: true, data: { flags: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Passed' }));
    await waitFor(() => expect(mockApi.listFlags).toHaveBeenLastCalledWith({ status: 'passed' }));
    expect(await screen.findByText('No flag is passed.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Flag an account' })).toBeTruthy();
  });

  it('says so when the flags cannot be loaded', async () => {
    mockApi.getMinerStatus.mockResolvedValue(minerAnswer(true));
    mockApi.listFlags.mockImplementation(async (q: { account?: string } = {}) => {
      if (q.account) return { success: true, data: { flags: [] } } as never;
      throw new ApiError('nope', 500, 'INTERNAL', { message: 'Something broke on the node' });
    });
    at('/flags');
    expect(await screen.findByText('Something broke on the node')).toBeTruthy();
  });

  it('is not there for someone who is not a miner', async () => {
    mockApi.getMinerStatus.mockResolvedValue(minerAnswer(false));
    mockApi.listFlags.mockResolvedValue({ success: true, data: { flags: [] } });
    at('/flags');
    expect(await screen.findByText('On this account')).toBeTruthy();
    await waitFor(() => expect(mockApi.getMinerStatus).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Every flag on the network')).toBeNull();
    expect(mockApi.listFlags).not.toHaveBeenCalledWith({});
  });
});

describe('flagging from a lead (Mining, Leads)', () => {
  it('fills in both accounts of the pair', async () => {
    mockApi.getMinerStatus.mockResolvedValue(minerAnswer(true));
    mockApi.getAccount.mockResolvedValue({ success: true, data: { earnedBalance: (9_000n * 100_000_000n).toString() } as never });
    at(`/flags/new?target=${target.accountId}&other=${other.accountId}`);
    expect(((await screen.findByLabelText('First account')) as HTMLInputElement).value).toBe(target.accountId);
    expect((screen.getByLabelText('Second account') as HTMLInputElement).value).toBe(other.accountId);
  });
});
