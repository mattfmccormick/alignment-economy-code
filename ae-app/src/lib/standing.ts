// Recurring transfers the network makes by itself (ae-node core/standing-order.ts).
//
// The account signs what it wants once and it goes on the chain. Every node then
// makes the payment when the day turns over, so neither this wallet nor this
// computer has to be on. (recurring.ts is the older kind, which the wallet sends.)

import { api, getChainDomain, type ApiResponse, type Signer } from './api';
import { signStandingOperation } from './crypto';
import { displayPoints, pointTypeLabel } from './formatting';
import { spendValue } from './fees';
import { chainDay, runDueRecurringTransfers } from './recurring';
import { formatDay, formatSchedule, isDue, nextDay, parseSchedule, secondsIntoDay } from './schedule';
import type { ChainDay } from './recurring';
import type { RecurringTransferData, StandingOrder, StandingOrderCancel, StandingOrders, StandingOrderSet } from './types';

/** What an order says, without who and when. */
export type Terms = Pick<StandingOrder, 'to' | 'kind' | 'pointType' | 'amount' | 'schedule'>;

/** Who pays, for working out what a set amount delivers (lib/fees.ts). */
export interface Sender {
  type: string;
  percentHuman: number;
}

/**
 * "All my daily points", "700.00 earned points". A set amount is stored as
 * what is sent, the fee included; given the sender, this shows what arrives.
 */
export function describeTerms(t: Pick<Terms, 'kind' | 'pointType' | 'amount'>, sender?: Sender): string {
  if (t.kind === 'all') return 'All daily points';
  if (t.kind === 'rest') return 'Daily points left over';
  const sent = BigInt(t.amount ?? '0');
  const shown = sender ? spendValue(sent, t.pointType, sender.type, sender.percentHuman).net : sent;
  return `${displayPoints(shown)} ${pointTypeLabel(t.pointType).toLowerCase()} points`;
}

/**
 * When the next payment goes out: "Mon, Dec 21 at 4:00 AM EST". An order starts
 * with the next day's points. What is left of a day goes out in the last minute
 * before the next one starts, so on the date after it.
 */
export function nextTime(kind: StandingOrder['kind'], schedule: string, today: number): string | null {
  const rule = parseSchedule(schedule, 0);
  if (!rule) return null;
  return kind === 'rest'
    ? `${formatDay(nextDay(rule, today) + 1, today)} at 3:59 AM EST`
    : `${formatDay(nextDay(rule, today + 1), today)} at 4:00 AM EST`;
}

const REASONS: Record<string, string> = {
  nothing_left: 'there were no daily points left to send.',
  recipient_closed: 'their account is closed.',
  sender_closed: 'your account is closed.',
  paused: 'your account is paused until someone adds it again, so its daily points cannot be sent.',
};

/** How the last payment went: "Sent today", "Not sent on Sun, Dec 20: you did not have enough earned points." */
export function lastTime(o: StandingOrder, day: ChainDay): { text: string; ok: boolean } | null {
  if (o.lastDay === null || o.lastResult === null) return null;
  const date = day.today - (day.currentDay - o.lastDay) + (o.kind === 'rest' ? 1 : 0);
  const on = date === day.today ? 'today' : `on ${formatDay(date, day.today)}`;
  if (o.lastResult === 'paid') return { ok: true, text: `Sent ${on}` };
  if (o.lastResult === 'burned') return { ok: false, text: `Sent ${on}, but all of it burned: you were 0% human.` };
  const reason = o.lastResult === 'not_enough'
    ? `you did not have enough ${pointTypeLabel(o.pointType).toLowerCase()} points.`
    : REASONS[o.lastResult] ?? 'it could not be paid.';
  return { ok: false, text: `Not sent ${on}: ${reason} It is tried again next time.` };
}

type Change =
  | Omit<StandingOrderSet, 'accountId' | 'timestamp'>
  | Omit<StandingOrderCancel, 'accountId' | 'timestamp'>;
type Answer = ApiResponse<{ status: string }>;

const problem = (code: string, message: string): Answer => ({ success: false, data: { status: '' }, error: { code, message } });

const sameTerms = (a: Terms, b: Terms): boolean =>
  a.to === b.to && a.kind === b.kind && a.pointType === b.pointType && a.amount === b.amount && a.schedule === b.schedule;

/**
 * What the network will pay once what waits is in a block: each order's terms,
 * and whether it is on the chain as it is. One that is being stopped is not in
 * it, and one that is being changed has its new terms.
 */
