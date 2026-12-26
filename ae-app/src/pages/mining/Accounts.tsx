// All Accounts: every account on the chain, so miners can see who is verified
// and who is not, open an account's report (its payments, places and reviews),
// and take a suspect account to court from its row.
//
// Nothing is ever deleted from the chain. A court verdict of "not human" is how
// an account is closed, so the action here is Challenge, which opens the
// Court page's File Challenge form with the account filled in.
//
// Sorting, filtering and paging all happen on the node (GET /accounts), so the
// page works the same with nine accounts or nine million.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { strictApi as api, type AccountListFilter, type AccountListRow, type AccountListSort } from '../../lib/api';
import { loadWallet } from '../../lib/keys';
import { displayPoints } from '../../lib/formatting';
import { NAME_MAX, nameAccount, useContacts } from '../../lib/contacts';
import { useHumanStatus } from '../../lib/human';

const PAGE_SIZE = 50;

const FILTERS: Array<{ key: AccountListFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'verified', label: 'Verified' },
  { key: 'partly', label: 'Partly verified' },
  { key: 'unverified', label: 'Not verified' },
  { key: 'miners', label: 'Miners' },
  { key: 'closed', label: 'Closed' },
];

// The order a sort starts in when you pick it: newest first, least human
// first (where a fake would sit), most earned first.
const SORTS: Array<{ key: AccountListSort; label: string; first: 'asc' | 'desc' }> = [
  { key: 'joined', label: 'Joined', first: 'desc' },
  { key: 'human', label: '% Human', first: 'asc' },
  { key: 'earned', label: 'Earned', first: 'desc' },
];

