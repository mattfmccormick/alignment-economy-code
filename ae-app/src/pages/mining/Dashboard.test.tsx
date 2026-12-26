import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Dashboard from './Dashboard';
import { api, type Account, type MinerStatus } from '../../lib/api';

// The dashboard's tier card has to state the rules the node actually applies
// (ae-node/src/mining/tiers.ts). Since December 2026 there is no uptime or
// "online" rule, and Tier 2 needs the miner's own account verified as human, so
// a miner let in early under the start-up exemption must be told that, not told
// to keep working for a promotion that will not come.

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
    getAssignedPanels: vi.fn(),
    getJuryDuty: vi.fn(),
  }));
vi.mock('../../lib/api', () => ({
  api: mockedApi, strictApi: mockedApi,
}));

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

function serve(tier: 1 | 2, percentHuman: number) {
  mockApi.getMinerStatus.mockResolvedValue({ success: true, data: minerStatus(tier) });
  mockApi.getAccount.mockResolvedValue({ success: true, data: account(percentHuman) });
  mockApi.getNetworkStatus.mockResolvedValue({
    success: true,
    data: { participantCount: 3, blockHeight: 10, currentDay: 2, minerCount: 2 } as never,
  });
  mockApi.getAssignedPanels.mockResolvedValue({ success: true, data: { assignments: [] } } as never);
  mockApi.getJuryDuty.mockResolvedValue({ success: true, data: [] } as never);
}

function renderDashboard() {
  return render(
    <MemoryRouter>
      <Dashboard />
    </MemoryRouter>,
  );
}

describe('miner dashboard: tier card', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });
  afterEach(() => cleanup());

  it('explains the Tier 2 rules without any uptime or online requirement', async () => {
    serve(1, 100);
    renderDashboard();

    expect(await screen.findByText('You are an active miner')).toBeTruthy();
    expect(screen.getByText(/Do the work accurately and show up for jury duty/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'How tiers work' }));
    const tier2 = screen.getByText(/Verified miners with a track record/);
    expect(tier2.textContent).toMatch(/accurate reviews/);
    expect(tier2.textContent).toMatch(/no missed jury duty/);
    expect(tier2.textContent).toMatch(/checked once a day/);
    expect(tier2.textContent).not.toMatch(/online|uptime/i);
    expect(document.body.textContent).not.toMatch(/uptime|online reliably/i);
  });

  it('tells an unverified Tier 1 miner that verification, not more work, is what moves them up', async () => {
    serve(1, 0);
    renderDashboard();

    expect(
      await screen.findByText(/Your own account has to be verified as human before you can move up to Tier 2/),
    ).toBeTruthy();
    expect(screen.queryByText(/Do the work accurately and show up for jury duty/)).toBeNull();
  });

  it('shows a Tier 2 miner how to stay there', async () => {
    serve(2, 100);
    renderDashboard();

    expect(await screen.findByText('Tier 2')).toBeTruthy();
    expect(screen.getByText(/Keep reviews accurate and never miss jury duty to stay here/)).toBeTruthy();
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
