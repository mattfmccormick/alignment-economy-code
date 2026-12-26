import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import Income from './Income';
import { api, type Account } from '../../lib/api';

// The "How Miners Earn Points" card has to describe what the node pays
// (ae-node src/mining/rewards.ts, src/mining/tiers.ts, src/court/settlement.ts).
// It used to promise a verification fee that does not exist, an "epoch"
// lottery where Tier 1 gets fewer entries (the fee pool is paid every block,
// and only Tier 2 is in the lottery), and a "% Human" that sets the daily
// allocation (everyone gets the full allocation; % Human scales spends).

vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'miner-me', privateKey: 'priv', publicKey: 'pub' }),
}));

const mockedApi = vi.hoisted(() => ({
    getAccount: vi.fn(),
    getLedger: vi.fn(),
  }));
vi.mock('../../lib/api', () => ({
  api: mockedApi, strictApi: mockedApi,
}));

const mockApi = vi.mocked(api);

const account = {
  id: 'miner-me',
  type: 'individual',
  percentHuman: 80,
  activeBalance: '0',
  supportiveBalance: '0',
  ambientBalance: '0',
  earnedBalance: '0',
  lockedBalance: '0',
} as Account;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function renderIncome(entries: unknown[] = []) {
  mockApi.getAccount.mockResolvedValue({ success: true, data: account });
  mockApi.getLedger.mockResolvedValue({ success: true, data: { entries, total: entries.length, page: 1, limit: 100 } } as never);
  render(<Income />);
  await screen.findByText('How Miners Earn Points');
}

describe('Income: how miners earn', () => {
  it('describes the per-block fee split the node pays', async () => {
    await renderIncome();
    expect(screen.getByText(/Every block, the fee pool goes to miners whose computer is on duty/)).toBeTruthy();
    expect(screen.getByText(/one Tier 2 miner drawn by lottery each block/)).toBeTruthy();
    expect(screen.queryByText(/epoch/i)).toBeNull();
    expect(screen.queryByText(/more entries/i)).toBeNull();
  });

  it('does not promise a verification fee or a % Human daily allocation', async () => {
    await renderIncome();
    expect(screen.queryByText(/verification fee/i)).toBeNull();
    expect(screen.queryByText(/determines daily allocation/i)).toBeNull();
    expect(screen.getByText(/Reviews don't pay on their own/)).toBeTruthy();
  });

  it('describes jury rewards as the stakes of jurors who lost', async () => {
    await renderIncome();
    expect(screen.getByText(/stakes of jurors who voted the other way or never voted/)).toBeTruthy();
  });

  it('lists a jury reward as income', async () => {
    await renderIncome([
      {
        id: 'l-1',
        account_id: 'miner-me',
        change_type: 'jury_reward',
        point_type: 'earned',
        amount: '500000000',
        balance_before: '0',
        balance_after: '500000000',
        reference_id: 'court:c-1:juror-reward:1',
        timestamp: 1_700_000_000,
      },
    ]);
    expect(screen.getAllByText('Jury reward').length).toBeGreaterThan(0);
  });
});