function coming(now: Pick<StandingOrders, 'orders' | 'pending'>): Array<{ terms: Terms; settled: boolean }> {
  const stopping = new Set(now.pending.flatMap((p) => (p.type === 'standing_order_cancel' ? [p.orderId] : [])));
  const latest = new Map<string, Terms>();
  for (const p of now.pending) {
    if (p.type !== 'standing_order_set') continue;
    const id = p.orderId ?? p.newId ?? `new:${p.timestamp}`;
    if (!stopping.has(id)) latest.set(id, p);
  }
  return [
    ...now.orders.filter((o) => !stopping.has(o.id) && !latest.has(o.id)).map((terms) => ({ terms, settled: true })),
    ...[...latest.values()].map((terms) => ({ terms, settled: false })),
  ];
}

/** Whether the network has this one already, on the chain or waiting for a block. */
const exists = (terms: Terms, now: Pick<StandingOrders, 'orders' | 'pending'>): boolean => coming(now).some((c) => sameTerms(c.terms, terms));

/**
 * When to date an operation, by the node's clock: as early as the chain takes it.
 *   stop    now: it needs nothing before it, and a late one may miss the 4:00 AM payment it should stop
 *           (of an order that still waits: after that order)
 *   change  after what the order says now, and after what waits for it
 *   new     after the account's newest change and its other new ones that wait
 * Never in the same second as another one about the same order.
 */
export function signingTime(change: Change, now: Pick<StandingOrders, 'orders' | 'pending' | 'lastChangeAt'>, nodeTime: number): number {
  const about = (p: StandingOrders['pending'][number]) => p.orderId ?? ('newId' in p ? p.newId : undefined);
  const same = now.pending.filter((p) => change.orderId !== null && about(p) === change.orderId).map((p) => p.timestamp);
  let after: number;
  if (change.type === 'standing_order_cancel') after = Math.max(0, ...now.pending.filter((p) => p.orderId === null && about(p) === change.orderId).map((p) => p.timestamp));
  else if (change.orderId !== null) after = Math.max(now.orders.find((o) => o.id === change.orderId)?.updatedAt ?? 0, ...same);
  else after = Math.max(now.lastChangeAt ?? 0, ...now.pending.filter((p) => p.type === 'standing_order_set' && p.orderId === null).map((p) => p.timestamp));
  let t = Math.max(nodeTime, after + 1);
  while (same.includes(t)) t++;
  return t;
}

/** Sign a change and hand it to the node. It counts once a block carries it. */
export async function changeStandingOrder(signer: Signer, change: Change): Promise<Answer> {
  const now = await api.getStandingOrders(signer.accountId);
  if (!now.success) return problem('NOT_SENT', now.error?.message ?? 'Could not reach the node.');
  // Asked again after an answer that got lost, it must not be set up twice.
  if (change.type === 'standing_order_set' && change.orderId === null && exists(change, now.data)) {
    return problem('ALREADY', 'You already have a recurring transfer just like this one.');
  }
  const timestamp = signingTime(change, now.data, now.meta?.timestamp ?? Math.floor(Date.now() / 1000));
  const domain = await getChainDomain().catch(() => null);
  if (!domain) return problem('NOT_SENT', 'Could not reach the node.');
  const op = { ...change, accountId: signer.accountId, timestamp } as StandingOrderSet | StandingOrderCancel;
  return api.sendStandingOperation(signStandingOperation(op, signer.privateKey, domain));
}

export const setUpStandingOrder = (signer: Signer, terms: Terms, orderId: string | null = null) =>
  changeStandingOrder(signer, { type: 'standing_order_set', orderId, ...terms });

export const stopStandingOrder = (signer: Signer, orderId: string) =>
  changeStandingOrder(signer, { type: 'standing_order_cancel', orderId });

// ── Handing over a transfer this wallet has been sending ────────────────
//
// It must never be paid by both, and never by neither without its owner seeing
// it. So the wallet stops first, and the old transfer stays on the page, paused,
// until the new one is on the chain (clearHandedOver).

/** What an old transfer says, as the network would carry it. Null for a schedule nobody knows. */
export function termsOf(t: RecurringTransferData): Terms | null {
  const rule = parseSchedule(t.schedule, t.created_at);
  return rule && {
    to: t.to_id,
    kind: 'amount',
    pointType: t.point_type === 'active' ? 'active' : 'earned',
    amount: String(t.amount),
    schedule: formatSchedule(rule),
  };
}

