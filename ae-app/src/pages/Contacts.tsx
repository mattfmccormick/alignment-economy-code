import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import {
  accountIdProblem,
  addContact,
  nameProblem,
  NAME_MAX,
  removeContact,
  renameContact,
  setFavorite,
  useContacts,
  type Contact,
} from '../lib/contacts';

// Contacts work like the ones on a phone: someone gives you their account
// number and you save it under a name you choose. Only you see the names.
// Every contact route is signed (reads included: the address book is
// private); lib/contacts.ts does that and keeps one list for every page.

export function Contacts() {
  const wallet = loadWallet();
  const { contacts, loaded } = useContacts();
  const [searchParams] = useSearchParams();
  const startId = (searchParams.get('add') ?? '').trim();

  const [showAdd, setShowAdd] = useState(startId !== '');
  const [addAccountId, setAddAccountId] = useState(startId);
  const [addNickname, setAddNickname] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState('');
  const [notice, setNotice] = useState('');
  const [filter, setFilter] = useState('');

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(t);
  }, [notice]);

  // Say what is wrong with the number as soon as it has been typed or pasted.
  const idProblem = addAccountId.trim() ? accountIdProblem(addAccountId) : null;

  async function handleAdd() {
    if (!wallet) return;
    const problem = accountIdProblem(addAccountId) ?? nameProblem(addNickname);
    if (problem) { setAddError(problem); return; }
    setAddBusy(true);
    setAddError('');
    const out = await addContact(wallet, addAccountId, addNickname);
    setAddBusy(false);
    if (out.ok) {
      setNotice(`Saved ${addNickname.trim()}`);
      setShowAdd(false);
      setAddAccountId('');
      setAddNickname('');
    } else {
      setAddError(out.message);
    }
  }

  const q = filter.trim().toLowerCase();
  const shown = q ? contacts.filter((c) => c.nickname.toLowerCase().includes(q) || c.accountId.startsWith(q)) : contacts;
  const favorites = shown.filter((c) => c.isFavorite);
  const others = shown.filter((c) => !c.isFavorite);

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-serif text-white">Contacts</h2>
        <button
          onClick={() => { setShowAdd(!showAdd); setAddError(''); }}
          className="text-sm text-teal hover:text-teal-dark transition-colors"
        >
          {showAdd ? 'Cancel' : '+ Add contact'}
        </button>
      </div>
      <p className="text-xs text-gray-400">
        Like the contacts on your phone: someone gives you their account number and you save it under a name you choose.
        Only you see these names. They are kept on this computer.
      </p>

      {notice && <div role="status" className="text-sm text-teal bg-teal/10 rounded-lg px-3 py-2">{notice}</div>}

      {showAdd && (
        <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-3">
          <div>
            <label htmlFor="contact-number" className="text-xs text-gray-400 block mb-1">Their account number</label>
            <input
              id="contact-number"
              value={addAccountId}
              onChange={(e) => { setAddAccountId(e.target.value); setAddError(''); }}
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
              value={addNickname}
              onChange={(e) => { setAddNickname(e.target.value); setAddError(''); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void handleAdd(); }}
              placeholder="e.g. Sarah"
              maxLength={NAME_MAX}
              autoFocus={!!startId}
              className="w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
            />
          </div>
          {addError && <p className="text-xs text-red-400">{addError}</p>}
          <button
            onClick={() => void handleAdd()}
            disabled={addBusy || !addAccountId.trim() || !addNickname.trim()}
            className="w-full py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
          >
            {addBusy ? 'Saving…' : 'Save contact'}
          </button>
        </div>
      )}

      {contacts.length > 0 && (
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Search your contacts"
          aria-label="Search your contacts"
          className="w-full bg-navy border border-navy-light rounded-xl px-4 py-2.5 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
        />
      )}

      {!loaded ? (
        <div className="flex justify-center py-8">
          <div className="w-6 h-6 border-2 border-teal border-t-transparent rounded-full animate-spin" />
        </div>
      ) : contacts.length === 0 ? (
        <div className="text-center py-10">
          <p className="text-gray-400 text-sm mb-1">No contacts yet</p>
          <p className="text-gray-500 text-xs">Ask someone for their account number, then tap + Add contact.</p>
        </div>
      ) : shown.length === 0 ? (
        <p className="text-gray-500 text-sm text-center py-6">No contact matches “{filter}”</p>
      ) : (
        <>
          {favorites.length > 0 && (
            <div>
              <p className="text-xs text-gray-500 mb-2 uppercase tracking-wider">Favorites</p>
              <div className="space-y-2">
                {favorites.map((c) => <ContactItem key={c.id} contact={c} onNotice={setNotice} />)}
              </div>
            </div>
          )}
          {others.length > 0 && (
            <div>
              {favorites.length > 0 && <p className="text-xs text-gray-500 mb-2 uppercase tracking-wider mt-4">All Contacts</p>}
              <div className="space-y-2">
                {others.map((c) => <ContactItem key={c.id} contact={c} onNotice={setNotice} />)}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ContactItem({ contact, onNotice }: { contact: Contact; onNotice: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(contact.nickname);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  async function run(action: () => Promise<{ ok: true } | { ok: false; message: string }>, done?: () => void) {
    setBusy(true);
    setError('');
    const out = await action();
    setBusy(false);
    if (out.ok) done?.();
    else setError(out.message);
  }

  function saveName() {
    const wallet = loadWallet();
    if (!wallet) return;
    const problem = nameProblem(name);
    if (problem) { setError(problem); return; }
    void run(() => renameContact(wallet, contact, name), () => setEditing(false));
  }

  function copy() {
    void navigator.clipboard?.writeText(contact.accountId).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  return (
    <div className="bg-navy rounded-xl p-3 border border-navy-light" data-testid="contact">
      {editing ? (
        <div className="flex items-center gap-2">
          <input
            value={name}
            onChange={(e) => { setName(e.target.value); setError(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter') saveName(); if (e.key === 'Escape') { setEditing(false); setName(contact.nickname); } }}
            aria-label="New name"
            maxLength={NAME_MAX}
            autoFocus
            className="flex-1 min-w-0 bg-navy-dark border border-navy-light rounded-lg px-3 py-2 text-white text-sm focus:border-teal focus:outline-none"
          />
          <button onClick={saveName} disabled={busy} className="text-xs text-teal px-2 py-2 disabled:opacity-50">Save</button>
          <button onClick={() => { setEditing(false); setName(contact.nickname); setError(''); }} className="text-xs text-gray-500 px-2 py-2">Cancel</button>
        </div>
      ) : (
        <button onClick={() => { setOpen(!open); setConfirmRemove(false); }} className="w-full flex items-center gap-3 text-left" aria-expanded={open}>
          <div className="w-10 h-10 rounded-full bg-teal/20 flex items-center justify-center text-teal font-medium shrink-0">
            {contact.nickname.charAt(0).toUpperCase()}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <p className="text-sm text-white font-medium break-words">{contact.nickname}</p>
              {contact.isFavorite && <span className="text-gold text-xs" aria-label="favorite">&#9733;</span>}
            </div>
            <p className="text-[10px] text-gray-500 font-mono break-all">{contact.accountId}</p>
          </div>
          <span className="text-gray-500 text-lg px-1" aria-hidden>&#8943;</span>
        </button>
      )}

      {open && !editing && (
        <div className="mt-3 pt-3 border-t border-navy-light">
          {confirmRemove ? (
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-xs text-gray-300 flex-1">Remove {contact.nickname} from your contacts?</p>
              <button
                onClick={() => { const w = loadWallet(); if (w) void run(() => removeContact(w, contact), () => onNotice(`Removed ${contact.nickname}`)); }}
                disabled={busy}
                className="text-xs text-red-400 border border-red-400/40 rounded-lg px-3 py-1.5 disabled:opacity-50"
              >
                Remove
              </button>
              <button onClick={() => setConfirmRemove(false)} className="text-xs text-gray-400 px-2 py-1.5">Keep</button>
            </div>
          ) : (
            <div className="flex gap-1 flex-wrap">
              <Link to={`/send?to=${contact.accountId}`} className="text-xs text-teal hover:text-teal-dark px-2 py-1">Send</Link>
              <button onClick={copy} className="text-xs text-gray-400 hover:text-white px-2 py-1">{copied ? 'Copied' : 'Copy number'}</button>
              <button onClick={() => { setEditing(true); setName(contact.nickname); }} className="text-xs text-gray-400 hover:text-white px-2 py-1">Rename</button>
              <button
                onClick={() => { const w = loadWallet(); if (w) void run(() => setFavorite(w, contact, !contact.isFavorite)); }}
                disabled={busy}
                className="text-xs text-gold hover:text-gold-dim px-2 py-1 disabled:opacity-50"
              >
                {contact.isFavorite ? 'Unfavorite' : 'Favorite'}
              </button>
              <button onClick={() => setConfirmRemove(true)} className="text-xs text-red-400 hover:text-red-300 px-2 py-1 ml-auto">Remove</button>
            </div>
          )}
        </div>
      )}
      {error && <p className="text-xs text-red-400 mt-2">{error}</p>}
    </div>
  );
}
