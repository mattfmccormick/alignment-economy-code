// Compare two accounts (GET /insights/pairs/:a/:b): everything they have in
// common, from the money between them to whether they were ever seen apart.
//
// Opened from a report with the first account set. The second is picked from
// the list of accounts, found by name or number, or pasted in full (someone not
// listed can always be pasted).

import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { strictApi as api, errorText, type AccountListRow, type InsightDays, type PairInsights } from '../../lib/api';
import { useContacts } from '../../lib/contacts';
import { displayPoints } from '../../lib/formatting';
import { daysFrom, pairLines } from '../../lib/insights';
import { AccountLink, BackLink, Card, ErrorBox, LineList, Loading, WindowPicker } from '../../components/insights/InsightParts';

const FULL_ID = /^[0-9a-fA-F]{40}$/;

export default function Compare() {
  const { a = '', b } = useParams();
  const [search, setSearch] = useSearchParams();
  const days = daysFrom(`?${search.toString()}`);
  const pick = (d: InsightDays) => setSearch({ days: String(d) }, { replace: true });

  return (
    <div className="space-y-4">
      <BackLink to={`/mining/accounts/${a}/report?days=${days}`} label="Back to the report" />
      <div>
        <h1 className="text-2xl font-bold text-white">Compare two accounts</h1>
        <p className="text-sm text-muted mt-1">
          What two accounts have in common. Families share a lot, so most of this is normal for two real people. It is a reason to look
          closer, never a verdict.
        </p>
      </div>
      <div className="bg-panel border border-border rounded-lg p-4 space-y-3">
        <div>
          <div className="text-[11px] text-muted uppercase tracking-wider mb-1">Account A</div>
          <AccountLink id={a} days={days} />
        </div>
        {b && (
          <div>
            <div className="text-[11px] text-muted uppercase tracking-wider mb-1">Account B</div>
            <AccountLink id={b} days={days} />
            <Link to={`/mining/compare/${a}?days=${days}`} className="inline-block mt-2 text-xs text-teal hover:underline">
              Pick a different account B
            </Link>
          </div>
        )}
      </div>
      {b ? <PairView a={a} b={b} days={days} onDays={pick} /> : <SecondPicker a={a} days={days} />}
    </div>
  );
}

