import { describe, it, expect, beforeEach, vi } from 'vitest';

const node = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  guard: true, // a node from before December 20, 2026 says yes to every claim
  afterList: () => {},
  send: vi.fn(),
}));
// Every answer takes a moment, like a real node, so two runs can overlap.
const later = <T,>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 2));
vi.mock('./api', () => ({
  getChainDomain: async () => ({}),
  resetNetworkId: () => {},
  api: {
    getRecurring: () => {
      const transfers = node.rows.map((r) => ({ ...r }));
      node.afterList();
      return later({ success: true, data: { transfers } });
    },
    updateRecurring: async (id: string, _: unknown, p: { lastExecutedDay: number }) => {
      const row = node.rows.find((r) => r.id === id)!;
      const taken = node.guard && row.last_executed_day !== null && (row.last_executed_day as number) >= p.lastExecutedDay;
      if (!taken) row.last_executed_day = p.lastExecutedDay;
      return later(taken ? { success: false, error: { code: 'DAY_ALREADY_CLAIMED', message: 'no' } } : { success: true, data: {} });
    },
    sendTransaction: node.send,
  },
}));
vi.mock('./crypto', () => ({ signTransaction: () => 'sig' }));

import { chainDay, runDueRecurringTransfers } from './recurring';
import { dayOf } from './schedule';

const signer = { accountId: 'me', privateKey: 'priv' };
const at = (iso: string) => Date.parse(iso) / 1000;
const tuesday = dayOf(at('2026-12-22T17:00:00Z'));
const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1', from_id: 'me', to_id: 'you', amount: '70000000000', point_type: 'earned', schedule: 'daily',
  is_active: 1, created_at: at('2026-12-20T18:00:00Z'), last_executed_day: null, ...over,
});

describe('sending recurring transfers', () => {
  beforeEach(() => {
    node.rows = [row()];
    node.guard = true;
    node.afterList = () => {};
    node.send.mockReset().mockImplementation(() => later({ success: true, data: {} }));
  });

  it('two runs at the same moment pay once, also on a node that does not guard the claim', async () => {
    for (const guard of [true, false]) {
      node.guard = guard;
      node.rows = [row()];
      node.send.mockClear();
      const day = { currentDay: 9, today: tuesday };
      const runs = await Promise.all([runDueRecurringTransfers(signer, day), runDueRecurringTransfers(signer, day)]);
      expect(node.send).toHaveBeenCalledTimes(1);
      expect(runs.map((r) => r.executed)).toEqual([1, 0]);
    }
  });

  it('does not pay for a day another device took between the list and the claim', async () => {
    node.afterList = () => { node.rows[0].last_executed_day = 9; };
    const out = await runDueRecurringTransfers(signer, { currentDay: 9, today: tuesday });
    expect(out).toEqual({ executed: 0, sent: [], failed: [] });
    expect(node.send).not.toHaveBeenCalled();
  });

  it('a weekly transfer goes out on its day only, and a paused one never', async () => {
    node.rows = [row({ schedule: 'weekly:2' }), row({ id: 'r2', is_active: 0 })];
    for (let d = 0; d < 14; d++) await runDueRecurringTransfers(signer, { currentDay: 9 + d, today: tuesday + d });
    expect(node.send).toHaveBeenCalledTimes(2);
  });

  it('says which payment was refused, and does not try it again that day', async () => {
    node.send.mockImplementation(() => later({ success: false, error: { code: 'X', message: 'Not enough points' } }));
    const day = { currentDay: 9, today: tuesday };
    expect((await runDueRecurringTransfers(signer, day)).failed).toEqual([{ id: 'r1', toId: 'you', amount: '70000000000', reason: 'Not enough points' }]);
    expect((await runDueRecurringTransfers(signer, day)).failed).toEqual([]);
    expect(node.send).toHaveBeenCalledTimes(1);
  });
});

describe('which day it is on the chain', () => {
  const status = (iso: string, state = 'running') =>
    ({ success: true, data: { currentDay: 9, chain: { state } }, meta: { timestamp: at(iso) } }) as never;

  it('is the day since 4:00 AM EST', () => {
    expect(chainDay(status('2026-12-22T17:00:00Z'))).toEqual({ currentDay: 9, today: tuesday });
    expect(chainDay(status('2026-12-23T08:00:00Z'))).toEqual({ currentDay: 9, today: tuesday });
  });

  it('is unknown while the day turns over and while the chain is not running', () => {
    for (const t of ['2026-12-22T08:58:30Z', '2026-12-22T09:00:05Z']) expect(chainDay(status(t)), t).toBeNull();
    for (const s of ['paused', 'catching-up', 'cut-off']) expect(chainDay(status('2026-12-22T17:00:00Z', s)), s).toBeNull();
    expect(chainDay({ success: false, data: {} } as never)).toBeNull();
  });
});
