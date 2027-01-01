// Leads: accounts adding many people quickly (GET /people/leads), and pairs of
// accounts and rings worth a look (GET /insights/leads), ranked by how many
// signals they trip. No hidden score: each lead shows every signal it tripped,
// with its number. A lead is only a reason to look; it changes nothing.

import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { strictApi as api, errorText, type InsightDays, type InsightLeads } from '../../lib/api';
import { count, daysFrom, signalText } from '../../lib/insights';
import { AccountLink, Card, ErrorBox, Loading, WindowPicker } from '../../components/insights/InsightParts';
import { api as plainApi } from '../../lib/api';
import type { Lead } from '../../lib/people';

export default function Leads() {
  const [search, setSearch] = useSearchParams();
  const days = daysFrom(`?${search.toString()}`);
  const pick = (d: InsightDays) => setSearch({ days: String(d) }, { replace: true });
  const [answer, setAnswer] = useState<{ days: InsightDays; data: InsightLeads | null; error: string } | null>(null);
  const [fast, setFast] = useState<{ over: number; leads: Lead[] } | null>(null);
  useEffect(() => {
    let live = true;
    void plainApi.getPeopleLeads().then((r) => live && r.success && setFast(r.data)).catch(() => undefined);
    return () => { live = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.getLeads(days)
      .then((res) => {
        if (!res.success) throw new Error(res.error?.message || 'The node did not answer');
        if (!cancelled) setAnswer({ days, data: res.data, error: '' });
      })
      .catch((e) => { if (!cancelled) setAnswer({ days, data: null, error: errorText(e, 'Could not load the leads.') }); });
    return () => { cancelled = true; };
  }, [days]);

  const current = answer?.days === days ? answer : null;
  const data = current?.data ?? null;

  const back = { to: `/mining/leads?days=${days}`, label: 'Back to leads' };

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold text-white">Leads</h1>
        <p className="text-sm text-muted mt-1" data-testid="lead-limits">
          A lead is only a reason to look closer: it never changes a score or pauses an account. Families share shops, places and
          habits, so many leads are two real people, and meeting each person is how you tell. A careful person can keep two
          accounts apart on every signal, and anyone can read these same reports.
        </p>
      </div>

      <Card title={`Adding people fast (${fast ? fast.leads.length.toLocaleString('en-US') : '...'})`}>
        {!fast ? (
          <p className="text-sm text-muted">Loading...</p>
        ) : fast.leads.length === 0 ? (
          <p className="text-sm text-muted">No account added more than {fast.over} people in the last 30 days.</p>
        ) : (
          <ul className="space-y-3">
            {fast.leads.map((l) => (
              <li key={l.accountId} className="bg-bg border border-border rounded-md p-3 space-y-2" data-testid="fast-adder">
                <AccountLink id={l.accountId} days={days} back={back} />
                <p className="text-sm text-gold">Added {count(l.adds, 'person', 'people')} in the last 30 days.</p>
                <Link
                  to={`/mining/accounts/${l.accountId}/report?days=${days}`}
                  state={{ back }}
                  className="inline-block px-3 py-1.5 rounded-md text-xs border border-teal/50 text-teal hover:bg-teal/10 transition-colors"
                >
                  See who they added
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <WindowPicker days={days} onChange={pick} />

      {!current ? (
        <Loading what="leads" />
      ) : current.error ? (
        <ErrorBox message={current.error} />
      ) : data ? (
        <>
          <Card title={`Pairs worth a look (${data.pairLeadCount.toLocaleString('en-US')})`}>
            {data.pairs.length === 0 ? (
              <p className="text-sm text-muted">No pair of accounts trips the lead rules in the last {days} days.</p>
            ) : (
              <ul className="space-y-3">
                {data.pairs.map((p) => (
                  <li key={`${p.a}|${p.b}`} className="bg-bg border border-border rounded-md p-3 space-y-2" data-testid="pair-lead">
                    <div className="grid gap-2 md:grid-cols-2">
                      <AccountLink id={p.a} days={days} back={back} />
                      <AccountLink id={p.b} days={days} back={back} />
                    </div>
                    <p className="text-xs text-gold">{count(p.signalCount, 'signal')}</p>
                    <ul className="space-y-1">
                      {p.signals.map((s) => (
                        <li key={s.signal} className="text-sm text-white flex gap-2">
                          <span aria-hidden className="mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 bg-gold" />
                          {signalText(s)}
                        </li>
                      ))}
                    </ul>
                    {p.seenApart > 0 && (
                      <p className="text-sm text-teal">
                        But seen apart {count(p.seenApart, 'time')}: paid in person at two different places within 10 minutes. That points to two people.
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Link
                        to={`/flags/new?target=${p.b}`}
                        className="inline-block px-3 py-1.5 rounded-md text-xs border border-gold/40 text-gold hover:bg-gold/10 transition-colors"
                      >
                        Flag the second account
                      </Link>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {data.pairLeadCount > data.pairs.length && (
              <p className="text-xs text-muted">Showing the {data.pairs.length} with the most signals.</p>
            )}
          </Card>

          <Card title={`Accounts many others feed (${data.rings.length.toLocaleString('en-US')})`}>
            {data.rings.length === 0 ? (
              <p className="text-sm text-muted">No account gets most of the daily points of 5 or more others in the last {days} days.</p>
            ) : (
              <ul className="space-y-3">
                {data.rings.map((r) => (
                  <li key={r.collectorId} className="bg-bg border border-border rounded-md p-3 space-y-2" data-testid="ring-lead">
                    <AccountLink id={r.collectorId} days={days} back={back} />
                    <p className="text-sm text-gold">{count(r.feederCount, 'account sends', 'accounts send')} most of their daily points here.</p>
                    <Link
                      to={`/mining/accounts/${r.collectorId}/report?days=${days}`}
                      state={{ back }}
                      className="inline-block px-3 py-1.5 rounded-md text-xs border border-teal/50 text-teal hover:bg-teal/10 transition-colors"
                    >
                      See who feeds it
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <p className="text-xs text-muted">
            Looked at {count(data.looked.candidatePairs, 'pair')} that pay each other, pay the same people or share a miner who scored them.
            {data.looked.popularRecipients > 0 &&
              ` Left out ${count(data.looked.popularRecipients, 'popular account')} (paid by more than 50 others), so one busy shop does not pair every customer.`}
            {data.looked.truncated && ' The network is big enough that the search stopped early; some pairs were not looked at.'}
          </p>
        </>
      ) : null}
    </div>
  );
}