function PairView({ a, b, days, onDays }: { a: string; b: string; days: InsightDays; onDays: (d: InsightDays) => void }) {
  const key = `${a}|${b}|${days}`;
  const [answer, setAnswer] = useState<{ key: string; report: PairInsights | null; error: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.getPairInsights(a, b, days)
      .then((res) => {
        if (!res.success) throw new Error(res.error?.message || 'The node did not answer');
        if (!cancelled) setAnswer({ key, report: res.data, error: '' });
      })
      .catch((e) => { if (!cancelled) setAnswer({ key, report: null, error: errorText(e, 'Could not compare these accounts.') }); });
    return () => { cancelled = true; };
  }, [a, b, days, key]);

  const current = answer?.key === key ? answer : null;
  const report = current?.report ?? null;

  const here = { to: `/mining/compare/${a}/${b}?days=${days}`, label: 'Back to the comparison' };

  return (
    <>
      <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between">
        <WindowPicker days={days} onChange={onDays} />
        {report && <p className="text-xs text-muted">As of block {report.asOf.height.toLocaleString('en-US')}</p>}
      </div>
      {!current ? (
        <Loading what="the comparison" />
      ) : current.error ? (
        <ErrorBox message={current.error} />
      ) : report ? (
        <>
          {pairLines(report).map((section) => (
            <Card key={section.title} title={section.title}>
              <LineList lines={section.lines} days={days} back={here} />
            </Card>
          ))}
          {report.sharedRecipients.top.length > 0 && (
            <Card title="Accounts both paid">
              <ul className="space-y-2">
                {report.sharedRecipients.top.map((t) => (
                  <li key={t.accountId} className="bg-bg border border-border rounded-md p-3 space-y-1">
                    <AccountLink id={t.accountId} days={days} back={here} />
                    <p className="text-xs text-muted">A paid {displayPoints(t.a)} points, B paid {displayPoints(t.b)}.</p>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      ) : null}
    </>
  );
}

/** Pick account B: from the list, by name or number, or pasted in full. */
function SecondPicker({ a, days }: { a: string; days: InsightDays }) {
  const navigate = useNavigate();
  const { contacts, nameOf } = useContacts();
  const [paste, setPaste] = useState('');
  const [pasteError, setPasteError] = useState('');
  const [find, setFind] = useState('');
  const [q, setQ] = useState('');
  // The list for one search; a different search means it is still loading.
  const [list, setList] = useState<{ q: string; rows: AccountListRow[]; error: string } | null>(null);

  const go = (b: string) => navigate(`/mining/compare/${a}/${b.toLowerCase()}?days=${days}`);

  const comparePasted = () => {
    const id = paste.trim();
    if (!FULL_ID.test(id)) {
      setPasteError('A full account number has 40 characters, only 0-9 and a-f.');
      return;
    }
    if (id.toLowerCase() === a) {
      setPasteError('That is account A. Pick a different one.');
      return;
    }
    go(id);
  };

  const byName = find.trim() !== '' && !/^[0-9a-fA-F]{1,40}$/.test(find.trim());
  const nameMatches = byName ? contacts.filter((c) => c.nickname.toLowerCase().includes(find.trim().toLowerCase()) && c.accountId !== a).slice(0, 8) : [];

  useEffect(() => {
    const t = setTimeout(() => setQ(byName ? '' : find.trim().toLowerCase()), 300);
    return () => clearTimeout(t);
  }, [find, byName]);

  useEffect(() => {
    let cancelled = false;
    api.listAccounts({ q: q || undefined, limit: 50 })
      .then((res) => {
        if (!res.success) throw new Error(res.error?.message || 'The node did not answer');
        if (!cancelled) setList({ q, rows: res.data.accounts.filter((r) => r.id !== a), error: '' });
      })
      .catch((e) => { if (!cancelled) setList({ q, rows: [], error: errorText(e, 'Could not load the accounts.') }); });
    return () => { cancelled = true; };
  }, [q, a]);

  const shown = list?.q === q ? list : null;
  const rows = shown?.rows ?? [];

  return (
    <Card title="Pick account B">
      <div className="space-y-1">
        <label htmlFor="paste-b" className="text-xs text-muted">Paste a full account number</label>
        <div className="flex gap-2">
          <input
            id="paste-b"
            value={paste}
            onChange={(e) => { setPaste(e.target.value); setPasteError(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter') comparePasted(); }}
            spellCheck={false}
            placeholder="40 characters, 0-9 and a-f"
            className="flex-1 min-w-0 px-3 py-2 bg-bg border border-border rounded-lg text-sm text-white font-mono placeholder:font-sans placeholder:text-muted focus:outline-none focus:border-teal"
          />
          <button onClick={comparePasted} className="px-3 py-2 rounded-lg text-sm bg-teal/15 text-teal hover:bg-teal/20">
            Compare
          </button>
        </div>
        {pasteError && <p className="text-xs text-red">{pasteError}</p>}
      </div>

      <div className="space-y-2">
        <label htmlFor="find-b" className="text-xs text-muted">Or find one on the network</label>
        <input
          id="find-b"
          value={find}
          onChange={(e) => setFind(e.target.value)}
          spellCheck={false}
          placeholder="Find by name or account number"
          className="w-full px-3 py-2 bg-bg border border-border rounded-lg text-sm text-white font-mono placeholder:font-sans placeholder:text-muted focus:outline-none focus:border-teal"
        />
        {byName && nameMatches.length > 0 && (
          <div className="flex flex-wrap gap-1.5" aria-label="Your contacts">
            {nameMatches.map((c) => (
              <button key={c.id} onClick={() => go(c.accountId)} className="px-2.5 py-1 rounded-full text-xs bg-teal/10 text-teal border border-teal/30 hover:bg-teal/20">
                {c.nickname}
              </button>
            ))}
          </div>
        )}
        {byName && nameMatches.length === 0 && <p className="text-xs text-red">No contact has that name, and an account number only has 0-9 and a-f.</p>}
        {shown?.error && <ErrorBox message={shown.error} />}
        {!shown ? (
          <Loading what="accounts" />
        ) : rows.length === 0 && !shown.error ? (
          <p className="text-sm text-muted">No other account matches.</p>
        ) : (
          <ul className="space-y-2">
            {rows.map((r) => (
              <li key={r.id} className="bg-bg border border-border rounded-md p-3 flex flex-col sm:flex-row sm:items-center gap-2">
                <div className="min-w-0 flex-1">
                  {nameOf(r.id) && <div className="text-sm font-medium text-white break-words">{nameOf(r.id)}</div>}
                  <div className={`font-mono text-xs break-all ${nameOf(r.id) ? 'text-muted' : 'text-white'}`}>{r.id}</div>
                  <div className="text-[11px] text-muted mt-0.5">{r.percentHuman}% human</div>
                </div>
                <button onClick={() => go(r.id)} className="px-3 py-1.5 rounded-md text-xs border border-teal/50 text-teal hover:bg-teal/10 shrink-0">
                  Compare with A
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
