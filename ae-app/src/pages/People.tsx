// People: the add chain from your side (lib/people.ts, docs/add-chain-plan.md).
//
// Everyone on the Alignment Economy is added by someone already on it. Here
// you add a person (make an invite code), see who you added and how you
// joined, answer the cases that come to you, and add back someone who was
// paused. A business or group can be added but adds nobody.

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import { api } from '../lib/api';
import { AccountName } from '../components/AccountName';
import { AccountPicker } from '../components/AccountPicker';
import {
  STATUS_TEXT,
  dateText,
  daysLeftText,
  formatInviteCode,
  inviteLink,
  pointsText,
  type Invite,
  type PeopleCase,
  type PersonBrief,
} from '../lib/people';
import {
  SENT_TEXT,
  loadInviteCode,
  reasonText,
  saveInviteCode,
  sendInviteCancel,
  sendInviteCreate,
  sendReadd,
  usePeopleAccount,
  usePeopleStatus,
} from '../lib/people-send';

const CARD = 'bg-navy rounded-xl p-4 border border-navy-light';

function StatusPill({ status }: { status: PersonBrief['status'] }) {
  const tone = status === 'ok' ? 'text-teal border-teal/40' : status === 'waiting' ? 'text-gold border-gold/40' : 'text-red-300 border-red-400/40';
  return <span className={`text-[11px] rounded-full border px-2 py-0.5 whitespace-nowrap ${tone}`}>{STATUS_TEXT[status]}</span>;
}

function copy(text: string, done: () => void): void {
  void navigator.clipboard?.writeText(text).then(done, () => undefined);
}

