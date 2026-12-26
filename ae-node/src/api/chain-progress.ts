// Is the chain moving, as far as this node can tell?
//
// A node whose network has stopped still answers every request, so "the node
// is up" says nothing about whether payments settle. In the December 2026 dry
// run the chain was frozen while the miner app (now part of the wallet) showed
// a green "Node running" and the wallet took payments as if nothing was wrong.
// The wallet now reads this from GET /status and GET /network/status (`chain`).
//
// Display only: nothing here decides anything about the chain.

/**
 * running:     blocks are being made.
 * starting:    a new chain that has not made its first block.
 * catching-up: this node has just started, or is fetching blocks it missed.
 * paused:      no new block for a while; the validators are not making any.
 * cut-off:     the same, and this node is connected to no other.
 * halted:      this node itself stopped following the chain and needs its operator.
 */
export type ChainState = 'running' | 'starting' | 'catching-up' | 'paused' | 'cut-off' | 'halted';

export interface ChainProgress {
  state: ChainState;
  /** Seconds since the last block, or null before the first one. */
  secondsSinceBlock: number | null;
  /** Validators taking part, when this node counted fewer than `validatorsNeeded`. Null otherwise. */
  validatorsPresent: number | null;
  /** How many validators it takes to make a block. Null when unknown. */
  validatorsNeeded: number | null;
  /** How many validators there are. Null when unknown. */
  validatorsTotal: number | null;
}

/** What the running node knows besides its database (node/runner.ts). */
export interface ChainActivity {
  /** Unix seconds at which this process started, or the computer last woke up. */
  startedAt: number;
  /** Unix seconds at which this process last took part in adding a new block, or null. */
  lastBlockSeenAt: number | null;
  /** Unix seconds at which the chain on this node last got longer, also by an old block from a peer. */
  grewAt: number;
  /** Connected nodes. */
  peers: number;
  /** Fetching blocks, or connected to a node that has more of them. */
  behind: boolean;
  /** This node stopped following the chain. */
  halted: boolean;
  /** From consensus; null before it starts. */
  quorum: { waiting: boolean; present: number; needed: number; total: number } | null;
}

/** With blocks every 10 s, and a round of 10 to 20 s for each proposer that is off, a minute without one is unusual. */
const MIN_PAUSE_SEC = 60;

/**
 * A node that is behind but has not added a block for this long is not
 * catching up. Any connected node can claim to be ahead, so a claim alone must
 * not hide that the chain has stopped.
 */
const CATCHING_UP_SEC = 300;

export function pauseAfterSec(blockIntervalMs: number | null | undefined): number {
  return Math.max(MIN_PAUSE_SEC, Math.ceil((5 * (blockIntervalMs ?? 0)) / 1000));
}

export function chainProgress(
  head: { number: number; timestamp: number } | null,
  activity: ChainActivity | null,
  blockIntervalMs: number | null | undefined,
  nowSec: number = Math.floor(Date.now() / 1000),
): ChainProgress {
  const q = activity?.quorum ?? null;
  const known = q !== null && q.total > 0 ? q : null;
  const result = (state: ChainState, secondsSinceBlock: number | null): ChainProgress => ({
    state,
    secondsSinceBlock,
    validatorsPresent: known?.waiting ? known.present : null,
    validatorsNeeded: known ? known.needed : null,
    validatorsTotal: known ? known.total : null,
  });

  const first = !head || head.number === 0;
  // By this node's own watch where it saw the block arrive: a proposer whose
  // clock is slow must not make a running chain look paused. Nor must a clock
  // that was put back make a stopped one look alive, so a time still to come
  // does not count.
  const times = [head?.timestamp, activity?.lastBlockSeenAt].filter((t): t is number => typeof t === 'number' && t <= nowSec);
  const latest = times.length > 0 ? Math.max(...times) : (activity?.grewAt ?? nowSec);
  const age = first ? null : Math.max(0, nowSec - latest);
  if (activity?.halted) return result('halted', age);
  if (age !== null && age <= pauseAfterSec(blockIntervalMs)) return result('running', age);
  if (activity?.behind && nowSec - Math.max(activity.startedAt, activity.grewAt) <= CATCHING_UP_SEC) {
    return result('catching-up', age);
  }
  if (age === null) return result('starting', null);
  if (activity && nowSec - activity.startedAt <= MIN_PAUSE_SEC) return result('catching-up', age);
  if (activity && activity.peers === 0 && (known === null || known.needed > 1)) return result('cut-off', age);
  return result('paused', age);
}
