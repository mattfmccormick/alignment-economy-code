// Who an account is: the name you saved it under (your contacts), over its
// full account number. With offerSave, an account you have not named gets a
// "Save as contact" button that names it in place.

import { useState } from 'react';
import { addContact, nameProblem, NAME_MAX, useContacts } from '../lib/contacts';
import { loadWallet } from '../lib/keys';

export function AccountName({ id, offerSave = false, className = '' }: { id: string; offerSave?: boolean; className?: string }) {
  const { nameOf } = useContacts();
  const name = nameOf(id);
  const isMe = loadWallet()?.accountId === id;
  return (
    <div className={`min-w-0 ${className}`}>
      {isMe ? (
        <p className="text-sm text-white font-medium">You</p>
      ) : (
        name && <p className="text-sm text-white font-medium break-words">{name}</p>
      )}
      <p className={`font-mono break-all ${name || isMe ? 'text-[10px] text-gray-500' : 'text-xs text-white'}`}>{id}</p>
      {offerSave && !name && !isMe && <SaveAsContact id={id} />}
    </div>
  );
}

/** Inside a sentence: your name for the account, or its full number. */
export function NameText({ id }: { id: string }) {
  const { nameOf } = useContacts();
  const name = nameOf(id);
  return name ? <>{name}</> : <span className="font-mono break-all">{id}</span>;
}

export function SaveAsContact({ id, onSaved }: { id: string; onSaved?: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="text-xs text-teal hover:text-teal-dark mt-1">
        + Save as contact
      </button>
    );
  }

  async function save() {
    const wallet = loadWallet();
    if (!wallet) return;
    const problem = nameProblem(name);
    if (problem) { setError(problem); return; }
    setBusy(true);
    const out = await addContact(wallet, id, name);
    setBusy(false);
    if (out.ok) { setOpen(false); setName(''); setError(''); onSaved?.(); }
    else setError(out.message);
  }

  return (
    <div className="mt-2 space-y-1.5">
      <div className="flex gap-2">
        <input
          value={name}
          onChange={(e) => { setName(e.target.value); setError(''); }}
          onKeyDown={(e) => { if (e.key === 'Enter') void save(); if (e.key === 'Escape') setOpen(false); }}
          placeholder="Name, e.g. Sarah"
          aria-label="Contact name"
          maxLength={NAME_MAX}
          autoFocus
          className="flex-1 min-w-0 bg-navy-dark border border-navy-light rounded-lg px-3 py-1.5 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
        />
        <button onClick={() => void save()} disabled={busy} className="px-3 py-1.5 rounded-lg bg-teal/20 text-teal text-xs disabled:opacity-50">
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button onClick={() => { setOpen(false); setError(''); }} className="px-2 py-1.5 text-xs text-gray-500">Cancel</button>
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
