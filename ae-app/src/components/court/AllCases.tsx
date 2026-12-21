// Every court case on the network, not only the ones you are in. Courts are
// public: anyone can read who filed, against whom, the claim, both sides'
// evidence and (once revealed) the votes. Open cases come first; the node
// filters and pages, so this works the same with five cases or a million.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type CaseListMeta, type CaseListStatus } from '../../lib/api';
import type { CourtCaseData } from '../../lib/types';
import { COURT_STEPS, caseProgress, caseVerdict, claimText, stepIndex } from '../../lib/courtSteps';
import { wsClient } from '../../lib/websocket';
import { AccountName } from '../AccountName';
import { CaseTracker } from './CaseTracker';

const PAGE = 25;
/** How often the list reloads by itself, for cases a deadline moved on. */
const REFRESH_MS = 30_000;

const FILTERS: Array<{ id: CaseListStatus; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'open', label: 'Open' },
  { id: 'closed', label: 'Closed' },
];

/** "Step 2 of 6: Respond", or how the case closed early. */
function whereLabel(status: string): string {
  const p = caseProgress(status);
  if (p.endedEarly === 'withdrawn') return 'Closed: challenger withdrew';
  if (p.endedEarly === 'dismissed') return 'Closed: dismissed';
  const i = stepIndex(p.current);
  return `Step ${i + 1} of 6: ${COURT_STEPS[i].label}`;
}

