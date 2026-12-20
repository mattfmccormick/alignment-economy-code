import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { Recurring } from './Recurring';
import { api } from '../lib/api';

vi.mock('../lib/keys', () => ({ loadWallet: () => ({ accountId: 'me', privateKey: 'priv', publicKey: 'pub' }) }));
vi.mock('../lib/api', () => ({
  getChainDomain: vi.fn(), resetNetworkId: vi.fn(),
  api: {
    getRecurring: vi.fn(), getContacts: vi.fn(), getNetworkStatus: vi.fn(),
    createRecurring: vi.fn(), updateRecurring: vi.fn(), deleteRecurring: vi.fn(),
  },
}));
const mockApi = vi.mocked(api);
const at = (iso: string) => Date.parse(iso) / 1000;
const ok = (data: unknown = {}) => ({ success: true, data }) as never;

// Sunday, December 20, 2026 is day 7 of the chain.
const network = (state = 'running') => mockApi.getNetworkStatus.mockResolvedValue(
  { success: true, data: { currentDay: 7, chain: { state } }, meta: { timestamp: at('2026-12-20T18:00:00Z') } } as never);
const rows = (over: Record<string, unknown>) => mockApi.getRecurring.mockResolvedValue(ok({ transfers: [{
  id: 'r1', from_id: 'me', to_id: 'you', amount: '70000000000', point_type: 'earned', schedule: 'daily',
  is_active: 1, created_at: at('2026-12-16T18:00:00Z'), last_executed_day: null, ...over,
}] }));

describe('the recurring transfers page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    network();
    rows({ schedule: 'monthly-weekday:1:2' });
    mockApi.getContacts.mockResolvedValue(ok({ contacts: [] }));
    for (const call of [mockApi.createRecurring, mockApi.updateRecurring, mockApi.deleteRecurring]) call.mockResolvedValue(ok());
  });
  afterEach(cleanup);

  it('sets one up for the 1st Tuesday, and says when that is', async () => {
    render(<Recurring />);
    expect(await screen.findByText('1st Tuesday of every month. Next: Tue, Jan 5')).toBeTruthy();
    fireEvent.click(screen.getByText('+ New'));
    fireEvent.change(screen.getByPlaceholderText('Account ID'), { target: { value: 'you' } });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '700' } });
    fireEvent.change(screen.getByLabelText('How often'), { target: { value: 'month-weekday' } });
    fireEvent.change(screen.getByLabelText('Weekday'), { target: { value: '2' } });
    expect(screen.getAllByText('1st Tuesday of every month. Next: Tue, Jan 5')).toHaveLength(2);
    fireEvent.click(screen.getByText('Create Recurring Transfer'));
    await waitFor(() => expect(mockApi.createRecurring).toHaveBeenCalledWith(expect.anything(),
      { toId: 'you', amount: 70_000_000_000, pointType: 'earned', schedule: 'monthly-weekday:1:2' }));
  });

  it('turned on again it starts from today, not from the days it was paused', async () => {
    rows({ is_active: 0, last_executed_day: 3 });
    render(<Recurring />);
    fireEvent.click(await screen.findByText(/^Paused/));
    await waitFor(() => expect(mockApi.updateRecurring).toHaveBeenCalledWith('r1', expect.anything(), { isActive: true, lastExecutedDay: 6 }));
  });

  it('other days start from today, another amount leaves the days alone', async () => {
    render(<Recurring />);
    fireEvent.click(await screen.findByText('Edit'));
    fireEvent.change(screen.getByDisplayValue('700'), { target: { value: '5' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(mockApi.updateRecurring).toHaveBeenLastCalledWith('r1', expect.anything(), { amount: 500_000_000, pointType: 'earned', schedule: 'monthly-weekday:1:2' }));
    fireEvent.click(await screen.findByText('Edit'));
    fireEvent.change(screen.getByLabelText('How often'), { target: { value: 'week' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(mockApi.updateRecurring).toHaveBeenLastCalledWith('r1', expect.anything(), { amount: 70_000_000_000, pointType: 'earned', schedule: 'weekly:1', lastExecutedDay: 6 }));
  });

  it('can be changed from earned to daily points, and back', async () => {
    for (const [from, to] of [['earned', 'active'], ['active', 'earned']]) {
      rows({ point_type: from });
      render(<Recurring />);
      fireEvent.click(await screen.findByText('Edit'));
      expect((screen.getByLabelText('Pay from') as HTMLSelectElement).value).toBe(from);
      fireEvent.change(screen.getByLabelText('Pay from'), { target: { value: to } });
      fireEvent.click(screen.getByText('Save'));
      await waitFor(() => expect(mockApi.updateRecurring).toHaveBeenLastCalledWith('r1', expect.anything(), { amount: 70_000_000_000, pointType: to, schedule: 'daily' }));
      cleanup();
    }
  });

  it('does not say today when today\'s payment is out', async () => {
    rows({ last_executed_day: 7 });
    render(<Recurring />);
    fireEvent.click(await screen.findByText('Edit'));
    expect(screen.getByText('Every day. Next: Mon, Dec 21')).toBeTruthy();
    expect(screen.queryByText(/Next: today/)).toBeNull();
  });

  it('a pause the node refused is not shown as paused', async () => {
    mockApi.updateRecurring.mockResolvedValue({ success: false, data: {}, error: { code: 'X', message: 'No answer' } } as never);
    render(<Recurring />);
    fireEvent.click(await screen.findByText(/^On/));
    expect((await screen.findByRole('alert')).textContent).toBe('No answer');
    expect(screen.getByText(/^On/)).toBeTruthy();
  });

  it('does not guess the day while the network stands still', async () => {
    network('paused');
    rows({ is_active: 0 });
    render(<Recurring />);
    fireEvent.click(await screen.findByText(/^Paused/));
    expect((await screen.findByRole('alert')).textContent).toContain('nothing was changed');
    expect(mockApi.updateRecurring).not.toHaveBeenCalled();
  });
});
