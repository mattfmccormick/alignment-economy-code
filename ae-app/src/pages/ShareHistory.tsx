import { useEffect, useState } from 'react';
import { loadWallet } from '../lib/keys';
import { api } from '../lib/api';
import { displayPercent, historyDate } from '../lib/formatting';
import { HistoryChart, HistoryLoading } from '../components/wallet/HistoryChart';
import type { SharePoint } from '../lib/types';

/** The percentage on the home screen at the end of every day. Opened by tapping it. */
export function ShareHistory() {
  const accountId = loadWallet()?.accountId;
  const [points, setPoints] = useState<SharePoint[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!accountId) return;
    api.getShareHistory(accountId)
      .then((r) => { if (r.success) setPoints(r.data.points); else setError(r.error?.message || 'Could not load history'); })
      .catch(() => setError("Can't reach the node. Check that it's running and try again."));
  }, [accountId]);

  if (!accountId) return null;

  const change = points ? points[points.length - 1].percentOfEconomy - points[0].percentOfEconomy : 0;

  return (
    <div className="p-4 space-y-5">
      <h2 className="text-xl font-serif text-white">Your Share, Day by Day</h2>
      <p className="text-sm text-gray-400">
        Your part of everyone's earned and locked points at the end of each day. A new day starts at 4:00 AM EST.
        It moves as you and others earn and spend, and as new people arrive.
      </p>

      {!points && <HistoryLoading error={error} />}

      {points && (
        <>
          <div className="bg-navy border border-navy-light rounded-2xl p-5 text-center">
            <p className="text-4xl font-serif text-gold tabular-nums tracking-tight">
              {displayPercent(points[points.length - 1].percentOfEconomy)}
            </p>
            <p className="text-xs text-gray-400 mt-1">now</p>
            {points.length > 1 && (
              <p className={`text-xs mt-2 ${change >= 0 ? 'text-teal' : 'text-red-400'}`}>
                {change >= 0 ? '▲' : '▼'} {displayPercent(Math.abs(change))} since {historyDate(points[0].date)}
              </p>
            )}
          </div>

          {points.length > 1 && (
            <HistoryChart
              data={points.map((p) => ({ date: p.date, value: p.percentOfEconomy }))}
              name="Share"
              show={displayPercent}
              axis={(v) => `${v}%`}
              axisWidth={44}
            />
          )}

          <ul className="bg-navy border border-navy-light rounded-2xl divide-y divide-navy-light">
            {points.map((p, i) => ({ ...p, move: i > 0 ? p.percentOfEconomy - points[i - 1].percentOfEconomy : null })).reverse().map((p, i) => (
              <li key={p.day} className="flex items-center justify-between gap-3 px-4 py-3">
                <span className="text-sm text-gray-300">
                  {historyDate(p.date, true)}
                  {i === 0 && <span className="block text-xs text-gray-500">Today so far</span>}
                </span>
                <span className="text-right">
                  <span className="block text-sm text-white tabular-nums">{displayPercent(p.percentOfEconomy)}</span>
                  <Move by={p.move} />
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** The change from the day before; none on the first day. */
function Move({ by }: { by: number | null }) {
  if (by === null) return <span className="block text-xs text-gray-500">First day</span>;
  if (Math.abs(by) < 0.0001) return <span className="block text-xs text-gray-500">No change</span>;
  return (
    <span className={`block text-xs tabular-nums ${by > 0 ? 'text-teal' : 'text-red-400'}`}>
      {by > 0 ? '+' : '-'}{displayPercent(Math.abs(by))}
    </span>
  );
}
