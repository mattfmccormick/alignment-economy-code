// Flags (proof-of-human rules, which replace the court for new cases): the
// flags on this account, the flags it filed, and the way to flag an account.

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { loadWallet } from '../lib/keys';
import { useHumanStatus } from '../lib/human';
import { displayPoints } from '../lib/formatting';
import { FlagCard } from '../components/human/HumanParts';
import { NetworkFlags } from '../components/human/NetworkFlags';
import { useMining } from '../lib/mining';
import type { Flag } from '../lib/human-ops';

export function Flags() {
  const wallet = loadWallet();
  const me = wallet?.accountId ?? '';
  const { loaded, status, active } = useHumanStatus();
  const mining = useMining();
  const [flags, setFlags] = useState<Flag[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!me || !active) return;
    let live = true;
    api
      .listFlags({ account: me })
      .then((r) => {
        if (!live) return;
        if (r.success) setFlags(r.data.flags);
        else setError(r.error?.message || 'Could not load the flags.');
      })
      .catch(() => { if (live) setError('Could not reach the node. Check it is running and try again.'); });
    return () => { live = false; };
  }, [me, active]);

  if (loaded && !active) {
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Flags</h2>
        <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-2">
          <p className="text-sm text-gray-300">
            Flags start when the network switches to the new proof-of-human rules. Until then, cases go to the court.
          </p>
          <Link to="/court" className="inline-block text-sm text-teal">Go to Court Cases</Link>
        </div>
      </div>
    );
  }

  const onMe = (flags ?? []).filter((f) => f.targetId === me || f.otherId === me);
  const byMe = (flags ?? []).filter((f) => f.flaggerId === me);

  return (
    <div className="p-4 space-y-5">
      <h2 className="text-xl font-serif text-white">Flags</h2>
      <p className="text-sm text-gray-300">
        A flag says an account may not be a real, unique person, or that two accounts belong to one person. It pauses that account&apos;s
        daily points until a re-check passes. Earned points still move.
      </p>

      <div className="space-y-1.5">
        <Link
          to="/flags/new"
          className="block w-full py-3 bg-teal text-white rounded-xl text-sm font-medium text-center hover:bg-teal-dark transition-colors"
        >
          Flag an account
        </Link>
        {status && (
          <p className="text-[11px] text-gray-500 text-center">
            Flagging locks a deposit of {displayPoints(status.settings.flagDeposit)} of your earned points.
          </p>
        )}
      </div>

      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      {!flags && !error && <p className="text-sm text-gray-500">Loading flags...</p>}

      {flags && (
        <>
          <section className="space-y-2">
            <h3 className="text-sm font-medium text-gray-300">On this account</h3>
            {onMe.length === 0 ? (
              <p className="text-sm text-gray-500 bg-navy rounded-xl p-4 border border-navy-light">No flags on this account.</p>
            ) : (
              onMe.map((f) => <FlagCard key={f.id} flag={f} />)
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-medium text-gray-300">Filed by you</h3>
            {byMe.length === 0 ? (
              <p className="text-sm text-gray-500 bg-navy rounded-xl p-4 border border-navy-light">You have not flagged any account.</p>
            ) : (
              byMe.map((f) => <FlagCard key={f.id} flag={f} />)
            )}
          </section>
        </>
      )}

      {mining.isMiner && <NetworkFlags />}

      <Link to="/court" className="block text-sm text-teal">Old court cases</Link>
    </div>
  );
}
