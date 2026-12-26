// The one Mining entry in More: the Mining pages for a miner, and Become a
// miner for any other person. (On a computer screen the sidebar has the same.)
// Only a person can mine, so a business or group's account shows neither.

import { Link } from 'react-router-dom';
import { minerStatusText, useMining } from '../lib/mining';
import { useAccount } from '../hooks/useAccount';
import { loadWallet } from '../lib/keys';

export function MiningEntry() {
  const mining = useMining();
  const { account } = useAccount(loadWallet()?.accountId ?? null);
  if (mining.isMiner) {
    return (
      <Link to="/mining" className="block bg-navy rounded-xl p-4 border border-navy-light hover:border-teal/50 transition-colors">
        <p className="text-sm text-white">Mining</p>
        <p className="text-xs text-gray-500">{minerStatusText(mining)}. Your checks, jury duty, accounts and income.</p>
      </Link>
    );
  }
  if (!mining.loaded || (account && account.type !== 'individual')) return null;
  return (
    <Link to="/mining/join" className="block bg-navy rounded-xl p-4 border border-navy-light hover:border-teal/50 transition-colors">
      <p className="text-sm text-white">Become a miner</p>
      <p className="text-xs text-gray-500">Miners check that each account belongs to one real person, and earn a share of network fees.</p>
    </Link>
  );
}
