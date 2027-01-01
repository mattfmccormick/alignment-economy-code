import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { api } from './api';
import { standingCanonical } from './crypto';
import { clearHandedOver, describeTerms, handOver, lastTime, networkHas, nextTime, setUpStandingOrder, signingTime, stopStandingOrder } from './standing';
import { dayOf } from './schedule';
import type { RecurringTransferData, StandingOrder, StandingOrders, StandingOrderSet } from './types';

vi.mock('./api', () => ({
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'ab'.repeat(32) })),
  resetNetworkId: vi.fn(),
  api: {
    getStandingOrders: vi.fn(), sendStandingOperation: vi.fn(), sendTransaction: vi.fn(),
    getRecurring: vi.fn(), updateRecurring: vi.fn(), deleteRecurring: vi.fn(), getNetworkStatus: vi.fn(),
  },
}));
const mockApi = vi.mocked(api);
const ok = (data: unknown = {}, timestamp = 1000) => ({ success: true, data, meta: { timestamp } }) as never;
const refused = { success: false, data: {}, error: { code: 'STANDING_ORDER_REFUSED', message: 'No' } } as never;
const day = (date: string): number => dayOf(Date.parse(`${date}T17:00:00Z`) / 1000);
const me = { accountId: 'aa'.repeat(20), privateKey: Array.from(ml_dsa65.keygen(new Uint8Array(32)).secretKey, (b) => b.toString(16).padStart(2, '0')).join('') };
const you = 'bb'.repeat(20);
const state = (over = {}) => ok({ orders: [], pending: [], lastChangeAt: null, currentDay: 1, network: { state: 'open', computers: 1, outdated: 0 }, ...over });
const sent = () => mockApi.sendStandingOperation.mock.calls.map(([op]) => op);

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.getStandingOrders.mockResolvedValue(state());
  for (const call of [mockApi.sendStandingOperation, mockApi.sendTransaction, mockApi.updateRecurring, mockApi.deleteRecurring]) call.mockResolvedValue(ok());
});

describe('signing', () => {
  it('covers the bytes the node checks (ae-node/tests/standing-orders.test.ts pins the same)', () => {
    const base = { accountId: 'aa'.repeat(20), timestamp: 1_790_000_000 };
    expect(standingCanonical({ ...base, type: 'standing_order_set', orderId: null, to: you, kind: 'all', pointType: 'active', amount: null, schedule: 'daily' }))
      .toBe(`["standing_order_set","${'aa'.repeat(20)}",null,"${you}","all","active",null,"daily",1790000000]`);
    expect(standingCanonical({ ...base, type: 'standing_order_cancel', orderId: 'cc'.repeat(20) }))
      .toBe(`["standing_order_cancel","${'aa'.repeat(20)}","${'cc'.repeat(20)}",1790000000]`);
  });

  it('dates each kind as early as the chain takes it', () => {
    const set = (over: object) => ({ type: 'standing_order_set', to: you, kind: 'all', pointType: 'active', amount: null, schedule: 'daily', orderId: null, ...over }) as const;
    const now = (over: object) => ({ orders: [], pending: [], lastChangeAt: 1000, ...over }) as never;
    const o1 = { id: 'o1', updatedAt: 1500 } as StandingOrder;
    expect(signingTime(set({ orderId: 'o1' }), now({ orders: [o1] }), 1200)).toBe(1501);
    expect(signingTime(set({ orderId: 'o1' }), now({ orders: [o1], pending: [{ orderId: 'o1', timestamp: 1600 }] }), 1200)).toBe(1601);
    expect(signingTime({ type: 'standing_order_cancel', orderId: 'o1' }, now({ orders: [o1], pending: [{ orderId: 'o1', timestamp: 1200 }] }), 1200)).toBe(1201);
    expect(signingTime({ type: 'standing_order_cancel', orderId: 'n1' }, now({ pending: [{ orderId: null, newId: 'n1', timestamp: 1300 }] }), 1300)).toBe(1301);
    expect(signingTime({ type: 'standing_order_cancel', orderId: 'n1' }, now({ pending: [{ orderId: null, newId: 'n1', timestamp: 1300 }] }), 1200)).toBe(1301);
    expect(signingTime(set({}), now({ pending: [{ type: 'standing_order_set', orderId: null, timestamp: 1700 }, { type: 'standing_order_cancel', orderId: 'o1', timestamp: 1900 }] }), 1200)).toBe(1701);
  });

  it('dates a change by the node\'s clock, and always after the one before', async () => {
    const terms = { to: you, kind: 'all', pointType: 'active', amount: null, schedule: 'daily' } as const;
    await setUpStandingOrder(me, terms);
    mockApi.getStandingOrders.mockResolvedValue(state({ lastChangeAt: 1000 }));
    await setUpStandingOrder(me, terms);
    mockApi.getStandingOrders.mockResolvedValue(state({ lastChangeAt: 1000, pending: [{ timestamp: 1004 } as StandingOrderSet] }));
    await stopStandingOrder(me, 'cc'.repeat(20));
    expect(sent().map((op) => op.timestamp)).toEqual([1000, 1001, 1000]); // a stop needs nothing before it
    expect(sent()[0]).toMatchObject({ type: 'standing_order_set', accountId: me.accountId, orderId: null, ...terms });
    expect(sent()[2]).toMatchObject({ type: 'standing_order_cancel', accountId: me.accountId, orderId: 'cc'.repeat(20) });
  });
});

