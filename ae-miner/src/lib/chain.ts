// What to show about the network in the header: is it making blocks, and if
// not, what is missing? The node says so in GET /network/status
// (ae-node src/api/chain-progress.ts).

export interface ChainProgress {
  state: 'running' | 'starting' | 'catching-up' | 'paused' | 'cut-off' | 'halted';
  secondsSinceBlock: number | null;
  /** Validators taking part, when there are fewer than needed. */
  validatorsPresent: number | null;
  validatorsNeeded: number | null;
  validatorsTotal: number | null;
}

export interface ChainLight {
  color: 'green' | 'amber' | 'red' | 'grey';
  label: string;
  /** More for the label where there is room. */
  more?: string;
  /** A line under the header: what is wrong and what to do. */
  detail?: string;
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
