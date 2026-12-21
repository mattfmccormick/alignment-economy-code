import { useState } from 'react';
import { loadWallet } from '../lib/keys';
import { accountIdProblem, addContact, nameProblem, NAME_MAX } from '../lib/contacts';

// Save someone's account number under a name you choose, like adding a
// contact on a phone. Used wherever contacts are listed (the Contacts page and
// the Contacts tab on Send), so adding one is always a tap away, however many
// you already have.

export function AddContactForm({
  startId = '',
  onSaved,
  onCancel,
}: {
  startId?: string;
  onSaved: (name: string) => void;
  onCancel?: () => void;
}) {
  const [accountId, setAccountId] = useState(startId);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Say what is wrong with the number as soon as it has been typed or pasted.
  const idProblem = accountId.trim() ? accountIdProblem(accountId) : null;

  async function save() {
    const wallet = loadWallet();
    if (!wallet) return;
    const problem = accountIdProblem(accountId) ?? nameProblem(name);
    if (problem) { setError(problem); return; }
    setBusy(true);
    setError('');
    const out = await addContact(wallet, accountId, name);
    setBusy(false);
    if (out.ok) onSaved(name.trim());
    else setError(out.message);
  }

  return (
    <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-3">
      <div>
        <label htmlFor="contact-number" className="text-xs text-gray-400 block mb-1">Their account number</label>
        <input
          id="contact-number"
          value={accountId}
          onChange={(e) => { setAccountId(e.target.value); setError(''); }}
          placeholder="Paste the full account number"
          spellCheck={false}
          autoFocus={!startId}
          className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm font-mono placeholder-gray-600 focus:border-teal focus:outline-none"
        />
        {idProblem && <p className="text-xs text-gold mt-1">{idProblem}</p>}
      </div>
      <div>
        <label htmlFor="contact-name" className="text-xs text-gray-400 block mb-1">Name</label>
        <input
          id="contact-name"
          value={name}
          onChange={(e) => { setName(e.target.value); setError(''); }}
          onKeyDown={(e) => { if (e.key === 'Enter') void save(); }}
          placeholder="e.g. Sarah"
          maxLength={NAME_MAX}
          autoFocus={!!startId}
          className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
        />
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
      <div className="flex gap-2">
        <button
          onClick={() => void save()}
          disabled={busy || !accountId.trim() || !name.trim()}
          className="flex-1 py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Save contact'}
        </button>
        {onCancel && (
          <button onClick={onCancel} className="px-4 py-2.5 text-sm text-gray-400 hover:text-white">Cancel</button>
        )}
      </div>
    </div>
  );
}
