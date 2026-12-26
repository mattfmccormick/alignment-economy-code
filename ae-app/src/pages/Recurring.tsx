import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import { api, type ApiResponse } from '../lib/api';
import { baseUnitsToExactDisplay, displayPoints, pointTypeLabel, tidyAmount, toBaseUnits } from '../lib/formatting';
import { AmountInput } from '../components/AmountInput';
import { amountToSend, spendValue } from '../lib/fees';
import { chainDay, type ChainDay } from '../lib/recurring';
import { clearHandedOver, describeTerms, handOver, lastTime, networkHas, nextTime, setUpStandingOrder, stopStandingOrder, type Sender, type Terms } from '../lib/standing';
import { describeRule, formatDay, formatSchedule, nextPayment, parseSchedule, type Rule } from '../lib/schedule';
import { HowOften } from '../components/wallet/HowOften';
import type { RecurringTransferData, StandingOrder, StandingOrders } from '../lib/types';
import { accountIdProblem } from '../lib/contacts';

const FIELD = 'w-full mt-1 bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none';
const DAILY_POINTS = 1440;
/** The recipient choice that means "not in my contacts". */
const OTHER = '__other__';
/** How often to look whether a change is in a block yet. */
const WAITING_REFRESH_MS = 4_000;
/** A page left open overnight must not go on saying "Sent today". */
const REFRESH_MS = 60_000;

interface Contact {
  id: string;
  contactAccountId: string;
  nickname: string;
}

/** Daily points sent by someone who is not fully verified do not all arrive. */
function BurnNotice({ percentHuman }: { percentHuman: number }) {
  if (percentHuman >= 100) return null;
  return (
    <p className="text-xs text-gold">
      {percentHuman === 0
        ? 'You are not verified yet, so every daily point you send burns. '
        : `You are ${percentHuman}% human, so ${100 - percentHuman}% of the daily points you send burns. `}
      <Link to="/verify" className="underline">Get verified</Link>
    </p>
  );
}