describe('what a person reads', () => {
  it('when the next payment goes out', () => {
    const sunday = day('2026-12-20');
    expect(nextTime('all', 'daily', sunday)).toBe('Mon, Dec 21 at 4:00 AM EST');
    expect(nextTime('rest', 'daily', sunday)).toBe('Mon, Dec 21 at 3:59 AM EST');
    expect(nextTime('amount', 'monthly-weekday:1:2', sunday)).toBe('Tue, Jan 5 at 4:00 AM EST');
    expect(nextTime('rest', 'weekly:2', sunday)).toBe('Wed, Dec 23 at 3:59 AM EST');
    expect(nextTime('all', 'yearly', sunday)).toBeNull();
  });

  it('how the last one went', () => {
    const now = { currentDay: 7, today: day('2026-12-20') };
    const order = (over: Partial<StandingOrder>) => lastTime({ kind: 'all', pointType: 'active', lastDay: 7, lastResult: 'paid', ...over } as StandingOrder, now);
    expect(order({})).toEqual({ ok: true, text: 'Sent today' });
    expect(order({ lastDay: 5 })!.text).toBe('Sent on Fri, Dec 18');
    expect(order({ kind: 'rest', lastDay: 6 })!.text).toBe('Sent today');
    expect(order({ lastDay: null })).toBeNull();
    expect(order({ kind: 'amount', pointType: 'earned', lastResult: 'not_enough' }))
      .toEqual({ ok: false, text: 'Not sent today: you did not have enough earned points. It is tried again next time.' });
    expect(order({ lastResult: 'failed' })!.ok).toBe(false);
    expect(order({ lastResult: 'burned' })).toEqual({ ok: false, text: 'Sent today, but all of it burned: you were 0% human.' });
    expect(order({ lastResult: null })).toBeNull(); // changed since: the old result says nothing about the new terms
    expect(order({ lastResult: 'paused' })!.text)
      .toBe('Not sent today: your account is paused until someone adds it again, so its daily points cannot be sent. It is tried again next time.');
    expect(order({ lastResult: 'something_new' })!.text).toBe('Not sent today: it could not be paid. It is tried again next time.');
  });

  it('what an order sends', () => {
    expect(describeTerms({ kind: 'all', pointType: 'active', amount: null })).toBe('All daily points');
    expect(describeTerms({ kind: 'amount', pointType: 'earned', amount: '70000000000' })).toBe('700.00 earned points');
  });
});

