// Account report: how the account joined, up the add chain to a founder, and
// everyone it added (GET /people/accounts/:id); its pattern of life (GET
// /insights/accounts/:id); and the accounts that feed it (GET
// /insights/rings/:id). Opened from a row on All Accounts, from Leads, or from
// any account named in another report.
//
// Everything here is read from the chain. A report is a reason to look closer,
// never a judgment, and opening one changes nothing.

import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { strictApi as api, errorText, type AccountInsights, type InsightDays, type RingInsights } from '../../lib/api';
import { useContacts } from '../../lib/contacts';
import { displayPoints } from '../../lib/formatting';
import { count, daysFrom, moneyLines, pct, presenceLines, ringLines, timingLines, toLocalWeek } from '../../lib/insights';
import { AccountLink, BackLink, Card, ErrorBox, LineList, Loading, WeekGrid, WindowPicker } from '../../components/insights/InsightParts';
import { usePeopleAccount } from '../../lib/people-send';
import { STATUS_TEXT, dateText, type PersonBrief } from '../../lib/people';

const TYPE_LABEL: Record<string, string> = { company: 'Company', government: 'Government', ai_bot: 'AI bot' };

export default function AccountReport() {
  const { id = '' } = useParams();
  const [search, setSearch] = useSearchParams();
  const days = daysFrom(`?${search.toString()}`);
  const { nameOf } = useContacts();
  // The answer for one account and window; a different key means it is still loading.
  const key = `${id}|${days}`;
  const [answer, setAnswer] = useState<{
    key: string;
    report: AccountInsights | null;
    error: string;
    ring: RingInsights | null;
    ringError: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const lineage = usePeopleAccount(id || null);

  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([api.getAccountInsights(id, days), api.getRingInsights(id, days)]).then(([r, g]) => {
      if (cancelled) return;
      const ok = r.status === 'fulfilled' && r.value.success;
      const ringOk = g.status === 'fulfilled' && g.value.success;
      setAnswer({
        key,
        report: ok ? r.value.data : null,
        error: ok ? '' : errorText(r.status === 'rejected' ? r.reason : null, 'Could not load the report.'),
        ring: ringOk ? g.value.data : null,
        ringError: ringOk ? '' : errorText(g.status === 'rejected' ? g.reason : null, 'Could not load the accounts that feed this one.'),
      });
    });
    return () => { cancelled = true; };
  }, [id, days, key]);

  const current = answer?.key === key ? answer : null;
  const report = current?.report ?? null;
  const ring = current?.ring ?? null;

  const pick = (d: InsightDays) => setSearch({ days: String(d) }, { replace: true });
  const here = { to: `/mining/accounts/${id}/report?days=${days}`, label: 'Back to this report' };

  const copyId = () => {
    void navigator.clipboard?.writeText(id).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="space-y-4">
      <BackLink to="/mining/accounts" label="Back to all accounts" />

      <div>
        <h1 className="text-2xl font-bold text-white">Account report</h1>
        <p className="text-sm text-muted mt-1">
          How this account joined, who it added, and what its payments and places look like. It is a reason to look closer,
          never a verdict: opening it changes nothing.
        </p>
      </div>

      <div className="bg-panel border border-border rounded-lg p-4 space-y-3">
        <div className="min-w-0">
          {nameOf(id) && <div className="text-base font-semibold text-white break-words">{nameOf(id)}</div>}
          <div className={`font-mono break-all ${nameOf(id) ? 'text-xs text-muted' : 'text-sm text-white'}`}>{id}</div>
        </div>
        {report && (
          <div className="flex flex-wrap gap-1.5 text-xs">
            {lineage.data && <StatusChip status={lineage.data.account.status} />}
            {!report.account.isActive && !lineage.data && <span className="px-2 py-0.5 rounded bg-red/15 text-red">Closed</span>}
            {report.account.isMiner && <span className="px-2 py-0.5 rounded bg-teal/15 text-teal">Miner</span>}
            {TYPE_LABEL[report.account.type] && <span className="px-2 py-0.5 rounded bg-bg text-muted">{TYPE_LABEL[report.account.type]}</span>}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Link
            to={`/flags/new?target=${id}`}
            className="px-3 py-1.5 rounded-md text-xs border border-gold/40 text-gold hover:bg-gold/10 transition-colors"
          >
            Flag this account
          </Link>
          <button onClick={copyId} className="px-3 py-1.5 rounded-md text-xs border border-border text-muted hover:text-white transition-colors">
            {copied ? 'Copied' : 'Copy ID'}
          </button>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between">
        <WindowPicker days={days} onChange={pick} />
        {report && (
          <p className="text-xs text-muted">
            As of block {report.asOf.height.toLocaleString('en-US')}, {new Date(report.asOf.timestamp * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
          </p>
        )}
      </div>

      <Chain lineage={lineage.data} error={lineage.error} days={days} back={here} />

      {!current ? (
        <Loading what="the report" />
      ) : current.error ? (
        <ErrorBox message={current.error} />
      ) : report ? (
        <>
          <Card title="Who they pay and who pays them">
            <p className="text-xs text-muted">
              {report.sent.count === 0
                ? 'Sent no payments.'
                : `Sent ${displayPoints(report.sent.amount)} points in ${count(report.sent.count, 'payment')}, ${displayPoints(report.sent.daily)} of them daily points.`}
              {' '}
              {report.received.count === 0
                ? 'Received no payments.'
                : `Received ${displayPoints(report.received.amount)} points in ${count(report.received.count, 'payment')}.`}
            </p>
            <LineList lines={moneyLines(report)} days={days} back={here} />
          </Card>

          <Card title="When they send">
            <LineList lines={timingLines(report)} days={days} back={here} />
            {report.timedSends > 0 && (
              <div className="space-y-1">
                <WeekGrid week={toLocalWeek(report.hourOfWeek)} />
                <p className="text-[11px] text-muted">Each square is one hour of the week, in your time zone. The stronger the color, the more payments.</p>
              </div>
            )}
          </Card>

          <Card title="In person and places">
            <LineList lines={presenceLines(report)} days={days} back={here} />
          </Card>


          <Card title="Accounts that feed this one">
            {current.ringError ? (
              <ErrorBox message={current.ringError} />
            ) : ring ? (
              <>
                <LineList lines={ringLines(ring)} days={days} back={here} />
                {ring.feeders.length > 0 && (
                  <ul className="space-y-2" aria-label="Feeders">
                    {ring.feeders.map((f) => (
                      <li key={f.accountId} className="bg-bg border border-border rounded-md p-3 space-y-1">
                        <AccountLink id={f.accountId} days={days} back={here} />
                        <p className="text-xs text-muted">
                          Sent {pct(f.shareToCollector)} of its daily points here ({displayPoints(f.sentToCollector)} points). Opened {f.ageDays.toLocaleString('en-US')} days ago, paid {f.recipients.toLocaleString('en-US')} {f.recipients === 1 ? 'account' : 'accounts'}.
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : null}
          </Card>
        </>
      ) : null}
    </div>
  );
}

function StatusChip({ status }: { status: PersonBrief['status'] }) {
  const tone = status === 'ok' ? 'bg-teal/15 text-teal' : status === 'waiting' ? 'bg-gold/15 text-gold' : 'bg-red/15 text-red';
  return <span className={`inline-block px-2 py-0.5 rounded text-xs ${tone}`}>{STATUS_TEXT[status]}</span>;
}

/** How the account joined, up to a founder, and everyone it added. */
function Chain({
  lineage, error, days, back,
}: { lineage: ReturnType<typeof usePeopleAccount>['data']; error: string | null; days: InsightDays; back: { to: string; label: string } }) {
  if (!lineage) return error ? <ErrorBox message={error} /> : null;
  const a = lineage.account;
  const readds = lineage.history.filter((h) => h.kind === 'readd');
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="How it joined">
        {lineage.founder ? (
          <p className="text-sm text-muted">A founder: this account started the network, so nobody added it.</p>
        ) : (
          <>
            <p className="text-xs text-muted">
              Added {dateText(a.addedAt)}. Each step is who added the one below it, up to a founder.
              {readds.length > 0 && ` Added back ${count(readds.length, 'time')} after a pause.`}
            </p>
            <ol className="space-y-2">
              {lineage.up.map((p, i) => (
                <li key={p.accountId} className="bg-bg border border-border rounded-md p-3 space-y-1">
                  <p className="text-[11px] text-muted">
                    {i === 0 ? 'Added it' : `${i + 1} steps up`}
                    {p.addedBy === null ? ' · founder' : ''}
                  </p>
                  <AccountLink id={p.accountId} days={days} back={back} />
                  <StatusChip status={p.status} />
                </li>
              ))}
            </ol>
          </>
        )}
      </Card>
      <Card title={`Who it added (${lineage.added.length.toLocaleString('en-US')})`}>
        {lineage.added.length === 0 ? (
          <p className="text-sm text-muted">Nobody yet.</p>
        ) : (
          <ul className="space-y-2">
            {lineage.added.map((p) => (
              <li key={p.accountId} className="bg-bg border border-border rounded-md p-3 space-y-1">
                <AccountLink id={p.accountId} days={days} back={back} />
                <p className="text-[11px] text-muted">Added {dateText(p.addedAt)}</p>
                <StatusChip status={p.status} />
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
