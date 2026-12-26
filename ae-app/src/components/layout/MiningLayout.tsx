// Around every Mining page: only a miner gets in (anyone else lands on Become
// a miner), and the node's light sits on top.

import { Navigate, Outlet } from 'react-router-dom';
import { refreshMining, useMining } from '../../lib/mining';
import { StatusLight } from './StatusLight';
import { JOIN_PATH } from './nav';

export function MiningLayout() {
  const mining = useMining();

  if (!mining.loaded) {
    return (
      <div className="p-4 sm:p-6">
        {mining.failed ? (
          <div className="bg-navy rounded-xl p-5 border border-navy-light space-y-3">
            <p className="text-sm text-white">Could not check whether this account is a miner.</p>
            <p className="text-xs text-gray-400">The node did not answer. Check it is running, then try again.</p>
            <button onClick={() => void refreshMining()} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
              Try again
            </button>
          </div>
        ) : (
          <p className="text-sm text-gray-400">Checking whether this account is a miner...</p>
        )}
      </div>
    );
  }

  if (!mining.isMiner) return <Navigate to={JOIN_PATH} replace />;

  return (
    <div className="p-4 sm:p-6 space-y-5">
      <StatusLight />
      <Outlet />
    </div>
  );
}