function filedOn(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function AllCases({ me }: { me: string | null }) {
  const [status, setStatus] = useState<CaseListStatus>('all');
  const [rows, setRows] = useState<CourtCaseData[]>([]);
  const [meta, setMeta] = useState<CaseListMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  // Only the newest request may fill the list: a slow answer for the filter
  // you just left must not land on top of the one you picked.
  const ticket = useRef(0);

  const [pages, setPages] = useState(1);

  // Pages of PAGE cases, fetched one page per request, so the node's limit
  // on one answer never caps how far down the list you can go.
  const fetchPages = useCallback(async (which: CaseListStatus, from: number, to: number) => {
    const answers = await Promise.all(
      Array.from({ length: to - from + 1 }, (_, k) => api.listCases({ status: which, page: from + k, limit: PAGE })),
    );
    const failed = answers.find((a) => !a.success);
    if (failed) return { ok: false as const, message: failed.error?.message ?? 'Could not load the cases' };
    return { ok: true as const, data: answers.flatMap((a) => a.data), meta: answers[answers.length - 1].meta };
  }, []);

  const load = useCallback(async (which: CaseListStatus, upTo: number) => {
    const mine = ++ticket.current;
    setError('');
    try {
      const out = await fetchPages(which, 1, upTo);
      if (mine !== ticket.current) return;
      if (out.ok) {
        const seen = new Set<string>();
        setRows(out.data.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true))));
        setMeta(out.meta);
      } else {
        setError(out.message);
      }
    } catch (e) {
      if (mine === ticket.current) setError(e instanceof Error ? e.message : 'Could not load the cases');
    } finally {
      if (mine === ticket.current) setLoading(false);
    }
  }, [fetchPages]);

  useEffect(() => {
    setLoading(true);
    setPages(1);
    void load(status, 1);
  }, [status, load]);

  // Keep the list current. A block that carries a court operation (a filing,
  // a vote, a withdrawal) reloads it at once; a case also moves on by itself
  // when a deadline passes, so it reloads every half minute as well.
  useEffect(() => {
    const off = wsClient.on('block:new', (data) => {
      const counts = (data as { operationCounts?: Record<string, number> } | undefined)?.operationCounts;
      if ((counts?.court_operations ?? 0) > 0) void load(status, pages);
    });
    const timer = setInterval(() => void load(status, pages), REFRESH_MS);
    return () => { off(); clearInterval(timer); };
  }, [status, pages, load]);

  async function showMore() {
    const mine = ++ticket.current;
    setMore(true);
    try {
      const out = await fetchPages(status, pages + 1, pages + 1);
      if (mine !== ticket.current) return;
      if (out.ok) {
        const seen = new Set(rows.map((r) => r.id));
        setRows([...rows, ...out.data.filter((c) => !seen.has(c.id))]);
        setMeta(out.meta);
        setPages(pages + 1);
      } else {
        setError(out.message);
      }
    } catch (e) {
      if (mine === ticket.current) setError(e instanceof Error ? e.message : 'Could not load more cases');
    } finally {
      setMore(false);
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-400">
        Every case on the network. Courts are public: anyone can read the claim, both sides&apos; evidence and, once they are revealed, the votes.
      </p>

      <div className="flex flex-wrap gap-2" role="group" aria-label="Which cases">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            onClick={() => setStatus(f.id)}
            aria-pressed={status === f.id}
            className={`px-3 py-1.5 rounded-full text-xs border transition-colors ${
              status === f.id ? 'bg-teal/15 text-teal border-teal/40' : 'text-gray-400 border-navy-light hover:text-white'
            }`}
          >
            {f.label}
            {meta ? ` ${meta.counts[f.id]}` : ''}
          </button>
        ))}
      </div>

      {error && <div className="p-3 bg-red-900/20 border border-red-900/30 rounded-lg text-sm text-red-400">{error}</div>}

      {loading ? (
        <p className="text-sm text-gray-500 text-center py-6">Loading cases…</p>
      ) : rows.length === 0 ? (
        <div className="bg-navy rounded-xl p-6 border border-navy-light text-center">
          <p className="text-gray-400 text-sm">
            {status === 'open' ? 'No open cases right now.' : status === 'closed' ? 'No closed cases yet.' : 'No one has filed a case yet.'}
          </p>
        </div>
      ) : (
        <>
          <p className="text-xs text-gray-500">
            Showing {rows.length} of {meta?.total ?? rows.length} {status === 'all' ? '' : `${status} `}case{(meta?.total ?? rows.length) === 1 ? '' : 's'}
          </p>
          <ul className="space-y-3">
            {rows.map((c) => {
              const verdict = caseVerdict(c);
              const seat = c.challengerId === me ? 'You filed this' : c.defendantId === me ? 'You are the defendant' : 'Court case';
              return (
                <li key={c.id}>
                  <Link
                    to={`/court/${c.id}`}
                    data-testid="case-row"
                    className="block bg-navy rounded-xl border border-navy-light hover:border-teal/40 transition-colors p-4 space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className={`text-xs uppercase tracking-wider ${seat === 'Court case' ? 'text-gray-500' : 'text-gold'}`}>{seat}</span>
                      <span className="text-[11px] text-teal">{whereLabel(c.status)}</span>
                    </div>
                    <p className="text-sm text-white">The challenger {claimText(c.type)}</p>
                    <div className="space-y-2 text-xs">
                      <div>
                        <div className="text-gray-500 mb-0.5">Challenger</div>
                        <AccountName id={c.challengerId} />
                      </div>
                      <div>
                        <div className="text-gray-500 mb-0.5">Defendant</div>
                        <AccountName id={c.defendantId} />
                      </div>
                    </div>
                    <CaseTracker progress={caseProgress(c.status)} compact />
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <p className="text-xs text-gray-500">Filed {filedOn(c.filedAt)}</p>
                      {verdict && (
                        <p className={`text-sm font-medium ${verdict === 'guilty' ? 'text-red-400' : 'text-teal'}`}>
                          The jury says: {verdict === 'guilty' ? 'not human' : 'human'}
                        </p>
                      )}
                    </div>
                    <p className="text-xs text-teal">See the case →</p>
                  </Link>
                </li>
              );
            })}
          </ul>
          {meta && rows.length < meta.total && (
            <button
              onClick={() => void showMore()}
              disabled={more}
              className="w-full py-2.5 rounded-xl border border-navy-light text-sm text-gray-400 hover:text-white disabled:opacity-50"
            >
              {more ? 'Loading…' : `Show more (${meta.total - rows.length} left)`}
            </button>
          )}
        </>
      )}
    </div>
  );
}
