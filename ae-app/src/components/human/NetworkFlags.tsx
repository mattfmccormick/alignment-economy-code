// For a miner, under Flags: every flag on the network, with a status filter.
// (Anyone can read flags; a miner is the one who goes looking through them.)

import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { errorText, strictApi } from '../../lib/api';
import { FLAG_STATUS_TEXT, type Flag, type FlagStatus } from '../../lib/human-ops';
import { FlagCard } from './HumanParts';

const FILTERS: Array<FlagStatus | 'all'> = ['all', 'open', 'failed', 'passed', 'cleared', 'withdrawn'];

export function NetworkFlags() {
  const [search, setSearch] = useSearchParams();
  const raw = search.get('status');
  const filter: FlagStatus | 'all' = FILTERS.includes(raw as FlagStatus) ? (raw as FlagStatus) : 'all';
  const [answer, setAnswer] = useState<{ filter: string; flags: Flag[] | null; error: string } | null>(null);

  useEffect(() => {
    let live = true;
    strictApi
      .listFlags(filter === 'all' ? {} : { status: filter })
      .then((r) => { if (live) setAnswer({ filter, flags: r.data.flags, error: '' }); })
      .catch((e) => { if (live) setAnswer({ filter, flags: null, error: errorText(e, 'Could not load the flags.') }); });
    return () => { live = false; };
  }, [filter]);

  const current = answer?.filter === filter ? answer : null;

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium text-gray-300">Every flag on the network</h3>
      <div className="flex flex-wrap gap-1 bg-navy border border-navy-light rounded-lg p-1 w-fit" role="group" aria-label="Show flags">
        {FILTERS.map((f) => (
          <button
            key={f}
            onClick={() => setSearch(f === 'all' ? {} : { status: f }, { replace: true })}
            aria-pressed={filter === f}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors ${filter === f ? 'bg-teal/10 text-teal' : 'text-gray-400 hover:text-white'}`}
          >
            {f === 'all' ? 'All' : FLAG_STATUS_TEXT[f]}
          </button>
        ))}
      </div>
      {!current ? (
        <p className="text-sm text-gray-500">Loading flags...</p>
      ) : current.error ? (
        <p role="alert" className="text-sm text-red-400">{current.error}</p>
      ) : current.flags && current.flags.length === 0 ? (
        <p className="text-sm text-gray-500 bg-navy rounded-xl p-4 border border-navy-light">
          {filter === 'all' ? 'No account has been flagged yet.' : `No flag is ${FLAG_STATUS_TEXT[filter].toLowerCase()}.`}
        </p>
      ) : (
        <ul className="space-y-2">
          {current.flags!.map((f) => <li key={f.id}><FlagCard flag={f} /></li>)}
        </ul>
      )}
    </section>
  );
}
