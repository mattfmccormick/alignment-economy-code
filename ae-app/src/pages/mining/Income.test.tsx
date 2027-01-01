import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import Income from './Income';
import { api, type Account } from '../../lib/api';

// The Income page has to describe what the node pays on the add chain
// (ae-node people/node-bonus.ts, people/pots.ts): the node bonus, the daily
// drawing from the miner pot, and bounties from the finder pot. It must not
// promise the old per-block tiers, jury pay or a % Human score.

vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'miner-me', privateKey: 'priv', publicKey: 'pub' }),
}));

const mockedApi = vi.hoisted(() => ({
  getAccount: vi.fn(),
  getLedger: vi.fn(),
  getDrawings: vi.fn(),
  getPeopleAccount: vi.fn(),
  getPeopleStatus: vi.fn(),
}));
vi.mock('../../lib/api', async (original) => ({
  ...(await original<typeof import('../../lib/api')>()),
  api: mockedApi,
  strictApi: mockedApi,
}));

const mockApi = vi.mocked(api);

const account = {
  id: 'miner-me',
  type: 'individual',
  percentHuman: 100,
  activeBalance: '0',
  supportiveBalance: '0',
  ambientBalance: '0',
  earnedBalance: '0',
  lockedBalance: '0',
} as Account;

const SETTINGS = {
  'people.finder_share': 0.2, 'people.drawing_share': 0.6, 'people.bounty_points': 1440,
  'people.node_bonus_points': 144, 'people.node_bonus_uptime': 0.99, 'people.ticket_window_days': 30,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function renderIncome(entries: unknown[] = [], drawings: unknown[] = []) {
  mockApi.getAccount.mockResolvedValue({ success: true, data: account });
  mockApi.getLedger.mockResolvedValue({ success: true, data: { entries, total: entries.length, page: 1, limit: 100 } } as never);
  mockApi.getDrawings.mockResolvedValue({ success: true, data: { drawings } } as never);
  mockApi.getPeopleAccount.mockResolvedValue({ success: true, data: { tickets: 12, today: { day: 3, blocks: 200, signed: 199 } } } as never);
  mockApi.getPeopleStatus.mockResolvedValue({
    success: true,
    data: { day: 3, blocksToday: 200, pots: { finder: '20000000000', miner: '80000000000' }, bountiesWaiting: 1, accounts: {}, settings: SETTINGS },
  } as never);
  render(<Income />);
  await screen.findByText('How Miners Earn Points');
}

describe('Income: how miners earn', () => {
  it('describes the node bonus, the daily drawing and the finder pot the node pays', async () => {
    await renderIncome();
    expect(await screen.findByText(/signs 99% or more of the blocks on time, you get 144 earned points/)).toBeTruthy();
    expect(screen.getByText(/20% to the finder pot for bounties/)).toBeTruthy();
    expect(screen.getByText(/60% of the miner pot goes to one winner drawn by ticket/)).toBeTruthy();
    expect(screen.getByText(/No bounty for flagging someone you added/)).toBeTruthy();
  });

  it('does not promise tiers, jury pay or a % Human score', async () => {
    await renderIncome();
    await screen.findByText(/144 earned points/);
    expect(screen.queryByText(/Tier 2/)).toBeNull();
    expect(screen.queryByText(/jur(y|or)/i)).toBeNull();
    expect(screen.queryByText(/% Human/)).toBeNull();
  });

  it('shows today\'s signing, the tickets, the pots and the last drawing', async () => {
    await renderIncome([], [{ day: 2, pot: '100000000000', winnerId: 'miner-me', prize: '60000000000', evenEach: '20000000000', evenCount: 2, tickets: 3, at: 1_767_225_600 }]);
    expect(await screen.findByText('199 of 200')).toBeTruthy();
    expect(screen.getByText('12')).toBeTruthy();
    expect(screen.getByText('800')).toBeTruthy(); // miner pot
    expect(screen.getByText('200')).toBeTruthy(); // finder pot
    expect(screen.getByText('You won 600')).toBeTruthy();
    expect(screen.getByText(/1 bounties waiting/)).toBeTruthy();
  });

  it('lists a node bonus as income', async () => {
    await renderIncome([
      {
        id: 'l-1',
        account_id: 'miner-me',
        change_type: 'node_bonus',
        point_type: 'earned',
        amount: '14400000000',
        balance_before: '0',
        balance_after: '14400000000',
        reference_id: 'node_bonus:3',
        timestamp: 1_700_000_000,
      },
    ]);
    expect(screen.getAllByText('Node bonus').length).toBeGreaterThan(0);
  });

  it('says plainly when nothing has been earned yet', async () => {
    await renderIncome();
    expect(screen.getByText('No income yet')).toBeTruthy();
    expect(await screen.findByText('None yet.')).toBeTruthy();
  });
});
