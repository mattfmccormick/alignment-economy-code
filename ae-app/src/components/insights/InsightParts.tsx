// Pieces the Report, Compare and Leads pages share: the window picker, a
// sentence list that shows every account it names in full (with a link to its
// report), the hour-of-week grid, and a back link that returns to wherever the
// miner came from.

import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { InsightDays } from '../../lib/api';
import { useContacts } from '../../lib/contacts';
import { WINDOWS, type Line } from '../../lib/insights';

/** Where a page was opened from, so its back link returns there. Pass as Link state. */
export interface BackState {
  back?: { to: string; label: string };
}

export function BackLink({ to, label }: { to: string; label: string }) {
  const state = useLocation().state as BackState | null;
  const target = state?.back ?? { to, label };
  return (
    <Link to={target.to} className="inline-block text-sm text-teal hover:underline">
      ← {target.label}
    </Link>
  );
}

export function WindowPicker({ days, onChange }: { days: InsightDays; onChange: (d: InsightDays) => void }) {
  return (
    <div className="inline-flex items-center gap-1 bg-panel border border-border rounded-lg p-1" role="group" aria-label="How far back">
      <span className="hidden sm:inline text-xs text-muted px-2 whitespace-nowrap">Last</span>
      {WINDOWS.map((d) => (
        <button
          key={d}
          onClick={() => onChange(d)}
          aria-pressed={days === d}
          className={`px-3 py-1.5 rounded-md text-sm whitespace-nowrap transition-colors ${days === d ? 'bg-teal/10 text-teal' : 'text-muted hover:text-white'}`}
        >
          {d} days
        </button>
      ))}
    </div>
  );
}

/** An account in full: your name for it (if any) over its whole number, linked to its report. */
export function AccountLink({ id, days, back }: { id: string; days?: InsightDays; back?: BackState['back'] }) {
  const { nameOf } = useContacts();
  const name = nameOf(id);
  return (
    <Link
      to={`/mining/accounts/${id}/report${days ? `?days=${days}` : ''}`}
      state={back ? { back } : undefined}
      className="block min-w-0 group"
      title="Open this account's report"
    >
      {name && <span className="block text-sm text-white font-medium break-words group-hover:underline">{name}</span>}
      <span className={`block font-mono text-xs break-all group-hover:underline ${name ? 'text-muted' : 'text-teal'}`}>{id}</span>
    </Link>
  );
}

const TONE: Record<NonNullable<Line['tone']> | 'plain', string> = {
  signal: 'text-gold',
  apart: 'text-teal',
  plain: 'text-white',
};

export function LineList({ lines, days, back }: { lines: Line[]; days?: InsightDays; back?: BackState['back'] }) {
  return (
    <ul className="space-y-2">
      {lines.map((l, i) => (
        <li key={i} className="text-sm" data-testid="insight-line">
          <div className="flex gap-2">
            <span aria-hidden className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${l.tone === 'signal' ? 'bg-gold' : l.tone === 'apart' ? 'bg-teal' : 'bg-muted'}`} />
            <div className="min-w-0 flex-1">
              <p className={TONE[l.tone ?? 'plain']}>{l.text}</p>
              {l.ids && l.ids.length > 0 && (
                <div className="mt-1 space-y-1">
                  {l.ids.map((id) => <AccountLink key={id} id={id} days={days} back={back} />)}
                </div>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="bg-panel border border-border rounded-lg p-4 space-y-3">
      <h2 className="text-sm font-semibold text-white">{title}</h2>
      {children}
    </section>
  );
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Payments per hour of the week, darker for more. `week` is already in this computer's time zone. */
export function WeekGrid({ week }: { week: number[] }) {
  const most = Math.max(1, ...week);
  return (
    <div className="overflow-x-auto">
      <table className="border-separate" style={{ borderSpacing: 2 }} aria-label="Payments by hour of the week">
        <tbody>
          {DAY_NAMES.map((day, d) => (
            <tr key={day}>
              <th scope="row" className="pr-2 text-[11px] font-normal text-muted text-left">{day}</th>
              {Array.from({ length: 24 }, (_, h) => {
                const n = week[d * 24 + h] ?? 0;
                return (
                  <td
                    key={h}
                    title={`${day} ${String(h).padStart(2, '0')}:00, ${n} ${n === 1 ? 'payment' : 'payments'}`}
                    className={`w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 rounded-sm ${n === 0 ? 'bg-bg border border-border' : ''}`}
                    style={n === 0 ? undefined : { backgroundColor: 'var(--color-teal)', opacity: 0.25 + (0.75 * n) / most }}
                  />
                );
              })}
            </tr>
          ))}
          <tr>
            <td />
            {Array.from({ length: 24 }, (_, h) => (
              <td key={h} className="text-[10px] text-muted text-center">{h % 6 === 0 ? h : ''}</td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

export function Loading({ what }: { what: string }) {
  return <p className="text-sm text-muted">Loading {what}…</p>;
}

export function ErrorBox({ message }: { message: string }) {
  return <div className="p-3 bg-red/10 border border-red/20 rounded-lg text-sm text-red">{message}</div>;
}
