import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Wallet } from './Wallet';
import { api } from '../lib/api';
import type { TransactionData } from '../lib/types';

// Recent Activity on the home screen. A payment no block carries yet was drawn
// exactly like a settled one there (the History page had the label).

vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'me', privateKey: 'priv', publicKey: 'pub' }),
  clearWallet: vi.fn(),
}));
vi.mock('../hooks/useAccount', () => ({
  useAccount: () => ({
    account: {
      percentHuman: 100, percentOfEconomy: 1, isEscrowed: false,
      activeBalance: '0', supportiveBalance: '0', ambientBalance: '0', earnedBalance: '0', lockedBalance: '0',
    },
    loading: false, error: null, refresh: () => {},
  }),
}));
vi.mock('../components/wallet/ShareDisplay', () => ({ ShareDisplay: () => null }));
vi.mock('../lib/recurring', () => ({ runDueRecurringTransfers: vi.fn().mockResolvedValue({ executed: 0 }) }));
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