/** What to send, how often, and (for a new one) to whom. */
function TransferForm({ start, contacts, day, sender, submitLabel, onSubmit, onCancel }: {
  /** The order being changed, or null for a new one. */
  start: StandingOrder | null;
  contacts: Contact[];
  day: ChainDay | null;
  /** This account: what it pays for a set amount depends on its type and percent human. */
  sender: Sender;
  submitLabel: string;
  onSubmit: (terms: Terms) => Promise<string | null>;
  onCancel?: () => void;
}) {
  const [to, setTo] = useState(start?.to ?? '');
  // Someone not in your contacts: their number is pasted instead of picked.
  const [other, setOther] = useState(false);
  const typing = contacts.length === 0 || other;
  // Checked only when choosing who gets a new one: a change keeps the recipient.
  const toProblem = !start && typing && to.trim() ? accountIdProblem(to) : null;
  const picked = !typing ? contacts.find((c) => c.contactAccountId === to) : undefined;
  const [kind, setKind] = useState<StandingOrder['kind']>(start?.kind ?? 'all');
  // A set amount is stored as what is sent, the fee included (lib/fees.ts);
  // the box shows, and takes, what arrives.
  const [amount, setAmount] = useState(start?.amount
    ? tidyAmount(baseUnitsToExactDisplay(spendValue(BigInt(start.amount), start.pointType, sender.type, sender.percentHuman).net))
    : '');
  const [from, setFrom] = useState<StandingOrder['pointType']>(start?.pointType ?? 'active');
  const [rule, setRule] = useState<Rule>((start && parseSchedule(start.schedule, start.createdAt)) ?? { every: 'day' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pointType = kind === 'amount' ? from : 'active';
  const points = Number(amount);
  // What is sent so that the amount typed arrives: the fee on top.
  const toSend = kind === 'amount' && points > 0 ? amountToSend(BigInt(toBaseUnits(amount)), pointType, sender.type, sender.percentHuman) : null;
  const tooMuch = kind === 'amount' && pointType === 'active' && toSend !== null && toSend > BigInt(DAILY_POINTS) * 100_000_000n;
  const ready = to.trim() !== '' && !toProblem && (kind !== 'amount' || (toSend !== null && !tooMuch));
  const schedule = formatSchedule(rule);

  async function submit() {
    if (kind === 'amount' && toSend === null) return;
    setBusy(true);
    setError(null);
    setError(await onSubmit({ to: to.trim().toLowerCase(), kind, pointType, amount: kind === 'amount' && toSend !== null ? toSend.toString() : null, schedule }));
    setBusy(false);
  }

  return (
    <div className="space-y-3">
      {!start && (
        <label className="text-xs text-gray-400 block">
          Recipient
          {contacts.length > 0 && (
            <select
              value={other ? OTHER : to}
              onChange={(e) => {
                const v = e.target.value;
                setOther(v === OTHER);
                setTo(v === OTHER ? '' : v);
              }}
              className={FIELD}
            >
              <option value="">Select a contact...</option>
              {contacts.map((c) => <option key={c.id} value={c.contactAccountId}>{c.nickname}</option>)}
              <option value={OTHER}>Someone else (paste their number)</option>
            </select>
          )}
          {typing && (
            <input
              value={to}
              onChange={(e) => setTo(e.target.value)}
              placeholder="Paste their account number"
              aria-label="Their account number"
              spellCheck={false}
              className={`${FIELD} font-mono`}
            />
          )}
          {picked && <span className="block mt-1 text-[10px] text-gray-500 font-mono break-all">{picked.contactAccountId}</span>}
          {toProblem && <span className="block mt-1 text-xs text-gold">{toProblem}</span>}
        </label>
      )}

      <label className="text-xs text-gray-400 block">
        What to send
        <select value={kind} onChange={(e) => setKind(e.target.value as StandingOrder['kind'])} className={FIELD}>
          <option value="all">All my daily points, as soon as I get them</option>
          <option value="rest">The daily points I have left at the end of the day</option>
          <option value="amount">A set amount</option>
        </select>
      </label>

      {kind === 'amount' && (
        <div className="flex gap-3">
          <label className="text-xs text-gray-400 block flex-1">
            Amount they get
            <AmountInput value={amount} onChange={setAmount} className={FIELD} />
          </label>
          <label className="text-xs text-gray-400 block flex-1">
            Pay from
            <select value={from} onChange={(e) => setFrom(e.target.value as StandingOrder['pointType'])} className={FIELD}>
              <option value="active">Daily points</option>
              <option value="earned">Earned points</option>
            </select>
          </label>
        </div>
      )}
      {toSend !== null && !tooMuch && (
        <p className="text-xs text-gray-400">You pay {displayPoints(toSend)} each time, the 0.5% fee included.</p>
      )}
      {tooMuch && (
        <p className="text-xs text-red-400">
          You get {DAILY_POINTS.toLocaleString('en-US')} daily points a day, and the fee comes on top, so the most that can arrive
          is {displayPoints(spendValue(BigInt(DAILY_POINTS) * 100_000_000n, 'active', sender.type, sender.percentHuman).net)}.
        </p>
      )}
      {kind === 'all' && <p className="text-xs text-gray-400">Set amounts you send on the same day go out first. This sends the rest.</p>}

      <HowOften rule={rule} onChange={setRule} next={day && nextTime(kind, schedule, day.today)} />

      {pointType === 'active' && <BurnNotice percentHuman={sender.type === 'individual' ? sender.percentHuman : 100} />}
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}

      <div className="flex gap-2">
        <button
          onClick={submit}
          disabled={busy || !ready}
          className="flex-1 py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
        >
          {busy ? 'Signing...' : submitLabel}
        </button>
        {onCancel && <button onClick={onCancel} className="text-sm text-gray-400 px-3">Cancel</button>}
      </div>
    </div>
  );
}

/** Who gets it: the name in your contacts over the full account ID. */
function Recipient({ id, name }: { id: string; name: string | undefined }) {
  return (
    <div className="min-w-0">
      {name && <p className="text-sm text-white font-medium">{name}</p>}
      <p className={`font-mono break-all ${name ? 'text-[10px] text-gray-500' : 'text-xs text-white'}`}>{id}</p>
    </div>
  );
}

/** Why transfers the network makes cannot start yet: other computers still run the version before them. */
function UpdateNotice({ network }: { network: StandingOrders['network'] }) {
  if (network.state === 'open') return null;
  const { outdated, computers, state } = network;
  return (
    <p role="status" className="text-xs text-gold bg-gold/10 rounded-lg p-3">
      {state === 'blocked'
        ? `${outdated} of the ${computers} computers on the network still ${outdated === 1 ? 'runs' : 'run'} the older version, which does not know these transfers. Update ${outdated === 1 ? 'it' : 'them'} first. Then you can set this up.`
        : outdated > 0
          ? `${outdated} of the ${computers} computers on the network still ${outdated === 1 ? 'runs' : 'run'} the older version. What you set up now starts once ${outdated === 1 ? 'it is' : 'they are'} updated, or after 12 hours if all the others have the update.`
          : 'This computer cannot see yet whether all the others have the update. What you set up now starts once it can, usually within minutes.'}
    </p>
  );
}

export function Recurring() {
  const wallet = loadWallet();
  const accountId = wallet?.accountId;
  const [standing, setStanding] = useState<StandingOrders | null>(null);
  const [olderNode, setOlderNode] = useState(false);
  const [byWallet, setByWallet] = useState<RecurringTransferData[]>([]);
  const [day, setDay] = useState<ChainDay | null>(null);
  const [standingStill, setStandingStill] = useState(false);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [percentHuman, setPercentHuman] = useState(100);
  const [accountType, setAccountType] = useState('individual');
  const sender: Sender = { type: accountType, percentHuman };
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const signer = loadWallet();
    if (!signer?.accountId) return;
    const [orders, old, people, status, me] = await Promise.all([
      api.getStandingOrders(signer.accountId),
      api.getRecurring(signer),
      api.getContacts(signer),
      api.getNetworkStatus(),
      api.getAccount(signer.accountId),
    ]);
    setOlderNode(orders.error?.code === 'OLDER_NODE');
    if (orders.success) setStanding(orders.data);
    if (old.success) {
      const rows = old.data.transfers ?? [];
      setByWallet(orders.success ? await clearHandedOver(signer, rows, orders.data) : rows);
    }
    if (people.success) {
      setContacts((people.data.contacts ?? []).map((c) => ({ id: c.id, contactAccountId: c.contact_account_id, nickname: c.nickname })));
    }
    if (me.success) {
      setPercentHuman(me.data.percentHuman);
      setAccountType(me.data.type ?? 'individual');
    }
    setDay(chainDay(status));
    setStandingStill(status.success && status.data.chain !== undefined && status.data.chain.state !== 'running');
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load, accountId]);

  const waiting = (standing?.pending.length ?? 0) > 0;
  useEffect(() => {
    const timer = setInterval(() => void load(), waiting ? WAITING_REFRESH_MS : REFRESH_MS);
    return () => clearInterval(timer);
  }, [waiting, load]);

  /** Send a change. Returns what went wrong, or null. */
  async function send(change: () => Promise<ApiResponse<unknown>>): Promise<string | null> {
    let problem: string | null = null;
    try {
      const res = await change();
      if (!res.success) problem = res.error?.message ?? 'That did not work. Nothing was changed.';
    } catch (e) {
      problem = e instanceof Error ? e.message : 'Network error';
    }
    await load();
    return problem;
  }

  async function act(id: string, change: () => Promise<ApiResponse<unknown>>) {
    setBusyId(id);
    setError(await send(change));
    setBusyId(null);
  }

  const nameOf = (id: string) => contacts.find((c) => c.contactAccountId === id)?.nickname;
  const blocked = olderNode || standing?.network.state === 'blocked';
  const orders = standing?.orders ?? [];
  const pending = standing?.pending ?? [];
  // Handed over and waiting for a block: shown once, as the new one.
  const old = byWallet.filter((t) => t.is_active === 1 || !standing || networkHas(t, standing) === 'no');
  const waitingText = standingStill
    ? 'Waiting for the network: it is not making blocks right now'
    : standing?.network.state === 'open' ? 'Waiting for the next block (a few seconds)' : 'Waiting for the other computers';

  /** Turned on again, a transfer starts from today, not from the days it was paused. */
  function turnOn(t: RecurringTransferData, now: ChainDay) {
    const before = now.currentDay - 1;
    const start = t.last_executed_day == null || t.last_executed_day < before ? { lastExecutedDay: before } : {};
    return api.updateRecurring(t.id, wallet!, { isActive: true, ...start });
  }

  if (!wallet) return null;

  // Only when the network takes it over within seconds: until then the wallet goes on sending.
  const canHandOver = standing?.network.state === 'open' && day !== null && !olderNode;
  const stopButton = (id: string) => (
    <button
      onClick={() => act(id, () => stopStandingOrder(wallet, id))}
      disabled={busyId !== null}
      className="text-xs text-red-400 hover:text-red-300 px-2 py-1.5 ml-auto disabled:opacity-50"
    >
      Stop
    </button>
  );

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-serif text-white">Recurring Transfers</h2>
        {!blocked && !loading && (
          <button onClick={() => setShowCreate(!showCreate)} className="text-sm text-teal hover:text-teal-dark transition-colors">
            {showCreate ? 'Cancel' : '+ New'}
          </button>
        )}
      </div>

      <p className="text-xs text-gray-400">
        Set it once and it keeps going until you change it. The network sends these by itself, so
        your wallet can be closed. Your computer can be off too, as long as others keep the
        network running. A new day starts at 4:00 AM EST. Like everything on the network, anyone
        can look them up.
      </p>

      {olderNode && (
        <p role="status" className="text-xs text-gold bg-gold/10 rounded-lg p-3">
          The node on this computer still runs the older version. Stop it and start it again with the
          new code, and you can set up transfers the network sends by itself.
        </p>
      )}
      {standing && <UpdateNotice network={standing.network} />}
      {!showCreate && orders.some((o) => o.pointType === 'active') && <BurnNotice percentHuman={sender.type === 'individual' ? sender.percentHuman : 100} />}
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}

      {showCreate && !blocked && (
        <div className="bg-navy rounded-xl p-4 border border-navy-light">
          <TransferForm
            start={null}
            contacts={contacts}
            day={day}
            sender={sender}
            submitLabel="Create Recurring Transfer"
            onSubmit={async (terms) => {
              const problem = await send(() => setUpStandingOrder(wallet, terms));
              if (!problem) setShowCreate(false);
              return problem;
            }}
          />
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-8">
          <div className="w-6 h-6 border-2 border-teal border-t-transparent rounded-full animate-spin" />
        </div>
      ) : orders.length + pending.length + old.length === 0 ? (
        <div className="text-center py-12">
          <p className="text-gray-500 text-sm mb-1">No recurring transfers</p>
          <p className="text-gray-500 text-xs">Send your daily points to family, or a set amount to anyone, without thinking about it</p>
        </div>
      ) : (
        <div className="space-y-2">
          {orders.map((o) => {
            const change = pending.filter((p) => p.orderId === o.id).at(-1);
            const rule = parseSchedule(o.schedule, o.createdAt);
            const next = day && nextTime(o.kind, o.schedule, day.today);
            const last = day && lastTime(o, day);
            return (
              <div key={o.id} className="bg-navy rounded-xl p-4 border border-navy-light">
                <div className="flex items-start justify-between gap-3 mb-2">
                  <Recipient id={o.to} name={nameOf(o.to)} />
                  <p className="text-sm text-white tabular-nums text-right shrink-0 max-w-[45%]">{describeTerms(o, sender)}</p>
                </div>
                {editingId === o.id && !change ? (
                  <TransferForm
                    start={o}
                    contacts={contacts}
                    day={day}
                    sender={sender}
                    submitLabel="Save"
                    onCancel={() => setEditingId(null)}
                    onSubmit={async (terms) => {
                      const problem = await send(() => setUpStandingOrder(wallet, terms, o.id));
                      if (!problem) setEditingId(null);
                      return problem;
                    }}
                  />
                ) : (
                  <>
                    <p className="text-xs text-gray-300">{rule ? describeRule(rule) : o.schedule}{next ? `. Next: ${next}` : ''}</p>
                    {last && <p className={`text-xs mt-1 ${last.ok ? 'text-gray-500' : 'text-red-400'}`}>{last.text}</p>}
                    <div className="flex items-center gap-2 pt-2 mt-2 border-t border-navy-light">
                      {change ? (
                        <p className="text-xs text-gold py-1.5">{change.type === 'standing_order_cancel' ? 'Stopping' : 'Changing'}. {waitingText}</p>
                      ) : (
                        <>
                          <span className="text-xs px-3 py-1.5 rounded-lg bg-teal/20 text-teal">On</span>
                          <button onClick={() => setEditingId(o.id)} className="text-xs text-gray-400 hover:text-white px-2 py-1.5">Edit</button>
                        </>
                      )}
                      {change?.type !== 'standing_order_cancel' && stopButton(o.id)}
                    </div>
                  </>
                )}
              </div>
            );
          })}

          {pending.map((p) => p.type === 'standing_order_set' && p.orderId === null && (
            <div key={`new-${p.timestamp}`} className="bg-navy rounded-xl p-4 border border-gold/40">
              <div className="flex items-start justify-between gap-3">
                <Recipient id={p.to} name={nameOf(p.to)} />
                <p className="text-sm text-white tabular-nums text-right shrink-0 max-w-[45%]">{describeTerms(p, sender)}</p>
              </div>
              <div className="flex items-center gap-2 mt-2">
                {p.newId && pending.some((c) => c.type === 'standing_order_cancel' && c.orderId === p.newId)
                  ? <p className="text-xs text-gold py-1.5">Stopping. {waitingText}</p>
                  : <><p className="text-xs text-gold py-1.5">{waitingText}</p>{p.newId && stopButton(p.newId)}</>}
              </div>
            </div>
          ))}

          {old.length > 0 && (
            <p className="text-xs text-gray-400 pt-3">
              The older kind: this wallet sends these, so it has to be open on the day. Hand them over and the network does it.
              {!olderNode && !canHandOver && ' You can do that once the network is running and every computer is updated.'}
            </p>
          )}
          {old.map((t) => {
            const rule = parseSchedule(t.schedule, t.created_at);
            const next = day && t.is_active === 1 ? nextPayment(t, day.currentDay, day.today) : null;
            return (
              <div key={t.id} className="bg-navy rounded-xl p-4 border border-navy-light">
                <div className="flex items-start justify-between gap-3 mb-2">
                  <Recipient id={t.to_id} name={nameOf(t.to_id)} />
                  <p className="text-sm text-white tabular-nums text-right shrink-0 max-w-[45%]">
                    {displayPoints(spendValue(BigInt(t.amount), t.point_type, sender.type, sender.percentHuman).net)} {pointTypeLabel(t.point_type).toLowerCase()} points
                  </p>
                </div>
                <p className="text-xs text-gray-300">
                  {!rule
                    ? 'This schedule is not understood, so nothing is sent.'
                    : `${describeRule(rule)}${t.is_active !== 1 ? '. Paused, so nobody sends it' : next !== null && day ? `. Next: ${formatDay(next, day.today)}` : ''}`}
                </p>
                {standing && t.is_active === 1 && networkHas(t, standing) !== 'no' && (
                  <p className="text-xs text-red-400 mt-1">The network sends this one too, so it is paid twice. Delete it here.</p>
                )}
                <div className="flex items-center gap-2 pt-2 mt-2 border-t border-navy-light">
                  <button
                    onClick={() => day && act(t.id, () => handOver(wallet, t))}
                    disabled={!canHandOver || busyId !== null}
                    className="text-xs px-3 py-1.5 rounded-lg bg-teal/20 text-teal hover:bg-teal/30 transition-colors disabled:opacity-50"
                  >
                    {busyId === t.id ? 'One moment...' : 'Let the network send it'}
                  </button>
                  <button
                    onClick={() => act(t.id, () => (t.is_active === 1 ? api.updateRecurring(t.id, wallet, { isActive: false }) : turnOn(t, day!)))}
                    disabled={busyId !== null || (t.is_active !== 1 && !day)}
                    className="text-xs text-gray-400 hover:text-white px-2 py-1.5 disabled:opacity-50"
                  >
                    {t.is_active === 1 ? 'Pause' : 'Turn on'}
                  </button>
                  <button
                    onClick={() => act(t.id, () => api.deleteRecurring(t.id, wallet))}
                    disabled={busyId !== null}
                    className="text-xs text-red-400 hover:text-red-300 px-2 py-1.5 ml-auto disabled:opacity-50"
                  >
                    Delete
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
