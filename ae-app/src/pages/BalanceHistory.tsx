import { useEffect, useState } from 'react';
import { loadWallet } from '../lib/keys';
import { api } from '../lib/api';
import { displayAmount, displayPoints, historyDate } from '../lib/formatting';
import { HistoryChart, HistoryLoading } from '../components/wallet/HistoryChart';
import type { BalanceDay } from '../lib/types';

/** What moved a balance, in words. */
const CHANGES: Record<string, string> = {
  rebase: 'Nightly rebase',
  tx_receive: 'Received',
  tx_send: 'Sent',
  fee_distribution: 'Miner fees',
  // The add chain (ae-node people/ledger.ts).
  node_bonus: 'Node bonus',
  drawing_prize: 'Daily drawing prize',
  drawing_even: 'Daily drawing: even share',
  finder_bounty: 'Bounty for finding a fake account',
  flag_deposit_lock: 'Flag deposit held',
  flag_deposit_return: 'Flag deposit returned',
  flag_deposit_award: 'Flag deposit (for the trouble)',
  fake_burn: 'Burned: account closed',
  other: 'Other changes',
};

const signed = (amount: bigint) => `${amount >= 0n ? '+' : ''}${displayPoints(amount)}`;
const color = (amount: bigint) => (amount > 0n ? 'text-teal' : amount < 0n ? 'text-red-400' : 'text-gray-500');

/** Earned points at the end of every day, like a bank statement. Opened by tapping the balance on the home screen. */
export function BalanceHistory() {
  const accountId = loadWallet()?.accountId;
  const [days, setDays] = useState<BalanceDay[] | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<number | null>(null);

  useEffect(() => {
    if (!accountId) return;
    api.getBalanceHistory(accountId)
      .then((r) => { if (r.success) setDays(r.data.days); else setError(r.error?.message || 'Could not load your balance history'); })
      .catch(() => setError("Can't reach the node. Check that it's running and try again."));
  }, [accountId]);

  if (!accountId) return null;

  return (
    <div className="p-4 space-y-5">
      <h2 className="text-xl font-serif text-white">Your Balance, Day by Day</h2>
      <p className="text-sm text-gray-400">
        Your earned points at the end of each day. A new day starts with the nightly rebase, just before 4:00 AM EST.
        Tap a day to see what changed.
      </p>

      {!days && <HistoryLoading error={error} />}

      {days && (
        <>
          <div className="bg-navy border border-navy-light rounded-2xl p-5 text-center">
            <p className="text-3xl font-serif text-gold tabular-nums">{displayPoints(days[days.length - 1].end)}</p>
            <p className="text-xs text-gray-400 mt-1">earned points now</p>
          </div>

          {days.length > 1 && (
            <HistoryChart
              data={days.map((d) => ({ date: d.date, value: Number(d.end) / 1e8 }))}
              name="Earned points"
              show={displayAmount}
              axis={(v) => v.toLocaleString('en-US')}
              axisWidth={72}
            />
          )}

          <ul className="bg-navy border border-navy-light rounded-2xl divide-y divide-navy-light">
            {[...days].reverse().map((d, i) => {
              const change = BigInt(d.end) - BigInt(d.start);
              const isOpen = open === d.day;
              return (
                <li key={d.day}>
                  <button
                    type="button"
                    onClick={() => setOpen(isOpen ? null : d.day)}
                    aria-expanded={isOpen}
                    className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-navy-light/30 transition-colors"
                  >
                    <span className="text-sm text-gray-300">
                      {historyDate(d.date, true)}
                      {i === 0 && <span className="block text-xs text-gray-500">Today so far</span>}
                    </span>
                    <span className="text-right">
                      <span className="block text-sm text-white tabular-nums">{displayPoints(d.end)}</span>
                      <span className={`block text-xs tabular-nums ${color(change)}`}>{change === 0n ? 'No change' : signed(change)}</span>
                    </span>
                  </button>
                  {isOpen && (
                    <dl className="px-4 pb-3 space-y-1 text-xs">
                      <Row label="Start of the day" value={displayPoints(d.start)} />
                      {d.changes.map((c) => (
                        <Row key={c.type} label={CHANGES[c.type] ?? CHANGES.other} value={signed(BigInt(c.amount))} tone={color(BigInt(c.amount))} />
                      ))}
                      <Row label={i === 0 ? 'Now' : 'End of the day'} value={displayPoints(d.end)} tone="text-white" />
                    </dl>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

function Row({ label, value, tone = 'text-gray-300' }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-gray-500">{label}</dt>
      <dd className={`tabular-nums ${tone}`}>{value}</dd>
    </div>
  );
}