function joinedText(createdAt: number): string {
  return new Date(createdAt * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function joinedFull(createdAt: number): string {
  return new Date(createdAt * 1000).toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function humanColor(ph: number): string {
  if (ph >= 100) return 'text-teal';
  if (ph <= 0) return 'text-red';
  return 'text-gold';
}

const TYPE_LABEL: Record<string, string> = { company: 'Company', government: 'Government', ai_bot: 'AI bot' };

export default function Accounts() {
  const me = loadWallet()?.accountId ?? null;
  const humanRules = useHumanStatus();
  // Your names for accounts (your contacts). Saved here or in the wallet.
  const { contacts, nameOf } = useContacts();
  const [filter, setFilter] = useState<AccountListFilter>('all');
  const [sort, setSort] = useState<AccountListSort>('joined');
  const [order, setOrder] = useState<'asc' | 'desc'>('desc');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<AccountListRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [counts, setCounts] = useState<Partial<Record<AccountListFilter, number>>>({});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  // Answers can come back out of order while someone types; only the latest counts.
  const latest = useRef(0);

  const badSearch = search.trim() !== '' && !/^[0-9a-fA-F]{1,40}$/.test(search.trim());
  // Typing a name finds the contacts saved under it; picking one searches its number.
  const nameMatches = badSearch
    ? contacts.filter((c) => c.nickname.toLowerCase().includes(search.trim().toLowerCase())).slice(0, 8)
    : [];

  // Wait for a pause in typing before asking the node.
  useEffect(() => {
    const t = setTimeout(() => setQ(badSearch ? '' : search.trim().toLowerCase()), 300);
    return () => clearTimeout(t);
  }, [search, badSearch]);

  // How many accounts sit in each filter, for the counts on the buttons.
  useEffect(() => {
    let cancelled = false;
    Promise.all(FILTERS.map((f) => api.listAccounts({ filter: f.key, limit: 1 })))
      .then((answers) => {
        if (cancelled) return;
        const next: Partial<Record<AccountListFilter, number>> = {};
        answers.forEach((res, i) => { if (res.success) next[FILTERS[i].key] = res.data.total; });
        setCounts(next);
      })
      .catch(() => { /* the list below shows the error */ });
    return () => { cancelled = true; };
  }, []);

  const load = useCallback(async (pageToLoad: number) => {
    const ticket = ++latest.current;
    if (pageToLoad === 1) setLoading(true); else setLoadingMore(true);
    try {
      const res = await api.listAccounts({ filter, sort, order, q: q || undefined, page: pageToLoad, limit: PAGE_SIZE });
      if (ticket !== latest.current) return;
      if (!res.success) throw new Error(res.error?.message || 'The node did not answer');
      setRows((prev) => (pageToLoad === 1 ? res.data.accounts : [...prev, ...res.data.accounts]));
      setTotal(res.data.total);
      setPage(pageToLoad);
      setError('');
    } catch (e) {
      if (ticket !== latest.current) return;
      setError(`Could not load the accounts: ${e instanceof Error ? e.message : 'unknown error'}`);
    } finally {
      if (ticket === latest.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [filter, sort, order, q]);

  useEffect(() => { void load(1); }, [load]);

  const pickSort = (key: AccountListSort) => {
    if (key === sort) {
      setOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
    } else {
      setSort(key);
      setOrder(SORTS.find((s) => s.key === key)!.first);
    }
  };

  const copyId = (id: string) => {
    void navigator.clipboard?.writeText(id).then(() => {
      setCopied(id);
      setTimeout(() => setCopied((c) => (c === id ? null : c)), 1500);
    });
  };

  const left = total - rows.length;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold text-white">All Accounts</h1>
        <p className="text-sm text-muted mt-1">
          Every account on the network. Nothing is ever deleted from the chain, so a fake account stays on this list.
          If you think one is not a real person, challenge it in court. A guilty verdict closes it.
        </p>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Show">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            onClick={() => setFilter(f.key)}
            aria-pressed={filter === f.key}
            className={`px-3 py-1.5 rounded-full text-sm border transition-colors ${
              filter === f.key ? 'bg-teal/10 border-teal/50 text-teal' : 'bg-panel border-border text-muted hover:text-white'
            }`}
          >
            {f.label}
            {counts[f.key] !== undefined && <span className="ml-1.5 font-mono text-xs">{counts[f.key]!.toLocaleString()}</span>}
          </button>
        ))}
      </div>

      {/* Search and sort */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <div className="flex-1">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Find by name or account number"
            aria-label="Find by name or account number"
            spellCheck={false}
            className="w-full px-3 py-2 bg-bg border border-border rounded-lg text-sm text-white font-mono placeholder:font-sans placeholder:text-muted focus:outline-none focus:border-teal"
          />
          {badSearch && nameMatches.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-1.5" aria-label="Your contacts">
              {nameMatches.map((c) => (
                <button
                  key={c.id}
                  onClick={() => setSearch(c.accountId)}
                  className="px-2.5 py-1 rounded-full text-xs bg-teal/10 text-teal border border-teal/30 hover:bg-teal/20"
                >
                  {c.nickname}
                </button>
              ))}
            </div>
          )}
          {badSearch && nameMatches.length === 0 && (
            <p className="text-xs text-red mt-1">No contact has that name, and an account number only has the numbers 0-9 and the letters a-f.</p>
          )}
        </div>
        <div className="flex items-center gap-1 bg-panel border border-border rounded-lg p-1" role="group" aria-label="Sort by">
          <span className="hidden sm:inline text-xs text-muted px-2 whitespace-nowrap">Sort by</span>
          {SORTS.map((s) => (
            <button
              key={s.key}
              onClick={() => pickSort(s.key)}
              aria-pressed={sort === s.key}
              className={`flex-1 sm:flex-none px-3 py-1.5 rounded-md text-sm whitespace-nowrap transition-colors ${
                sort === s.key ? 'bg-teal/10 text-teal' : 'text-muted hover:text-white'
              }`}
            >
              {s.label}
              {sort === s.key && <span className="ml-1" aria-label={order === 'asc' ? 'lowest first' : 'highest first'}>{order === 'asc' ? '↑' : '↓'}</span>}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="p-3 bg-red/10 border border-red/20 rounded-lg text-sm text-red">{error}</div>}

      {loading ? (
        <p className="text-sm text-muted">Loading accounts…</p>
      ) : rows.length === 0 && !error ? (
        <div className="bg-panel border border-border rounded-lg p-6 text-sm text-muted text-center">No accounts match.</div>
      ) : (
        <>
          <p className="text-xs text-muted">
            Showing {rows.length.toLocaleString()} of {total.toLocaleString()} {total === 1 ? 'account' : 'accounts'}
          </p>
          <ul className="space-y-2">
            {rows.map((a) => {
              const isMe = a.id === me;
              const canChallenge = a.isActive && !a.onTrial && a.type === 'individual' && !isMe;
              return (
                <li key={a.id} className="bg-panel border border-border rounded-lg p-4" data-testid="account-row">
                  <div className="flex flex-col md:flex-row md:items-start gap-3">
                    <div className="min-w-0 flex-1">
                      {!isMe && nameOf(a.id) && <div className="text-base font-semibold text-white break-words">{nameOf(a.id)}</div>}
                      <div className={`font-mono break-all ${!isMe && nameOf(a.id) ? 'text-xs text-muted' : 'text-sm text-white'}`}>{a.id}</div>
                      <div className="flex flex-wrap gap-1.5 mt-2 text-xs">
                        {isMe && <span className="px-2 py-0.5 rounded bg-gold/15 text-gold">You</span>}
                        {!a.isActive && <span className="px-2 py-0.5 rounded bg-red/15 text-red">Closed by the court</span>}
                        {a.onTrial && <span className="px-2 py-0.5 rounded bg-gold/15 text-gold">On trial</span>}
                        {TYPE_LABEL[a.type] && <span className="px-2 py-0.5 rounded bg-bg text-muted">{TYPE_LABEL[a.type]}</span>}
                        {a.isMiner && <span className="px-2 py-0.5 rounded bg-teal/15 text-teal">Miner</span>}
                        {a.hasComputer && <span className="px-2 py-0.5 rounded bg-teal/15 text-teal">Computer keeps the record</span>}
                      </div>
                    </div>
                    <div className="flex flex-wrap justify-between gap-x-3 gap-y-2 md:grid md:grid-cols-[3.5rem_1fr_6rem] md:gap-4 md:w-80 md:text-right">
                      <div>
                        <div className="text-[11px] text-muted uppercase tracking-wider">Human</div>
                        <div className={`text-base font-semibold font-mono ${humanColor(a.percentHuman)}`}>{a.percentHuman}%</div>
                      </div>
                      <div>
                        <div className="text-[11px] text-muted uppercase tracking-wider">Earned</div>
                        <div className="text-sm md:text-base font-semibold font-mono text-white">{displayPoints(a.earnedBalance)}</div>
                      </div>
                      <div>
                        <div className="text-[11px] text-muted uppercase tracking-wider">Joined</div>
                        <div className="text-sm text-white mt-0.5" title={joinedFull(a.createdAt)}>{joinedText(a.createdAt)}</div>
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2 mt-3">
                    <Link
                      to={`/mining/accounts/${a.id}/report`}
                      className="px-3 py-1.5 rounded-md text-xs border border-teal/50 text-teal hover:bg-teal/10 transition-colors"
                    >
                      Report
                    </Link>
                    {!isMe && <NameEditor id={a.id} current={nameOf(a.id)} />}
                    <button
                      onClick={() => copyId(a.id)}
                      className="px-3 py-1.5 rounded-md text-xs border border-border text-muted hover:text-white transition-colors"
                    >
                      {copied === a.id ? 'Copied' : 'Copy ID'}
                    </button>
                    {canChallenge && (
                      <Link
                        to={humanRules.active ? `/flags/new?target=${a.id}` : `/mining/court?challenge=${a.id}`}
                        className="px-3 py-1.5 rounded-md text-xs border border-gold/40 text-gold hover:bg-gold/10 transition-colors"
                      >
                        {humanRules.active ? 'Flag this account' : 'Challenge in court'}
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {left > 0 && (
            <button
              onClick={() => void load(page + 1)}
              disabled={loadingMore}
              className="w-full py-2.5 rounded-lg border border-border text-sm text-muted hover:text-white disabled:opacity-50 transition-colors"
            >
              {loadingMore ? 'Loading…' : `Show more (${left.toLocaleString()} left)`}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Name an account, or rename it. The name goes into your contacts, so the
 * wallet shows it too when it uses the same account. Only you see it.
 */
function NameEditor({ id, current }: { id: string; current: string | undefined }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!open) {
    return (
      <button
        onClick={() => { setOpen(true); setName(current ?? ''); setError(''); }}
        className="px-3 py-1.5 rounded-md text-xs border border-border text-muted hover:text-white transition-colors"
      >
        {current ? 'Rename' : 'Name it'}
      </button>
    );
  }

  async function save() {
    setBusy(true);
    const out = await nameAccount(id, name);
    setBusy(false);
    if (out.ok) setOpen(false);
    else setError(out.message);
  }

  return (
    <div className="w-full space-y-1">
      <div className="flex gap-2">
        <input
          value={name}
          onChange={(e) => { setName(e.target.value); setError(''); }}
          onKeyDown={(e) => { if (e.key === 'Enter') void save(); if (e.key === 'Escape') setOpen(false); }}
          placeholder="Name, e.g. Sarah"
          aria-label="Name for this account"
          maxLength={NAME_MAX}
          autoFocus
          className="flex-1 min-w-0 px-3 py-1.5 bg-bg border border-border rounded-md text-sm text-white focus:outline-none focus:border-teal"
        />
        <button onClick={() => void save()} disabled={busy} className="px-3 py-1.5 rounded-md text-xs bg-teal/15 text-teal disabled:opacity-50">
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button onClick={() => setOpen(false)} className="px-2 py-1.5 text-xs text-muted">Cancel</button>
      </div>
      {error && <p className="text-xs text-red">{error}</p>}
      <p className="text-[11px] text-muted">Only you see this name. It is saved in your contacts.</p>
    </div>
  );
}
