import { useState, useEffect, useRef } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Sidebar from './Sidebar';
import { api, ApiError, type NetworkStatus } from '../../lib/api';
import { chainLight, type ChainLight } from '../../lib/chain';
import { formatBlockHeight } from '../../lib/formatting';

const LIGHT: Record<ChainLight['color'], { pill: string; dot: string; text: string }> = {
  green: { pill: 'bg-teal/10 border-teal/20', dot: 'bg-teal', text: 'text-teal' },
  amber: { pill: 'bg-gold/10 border-gold/30', dot: 'bg-gold', text: 'text-gold' },
  red: { pill: 'bg-red/10 border-red/20', dot: 'bg-red', text: 'text-red' },
  grey: { pill: 'bg-muted/10 border-muted/20', dot: 'bg-muted', text: 'text-muted' },
};

/** The node answered, if only to refuse (asked too often, say). A 5xx is a proxy with no node behind it, or a broken one. */
function answered(r: PromiseSettledResult<unknown>): boolean {
  return r.status === 'fulfilled' || (r.reason instanceof ApiError && r.reason.status < 500);
}

export default function DashboardShell() {
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [nodeReached, setNodeReached] = useState<boolean | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // Only the page scrolls, so the menu and the status light stay in view. Each
  // page starts at its top.
  const page = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
  }, [pathname]);

  useEffect(() => {
    async function fetchHeader() {
      const results = await Promise.allSettled([
        api.getNetworkStatus(),
        // Not shown: api.ts reads it for a node that moved to another chain.
        api.nodeStatus(),
      ]);
      const [networkRes] = results;
      if (networkRes.status === 'fulfilled' && networkRes.value.success) {
        setNetwork(networkRes.value.data);
      }
      setNodeReached(results.some(answered));
    }

    fetchHeader();
    const interval = setInterval(fetchHeader, 15000);
    return () => clearInterval(interval);
  }, []);

  const blockHeight = network?.blockHeight;
  const currentDay = network?.currentDay;
  const light = chainLight(nodeReached, network?.chain ?? null);
  const colors = LIGHT[light.color];

  return (
    <div className="flex h-dvh">
      {/* Mobile drawer backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-40 md:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}
      <Sidebar isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <div className="flex-1 flex flex-col min-w-0">
        {/* Header bar */}
        <header className="h-14 border-b border-border bg-panel/50 flex items-center justify-between px-4 sm:px-6 flex-shrink-0">
          <div className="flex items-center gap-2 sm:gap-4 min-w-0">
            <button
              onClick={() => setSidebarOpen(true)}
              className="md:hidden text-muted hover:text-white -ml-1 p-1 flex-shrink-0"
              aria-label="Open menu"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" />
              </svg>
            </button>
            <h1 className="text-sm font-semibold text-white whitespace-nowrap">Alignment Economy Miner</h1>
          </div>
          <div className="flex items-center gap-4">
            {/* Green only when the node answers AND its network is making
                blocks: a node answers just the same when the chain has stopped. */}
            <div
              className={`flex items-center gap-2 px-3 py-1.5 rounded-full border ${colors.pill}`}
              title={light.more ? `${light.label}, ${light.more}` : undefined}
            >
              <span className="relative flex h-2.5 w-2.5 flex-shrink-0">
                {light.color === 'green' && (
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-teal opacity-75"></span>
                )}
                <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${colors.dot}`}></span>
              </span>
              <span className={`text-xs font-medium whitespace-nowrap ${colors.text}`}>
                {light.label}
                {light.more && <span className="hidden lg:inline">, {light.more}</span>}
              </span>
            </div>

            {/* Day first, then height.
                The day is the unit that means something in this economy —
                minting, expiry and rebasing are all scoped to it — while the
                height is a machine identifier that grows without bound (~31M a
                year at a block a second). Leading with the day keeps the bar
                readable in year ten; the height abbreviates past a million and
                keeps its exact value one hover away. */}
            {currentDay !== undefined && (
              <div className="text-xs text-muted hidden sm:block">
                Day <span className="text-gold font-mono">{currentDay}</span>
              </div>
            )}

            {blockHeight !== undefined && (
              <div
                className="text-xs text-muted hidden sm:block"
                title={`Block ${blockHeight.toLocaleString()}`}
              >
                block{' '}
                <span className="text-white font-mono">
                  {formatBlockHeight(blockHeight)}
                </span>
              </div>
            )}
          </div>
        </header>
        {light.detail && (
          <div role="status" className={`border-b px-4 sm:px-6 py-2 text-xs ${colors.pill} ${colors.text}`}>
            {light.more && <span className="lg:hidden">{light.more.replace(/^l/, 'L')}. </span>}
            {light.detail}
          </div>
        )}

        {/* Content */}
        {/* One width and margin for every page, so nothing jumps between tabs. */}
        <main ref={page} className="flex-1 overflow-auto p-4 sm:p-6">
          <div className="max-w-5xl mx-auto">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
