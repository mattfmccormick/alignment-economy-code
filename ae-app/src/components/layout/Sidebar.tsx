// The menu down the left on a computer screen: the wallet's places, the Mining
// pages for a miner (Become a miner for anyone else), and the account signed
// in, its number in full on one line. On a phone the bottom tabs and More do
// this instead.

import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import { clearWallet, loadWallet } from '../../lib/keys';
import { minerStatusText, useMining } from '../../lib/mining';
import { useHumanAccount, useHumanStatus } from '../../lib/human';
import { JOIN_PATH, miningItems, walletItems, type NavItem } from './nav';

function Item({ item, badge }: { item: NavItem; badge?: number }) {
  return (
    <NavLink
      to={item.to}
      end={item.end}
      className={({ isActive }) =>
        `flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-sm transition-colors ${
          isActive ? 'bg-teal/15 text-teal font-medium' : 'text-gray-300 hover:text-white hover:bg-navy-light/60'
        }`
      }
    >
      <span>{item.label}</span>
      {badge ? (
        <span className="text-[11px] font-semibold bg-gold/15 text-gold rounded-full px-1.5 min-w-5 text-center" aria-label={`${badge} waiting`}>
          {badge}
        </span>
      ) : null}
    </NavLink>
  );
}

export function Sidebar({ personal }: { personal: boolean | null }) {
  const wallet = loadWallet();
  const accountId = wallet?.accountId ?? '';
  const mining = useMining();
  const humanRules = useHumanStatus();
  const { account: human } = useHumanAccount(mining.isMiner ? accountId : null, humanRules.active);
  const seats = human?.miner?.seats.length ?? 0;
  const [confirmOut, setConfirmOut] = useState(false);

  return (
    <aside className="hidden lg:flex lg:flex-col w-[22rem] shrink-0 h-dvh sticky top-0 bg-navy border-r border-navy-light" aria-label="Menu">
      <div className="px-6 py-4 border-b border-navy-light">
        <p className="text-base font-serif text-white tracking-wide">Alignment Economy</p>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-6">
        <div className="space-y-0.5">
          {walletItems(personal).map((i) => <Item key={i.to} item={i} />)}
        </div>

        {mining.isMiner ? (
          <div className="space-y-0.5">
            <p className="px-3 pb-1 text-[11px] uppercase tracking-wider text-gray-500">Mining</p>
            {miningItems(humanRules.active).map((i) => (
              <Item key={i.to} item={i} badge={i.to === '/mining/checks' ? seats : undefined} />
            ))}
          </div>
        ) : (
          // Only a person can mine: a business or group never sees Become a miner.
          mining.loaded && personal !== false && (
            <div className="space-y-0.5">
              <p className="px-3 pb-1 text-[11px] uppercase tracking-wider text-gray-500">Mining</p>
              <Item item={{ to: JOIN_PATH, label: 'Become a miner' }} />
            </div>
          )
        )}
      </nav>

      <div className="p-3 border-t border-navy-light">
        <div className="rounded-lg border border-navy-light bg-navy-dark/60 p-3">
          <p className="text-[11px] text-gray-500">Your account</p>
          <p data-testid="sidebar-account" className="font-mono text-xs text-white whitespace-nowrap mt-0.5" title={accountId}>
            {accountId}
          </p>
          <p className="text-xs text-gray-400 mt-1.5">{minerStatusText(mining)}</p>
          {confirmOut ? (
            <div className="mt-3 space-y-2">
              <p className="text-xs text-gray-300">Log out? The keys leave this browser. To come back, you need your 12 words.</p>
              <div className="flex gap-2">
                <button
                  onClick={() => { clearWallet(); window.location.reload(); }}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium bg-red-600 text-white hover:bg-red-500"
                >
                  Log out
                </button>
                <button onClick={() => setConfirmOut(false)} className="px-3 py-1.5 rounded-lg text-xs text-gray-400 hover:text-white">
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button onClick={() => setConfirmOut(true)} className="mt-2 text-xs text-red-400 hover:text-red-300">
              Log out
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
