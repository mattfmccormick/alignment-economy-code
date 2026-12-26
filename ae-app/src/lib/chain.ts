// Is the network making blocks? The node says so in GET /network/status, and
// the wallet shows a banner when it is not: a payment only settles in a block.

import { useSyncExternalStore } from 'react';
import type { ChainProgress } from './types';

export type { ChainProgress };

let current: ChainProgress | null = null;
const listeners = new Set<() => void>();

/** Note what the node last said. Null: it did not say (an older node). */
export function setChain(next: ChainProgress | null): void {
  if (
    next?.state === current?.state &&
    next?.secondsSinceBlock === current?.secondsSinceBlock &&
    next?.validatorsPresent === current?.validatorsPresent
  ) return;
  current = next;
  for (const cb of listeners) cb();
}

export function getChain(): ChainProgress | null {
  return current;
}

export function useChain(): ChainProgress | null {
  return useSyncExternalStore((cb) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }, getChain);
}

/** "45 seconds", "6 minutes", "2 hours", "3 days". */
export function duration(seconds: number): string {
  const [n, unit] =
    seconds < 60 ? [seconds, 'second']
    : seconds < 3600 ? [seconds / 60, 'minute']
    : seconds < 86400 ? [seconds / 3600, 'hour']
    : [seconds / 86400, 'day'];
  const whole = Math.floor(n as number);
  return `${whole} ${unit}${whole === 1 ? '' : 's'}`;
}

/** No block can be expected right now, so a payment will wait. */
export function isStopped(chain: ChainProgress | null): boolean {
  return chain !== null && ['paused', 'cut-off', 'halted'].includes(chain.state);
}

// A payment is good for an hour after it was signed (ae-node core/tx-expiry.ts).
// "Usually": the part of the network that still makes blocks may have settled
// it without this node knowing yet.
const PAYMENTS_WAIT =
  'Payments you send will settle when it is back. One that waits more than an hour is usually cancelled, so check your history before you send it again.';

/** What to say after a payment was handed to the node but is not in a block yet. `what`: "5.00 daily points to 1a2b…". */
export function pendingPaymentText(chain: ChainProgress | null, what: string): string {
  if (chain?.state === 'halted') {
    return `This node took ${what}, but it has stopped following the network, so the payment may not go through. Check your history before you send it again.`;
  }
  if (isStopped(chain)) return `Waiting to send ${what}. The network is paused, and this settles when it is back.`;
  return `Sending ${what}. It confirms when the next block commits, usually a few seconds.`;
}

/** What to tell the person, or null when there is nothing to say. */
export function chainNotice(chain: ChainProgress | null): { title: string; text: string } | null {
  if (!chain) return null;
  const since = chain.secondsSinceBlock === null ? '' : `No new block for ${duration(chain.secondsSinceBlock)}. `;
  switch (chain.state) {
    case 'paused':
      return { title: 'The network is paused', text: since + PAYMENTS_WAIT };
    case 'cut-off':
      return {
        title: "Can't reach the rest of the network",
        text: `${since}Check the internet connection. ${PAYMENTS_WAIT}`,
      };
    case 'halted':
      return {
        title: 'This node has stopped',
        text: 'It no longer follows the network, so what you see here may be out of date. Whoever runs it needs to look at it.',
      };
    case 'catching-up':
      return { title: 'Catching up with the network', text: 'Balances and payments may be out of date for a moment.' };
    default:
      return null;
  }
}

// ─── The status light (Mining) ────────────────────────────────────────────
//
// Miners see a light with the node's state on the Mining pages: green while
// blocks are made, amber when the network is paused or this node is cut off,
// red when the node does not answer. It used to say "Node running" in green
// whenever the page had loaded, also while the network was frozen.

export interface ChainLight {
  color: 'green' | 'amber' | 'red' | 'grey';
  label: string;
  /** More for the label where there is room. */
  more?: string;
  /** A line under the light: what is wrong and what to do. */
  detail?: string;
}

/**
 * @param reached null before the first answer, false when the node does not answer
 * @param chain   null from a node older than December 2026, which does not say
 */
export function chainLight(reached: boolean | null, chain: ChainProgress | null): ChainLight {
  if (reached === null) return { color: 'grey', label: 'Checking...' };
  if (!reached) return { color: 'red', label: 'Node offline', detail: 'This app cannot reach its node. What you see here may be out of date.' };
  const last = chain?.secondsSinceBlock == null ? undefined : `last block ${duration(chain.secondsSinceBlock)} ago`;
  switch (chain?.state) {
    case 'paused': {
      const { validatorsPresent: here, validatorsNeeded: needed, validatorsTotal: total } = chain;
      return {
        color: 'amber',
        label: 'Network paused',
        more: last,
        detail:
          here !== null && needed !== null && total !== null
            ? `Making a block takes ${needed} of the network's ${total} validators, and ${here} ${here === 1 ? 'is' : 'are'} here. It starts again by itself when enough are back.`
            : 'No new blocks are being made. Payments and reviews wait until it starts again.',
      };
    }
    case 'cut-off':
      return {
        color: 'amber',
        label: 'Not connected',
        more: last,
        detail: 'This node cannot reach any other. Check its internet connection; if that is fine, the other machines may be off.',
      };
    case 'halted':
      return {
        color: 'red',
        label: 'Node stopped',
        detail: 'This node no longer follows the network. Its log says why, and what to do.',
      };
    case 'catching-up':
      return { color: 'amber', label: 'Catching up', detail: 'This node is fetching what it missed. What you see here may be out of date for a moment.' };
    case 'starting':
      return { color: 'amber', label: 'Waiting for the first block' };
    default:
      return { color: 'green', label: 'Node running' };
  }
}
