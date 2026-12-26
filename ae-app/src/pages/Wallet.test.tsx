import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Wallet } from './Wallet';
import { api } from '../lib/api';
import { runDueRecurringTransfers } from '../lib/recurring';
import type { TransactionData } from '../lib/types';

// Recent Activity on the home screen. A payment no block carries yet was drawn
// exactly like a settled one there (the History page had the label).

vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'me', privateKey: 'priv', publicKey: 'pub' }),
  clearWallet: vi.fn(),
}));
const accountType = vi.hoisted(() => ({ current: 'individual' }));
vi.mock('../hooks/useAccount', () => ({
  useAccount: () => ({
    account: {
      type: accountType.current,
      percentHuman: 100, percentOfEconomy: 1, isEscrowed: false,
      activeBalance: '0', supportiveBalance: '0', ambientBalance: '0', earnedBalance: '0', lockedBalance: '0',
    },
    loading: false, error: null, refresh: () => {},
  }),
}));
vi.mock('../components/wallet/ShareDisplay', () => ({ ShareDisplay: () => null }));
vi.mock('../lib/recurring', () => ({ chainDay: () => ({ currentDay: 7, today: 20_000 }), runDueRecurringTransfers: vi.fn() }));
const ws = vi.hoisted(() => ({ handler: null as ((d: Record<string, unknown>) => void) | null }));
vi.mock('../lib/websocket', () => ({
  wsClient: { on: (_: string, h: (d: Record<string, unknown>) => void) => { ws.handler = h; return () => {}; } },
}));
vi.mock('../lib/api', () => ({ api: { getNetworkStatus: vi.fn(), getTransactions: vi.fn() } }));
const mockApi = vi.mocked(api);

const tx = (id: string, blockNumber: number | null): TransactionData => ({
  id, from: 'me', to: `someone-${id}`, amount: '500000000', fee: '0', netAmount: '500000000',
  pointType: 'active', isInPerson: false, recipientIsHuman: true, memo: '', signature: 's',
  receiverSignature: null, timestamp: Math.floor(Date.now() / 1000), blockNumber,
});
const serve = (...list: TransactionData[]) =>
  mockApi.getTransactions.mockResolvedValue({ success: true, data: { transactions: list, total: list.length } } as never);
const show = () => render(<MemoryRouter><Wallet /></MemoryRouter>);

describe('Recent Activity on the wallet home screen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getNetworkStatus.mockResolvedValue({ success: false, data: {} } as never);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('marks a payment that waits for its block, and only that one', async () => {
    serve(tx('a', null), tx('b', 12));
    show();
    expect(await screen.findAllByText('Pending')).toHaveLength(1);
    expect(screen.getByText('Waiting for the next block')).toBeTruthy();
  });

  it('drops the label when the balance moves', async () => {
    serve(tx('a', null));
    show();
    await screen.findByText('Pending');
    serve(tx('a', 13));
    await act(async () => ws.handler!({ accountId: 'me' }));
    expect(screen.queryByText('Pending')).toBeNull();
  });

  it('notices a payment that was cancelled, which moves no balance', async () => {
    vi.useFakeTimers();
    serve(tx('a', null));
    show();
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByText('Pending')).toBeTruthy();
    serve();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByText('No transactions yet')).toBeTruthy();
  });
});

describe('recurring transfers on the wallet home screen', () => {
  const run = vi.mocked(runDueRecurringTransfers);
  beforeEach(() => {
    vi.clearAllMocks();
    serve();
    mockApi.getNetworkStatus.mockResolvedValue({ success: true, data: { currentDay: 7 } } as never);
    run.mockResolvedValue({ executed: 0, sent: [], failed: [] });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('says so when one did not go out', async () => {
    run.mockResolvedValue({ executed: 0, sent: [], failed: [{ id: 'r1', toId: 'you', amount: '70000000000', reason: 'Not enough points' }] });
    show();
    const note = await screen.findByRole('alert');
    expect(note.textContent).toContain('may not have gone out');
    expect(note.textContent).toContain('Not enough points');
  });

  it('a wallet left open looks again, and stops when the screen is left', async () => {
    vi.useFakeTimers();
    const { unmount } = show();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

// A business or group gets no daily points (white paper section 2), so its
// home screen leaves out the daily allowances and proving human.
describe('the wallet home screen for a business', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getNetworkStatus.mockResolvedValue({ success: false, data: {} } as never);
    serve();
  });
  afterEach(() => {
    cleanup();
    accountType.current = 'individual';
  });

  it('says it is a business account and shows no daily allowances', async () => {
    accountType.current = 'company';
    show();
    expect(await screen.findByText('Business account')).toBeTruthy();
    expect(screen.getByText(/gets no daily points/)).toBeTruthy();
    expect(screen.queryByText('Allocations')).toBeNull();
  });

  it("a person's account still shows them", async () => {
    show();
    expect(await screen.findByText('Allocations')).toBeTruthy();
    expect(screen.queryByText('Business account')).toBeNull();
  });
});
