import { api, getChainDomain, resetNetworkId, type ApiResponse, type Signer } from './api';
import { signTransaction } from './crypto';
import { dayOf, isDue, secondsIntoDay } from './schedule';
import type { NetworkStatus, RecurringTransferData } from './types';

/**
 * Execute any recurring transfers of the older kind that are due today. New ones
 * are standing orders the network pays by itself (standing.ts); these go on until
 * their owner hands them over.
 *
 * WHY THIS LIVES IN THE WALLET AND NOT THE NODE
 *
 * A recurring transfer moves the user's money, and every transaction on this
 * network carries an ML-DSA signature made with the user's private key. The
 * node does not hold that key and must never hold it, so a server-side
 * scheduler could only move funds by either forging an unsigned transfer or
 * storing the user's key — both unacceptable.
 *
 * There is a second reason. `recurring_transfers` rows are created through the
 * API and are not replicated between nodes. A node-side executor would move
 * balances from state its peers cannot see, and the two nodes would disagree
 * about who owns what — the same divergence the state root already warns about.
 *
 * So the wallet does it, with the user's key, producing ordinary signed
 * transactions that flow through the normal path and replicate like any other.
 *
 * THE COST, STATED PLAINLY: transfers only fire while the wallet is open. One
 * whose day passed while it was closed goes out, once, when it is opened next
 * (schedule.ts). Standing orders exist because of this.
 */
export interface RecurringRunResult {
  executed: number;
  /** The transfers that went out. */
  sent: string[];
  /** Transfers whose day is used up although the payment was refused or got no answer. */
  failed: Array<{ id: string; toId: string; amount: string; reason: string }>;
}

/** The chain's day number, and the calendar day it belongs to (schedule.ts). */
export interface ChainDay {
  currentDay: number;
  today: number;
}

/** Time for the chain to turn over its day: a block past 4:00 AM EST does it, not the clock. */
const TURNOVER_SEC = 120;

/**
 * Which day it is on the chain, or null while that is unsure: the chain stands
 * still or this node is catching up (its day is an old one), or the day is
 * turning over. Transfers then wait for the next look.
 */
export function chainDay(status: ApiResponse<NetworkStatus>): ChainDay | null {
  if (!status.success || !status.data.currentDay) return null;
  if (status.data.chain && status.data.chain.state !== 'running') return null;
  const now = status.meta?.timestamp ?? Math.floor(Date.now() / 1000);
  const into = secondsIntoDay(now);
  if (into < TURNOVER_SEC || into >= 86_400 - TURNOVER_SEC) return null;
  return { currentDay: status.data.currentDay, today: dayOf(now) };
}

/**
 * One run at a time, in all open tabs. Two runs that read the list together
 * both find the same transfer due and both send it: React's StrictMode starts
 * every effect twice, so on December 20, 2026 every scheduled transfer on the
 * live network was paid twice. A page without navigator.locks (plain http from
 * another machine) still queues its own runs; the node refuses the second claim
 * of a day either way (ae-node api/routes/recurring.ts).
 */
let lastRun: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request('ae-recurring-transfers', run) as Promise<T>;
  }
  const next = lastRun.then(run);
  lastRun = next.catch(() => {});
  return next;
}

export function runDueRecurringTransfers(signer: Signer, day: ChainDay): Promise<RecurringRunResult> {
  return oneAtATime(() => sendDue(signer, day));
}

async function sendDue(signer: Signer, { currentDay, today }: ChainDay): Promise<RecurringRunResult> {
  const { accountId, privateKey } = signer;
  const result: RecurringRunResult = { executed: 0, sent: [], failed: [] };

  const listRes = await api.getRecurring(signer);
  if (!listRes.success) return result;

  const due = (listRes.data.transfers ?? []).filter(
    (t: RecurringTransferData) => t.is_active === 1 && isDue(t, currentDay, today),
  );

  for (const t of due) {
    const fail = (reason: string) => result.failed.push({ id: t.id, toId: t.to_id, amount: String(t.amount), reason });
    let claimed = false;
    try {
      // CLAIM THE DAY FIRST.
      //
      // If this is done after the send, a reload between the two — or a second
      // device opening the app the same morning — sends twice. Claiming first
      // can instead lose a day when the send fails, and that is the better
      // failure: a missed transfer is recoverable by sending manually, a
      // duplicate payment is not.
      const claim = await api.updateRecurring(t.id, signer, { lastExecutedDay: currentDay });
      // Refused: another device has it. No answer: the next look tries again.
      if (!claim.success) continue;
      claimed = true;

      // `amount` is stored in BASE UNITS (10^8 per point), matching every other
      // money value that crosses this boundary. Rows written before the column
      // had a defined unit hold display units, which read as a negligibly small
      // base-unit amount — harmless. The reverse reading would have been
      // catastrophic, which is why base units is the safe direction to settle on.
      // The node turns the wire amount into a BigInt and signs over its string
      // form, so sign and send the string. An older row typed as a number
      // would otherwise sign as a JSON number and never verify.
      const amount = String(t.amount);
      const ts = Math.floor(Date.now() / 1000);
      const internalPayload = {
        from: accountId,
        to: t.to_id,
        amount,
        pointType: t.point_type,
        isInPerson: false,
        recipientIsHuman: false,
        memo: 'Scheduled transfer',
      };
      const send = await api.sendTransaction({
        payload: {
          to: t.to_id,
          amount,
          pointType: t.point_type,
          isInPerson: false,
          recipientIsHuman: false,
          memo: 'Scheduled transfer',
        },
        accountId,
        timestamp: ts,
        signature: signTransaction(internalPayload, ts, privateKey, await getChainDomain()),
      });

      if (send.success) {
        result.executed += 1;
        result.sent.push(t.id);
      } else {
        // A bad signature can mean the node switched chains since the network id
        // and genesis hash were cached. Forget them so the next run signs fresh.
        if (send.error?.code === 'INVALID_SIGNATURE') resetNetworkId();
        fail(send.error?.message ?? 'The payment was refused.');
      }
    } catch (e) {
      if (claimed) fail(e instanceof Error ? e.message : 'network error');
    }
  }

  return result;
}
