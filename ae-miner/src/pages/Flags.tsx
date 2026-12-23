// Flags (proof-of-human rules, which replace the court for new cases): every
// flag on the network with a status filter, and the way to flag an account.

import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../lib/api';
import { loadMinerWallet } from '../lib/keys';
import { useHumanStatus } from '../lib/human';
import { displayPoints } from '../lib/formatting';
import { FLAG_STATUS_TEXT, type Flag, type FlagStatus } from '../lib/human-ops';
import { FlagCard } from '../components/human/HumanParts';
import { ErrorBox, Loading } from '../components/insights/InsightParts';

const FILTERS: Array<FlagStatus | 'all'> = ['all', 'open', 'failed', 'passed', 'cleared', 'withdrawn'];

export default function Flags() {
  const me = loadMinerWallet()?.accountId ?? null;
  const { loaded, status, active } = useHumanStatus();
  const [search, setSearch] = useSearchParams();
  const raw = search.get('status');
  const filter: FlagStatus | 'all' = FILTERS.includes(raw as FlagStatus) ? (raw as FlagStatus) : 'all';
  const [answer, setAnswer] = useState<{ filter: string; flags: Flag[] | null; error: string } | null>(null);

  useEffect(() => {
    if (!active) return;
    let live = true;
    api
      .listFlags(filter === 'all' ? {} : { status: filter })
      .then((r) => { if (live) setAnswer({ filter, flags: r.data.flags, error: '' }); })
      .catch((e) => { if (live) setAnswer({ filter, flags: null, error: errorText(e, 'Could not load the flags.') }); });
    return () => { live = false; };
  }, [filter, active]);

  if (loaded && !active) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold text-white">Flags</h1>
        <p className="text-sm text-muted">
          Flags start when the network switches to the new proof-of-human rules. Until then, cases go to the{' '}
          <Link to="/court" className="text-teal hover:underline">court</Link>.
        </p>
      </div>
    );
  }

  const current = answer?.filter === filter ? answer : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Flags</h1>
          <p className="text-sm text-muted mt-1 max-w-2xl">
            A flag says an account may not be a real, unique person, or that two accounts belong to one person. It pauses that account&apos;s
            daily points until a re-check by drawn miners passes.
          </p>
        </div>
        <div className="text-right">
          <Link to="/flags/new" className="inline-block px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
            Flag an account
          </Link>
          {status && <p className="text-xs text-muted mt-1">Locks {displayPoints(status.settings.flagDeposit)} earned points</p>}
        </div>
      </div>

      <div className="flex flex-wrap gap-1 bg-panel border border-border rounded-lg p-1 w-fit" role="group" aria-label="Show flags">
        {FILTERS.map((f) => (
          <button
            key={f}
            onClick={() => setSearch(f === 'all' ? {} : { status: f }, { replace: true })}
            aria-pressed={filter === f}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors ${filter === f ? 'bg-teal/10 text-teal' : 'text-muted hover:text-white'}`}
          >
            {f === 'all' ? 'All' : FLAG_STATUS_TEXT[f]}
          </button>
        ))}
      </div>

      {!current ? (
        <Loading what="flags" />
      ) : current.error ? (
        <ErrorBox message={current.error} />
      ) : current.flags && current.flags.length === 0 ? (
        <div className="bg-panel border border-border rounded-lg p-5 text-sm text-muted">
          {filter === 'all' ? 'No account has been flagged yet.' : `No flag is ${FLAG_STATUS_TEXT[filter].toLowerCase()}.`}
        </div>
      ) : (
        <ul className="space-y-3">
          {current.flags!.map((f) => <li key={f.id}><FlagCard flag={f} me={me} /></li>)}
        </ul>
      )}

      <Link to="/court" className="inline-block text-sm text-teal hover:underline">Old court cases</Link>
    </div>
  );
}
