import { useState, useEffect } from 'react';
import { loadWallet } from '../lib/keys';
import { api } from '../lib/api';
import { truncateId, toBaseUnits, displayPoints, baseUnitsToExactDisplay, pointTypeLabel } from '../lib/formatting';
import { chainDay, type ChainDay } from '../lib/recurring';
import { HowOften } from '../components/wallet/HowOften';
import { describeRule, formatDay, formatSchedule, nextPayment, parseSchedule, type Rule } from '../lib/schedule';
import type { RecurringTransferData } from '../lib/types';

// Every recurring-transfer route is signed, reads included (standing payments
// are private). api.* signs each request with the wallet passed in, and the
// node derives the caller from the signature, not the body.

type Source = 'earned' | 'active';

/** Which points a transfer is paid from. */
function PayFrom({ value, onChange }: { value: Source; onChange: (value: Source) => void }) {
  return (
    <label className="text-xs text-gray-400 block flex-1">
      Pay from
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as Source)}
        className="w-full mt-1 bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm focus:border-teal focus:outline-none"
      >
        <option value="earned">Earned points</option>
        <option value="active">Daily points</option>
      </select>
    </label>
  );
}

interface Contact {
  id: string;
  contactAccountId: string;
  nickname: string;
}

export function Recurring() {
  const wallet = loadWallet();
  const [transfers, setTransfers] = useState<RecurringTransferData[]>([]);
  const [day, setDay] = useState<ChainDay | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(true);

  // Create form
  const [showCreate, setShowCreate] = useState(false);
  const [newToId, setNewToId] = useState('');
  const [newAmount, setNewAmount] = useState('');
  const [newPointType, setNewPointType] = useState<Source>('earned');
  const [newRule, setNewRule] = useState<Rule>({ every: 'day' });
  const [createLoading, setCreateLoading] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editAmount, setEditAmount] = useState('');
  const [editPointType, setEditPointType] = useState<Source>('earned');
  const [editRule, setEditRule] = useState<Rule>({ every: 'day' });
  const [changeError, setChangeError] = useState<string | null>(null);

  useEffect(() => {
    loadData();
  }, [wallet?.accountId]);

  async function loadData() {
    if (!wallet?.accountId) return;
    try {
      const [recurRes, contactRes, status] = await Promise.all([
        api.getRecurring(wallet),
        api.getContacts(wallet),
        api.getNetworkStatus(),
      ]);
      setDay(chainDay(status));
      if (recurRes.success && recurRes.data) {
        setTransfers(recurRes.data.transfers ?? []);
      }
      if (contactRes.success && contactRes.data) {
        // Map the route's snake_case rows to the camelCase shape the UI uses.
        setContacts(
          (contactRes.data.contacts ?? []).map((c) => ({
            id: c.id,
            contactAccountId: c.contact_account_id,
            nickname: c.nickname,
          })),
        );
      }
    } catch { /* ignore */ }
    setLoading(false);
  }

  async function handleCreate() {
    if (!wallet?.accountId || !newToId.trim() || !newAmount) return;
    setCreateLoading(true);
    setCreateError(null);
    try {
      const res = await api.createRecurring(wallet, {
          toId: newToId.trim(),
          // BASE UNITS on the wire, matching every other money value.
          // This form used to send display units into a column nothing read,
          // so the unit was never pinned down. Base units is also the safe
          // direction to settle on: a legacy display-unit row now reads as a
          // negligibly small amount, where the reverse would have multiplied
          // every stored transfer by 100,000,000.
          amount: Number(toBaseUnits(Number(newAmount))),
          pointType: newPointType,
          schedule: formatSchedule(newRule),
      });
      if (res.success) {
        setShowCreate(false);
        setNewToId('');
        setNewAmount('');
        setNewRule({ every: 'day' });
        loadData();
      } else {
        setCreateError(res.error?.message || 'Failed to create');
      }
    } catch {
      setCreateError('Network error');
    }
    setCreateLoading(false);
  }

  // A refused change used to look done: a transfer shown as paused kept paying.
  async function change(send: () => ReturnType<typeof api.updateRecurring>): Promise<boolean> {
    setChangeError(null);
    const res = await send().catch(() => null);
    if (!res?.success) setChangeError(res?.error?.message || 'That did not work. Nothing was changed.');
    await loadData();
    return res?.success === true;
  }

  /**
   * Turned on again, or given other days, a transfer starts from today: the days
   * before are settled, so it does not at once pay for one that passed while it
   * was paused or that only the new schedule names.
   */
  async function fromToday(t: RecurringTransferData): Promise<{ lastExecutedDay?: number } | null> {
    const now = chainDay(await api.getNetworkStatus());
    if (!now) {
      setChangeError('The network is not making blocks right now, so nothing was changed. Try again in a few minutes.');
      return null;
    }
    const before = now.currentDay - 1;
    return t.last_executed_day == null || t.last_executed_day < before ? { lastExecutedDay: before } : {};
  }

  async function handleToggleActive(t: RecurringTransferData) {
    if (!wallet?.accountId) return;
    const start = t.is_active === 1 ? {} : await fromToday(t);
    if (start) await change(() => api.updateRecurring(t.id, wallet, { isActive: t.is_active !== 1, ...start }));
  }

  async function handleSaveEdit(t: RecurringTransferData) {
    if (!wallet?.accountId) return;
    // editAmount is in DISPLAY units (what the user sees and types); the API
    // and the stored row are in BASE units. Convert on the way out, exactly as
    // handleCreate does. Before this, the edit field was seeded with the raw
    // base-unit number and sent back unconverted, so any edit divided the
    // transfer by 100,000,000 (audit #21).
    const amount = Number(toBaseUnits(Number(editAmount)));
    const schedule = formatSchedule(editRule);
    const was = parseSchedule(t.schedule, t.created_at);
    const start = was && formatSchedule(was) === schedule ? {} : await fromToday(t);
    if (start && await change(() => api.updateRecurring(t.id, wallet, { amount, pointType: editPointType, schedule, ...start }))) setEditingId(null);
  }

  async function handleDelete(id: string) {
    if (!wallet?.accountId) return;
    await change(() => api.deleteRecurring(id, wallet));
  }

  /** "1st Tuesday of every month. Next: Tue, Jan 5" */
  function when(t: RecurringTransferData): string {
    const rule = parseSchedule(t.schedule, t.created_at);
    if (!rule) return 'This schedule is not understood, so nothing is sent. Edit it to pick the days again.';
    const next = day && t.is_active === 1 ? nextPayment(t, day.currentDay, day.today) : null;
    return describeRule(rule) + (next === null || !day ? '' : `. Next: ${formatDay(next, day.today)}`);
  }

  function getContactName(accountId: string): string {
    const c = contacts.find(c => c.contactAccountId === accountId);
    return c?.nickname || truncateId(accountId);
  }

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-serif text-white">Recurring Transfers</h2>
        <button
          onClick={() => setShowCreate(!showCreate)}
          className="text-sm text-teal hover:text-teal-dark transition-colors"
        >
          {showCreate ? 'Cancel' : '+ New'}
        </button>
      </div>

      <p className="text-xs text-gray-400">
        Your wallet sends these itself, so it has to be open. If it is closed on the day, the
        payment goes out when you open it next. Days you miss are not added up. A new day
        starts at 4:00 AM EST.
      </p>

      {changeError && <p role="alert" className="text-xs text-red-400">{changeError}</p>}

      {/* Create form */}
      {showCreate && (
        <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-3">
          <div>
            <label className="text-xs text-gray-400 block mb-1">Recipient</label>
            {contacts.length > 0 ? (
              <select
                value={newToId}
                onChange={(e) => setNewToId(e.target.value)}
                className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm focus:border-teal focus:outline-none"
              >
                <option value="">Select a contact...</option>
                {contacts.map(c => (
                  <option key={c.id} value={c.contactAccountId}>{c.nickname}</option>
                ))}
              </select>
            ) : (
              <input
                value={newToId}
                onChange={(e) => setNewToId(e.target.value)}
                placeholder="Account ID"
                className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm font-mono placeholder-gray-600 focus:border-teal focus:outline-none"
              />
            )}
          </div>

          <div className="flex gap-3">
            <div className="flex-1">
              <label className="text-xs text-gray-400 block mb-1">Amount</label>
              <input
                type="number"
                value={newAmount}
                onChange={(e) => setNewAmount(e.target.value)}
                placeholder="0.00"
                className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
              />
            </div>
            <PayFrom value={newPointType} onChange={setNewPointType} />
          </div>

          <HowOften rule={newRule} onChange={setNewRule} today={day?.today} />

          {createError && <p className="text-xs text-red-400">{createError}</p>}

          <button
            onClick={handleCreate}
            disabled={createLoading || !newToId.trim() || !newAmount}
            className="w-full py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
          >
            {createLoading ? 'Creating...' : 'Create Recurring Transfer'}
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-8">
          <div className="w-6 h-6 border-2 border-teal border-t-transparent rounded-full animate-spin" />
        </div>
      ) : transfers.length === 0 ? (
        <div className="text-center py-12">
          <p className="text-gray-500 text-sm mb-1">No recurring transfers</p>
          <p className="text-gray-600 text-xs">Set up automatic transfers to contacts</p>
        </div>
      ) : (
        <div className="space-y-2">
          {transfers.map(t => (
            <div key={t.id} className="bg-navy rounded-xl p-4 border border-navy-light">
              {editingId === t.id ? (
                <div className="space-y-3">
                  <p className="text-sm text-white font-medium">To {getContactName(t.to_id)}</p>
                  <div className="flex gap-3">
                    <div className="flex-1">
                      <label className="text-xs text-gray-400 block mb-1">Amount</label>
                      <input
                        type="number"
                        value={editAmount}
                        onChange={(e) => setEditAmount(e.target.value)}
                        className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm focus:border-teal focus:outline-none"
                      />
                    </div>
                    <PayFrom value={editPointType} onChange={setEditPointType} />
                  </div>
                  <HowOften
                    rule={editRule}
                    onChange={setEditRule}
                    today={day?.today}
                    sentToday={day !== null && t.last_executed_day != null && t.last_executed_day >= day.currentDay}
                  />
                  <div className="flex gap-2">
                    <button onClick={() => handleSaveEdit(t)} disabled={!editAmount} className="text-xs text-teal px-3 py-1.5">Save</button>
                    <button onClick={() => setEditingId(null)} className="text-xs text-gray-500 px-3 py-1.5">Cancel</button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between mb-2">
                    <div>
                      <p className="text-sm text-white font-medium">{getContactName(t.to_id)}</p>
                      <p className="text-xs text-gray-500 font-mono">{truncateId(t.to_id)}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-sm text-white tabular-nums">{displayPoints(String(t.amount))} pts</p>
                      <p className="text-xs text-gray-500">{pointTypeLabel(t.point_type)} points</p>
                    </div>
                  </div>
                  <p className="text-xs text-gray-300 mb-2">{when(t)}</p>
                  <div className="flex items-center gap-2 pt-2 border-t border-navy-light">
                    <button
                      onClick={() => handleToggleActive(t)}
                      className={`text-xs px-3 py-1.5 rounded-lg transition-colors ${
                        t.is_active === 1
                          ? 'bg-teal/20 text-teal hover:bg-teal/30'
                          : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
                      }`}
                    >
                      {t.is_active === 1 ? 'On (press to pause)' : 'Paused (press to turn on)'}
                    </button>
                    <button
                      onClick={() => { setEditingId(t.id); setEditAmount(baseUnitsToExactDisplay(String(t.amount))); setEditPointType(t.point_type === 'active' ? 'active' : 'earned'); setEditRule(parseSchedule(t.schedule, t.created_at) ?? { every: 'day' }); }}
                      className="text-xs text-gray-400 hover:text-white px-2 py-1.5"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => handleDelete(t.id)}
                      className="text-xs text-red-400 hover:text-red-300 px-2 py-1.5 ml-auto"
                    >
                      Delete
                    </button>
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
