// Whether the account signed in here is a miner, shared by the menus (the
// sidebar, More), the Mining pages and Become a miner.
//
// The wallet and the miner used to be two apps. Now they are one: a person who
// is not a miner sees no mining pages; once the chain records them as a miner
// (GET /miners/status/:id), the Mining pages appear. Read every 15 seconds
// while a page shows it, and at once after a registration (refreshMining).

import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import { loadWallet } from './keys';
import type { MinerData } from './types';

export interface MiningState {
  /** The account this answer is about (null: nobody signed in). */
  accountId: string | null;
  /** True once the node answered for this account. */
  loaded: boolean;
  /** The chain has a miner record for this account (active or switched off). */
  isMiner: boolean;
  miner: MinerData | null;
  /** The last look failed (the node could not be reached, say). */
  failed: boolean;
}

const POLL_MS = 15_000;

const EMPTY: MiningState = { accountId: null, loaded: false, isMiner: false, miner: null, failed: false };
let state: MiningState = EMPTY;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function set(next: MiningState): void {
  state = next;
  for (const l of listeners) l();
}

/** Ask the node again now. Resolves once the answer is in. */
export function refreshMining(): Promise<void> {
  if (inflight) return inflight;
  const accountId = loadWallet()?.accountId ?? null;
  if (!accountId) {
    set({ ...EMPTY, loaded: true });
    return Promise.resolve();
  }
  // Another account signed in: forget the last one's answer.
  if (state.accountId !== accountId) set({ ...EMPTY, accountId });
  inflight = Promise.resolve()
    .then(() => api.getMinerStatus(accountId))
    .then((r) => {
      if (loadWallet()?.accountId !== accountId) return;
      if (r.success && r.data && typeof r.data.isMiner === 'boolean') {
        set({ accountId, loaded: true, isMiner: r.data.isMiner, miner: r.data.isMiner ? r.data.miner ?? null : null, failed: false });
      } else {
        // Keep what we knew: one failed look must not hide the Mining pages.
        set({ ...state, accountId, failed: true });
      }
    })
    .catch(() => {
      if (loadWallet()?.accountId === accountId) set({ ...state, accountId, failed: true });
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  if (listeners.size === 1) {
    void refreshMining();
    timer = setInterval(() => void refreshMining(), POLL_MS);
  }
  return () => {
    listeners.delete(l);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

const snapshot = () => state;

/** This account's miner status, kept current while the page shows it. */
export function useMining(): MiningState {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  // Signed in as someone else since the last answer: ask for them.
  const accountId = loadWallet()?.accountId ?? null;
  useEffect(() => {
    if (accountId !== current.accountId) void refreshMining();
  }, [accountId, current.accountId]);
  return accountId === current.accountId ? current : { ...EMPTY, accountId };
}

/** "Active miner, Tier 1", for the account box and More. */
export function minerStatusText(s: MiningState): string {
  if (!s.loaded) return s.failed ? 'Could not check miner status' : 'Checking miner status...';
  if (!s.isMiner) return 'Not a miner';
  if (!s.miner) return 'Miner';
  return s.miner.isActive ? `Active miner, Tier ${s.miner.tier === 2 ? 2 : 1}` : 'Miner, switched off';
}

/** For tests: forget the answer. */
export function resetMiningForTest(): void {
  if (timer) clearInterval(timer);
  timer = null;
  inflight = null;
  listeners.clear();
  state = EMPTY;
}
