// The miner's light: is this computer's node up, and is its network making
// blocks? With the day and the block. Shown over the Mining pages. Green only
// when the node answers AND its network is making blocks: a node answers just
// the same when the chain has stopped. (The banner over every page says what a
// pause means; this is the at-a-glance light.)

import { useEffect, useState } from 'react';
import { ApiError, strictApi, type NetworkStatus } from '../../lib/api';
import { chainLight, type ChainLight } from '../../lib/chain';
import { formatBlockHeight } from '../../lib/formatting';

const LIGHT: Record<ChainLight['color'], { pill: string; dot: string; text: string }> = {
  green: { pill: 'bg-teal/10 border-teal/20', dot: 'bg-teal', text: 'text-teal' },
  amber: { pill: 'bg-gold/10 border-gold/30', dot: 'bg-gold', text: 'text-gold' },
  red: { pill: 'bg-red/10 border-red/20', dot: 'bg-red', text: 'text-red' },
  grey: { pill: 'bg-muted/10 border-muted/20', dot: 'bg-muted', text: 'text-muted' },
};

/** How often to look again. */
const LOOK_MS = 15_000;

/**
 * The node answered, if only to refuse (asked too often, say). A 5xx is a
 * proxy with no node behind it, or a broken one; 0 is no answer at all.
 */
function answered(r: PromiseSettledResult<unknown>): boolean {
  return r.status === 'fulfilled' || (r.reason instanceof ApiError && r.reason.status > 0 && r.reason.status < 500);
}

export function StatusLight() {
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [nodeReached, setNodeReached] = useState<boolean | null>(null);

  useEffect(() => {
    let live = true;
    async function look() {
      const results = await Promise.allSettled([
        strictApi.getNetworkStatus(),
        // Not shown: the api module reads it for a node that moved to another chain.
        strictApi.nodeStatus(),
      ]);
      if (!live) return;
      const [networkRes] = results;
      if (networkRes.status === 'fulfilled' && networkRes.value.success) setNetwork(networkRes.value.data);
      setNodeReached(results.some(answered));
    }
    void look();
    const t = setInterval(() => void look(), LOOK_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  const light = chainLight(nodeReached, network?.chain ?? null);
  const colors = LIGHT[light.color];
  const blockHeight = network?.blockHeight;
  const currentDay = network?.currentDay;

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full border ${colors.pill}`} title={light.more ? `${light.label}, ${light.more}` : undefined}>
        <span className="relative flex h-2.5 w-2.5 flex-shrink-0">
          {light.color === 'green' && <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-teal opacity-75" />}
          <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${colors.dot}`} />
        </span>
        <span className={`text-xs font-medium ${colors.text}`}>
          {light.label}
          {light.more && <>, {light.more}</>}
        </span>
      </div>
      {/* The day first: it is what means something in this economy (minting,
          expiry and rebasing are scoped to it). The height grows without bound,
          so it shortens past a million and keeps its exact value on hover. */}
      {currentDay !== undefined && (
        <div className="text-xs text-muted">
          Day <span className="text-gold font-mono">{currentDay}</span>
        </div>
      )}
      {blockHeight !== undefined && (
        <div className="text-xs text-muted" title={`Block ${blockHeight.toLocaleString()}`}>
          Block <span className="text-white font-mono">{formatBlockHeight(blockHeight)}</span>
        </div>
      )}
    </div>
  );
}