/** Where an old transfer stands: the network has one like it on the chain, or waiting, or not at all. */
export function networkHas(t: RecurringTransferData, now: Pick<StandingOrders, 'orders' | 'pending'>): 'yes' | 'waiting' | 'no' {
  const terms = termsOf(t);
  if (!terms) return 'no';
  const same = coming(now).filter((c) => sameTerms(c.terms, terms));
  return same.some((c) => c.settled) ? 'yes' : same.length > 0 ? 'waiting' : 'no';
}

/** The node may have got it, and may not. */
const NO_ANSWER = new Set(['NODE_UNREACHABLE', 'OFFLINE', 'PARSE_ERROR']);

/** Minutes before 4:00 AM EST in which nothing is handed over: it might reach a block only after the day's payments. */
const QUIET_BEFORE_DAY_SEC = 15 * 60;

/** The network's day right now, or null while it is unsure (recurring.ts chainDay) or a new one is close. */
async function dayNow(): Promise<ChainDay | null> {
  const status = await api.getNetworkStatus();
  const now = status.meta?.timestamp ?? Math.floor(Date.now() / 1000);
  return secondsIntoDay(now) >= 86_400 - QUIET_BEFORE_DAY_SEC ? null : chainDay(status);
}

const NOT_NOW = 'The network is not making blocks, or a new day starts soon (4:00 AM EST). Nothing was handed over. Try again later.';
const MAYBE = 'The node did not answer, so this may or may not have arrived. Your old transfer is paused, so nothing is paid twice. If the new one does not show up here, turn the old one back on.';

/**
 * Let the network send what this wallet has been sending. Today's payment goes
 * out first, by the wallet, since the network starts with the next day. The old
 * one is paused before the new one is signed, and turned on again only when the
 * network surely does not have it.
 */
export async function handOver(signer: Signer, t: RecurringTransferData): Promise<Answer> {
  const terms = termsOf(t);
  if (!terms) return problem('SCHEDULE', 'This schedule is not understood. Set up a new one and delete this.');
  // The page may have looked a while ago, or before this computer slept.
  const day = await dayNow();
  if (!day) return problem('NOT_NOW', NOT_NOW);
  const wasOn = t.is_active === 1;
  if (wasOn && isDue(t, day.currentDay, day.today)) {
    const { sent, failed } = await runDueRecurringTransfers(signer, day);
    const missed = failed.find((f) => f.id === t.id);
    if (missed) return problem('NOT_PAID', `Today's payment did not go out: ${missed.reason} Nothing was handed over.`);
    if (!sent.includes(t.id)) return problem('NOT_PAID', 'Today\'s payment has not gone out yet, so nothing was handed over. Try again in a minute.');
  }
  const stopped = await api.updateRecurring(t.id, signer, { isActive: false });
  if (!stopped.success) return problem(stopped.error?.code ?? 'FAILED', stopped.error?.message ?? 'That did not work.');
  // On again only when the network surely does not have it: another tab or
  // device may have handed it over at the same moment.
  const turnBack = async (res: Answer): Promise<Answer> => {
    const now = await api.getStandingOrders(signer.accountId);
    if (!now.success) return problem('NO_ANSWER', MAYBE);
    if (networkHas(t, now.data) !== 'no') return { success: true, data: { status: 'pending' } };
    const back = !wasOn || (await api.updateRecurring(t.id, signer, { isActive: true })).success;
    return back ? res : problem('PAUSED', `${res.error?.message ?? 'That did not work.'} Your old transfer is paused now: turn it back on below.`);
  };
  // Past 4:00 AM now, the network would start a day late: the wallet still sends that one.
  if ((await dayNow())?.currentDay !== day.currentDay) return turnBack(problem('NOT_NOW', NOT_NOW));
  const res = await setUpStandingOrder(signer, terms);
  if (res.success || res.error?.code === 'ALREADY') return { success: true, data: { status: 'pending' } };
  if (NO_ANSWER.has(res.error?.code ?? '')) return problem('NO_ANSWER', MAYBE);
  return turnBack(res);
}

/** Remove the old transfers the network has taken over. Returns those that are left. */
export async function clearHandedOver(signer: Signer, old: RecurringTransferData[], now: StandingOrders): Promise<RecurringTransferData[]> {
  const left = [];
  for (const t of old) {
    const done = t.is_active !== 1 && networkHas(t, now) === 'yes' && (await api.deleteRecurring(t.id, signer)).success;
    if (!done) left.push(t);
  }
  return left;
}
