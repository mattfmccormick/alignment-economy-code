import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Recurring } from './Recurring';
import { amountToSend } from '../lib/fees';
import { api } from '../lib/api';

const me = { accountId: 'me', privateKey: 'priv', publicKey: 'pub' };
vi.mock('../lib/keys', () => ({ loadWallet: () => me }));
vi.mock('../lib/crypto', () => ({ signTransaction: vi.fn(), signStandingOperation: (op: object) => ({ ...op, signature: 'sig' }) }));
vi.mock('../lib/api', () => ({
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'ab' })), resetNetworkId: vi.fn(),
  api: {
    getStandingOrders: vi.fn(), sendStandingOperation: vi.fn(), getAccount: vi.fn(),
    getRecurring: vi.fn(), getContacts: vi.fn(), getNetworkStatus: vi.fn(), updateRecurring: vi.fn(), deleteRecurring: vi.fn(),
  },
}));
const mockApi = vi.mocked(api);
// A real account number is 40 characters, 0-9 and a-f; the form checks it.
const YOU = 'ab'.repeat(20);
const at = (iso: string) => Date.parse(iso) / 1000;
// Sunday, December 20, 2026 is day 7 of the chain.
const NOW = at('2026-12-20T18:00:00Z');
const ok = (data: unknown = {}) => ({ success: true, data, meta: { timestamp: NOW } }) as never;

const order = { id: 'o1', from: 'me', to: 'you', kind: 'all', pointType: 'active', amount: null, schedule: 'daily', createdAt: NOW - 90_000, updatedAt: NOW - 90_000, lastDay: 7, lastResult: 'paid' };
const standing = (over: Record<string, unknown> = {}) => mockApi.getStandingOrders.mockResolvedValue(
  ok({ orders: [], pending: [], lastChangeAt: null, currentDay: 7, network: { state: 'open', computers: 3, outdated: 0 }, ...over }));
