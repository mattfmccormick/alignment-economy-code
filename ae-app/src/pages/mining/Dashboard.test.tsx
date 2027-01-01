import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Dashboard from './Dashboard';
import { api, type Account, type MinerStatus } from '../../lib/api';

// The dashboard has to state the pay the node actually gives on the add chain
// (ae-node people/node-bonus.ts): the node bonus for a day with 99% of the
// blocks signed on time, and a drawing ticket for each such day. There are no
// tiers, reviews or jury votes any more.

const { clearWallet } = vi.hoisted(() => ({ clearWallet: vi.fn() }));
vi.mock('../../lib/keys', () => ({
  clearWallet,
  loadWallet: () => ({ accountId: 'miner-me', privateKey: 'priv', publicKey: 'pub' }),
}));

// The card about the computer has its own tests.
vi.mock('../../components/ComputerCard', () => ({ default: ({ accountId }: { accountId: string }) => <p>computer of {accountId}</p> }));

const mockedApi = vi.hoisted(() => ({
    getMinerStatus: vi.fn(),
    getAccount: vi.fn(),
    getNetworkStatus: vi.fn(),
    getPeopleAccount: vi.fn(),
    getPeopleStatus: vi.fn(),
  }));
vi.mock('../../lib/api', () => ({
  api: mockedApi, strictApi: mockedApi,
}));

const SETTINGS = { 'people.node_bonus_points': 144, 'people.node_bonus_uptime': 0.99, 'people.ticket_window_days': 30 };

const mockApi = vi.mocked(api);

function minerStatus(tier: 1 | 2): MinerStatus {
  return {
    isMiner: true,
    miner: { id: 'm-1', accountId: 'miner-me', tier, isActive: true, registeredAt: 1_700_000_000, deactivatedAt: null },
  };
}

function account(percentHuman: number): Account {
  return {
    id: 'miner-me',
    type: 'individual',
    percentHuman,
    activeBalance: '0',
    supportiveBalance: '0',
    ambientBalance: '0',
    earnedBalance: '0',
    lockedBalance: '0',
  } as Account;
}

function serve(tier: 1 | 2, percentHuman: number, signed = 100) {
  mockApi.getMinerStatus.mockResolvedValue({ success: true, data: minerStatus(tier) });
  mockApi.getAccount.mockResolvedValue({ success: true, data: account(percentHuman) });
  mockApi.getNetworkStatus.mockResolvedValue({
    success: true,
    data: { participantCount: 3, blockHeight: 10, currentDay: 2, minerCount: 2 } as never,
  });
  mockApi.getPeopleStatus.mockResolvedValue({ success: true, data: { settings: SETTINGS } } as never);
  mockApi.getPeopleAccount.mockResolvedValue({ success: true, data: { tickets: 7, today: { day: 2, blocks: 100, signed } } } as never);
}

function renderDashboard() {
  return render(
    <MemoryRouter>
      <Dashboard />
    </MemoryRouter>,
  );
}

describe('miner dashboard: the node bonus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });
  afterEach(() => cleanup());

  it('says what a day on earns, with no tiers, reviews or juries', async () => {
    serve(1, 100);
    renderDashboard();

    expect(await screen.findByText('You are an active miner')).toBeTruthy();
    expect(await screen.findByText(/signs 99% or more of the blocks on time, you get 144 earned points and one\s+ticket in the daily drawing/)).toBeTruthy();
    expect(screen.queryByText(/Tier/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/jury|Checks to do|People to verify/i);
  });

  it('shows today\'s blocks signed and the tickets, on track at 99%', async () => {
    serve(1, 100, 99);
    renderDashboard();
    expect(await screen.findByText('99 of 100')).toBeTruthy();
    expect(screen.getByText('On track for the node bonus →')).toBeTruthy();
    expect(screen.getByText('7')).toBeTruthy();
  });

  it('says what is missing below 99%', async () => {
    serve(1, 100, 98);
    renderDashboard();
    expect(await screen.findByText('98 of 100')).toBeTruthy();
    expect(screen.getByText('Needs 99% for the node bonus →')).toBeTruthy();
  });
});

// A browser stays signed in after a new network is set up on the same machine.
// The dashboard used to offer "Register as Miner" to an account this network
// does not have, and answered the click with the node's raw error.
describe('miner dashboard: an account this network does not have', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    serve(1, 0);
    mockApi.getMinerStatus.mockResolvedValue({ success: true, data: { isMiner: false, miner: null } } as never);
  });
  afterEach(() => cleanup());

  const notFound = (pending: boolean) =>
    Object.assign(new Error('Account not found: miner-me'), { status: 404, code: 'NOT_FOUND', error: { pending } });

  it('says so, shows which account it is, and logs out', async () => {
    mockApi.getAccount.mockRejectedValue(notFound(false));
    renderDashboard();

    expect(await screen.findByText(/This network does not know the account/)).toBeTruthy();
    expect(screen.getByText('miner-me')).toBeTruthy();
    expect(screen.getByText(/make sure you have its 12 words or its key file/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Become a miner' })).toBeNull();

    expect(clearWallet).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(clearWallet).toHaveBeenCalledTimes(1);
  });

  it('does not say so of an account that waits for its block, or when the node gives another error', async () => {
    for (const reason of [notFound(true), Object.assign(new Error('busy'), { status: 429, code: 'RATE_LIMITED' })]) {
      mockApi.getAccount.mockRejectedValue(reason);
      renderDashboard();
      expect(await screen.findByRole('button', { name: 'Become a miner' })).toBeTruthy();
      expect(screen.queryByText(/This network does not know the account/)).toBeNull();
      cleanup();
    }
  });
});