describe('handing over a transfer this wallet sends', () => {
  const t: RecurringTransferData = { id: 'r1', from_id: me.accountId, to_id: you, amount: 70_000_000_000, point_type: 'active', schedule: 'daily', is_active: 1, created_at: 0, last_executed_day: 7 };
  const status = (currentDay = 7) => ok({ currentDay, chain: { state: 'running' } }, Date.parse('2026-12-20T17:00:00Z') / 1000);
  const onChain = { id: 'o1', to: you, kind: 'amount', pointType: 'active', amount: '70000000000', schedule: 'daily' } as StandingOrder;
  const pauses = () => mockApi.updateRecurring.mock.calls.map(([, , change]) => change);
  beforeEach(() => {
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [t] }));
    mockApi.getNetworkStatus.mockResolvedValue(status());
  });

  it('stops the wallet first, and keeps the old one until the new one is on the chain', async () => {
    expect((await handOver(me, t)).success).toBe(true);
    expect(sent()[0]).toMatchObject({ to: you, kind: 'amount', pointType: 'active', amount: '70000000000', schedule: 'daily' });
    expect(pauses()).toEqual([{ isActive: false }]);
    expect(mockApi.updateRecurring.mock.invocationCallOrder[0]).toBeLessThan(mockApi.sendStandingOperation.mock.invocationCallOrder[0]);
    const paused = { ...t, is_active: 0 };
    const net = (over: object) => ({ orders: [], pending: [], ...over }) as unknown as StandingOrders;
    const waiting = net({ pending: [{ type: 'standing_order_set', ...onChain }] });
    expect(networkHas(paused, waiting)).toBe('waiting');
    expect(await clearHandedOver(me, [paused], waiting)).toEqual([paused]);
    expect(mockApi.deleteRecurring).not.toHaveBeenCalled();
    expect(await clearHandedOver(me, [paused], net({ orders: [onChain] }))).toEqual([]);
    expect(mockApi.deleteRecurring).toHaveBeenCalledWith('r1', me);
    expect(await clearHandedOver(me, [t], net({ orders: [onChain] }))).toEqual([t]); // still on: its owner decides
  });

  it('sends what is due today before it lets go, and keeps going when that fails', async () => {
    const due = { ...t, last_executed_day: 6 };
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [due] }));
    await handOver(me, due);
    expect(mockApi.sendTransaction).toHaveBeenCalledTimes(1);
    expect(pauses()).toEqual([{ lastExecutedDay: 7 }, { isActive: false }]);
    vi.clearAllMocks();
    mockApi.sendTransaction.mockResolvedValue(refused);
    const res = await handOver(me, due);
    expect(res.error?.message).toMatch(/^Today's payment did not go out: No/);
    expect(mockApi.sendStandingOperation).not.toHaveBeenCalled();
    expect(pauses()).toEqual([{ lastExecutedDay: 7 }]);
  });

  it('goes on as before when the network says no, and says so when it cannot', async () => {
    mockApi.sendStandingOperation.mockResolvedValue(refused);
    expect((await handOver(me, t)).error?.message).toBe('No');
    expect(pauses()).toEqual([{ isActive: false }, { isActive: true }]);
    mockApi.updateRecurring.mockResolvedValueOnce(ok()).mockResolvedValueOnce(refused);
    expect((await handOver(me, t)).error?.message).toMatch(/paused now: turn it back on/);
  });

  it('an answer that got lost leaves it paused, and asking again does not set it up twice', async () => {
    mockApi.sendStandingOperation.mockResolvedValue({ success: false, data: {}, error: { code: 'NODE_UNREACHABLE', message: 'x' } } as never);
    expect((await handOver(me, t)).error?.message).toMatch(/nothing is paid twice/);
    expect(pauses()).toEqual([{ isActive: false }]);
    mockApi.getStandingOrders.mockResolvedValue(state({ pending: [{ type: 'standing_order_set', timestamp: 1, ...onChain }] }));
    expect((await handOver(me, { ...t, is_active: 0 })).success).toBe(true);
    expect((await setUpStandingOrder(me, onChain)).error?.code).toBe('ALREADY');
    expect(mockApi.sendStandingOperation).toHaveBeenCalledTimes(1);
  });

  it('does not let go of today\'s payment when it is unsure it went out', async () => {
    const due = { ...t, last_executed_day: 6 };
    mockApi.getRecurring.mockResolvedValue(ok({ transfers: [due] }));
    mockApi.updateRecurring.mockResolvedValueOnce({ success: false, data: {}, error: { code: 'NODE_UNREACHABLE', message: 'x' } } as never);
    expect((await handOver(me, due)).error?.message).toMatch(/has not gone out yet/);
    expect(mockApi.sendStandingOperation).not.toHaveBeenCalled();
    expect(pauses()).toEqual([{ lastExecutedDay: 7 }]);
  });

  it('a new day that starts in the middle leaves it with the wallet', async () => {
    mockApi.getNetworkStatus.mockResolvedValueOnce(status(7)).mockResolvedValueOnce(status(8));
    expect((await handOver(me, t)).error?.code).toBe('NOT_NOW');
    expect(pauses()).toEqual([{ isActive: false }, { isActive: true }]);
    expect(mockApi.sendStandingOperation).not.toHaveBeenCalled();
    mockApi.getNetworkStatus.mockResolvedValue(ok({ currentDay: 7, chain: { state: 'stalled' } }));
    expect((await handOver(me, t)).error?.code).toBe('NOT_NOW');
  });

  it('a new day that starts in the middle, after another tab handed it over: it stays paused', async () => {
    mockApi.getNetworkStatus.mockResolvedValueOnce(status(7)).mockResolvedValueOnce(status(8));
    mockApi.getStandingOrders.mockResolvedValue(state({ pending: [{ type: 'standing_order_set', orderId: null, timestamp: 5, ...onChain }] }));
    expect((await handOver(me, t)).success).toBe(true);
    expect(pauses()).toEqual([{ isActive: false }]);
  });

  it('not in the last 15 minutes before a new day', async () => {
    mockApi.getNetworkStatus.mockResolvedValue(ok({ currentDay: 7, chain: { state: 'running' } }, Date.parse('2026-12-21T08:46:00Z') / 1000));
    expect((await handOver(me, t)).error?.code).toBe('NOT_NOW');
    expect(pauses()).toEqual([]);
  });

  it('refused because another tab handed it over a moment before: it stays paused', async () => {
    mockApi.sendStandingOperation.mockResolvedValue(refused);
    mockApi.getStandingOrders.mockResolvedValueOnce(state()).mockResolvedValue(state({ pending: [{ type: 'standing_order_set', orderId: null, timestamp: 5, ...onChain }] }));
    expect((await handOver(me, t)).success).toBe(true);
    expect(pauses()).toEqual([{ isActive: false }]);
  });

  it('one that is being stopped or changed does not count as the network having it', async () => {
    const paused = { ...t, is_active: 0 };
    const stopping = { orders: [onChain], pending: [{ type: 'standing_order_cancel', orderId: 'o1', timestamp: 9 }] } as unknown as StandingOrders;
    expect(networkHas(paused, stopping)).toBe('no');
    expect(await clearHandedOver(me, [paused], stopping)).toEqual([paused]);
    const changing = { orders: [onChain], pending: [{ type: 'standing_order_set', ...onChain, orderId: 'o1', amount: '5', timestamp: 9 }] } as unknown as StandingOrders;
    expect(networkHas(paused, changing)).toBe('no');
    const stoppedBeforeItStarts = { orders: [], pending: [{ type: 'standing_order_set', ...onChain, orderId: null, newId: 'n1', timestamp: 8 }, { type: 'standing_order_cancel', orderId: 'n1', timestamp: 9 }] } as unknown as StandingOrders;
    expect(networkHas(paused, stoppedBeforeItStarts)).toBe('no');
    expect(mockApi.deleteRecurring).not.toHaveBeenCalled();
    mockApi.getStandingOrders.mockResolvedValue(state(stopping));
    expect((await setUpStandingOrder(me, onChain)).success).toBe(true);
  });

  it('an old "weekly" keeps the day it was set up on', async () => {
    await handOver(me, { ...t, is_active: 0, schedule: 'weekly', created_at: Date.parse('2026-12-15T17:00:00Z') / 1000 });
    expect(sent()[0]).toMatchObject({ schedule: 'weekly:2' });
  });
});