const running = (state = 'running') => mockApi.getNetworkStatus.mockResolvedValue(ok({ currentDay: 7, chain: { state } }));
const human = (percentHuman: number) => mockApi.getAccount.mockResolvedValue(ok({ percentHuman }));
const show = () => render(<MemoryRouter><Recurring /></MemoryRouter>);
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('the recurring transfers page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    running();
    standing();
    human(100);
    mockApi.getContacts.mockResolvedValue(ok({ contacts: [] }));
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [] }));
    for (const call of [mockApi.sendStandingOperation, mockApi.updateRecurring, mockApi.deleteRecurring]) call.mockResolvedValue(ok());
  });
  afterEach(cleanup);

  it('sends all daily points to a family member in three steps, starting tomorrow', async () => {
    show();
    fireEvent.click(await screen.findByText('+ New'));
    fireEvent.change(screen.getByPlaceholderText('Paste their account number'), { target: { value: ` ${YOU} ` } });
    expect(screen.getByText('Every day. Next: Mon, Dec 21 at 4:00 AM EST')).toBeTruthy();
    standing({ pending: [{ type: 'standing_order_set', accountId: 'me', orderId: null, to: YOU, kind: 'all', pointType: 'active', amount: null, schedule: 'daily', timestamp: NOW }] });
    mockApi.getStandingOrders.mockResolvedValueOnce(ok({ orders: [], pending: [], lastChangeAt: null, currentDay: 7, network: { state: 'open', computers: 3, outdated: 0 } }));
    fireEvent.click(screen.getByText('Create Recurring Transfer'));
    expect(await screen.findByText('Waiting for the next block (a few seconds)')).toBeTruthy();
    expect(mockApi.sendStandingOperation).toHaveBeenCalledWith({
      type: 'standing_order_set', accountId: 'me', orderId: null, to: YOU, kind: 'all', pointType: 'active', amount: null, schedule: 'daily', timestamp: NOW, signature: 'sig',
    });
    expect(screen.queryByText('Create Recurring Transfer')).toBeNull();
  });

  it('takes a pasted number for someone not in your contacts, and checks it', async () => {
    mockApi.getContacts.mockResolvedValue(ok({ contacts: [{ id: 'c1', contact_account_id: 'cd'.repeat(20), nickname: 'Leo' }] }));
    show();
    fireEvent.click(await screen.findByText('+ New'));
    await screen.findByRole('option', { name: 'Leo' });
    const create = screen.getByText('Create Recurring Transfer') as HTMLButtonElement;

    // Picking a contact shows their full number.
    fireEvent.change(screen.getByDisplayValue('Select a contact...'), { target: { value: 'cd'.repeat(20) } });
    expect(screen.getByText('cd'.repeat(20))).toBeTruthy();

    // Someone else: paste their number. A short one is refused, with the reason.
    fireEvent.change(screen.getByDisplayValue('Leo'), { target: { value: '__other__' } });
    fireEvent.change(screen.getByPlaceholderText('Paste their account number'), { target: { value: YOU.slice(0, 39) } });
    expect(screen.getByText('An account number is 40 characters. This one has 39.')).toBeTruthy();
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('Paste their account number'), { target: { value: YOU.toUpperCase() } });
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    await waitFor(() => expect(mockApi.sendStandingOperation).toHaveBeenCalledWith(expect.objectContaining({ to: YOU })));
  });

  it('a set amount, from earned points, on the 1st Tuesday', async () => {
    show();
    fireEvent.click(await screen.findByText('+ New'));
    fireEvent.change(screen.getByPlaceholderText('Paste their account number'), { target: { value: YOU } });
    choose('What to send', 'amount');
    const create = screen.getByText('Create Recurring Transfer') as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    // 1,440 daily points a day, and the fee comes on top: at most 1,432.80 arrives.
    choose('Amount they get', '1440');
    expect(screen.getByText(/the most that can arrive\s+is 1,432\.80/)).toBeTruthy();
    expect(create.disabled).toBe(true);
    choose('Amount they get', '2000');
    choose('Pay from', 'earned');
    // The fee goes on top: 2,000 arrives, 2,010.05 is paid.
    expect(screen.getByText('You pay 2,010.05 each time, the 0.5% fee included.')).toBeTruthy();
    choose('How often', 'month-weekday');
    choose('Weekday', '2');
    expect(screen.getByText('1st Tuesday of every month. Next: Tue, Jan 5 at 4:00 AM EST')).toBeTruthy();
    fireEvent.click(create);
    await waitFor(() => expect(mockApi.sendStandingOperation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'amount', pointType: 'earned', amount: amountToSend(200000000000n, 'earned', 'individual', 100)!.toString(), schedule: 'monthly-weekday:1:2' })));
  });

  it('shows how the last one went, changes it, and stops it', async () => {
    standing({ orders: [order], lastChangeAt: NOW });
    show();
    expect(await screen.findByText('All daily points')).toBeTruthy();
    expect(screen.getByText('Every day. Next: Mon, Dec 21 at 4:00 AM EST')).toBeTruthy();
    expect(screen.getByText('Sent today')).toBeTruthy();
    fireEvent.click(screen.getByText('Edit'));
    choose('What to send', 'rest');
    expect(screen.getByText('Every day. Next: Mon, Dec 21 at 3:59 AM EST')).toBeTruthy();
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(mockApi.sendStandingOperation).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'o1', to: 'you', kind: 'rest', timestamp: NOW })));
    fireEvent.click(await screen.findByText('Stop'));
    await waitFor(() => expect(mockApi.sendStandingOperation).toHaveBeenLastCalledWith({ type: 'standing_order_cancel', accountId: 'me', orderId: 'o1', timestamp: NOW, signature: 'sig' }));
  });

  it('a change the node refused says so, and the order stays as it was', async () => {
    standing({ orders: [{ ...order, lastResult: 'nothing_left' }] });
    mockApi.sendStandingOperation.mockResolvedValue({ success: false, data: {}, error: { code: 'X', message: 'No answer' } } as never);
    show();
    expect((await screen.findByText(/^Not sent today: there were no daily points left/))).toBeTruthy();
    fireEvent.click(screen.getByText('Stop'));
    expect((await screen.findByRole('alert')).textContent).toBe('No answer');
    expect(screen.getByText('On')).toBeTruthy();
  });

  it('warns someone whose points burn', async () => {
    human(60);
    show();
    fireEvent.click(await screen.findByText('+ New'));
    expect(screen.getByText(/You are 60% human, so 40% of the daily points you send burns/)).toBeTruthy();
  });

  it('cannot be set up before enough computers have the update', async () => {
    standing({ network: { state: 'blocked', computers: 3, outdated: 2 } });
    show();
    expect((await screen.findByRole('status')).textContent).toMatch(/^2 of the 3 computers .* Update them first/);
    expect(screen.queryByText('+ New')).toBeNull();
  });

  it('asks for a restart when this computer\'s own node is the older one', async () => {
    mockApi.getStandingOrders.mockResolvedValue({ success: false, data: {}, error: { code: 'OLDER_NODE', message: 'older' } } as never);
    show();
    expect((await screen.findByRole('status')).textContent).toMatch(/older version/);
    expect(screen.queryByText('+ New')).toBeNull();
  });

  const oldRow = { id: 'r1', from_id: 'me', to_id: 'you', amount: '70000000000', point_type: 'active', schedule: 'daily', is_active: 1, created_at: NOW - 400_000, last_executed_day: 7 };
  const sameOnChain = { ...order, kind: 'amount', amount: '70000000000' };

  it('hands over one the wallet has been sending, and removes it once the network has it', async () => {
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [oldRow] }));
    show();
    expect(await screen.findByText('Every day. Next: Mon, Dec 21')).toBeTruthy();
    fireEvent.click(screen.getByText('Let the network send it'));
    await waitFor(() => expect(mockApi.sendStandingOperation).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'you', kind: 'amount', pointType: 'active', amount: '70000000000', schedule: 'daily' })));
    expect(mockApi.updateRecurring).toHaveBeenCalledWith('r1', me, { isActive: false });
    expect(mockApi.deleteRecurring).not.toHaveBeenCalled();
    cleanup();
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [{ ...oldRow, is_active: 0 }] }));
    standing({ orders: [sameOnChain] });
    show();
    await waitFor(() => expect(mockApi.deleteRecurring).toHaveBeenCalledWith('r1', me));
    // 700.00 is sent each day; with the fee taken out, 696.50 arrives.
    expect(await screen.findByText('696.50 daily points')).toBeTruthy();
    expect(screen.queryByText('Let the network send it')).toBeNull();
  });

  it('a paused one says nobody sends it, and turned on again it starts from today', async () => {
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [{ ...oldRow, is_active: 0, last_executed_day: 3 }] }));
    show();
    expect(await screen.findByText('Every day. Paused, so nobody sends it')).toBeTruthy();
    fireEvent.click(screen.getByText('Turn on'));
    await waitFor(() => expect(mockApi.updateRecurring).toHaveBeenCalledWith('r1', me, { isActive: true, lastExecutedDay: 6 }));
  });

  it('warns when both the wallet and the network send the same', async () => {
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [oldRow] }));
    standing({ orders: [sameOnChain] });
    show();
    expect(await screen.findByText(/it is paid twice/)).toBeTruthy();
    expect(mockApi.deleteRecurring).not.toHaveBeenCalled();
  });

  it.each([['the network stands still', 'paused', 'open'], ['other computers are still on the older version', 'running', 'waiting']])('cannot be handed over while %s', async (_, chain, state) => {
    running(chain);
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [oldRow] }));
    standing({ network: { state, computers: 3, outdated: 1 } });
    show();
    expect(((await screen.findByText('Let the network send it')) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/once the network is running and every computer is updated/)).toBeTruthy();
  });

  it('one that has not started can be stopped, and the wait is named for what it is', async () => {
    running('paused');
    standing({ pending: [{ ...order, type: 'standing_order_set', accountId: 'me', orderId: null, timestamp: NOW, newId: 'n1' }] });
    show();
    expect(await screen.findByText(/it is not making blocks right now/)).toBeTruthy();
    fireEvent.click(screen.getByText('Stop'));
    await waitFor(() => expect(mockApi.sendStandingOperation).toHaveBeenCalledWith(
      { type: 'standing_order_cancel', accountId: 'me', orderId: 'n1', timestamp: NOW + 1, signature: 'sig' }));
  });
});