export function People() {
  const wallet = loadWallet();
  const me = wallet?.accountId ?? '';
  const { loaded, data, error, refresh } = usePeopleAccount(me || null);
  const status = usePeopleStatus();
  const [invites, setInvites] = useState<Invite[]>([]);
  const [cases, setCases] = useState<PeopleCase[]>([]);
  const [round, setRound] = useState(0);
  const [fresh, setFresh] = useState<{ code: string; inviteId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState('');
  const [readdId, setReaddId] = useState('');

  useEffect(() => {
    if (!me) return;
    let live = true;
    void api.getInvitesOf(me).then((r) => live && r.success && setInvites(r.data.invites));
    void api.listPeopleCases({ accountId: me, status: 'open' }).then((r) => live && r.success && setCases(r.data.cases));
    return () => {
      live = false;
    };
  }, [me, round]);

  const reload = () => {
    refresh();
    setRound((n) => n + 1);
  };

  if (!wallet) return null;
  const mine = data?.account;
  const person = mine?.type === 'individual' || mine?.type === null || mine === undefined;
  const canAct = data?.canAct ?? null;
  const forMe = cases.filter((c) => c.deciderId === me || (c.adderId === me && c.adderAnswer === null));
  const inviteDays = status?.settings['people.invite_days'] ?? 7;

  async function addPerson() {
    if (!wallet) return;
    setBusy(true);
    setNote('');
    const res = await sendInviteCreate(wallet);
    setBusy(false);
    if (res.success && res.code && res.inviteId) {
      saveInviteCode(res.inviteId, res.code);
      setFresh({ code: res.code, inviteId: res.inviteId });
      setTimeout(reload, 12_000);
    } else {
      setNote(reasonText(res.error, 'The network did not take the invite. Try again.'));
    }
  }

  async function cancel(inviteId: string) {
    if (!wallet) return;
    const res = await sendInviteCancel(wallet, inviteId);
    setNote(res.success ? SENT_TEXT : reasonText(res.error, 'The network did not take that.'));
    if (res.success) setTimeout(reload, 12_000);
  }

  async function addBack() {
    if (!wallet) return;
    const res = await sendReadd(wallet, readdId);
    setNote(res.success ? `${SENT_TEXT} You are responsible for this account from now on.` : reasonText(res.error, 'The network did not take that.'));
    if (res.success) {
      setReaddId('');
      setTimeout(reload, 12_000);
    }
  }

  return (
    <div className="p-4 space-y-5 max-w-3xl">
      <div>
        <h2 className="text-xl font-serif text-white">People</h2>
        <p className="text-sm text-gray-400 mt-1">
          Everyone on the Alignment Economy is added by someone already on it. When you add someone, you vouch that they are a real person with one account.
          If one turns out to be fake, you get no daily points for a while.
        </p>
      </div>

      {error && !data && <p className="text-sm text-red-400">{error}</p>}
      {!loaded && <p className="text-sm text-gray-400">Loading...</p>}

      {mine?.status === 'waiting' && (
        <div className="bg-gold/10 rounded-xl p-4 border border-gold/40 space-y-1">
          <p className="text-sm text-gold font-medium">Your account is paused</p>
          <p className="text-xs text-gray-300">
            {data?.waitingReason ? `Why: ${data.waitingReason}. ` : ''}
            You get no daily points until someone on the network adds you again. Your savings are safe. Ask someone who knows you; they add you back from their People page with your account number.
          </p>
          {mine.waitingUntil && <p className="text-xs text-gray-300">Time left: {daysLeftText(mine.waitingUntil)}. If nobody adds you back by {dateText(mine.waitingUntil)}, the account closes.</p>}
        </div>
      )}

      {data && BigInt(data.owedDailyPoints) > 0n && (
        <div className="bg-gold/10 rounded-xl p-4 border border-gold/40">
          <p className="text-sm text-gold font-medium">Daily points held back: {pointsText(data.owedDailyPoints)}</p>
          <p className="text-xs text-gray-300 mt-1">An account you added was found fake. These come out of your next daily points until they are paid.</p>
        </div>
      )}

      {forMe.length > 0 && (
        <section className={`${CARD} space-y-2`}>
          <h3 className="text-sm text-white font-medium">Cases waiting for you</h3>
          {forMe.map((c) => (
            <Link key={c.id} to={`/people/cases/${c.id}`} className="block rounded-lg border border-navy-light p-3 hover:border-teal/50">
              <p className="text-xs text-gray-400">{c.deciderId === me ? 'You decide: is this a real person?' : 'You added this account. Tell the decider what you know.'}</p>
              <p className="font-mono text-xs text-white break-all mt-1">{c.targetId}</p>
              {c.stepDeadline && c.deciderId === me && <p className="text-[11px] text-gray-500 mt-1">Answer within {daysLeftText(c.stepDeadline)}, or it goes to the next person up.</p>}
            </Link>
          ))}
        </section>
      )}

      <section className={`${CARD} space-y-3`}>
        <h3 className="text-sm text-white font-medium">Add a person</h3>
        {!person ? (
          <p className="text-xs text-gray-400">A business or group account gets and sends points, but it cannot add people. A person adds people from their own account.</p>
        ) : (
          <>
            <p className="text-xs text-gray-400">
              Make a code and give it to one person you know. They type it when they make their account. The code is good for {inviteDays} days and works once.
            </p>
            <button
              onClick={() => void addPerson()}
              disabled={busy || canAct !== null}
              className="px-4 py-2.5 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark disabled:opacity-50"
            >
              {busy ? 'Making a code...' : 'Add a person'}
            </button>
            {canAct && <p className="text-xs text-gold">You cannot add people right now: {canAct}.</p>}
            {fresh && (
              <div className="rounded-lg border border-teal/40 bg-teal/10 p-3 space-y-2">
                <p className="text-xs text-gray-300">Their invite code:</p>
                <p className="font-mono text-lg text-white tracking-wider break-all">{formatInviteCode(fresh.code)}</p>
                <div className="flex flex-wrap gap-2">
                  <button onClick={() => copy(formatInviteCode(fresh.code), () => setCopied('code'))} className="px-3 py-1.5 rounded-lg text-xs border border-navy-light text-gray-200 hover:text-white">
                    {copied === 'code' ? 'Copied' : 'Copy code'}
                  </button>
                  <button onClick={() => copy(inviteLink(fresh.code), () => setCopied('link'))} className="px-3 py-1.5 rounded-lg text-xs border border-navy-light text-gray-200 hover:text-white">
                    {copied === 'link' ? 'Copied' : 'Copy link'}
                  </button>
                </div>
                <p className="text-[11px] text-gray-500">It reaches the network in about 10 seconds. Give it to one person only.</p>
              </div>
            )}
          </>
        )}
        {note && <p className="text-xs text-gray-300" role="status">{note}</p>}
      </section>

      {invites.length > 0 && (
        <section className={`${CARD} space-y-2`}>
          <h3 className="text-sm text-white font-medium">Your invites</h3>
          {invites.map((inv) => {
            const code = loadInviteCode(inv.id);
            const expired = inv.status === 'open' && inv.expiresAt < Math.floor(Date.now() / 1000);
            return (
              <div key={inv.id} className="rounded-lg border border-navy-light p-3 flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-mono text-xs text-white break-all">{code ? formatInviteCode(code) : `Invite ${inv.id}`}</p>
                  <p className="text-[11px] text-gray-500 mt-0.5">
                    Made {dateText(inv.createdAt)} ·{' '}
                    {inv.status === 'used' ? 'Used' : inv.status === 'cancelled' ? 'Cancelled' : expired ? 'Ran out' : `Open until ${dateText(inv.expiresAt)}`}
                  </p>
                  {inv.usedBy && <p className="font-mono text-[11px] text-gray-400 break-all mt-0.5">Used by {inv.usedBy}</p>}
                </div>
                {inv.status === 'open' && !expired && (
                  <button onClick={() => void cancel(inv.id)} className="px-3 py-1.5 rounded-lg text-xs border border-navy-light text-gray-300 hover:text-white">
                    Cancel
                  </button>
                )}
              </div>
            );
          })}
        </section>
      )}

      <section className={`${CARD} space-y-2`}>
        <h3 className="text-sm text-white font-medium">People you added</h3>
        {data && data.added.length === 0 && <p className="text-xs text-gray-400">Nobody yet.</p>}
        {data?.added.map((p) => (
          <div key={p.accountId} className="rounded-lg border border-navy-light p-3 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <AccountName id={p.accountId} />
              <p className="text-[11px] text-gray-500 mt-0.5">Added {dateText(p.addedAt)}</p>
            </div>
            <StatusPill status={p.status} />
          </div>
        ))}
      </section>

      {person && (
        <section className={`${CARD} space-y-3`}>
          <h3 className="text-sm text-white font-medium">Add someone back</h3>
          <p className="text-xs text-gray-400">
            When an account is closed, the people it added are paused until someone adds them back. If you know one of them is a real person, add them back here. You
            are responsible for them from then on. Your account must be {status?.settings['people.established_days'] ?? 90} days old to do this (a founder can from the start).
          </p>
          <AccountPicker label="Their account number" value={readdId} onChange={setReaddId} inputId="readd-account" />
          <button
            onClick={() => void addBack()}
            disabled={readdId.length !== 40 || data?.established !== null}
            className="px-4 py-2.5 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark disabled:opacity-50"
          >
            Add them back
          </button>
          {data?.established && <p className="text-xs text-gold">{data.established}.</p>}
        </section>
      )}

      <section className={`${CARD} space-y-2`}>
        <h3 className="text-sm text-white font-medium">How you joined</h3>
        {data?.founder && <p className="text-xs text-gray-400">You are a founder: your account started the network, so nobody added you.</p>}
        {data && !data.founder && (
          <ol className="space-y-2">
            {data.up.map((p, i) => (
              <li key={p.accountId} className="rounded-lg border border-navy-light p-3">
                <p className="text-[11px] text-gray-500">{i === 0 ? 'Added you' : `Added the one above (${i + 1} steps up)`}{p.addedBy === null ? ' · founder' : ''}</p>
                <AccountName id={p.accountId} />
                <div className="mt-1">
                  <StatusPill status={p.status} />
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className={`${CARD} space-y-2`}>
        <h3 className="text-sm text-white font-medium">Think an account is fake?</h3>
        <p className="text-xs text-gray-400">
          Flag it. It takes a {status?.settings['flag.deposit_points']?.toLocaleString('en-US') ?? '1,440'}-point deposit from your savings: you get it back if the account is fake, and
          it goes to them for the trouble if they are real.
        </p>
        <Link to="/flags/new" className="inline-block px-4 py-2.5 rounded-lg border border-navy-light text-sm text-gray-200 hover:text-white hover:border-teal/50">
          Flag an account
        </Link>
        {cases.length > 0 && (
          <div className="pt-2 space-y-1">
            <p className="text-[11px] text-gray-500">Open cases you are part of</p>
            {cases.map((c) => (
              <Link key={c.id} to={`/people/cases/${c.id}`} className="block text-xs text-teal hover:text-teal-dark font-mono break-all">
                {c.targetId}
              </Link>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
