// Become a miner: the one step between a wallet and the Mining pages. It signs
// a miner_register operation with this account's key; once a block carries it,
// the Mining pages appear in the menu.

import { useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { loadWallet } from '../../lib/keys';
import { refreshMining, useMining } from '../../lib/mining';
import { useAccount } from '../../hooks/useAccount';
import {
  REGISTRATION_STUCK_AFTER_MS,
  registrationSentAgoMs,
  submitMinerRegistration,
} from '../../lib/register';

/** How often to look while the registration waits for its block. */
const WAITING_LOOK_MS = 3_000;

export default function BecomeMiner() {
  const wallet = loadWallet();
  const mining = useMining();
  const { account } = useAccount(wallet?.accountId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sentAgo, setSentAgo] = useState<number | null>(() => registrationSentAgoMs());

  // Ask again on opening: the last answer can be up to 15 seconds old, and a
  // miner made elsewhere (another device) should go straight in.
  useEffect(() => {
    void refreshMining();
  }, []);

  // Sent and waiting for a block: look often, so the Mining pages open soon after.
  const waiting = sentAgo !== null;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => {
      void refreshMining();
      setSentAgo(registrationSentAgoMs());
    }, WAITING_LOOK_MS);
    return () => clearInterval(t);
  }, [waiting]);

  if (mining.isMiner) return <Navigate to="/mining" replace />;

  async function become() {
    if (!wallet?.accountId || !wallet.privateKey) return;
    setBusy(true);
    setError('');
    const result = await submitMinerRegistration(wallet.accountId, wallet.privateKey);
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setSentAgo(registrationSentAgoMs() ?? 0);
    void refreshMining();
  }

  const notPerson = account !== null && account.type !== 'individual';
  const stuck = sentAgo !== null && sentAgo >= REGISTRATION_STUCK_AFTER_MS;

  return (
    <div className="p-4 space-y-4">
      <h2 className="text-xl font-serif text-white">Become a miner</h2>

      <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-3">
        <p className="text-sm text-gray-300">
          Miners check that accounts belong to real people, sit on juries when someone is challenged, and keep the record: your
          computer checks and signs blocks whenever it is on. You earn a share of network fees for it.
        </p>
        <p className="text-sm text-gray-300">
          Once you are a miner, a Mining menu appears with your work: people to check, jury votes, every account, and what you earned.
        </p>
      </div>

      {notPerson ? (
        <div className="bg-navy rounded-xl p-4 border border-navy-light">
          <p className="text-sm text-white">Only a person&apos;s account can mine.</p>
          <p className="text-xs text-gray-400 mt-1">This account belongs to a business, a government or an AI. Mining is for one real person.</p>
        </div>
      ) : waiting && !stuck ? (
        <div className="bg-gold/10 border border-gold/30 rounded-xl p-4" role="status">
          <p className="text-sm font-medium text-white">Making you a miner</p>
          <p className="text-sm text-gray-300 mt-1">
            The network took your request. It counts once the next block carries it, usually about ten seconds. This page moves on by itself.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {stuck && (
            <div className="bg-red-900/20 border border-red-900/30 rounded-xl p-4">
              <p className="text-sm text-white">Your request has not gone into a block yet</p>
              <p className="text-xs text-gray-400 mt-1">
                The network took it, but no block has carried it since. Your node may not reach enough other computers right now.
                Nothing is lost. You can send it again.
              </p>
            </div>
          )}
          <button
            onClick={() => void become()}
            disabled={busy || !wallet?.privateKey}
            className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
          >
            {busy ? 'Sending...' : stuck ? 'Send it again' : 'Become a miner'}
          </button>
          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
        </div>
      )}
    </div>
  );
}
