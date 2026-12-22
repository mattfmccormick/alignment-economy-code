import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { BalanceHistory } from './BalanceHistory';
import { ShareHistory } from './ShareHistory';
import { BalanceCard } from '../components/wallet/BalanceCard';
import { api } from '../lib/api';

vi.mock('../lib/keys', () => ({ loadWallet: () => ({ accountId: 'me' }) }));
vi.mock('../lib/api', () => ({ api: { getBalanceHistory: vi.fn(), getShareHistory: vi.fn() } }));
// Charts need a real screen size; the numbers are in the list.
vi.mock('../components/wallet/HistoryChart', async (original) => ({ ...(await original<object>()), HistoryChart: () => null }));
const mockApi = vi.mocked(api);
const pts = (n: number) => String(BigInt(Math.round(n * 100)) * 1_000_000n);

const DAYS = [
  { day: 1, date: '2026-12-21', start: pts(1_000_000), end: pts(1_400_000), changes: [{ type: 'tx_receive', amount: pts(400_000) }] },
  {
    day: 2, date: '2026-12-22', start: pts(1_400_000), end: pts(1_541_000),
    changes: [{ type: 'rebase', amount: pts(140_000) }, { type: 'fee_distribution', amount: pts(2_000) }, { type: 'tx_send', amount: pts(-1_000) }],
  },
];

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('the balance day by day', () => {
  it('opens from the balance on the home screen', () => {
    render(<MemoryRouter><BalanceCard earnedBalance={pts(1_400_000)} lockedBalance="0" /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'See your balance day by day' }).getAttribute('href')).toBe('/balance');
    expect(screen.getByText('1,400,000.00')).toBeTruthy();
  });

  it('lists every day newest first, and a tapped day like a bank statement', async () => {
    mockApi.getBalanceHistory.mockResolvedValue({ success: true, data: { days: DAYS, currentDay: 2, joinedDay: 1 } } as never);
    render(<BalanceHistory />);
    const rows = await screen.findAllByRole('button');
    expect(rows.map((r) => r.textContent)).toEqual([
      'Tue, Dec 22Today so far1,541,000.00+141,000.00',
      'Mon, Dec 211,400,000.00+400,000.00',
    ]);
    fireEvent.click(rows[0]);
    const lines = screen.getAllByRole('term').map((t) => `${t.textContent} ${t.nextSibling?.textContent}`);
    expect(lines).toEqual([
      'Start of the day 1,400,000.00', 'Nightly rebase +140,000.00', 'Miner fees +2,000.00', 'Sent -1,000.00', 'Now 1,541,000.00',
    ]);
  });

  it('says so when the node cannot be reached, or runs an older version without it', async () => {
    mockApi.getBalanceHistory.mockRejectedValue(new Error('offline'));
    render(<BalanceHistory />);
    expect((await screen.findByRole('alert')).textContent).toContain("Can't reach the node");
    cleanup();
    mockApi.getBalanceHistory.mockResolvedValue({ success: false, error: { code: 'NOT_FOUND', message: '' } } as never);
    render(<BalanceHistory />);
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load your balance history');
  });
});

describe('the share day by day', () => {
  it('lists every day with its change', async () => {
    mockApi.getShareHistory.mockResolvedValue({
      success: true,
      data: { points: [{ day: 1, date: '2026-12-21', percentOfEconomy: 36.5 }, { day: 2, date: '2026-12-22', percentOfEconomy: 37.25 }], currentDay: 2, joinedDay: 1 },
    } as never);
    render(<ShareHistory />);
    const rows = await screen.findAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual(['Tue, Dec 22Today so far37.25%+0.7500%', 'Mon, Dec 2136.50%First day']);
  });
});
