import { useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { BottomNav } from './BottomNav';
import { Sidebar } from './Sidebar';
import { JOIN_PATH, miningItems } from './nav';
import { api, getNodeStatus, subscribeNodeStatus } from '../../lib/api';
import { chainNotice, useChain } from '../../lib/chain';
import { loadWallet } from '../../lib/keys';
import { useMining } from '../../lib/mining';
import { useHumanStatus } from '../../lib/human';
import { useAccount } from '../../hooks/useAccount';
import { wsClient } from '../../lib/websocket';

// The bottom-nav tabs. Every other screen (Contacts, History, Network, a
// transaction, a court case...) is one level down and gets a Back button.
const TAB_ROOTS = new Set(['/', '/send', '/receive', '/tag', '/verify', '/more']);

// Where Back goes when there is no in-app history to return to, e.g. the
// page was opened from a link or after a reload.
function parentOf(pathname: string): string {
  if (pathname.startsWith('/mining/court/')) return '/mining/court';
  if (pathname.startsWith('/mining/accounts/') || pathname.startsWith('/mining/compare/')) return '/mining/accounts';
  if (pathname.startsWith('/mining/') && pathname !== JOIN_PATH) return '/mining';
  if (pathname.startsWith('/court/')) return '/court';
  if (pathname.startsWith('/flags/')) return '/flags';
  if (pathname.startsWith('/block/')) return '/network';
  if (pathname.startsWith('/receive/')) return '/receive';
  if (pathname.startsWith('/tx/') || pathname === '/share' || pathname === '/balance') return '/';
  return '/more';
}

// Mining pages with their own Back link, which knows where you came from (a
// report opened from Leads goes back to Leads). A second Back would only confuse.
function hasOwnBack(pathname: string): boolean {
  return /^\/mining\/(accounts\/[^/]+\/report|compare\/|court\/.)/.test(pathname);
}

/** How often the wallet asks whether the network is still making blocks. */
const CHAIN_CHECK_MS = 15_000;

export function AppShell() {
  const [nodeStatus, setNodeStatusState] = useState(getNodeStatus());
  const location = useLocation();
  const navigate = useNavigate();
  const isTabRoot = TAB_ROOTS.has(location.pathname);
  const notice = chainNotice(useChain());

  // Tag and Prove Human are for a person's account (nav.ts). null: not loaded yet.
  const wallet = loadWallet();
  const { account } = useAccount(wallet?.accountId ?? null);
  const personal = account ? account.type === 'individual' : null;

  // On a computer screen the sidebar lists the main places, so those need no
  // Back there (a phone reaches them from More, so it keeps Back).
  const mining = useMining();
  const humanRules = useHumanStatus();
  const inSidebar =
    (mining.isMiner && miningItems(humanRules.active).some((i) => i.to === location.pathname)) ||
    (mining.loaded && !mining.isMiner && location.pathname === JOIN_PATH);
  const isMiningPage = location.pathname === '/mining' || location.pathname.startsWith('/mining/');
  const ownBack = hasOwnBack(location.pathname);

  // A page opened from halfway down another one starts at its top. Going back
  // is left to the browser, which returns to where you were.
  const arrivedBy = useNavigationType();
  useEffect(() => {
    if (arrivedBy !== 'POP') window.scrollTo(0, 0);
  }, [location.pathname, arrivedBy]);

  function goBack() {
    // React Router gives the first page of a session the key 'default', so
    // anything else means there is a page behind this one to return to.
    if (location.key !== 'default') navigate(-1);
    else navigate(parentOf(location.pathname));
  }

  // Open the realtime connection for this logged-in wallet so balances,
  // transactions, and day-change events push live instead of requiring a refresh.
  useEffect(() => {
    const wallet = loadWallet();
    if (!wallet?.accountId) return;
    wsClient.connect(wallet.accountId);
    return () => {
      wsClient.disconnect();
    };
  }, []);

  // Surface a top-of-window banner whenever the local node stops responding.
  // Subscribes to the api module's status (changes whenever a request fails
  // or recovers) so the banner reflects reality without polling.
  useEffect(() => {
    return subscribeNodeStatus(setNodeStatusState);
  }, []);

  // A node whose network has stopped still answers, so it has to be asked
  // (api.getNetworkStatus passes the answer to lib/chain).
  useEffect(() => {
    const check = () => { void api.getNetworkStatus(); };
    check();
    const t = setInterval(check, CHAIN_CHECK_MS);
    return () => clearInterval(t);
  }, []);

  return (
    <div className="flex min-h-dvh bg-navy-dark">
      <Sidebar personal={personal} />
      <div className="flex-1 min-w-0 flex flex-col min-h-dvh">
        {nodeStatus === 'offline' && (
          <div className="bg-red-900/40 border-b border-red-900/60 px-4 py-2 text-xs text-red-200 text-center">
            You&apos;re offline. The wallet will retry once your connection is back.
          </div>
        )}
        {nodeStatus === 'node-down' && (
          <div className="bg-red-900/40 border-b border-red-900/60 px-4 py-2 text-xs text-red-200 text-center">
            Can&apos;t reach the local node. Try restarting the app. If this just started, give it a few seconds.
          </div>
        )}
        {notice && nodeStatus === 'ok' && (
          <div role="status" className="bg-gold/15 border-b border-gold/40 px-4 py-2 text-xs text-gold text-center">
            <p className="font-medium">{notice.title}</p>
            <p className="text-gray-300 mt-0.5">{notice.text}</p>
          </div>
        )}
        {/* On a computer screen the sidebar carries the name, so this bar is
            there only for Back. */}
        <header className={`border-b border-navy-light ${isTabRoot || inSidebar || ownBack ? 'lg:hidden' : ''}`}>
          <div className={`${isMiningPage ? 'max-w-5xl' : 'max-w-3xl'} mx-auto px-4 py-3 flex items-center gap-3`}>
            {!isTabRoot && !ownBack && (
              <button
                onClick={goBack}
                className={`text-sm text-teal hover:text-teal-dark shrink-0 ${inSidebar ? 'lg:hidden' : ''}`}
                aria-label="Go back"
              >
                ← Back
              </button>
            )}
            <h1 className="text-base font-serif text-white tracking-wide lg:hidden">Alignment Economy</h1>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto pb-20 lg:pb-8">
          <div className={`${isMiningPage ? 'max-w-5xl' : 'max-w-3xl'} mx-auto`}>
            <Outlet />
          </div>
        </main>

        <BottomNav personal={personal} />
      </div>
    </div>
  );
}
