import { Link, useSearchParams } from 'react-router-dom';
import { useState, useEffect } from 'react';
import { loadWallet } from '../lib/keys';
import { useAccount } from '../hooks/useAccount';
import { api, getChainDomain, resetNetworkId } from '../lib/api';
import { getChain, pendingPaymentText } from '../lib/chain';
import { signTransaction } from '../lib/crypto';
import { displayAmount, displayPoints, toBaseUnits, pointTypeLabel } from '../lib/formatting';
import { amountToSend, spendValue } from '../lib/fees';
import type { AccountSearchResult } from '../lib/types';
import { accountIdProblem, addContact, nameProblem, NAME_MAX, useContacts, type Contact } from '../lib/contacts';
import { AddContactForm } from '../components/AddContactForm';
import { AmountInput } from '../components/AmountInput';
import { QrScanner } from '../components/QrScanner';

type Tab = 'contacts' | 'search' | 'recent';

interface Recipient {
  accountId: string;
  nickname?: string;
}

export function Send() {
  const wallet = loadWallet();
  const { account } = useAccount(wallet?.accountId ?? null);
  const [tab, setTab] = useState<Tab>('recent');
  const [addingContact, setAddingContact] = useState(false);
  const [contactNotice, setContactNotice] = useState('');
  // Earned points first: they are what people save and pay each other with.
  const [pointType, setPointType] = useState<'active' | 'earned'>('earned');
  const [recipient, setRecipient] = useState<Recipient | null>(null);
  const [amount, setAmount] = useState('');
  const [memo, setMemo] = useState('');
  // Optional attestation that the recipient is a real person. Rides in the
  // signed transaction payload and feeds the human-tag credits that offset
  // percentHuman decay for the recipient. Defaults to false — an attestation
  // nobody consciously made is worth nothing.
  const [recipientIsHuman, setRecipientIsHuman] = useState(false);
  const [humanInfo, setHumanInfo] = useState(false);
  // The camera, reading the account number off their Receive screen.
  const [scanning, setScanning] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null);
  // Post-send offer to save the recipient as a contact. Holds their account id
  // while the prompt is showing, null when there is nothing to offer.
  const [offerSaveContact, setOfferSaveContact] = useState<string | null>(null);
  const [contactNickname, setContactNickname] = useState('');
  const [savingContact, setSavingContact] = useState(false);
  const [saveContactError, setSaveContactError] = useState('');

  // Your contacts (lib/contacts.ts): the names you saved people under.
  const { contacts, loaded: contactsLoaded, nameOf } = useContacts();
  const loadingContacts = !contactsLoaded;
  const [directId, setDirectId] = useState('');
  const [directError, setDirectError] = useState('');

  // Search
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<AccountSearchResult[]>([]);
  const [searching, setSearching] = useState(false);

  // Recent
  const [recentRecipients, setRecentRecipients] = useState<Recipient[]>([]);

  useEffect(() => {
    if (!wallet?.accountId) return;
    loadRecent();
  }, [wallet?.accountId]);

  // /send?to=<account number> (from a contact's Send button) starts with that
  // person picked.
  const [searchParams] = useSearchParams();
  useEffect(() => {
    const to = (searchParams.get('to') ?? '').trim().toLowerCase();
    if (to && !accountIdProblem(to)) setRecipient({ accountId: to });
  }, [searchParams]);

  async function loadRecent() {
    if (!wallet?.accountId) return;
    try {
      const res = await api.getTransactions(wallet.accountId, 1, 20);
      if (res.success && res.data?.transactions) {
        const seen = new Set<string>();
        const recents: Recipient[] = [];
        for (const tx of res.data.transactions) {
          const recipientId = tx.from === wallet.accountId ? tx.to : tx.from;
          if (recipientId && !seen.has(recipientId) && recipientId !== wallet.accountId) {
            seen.add(recipientId);
            recents.push({ accountId: recipientId });
          }
        }
        setRecentRecipients(recents.slice(0, 10));
      }
    } catch { /* ignore */ }
  }

  // Contacts whose name or number matches what is typed, shown above the
  // number search (which needs 3 characters).
  const q = searchQuery.trim().toLowerCase();
  const contactMatches = q
    ? contacts.filter((c) => c.nickname.toLowerCase().includes(q) || c.accountId.startsWith(q))
    : [];

  async function handleSearch() {
    if (searchQuery.length < 3 || !/^[0-9a-fA-F]+$/.test(searchQuery.trim())) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    try {
      const res = await api.searchAccounts(searchQuery.trim().toLowerCase());
      if (res.success && res.data) {
        setSearchResults(res.data.accounts ?? []);
      }
    } catch { /* ignore */ }
    setSearching(false);
  }

  useEffect(() => {
    if (searchQuery.length >= 3) {
      const timer = setTimeout(handleSearch, 300);
      return () => clearTimeout(timer);
    } else {
      setSearchResults([]);
    }
  }, [searchQuery]);

  const balance = account
    ? pointType === 'active' ? account.activeBalance : account.earnedBalance
    : '0';

  const displayBalance = displayPoints(balance);
  const amountNum = Number(amount) || 0;

  // The amount typed is what arrives; the fee goes on top (lib/fees.ts). For
  // daily points from an account not yet fully proven human, the part that
  // burns (white paper section 7) is added on top as well. Earned points and
  // business accounts pay at full value.
  const percentHuman = account?.percentHuman ?? 100;
  const senderType = account?.type ?? 'individual';
  const arrive = amountNum > 0 ? BigInt(toBaseUnits(amount)) : 0n;
  const toSend = arrive > 0n ? amountToSend(arrive, pointType, senderType, percentHuman) : null;
  const cost = toSend !== null ? spendValue(toSend, pointType, senderType, percentHuman) : null;
  const tooMuch = account !== null && toSend !== null && toSend > BigInt(balance || '0');

  async function handleSend() {
    if (!wallet || !recipient || toSend === null || tooMuch) return;
    setSending(true);
    setResult(null);

    try {
      const from = wallet.accountId;
      const to = recipient.accountId;
      // Canonical base-unit string: the one value we sign AND send on the wire.
      // It is the amount typed plus the fee (lib/fees.ts).
      const storageAmount = toSend.toString();
      const timestamp = Math.floor(Date.now() / 1000);

      // Build payload for signing (must match backend verification format).
      // Key set matters: the payment signature (ae-tx-v3, see signTransaction)
      // covers a raw JSON.stringify of these seven fields, so a missing key
      // changes the bytes and the signature fails. The node verifies
      // { from, to, amount, pointType, isInPerson, recipientIsHuman, memo }
      // (core/transaction.ts).
      //
      // recipientIsHuman MUST appear in both objects below with the same value.
      // The node reads it off the wire payload and verifies the signature over
      // its own reconstruction, so signing one value and sending another —
      // including sending nothing, which defaults to false — produces
      // INVALID_SIGNATURE on every send. That exact mismatch broke sending
      // entirely once already.
      const internalPayload = {
        from,
        to,
        amount: storageAmount,
        pointType,
        isInPerson: false,
        recipientIsHuman,
        memo: memo || '',
      };

      // The signature names the chain (network id and genesis hash), so a payment
      // signed for a test network or another chain can never be replayed here.
      const domain = await getChainDomain();
      const signature = signTransaction(internalPayload, timestamp, wallet.privateKey, domain);

      // Send the base-unit integer string on the wire — the same canonical
      // value we just signed. Money never crosses the boundary as a float.
      const res = await api.sendTransaction({
        payload: {
          to,
          amount: storageAmount,
          pointType,
          isInPerson: false,
          recipientIsHuman,
          memo: memo || '',
        },
        accountId: from,
        timestamp,
        signature,
      });

      if (res.success) {
        // Don't claim it has landed when it hasn't. With commit-time execution
        // the node accepts the transaction but no balance moves until the block
        // carrying it commits, a few seconds later. Saying "Sent" over an
        // unchanged balance reads as a bug, and the correction arrives on its
        // own when the balance:updated event fires at commit.
        const amountText = `${displayAmount(amountNum)} ${pointTypeLabel(pointType).toLowerCase()} points to ${nameOf(to) ?? to}`;
        setResult({
          success: true,
          message: res.data.pending
            ? pendingPaymentText(getChain(), amountText)
            : `Sent ${amountText}`,
        });
        // Offer to save them, unless they are already a contact. Sending is
        // the moment you know you want to keep an address — asking later means
        // retyping a 40-character hex id from memory.
        if (!nameOf(to)) {
          setOfferSaveContact(to);
          setContactNickname('');
          setSaveContactError('');
        }
        setAmount('');
        setMemo('');
        setRecipient(null);
      } else {
        // A bad signature can mean the node switched networks since the id was
        // cached. Forget it so the next attempt signs with a fresh one.
        if (res.error?.code === 'INVALID_SIGNATURE') resetNetworkId();
        setResult({ success: false, message: res.error?.message || 'Transaction failed' });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Network error';
      setResult({ success: false, message });
    } finally {
      setSending(false);
    }
  }

  // An account number read off their Receive screen picks them.
  function onScanAccount(text: string) {
    const id = text.trim().toLowerCase();
    if (!accountIdProblem(id)) {
      setScanning(false);
      setDirectError('');
      selectRecipient({ accountId: id });
    } else {
      setDirectError("That code isn't an account number. Scan the code on their Receive screen.");
    }
  }

  async function saveAsContact() {
    if (!wallet?.accountId || !wallet.privateKey || !offerSaveContact) return;
    // A contact is a name: an unnamed one is just the account number again.
    const problem = nameProblem(contactNickname);
    if (problem) { setSaveContactError(problem); return; }
    setSavingContact(true);
    // Saving a contact sits on top of a payment that already went through, so
    // a problem here is shown next to the name box and never as a failed send.
    const out = await addContact(wallet, offerSaveContact, contactNickname);
    setSavingContact(false);
    if (out.ok) setOfferSaveContact(null);
    else setSaveContactError(out.message);
  }

  // Save-the-recipient prompt, shown after a successful send to someone not
  // already saved. Sending is the moment a person knows they want to keep an
  // address; asking later means retyping 40 characters they no longer have
  // in front of them. A successful send goes back to the pick-a-person
  // screen, so the prompt is drawn there as well as on the send form (it used
  // to sit on the send form only, and so never showed).
  const savePrompt = offerSaveContact && (
          <div className="bg-navy rounded-xl p-3 border border-navy-light space-y-2">
            <p className="text-xs text-gray-300">Save this account to your contacts?</p>
            <p className="text-[11px] text-gray-500 font-mono break-all">{offerSaveContact}</p>
            <input
              value={contactNickname}
              onChange={(e) => { setContactNickname(e.target.value); setSaveContactError(''); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void saveAsContact(); }}
              placeholder="Name, e.g. Sarah"
              aria-label="Contact name"
              maxLength={NAME_MAX}
              className="w-full bg-navy-light border border-navy-light rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:border-teal focus:outline-none"
            />
            {saveContactError && <p className="text-xs text-red-400">{saveContactError}</p>}
            <div className="flex gap-2">
              <button
                onClick={() => setOfferSaveContact(null)}
                className="flex-1 py-2 rounded-lg border border-navy-light text-xs text-gray-400"
              >
                Not now
              </button>
              <button
                onClick={saveAsContact}
                disabled={savingContact}
                className="flex-1 py-2 rounded-lg bg-teal/20 text-teal text-xs disabled:opacity-50"
              >
                {savingContact ? 'Saving…' : 'Save contact'}
              </button>
            </div>
          </div>
        );

  function selectRecipient(r: Recipient) {
    setRecipient(r);
    setResult(null);
  }

  // If a recipient is selected, show the send form: who, how much, which points.
  if (recipient) {
    const nothingArrives = pointType === 'active' && senderType === 'individual' && percentHuman === 0 && amountNum > 0;
    return (
      <div className="p-4 space-y-4">
        <div className="flex items-center gap-3 mb-2">
          <button onClick={() => setRecipient(null)} aria-label="Back to choosing who to pay" className="text-gray-400 hover:text-white text-lg">&larr;</button>
          <h2 className="text-xl font-serif text-white">Send Points</h2>
        </div>

        {/* Recipient display */}
        <div className="bg-navy rounded-xl p-3 border border-navy-light flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-teal/20 flex items-center justify-center text-teal font-medium shrink-0">
            {(nameOf(recipient.accountId) || recipient.accountId).charAt(0).toUpperCase()}
          </div>
          <div className="flex-1 min-w-0">
            {nameOf(recipient.accountId) && <p className="text-sm text-white font-medium">{nameOf(recipient.accountId)}</p>}
            <p className="text-xs text-gray-400 font-mono break-all">{recipient.accountId}</p>
          </div>
          <button onClick={() => setRecipient(null)} className="text-xs text-gray-500 hover:text-gray-300">Change</button>
        </div>

        {/* Which points. A business or group has no daily points, so it
            only ever sends earned points: say so instead of a one-button toggle. */}
        {senderType !== 'individual' ? (
          <p className="text-sm text-gray-300">From your earned points</p>
        ) : (
        <div role="group" aria-label="Which points" className="flex bg-navy rounded-lg p-1 border border-navy-light">
          {(['earned', 'active'] as const).map((t) => (
            <button
              key={t}
              onClick={() => setPointType(t)}
              aria-pressed={pointType === t}
              className={`flex-1 py-2 text-sm rounded-md transition-colors ${
                pointType === t ? 'bg-teal text-white' : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              {pointTypeLabel(t)}
            </button>
          ))}
        </div>
        )}

        <div className="text-xs text-gray-500 text-right">
          Available: {displayBalance}
        </div>

        {account?.isEscrowed && pointType === 'earned' && (
          <div className="bg-red-500/10 border border-red-500/30 rounded-xl p-3 text-xs text-red-300">
            Your earned points are frozen while a court case against you is open, so this send will be refused. Daily points still work.
          </div>
        )}

        {/* Amount: what they get. The fee is added on top. */}
        <div>
          <label htmlFor="send-amount" className="text-xs text-gray-400 block mb-1">Amount they get</label>
          {/* No MAX button. Emptying an account in one tap is the wrong thing
              to make effortless. */}
          <AmountInput
            id="send-amount"
            value={amount}
            onChange={setAmount}
            className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-lg tabular-nums placeholder-gray-600 focus:border-teal focus:outline-none"
          />
        </div>

        {/* Memo */}
        <div>
          <label htmlFor="send-memo" className="text-xs text-gray-400 block mb-1">Memo (optional)</label>
          <input
            id="send-memo"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            placeholder="What's this for?"
            className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
          />
        </div>

        {/* Human attestation. Optional and off by default: the value of the
            signal is that someone chose to make it. It rides in the signed
            payment, so the sender can't later deny it, and it counts for the
            recipient as a sign they are a real person. */}
        <div className="relative">
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={recipientIsHuman}
                onChange={(e) => setRecipientIsHuman(e.target.checked)}
                className="w-4 h-4 rounded border-navy-light bg-navy text-teal focus:ring-teal focus:ring-offset-0"
              />
              <span className="text-xs text-gray-400">This account is a human (optional)</span>
            </label>
            <button
              type="button"
              onClick={() => setHumanInfo((v) => !v)}
              onMouseEnter={() => setHumanInfo(true)}
              onMouseLeave={() => setHumanInfo(false)}
              aria-label="What does this account is a human mean?"
              aria-expanded={humanInfo}
              className="w-4 h-4 rounded-full border border-gray-500 text-[10px] leading-none text-gray-400 hover:border-teal hover:text-teal flex items-center justify-center"
            >
              i
            </button>
          </div>
          {humanInfo && (
            <p role="note" className="mt-2 text-xs text-gray-300 bg-navy border border-navy-light rounded-lg p-2 max-w-sm">
              Tick this if you know a real person owns this account. It helps everyone see which accounts are human. Leave it off for a business, or if you aren&apos;t sure.
            </p>
          )}
        </div>

        {/* What it costs */}
        {cost && toSend !== null && (
          <div className="bg-navy rounded-xl p-3 border border-navy-light text-sm space-y-1">
            <div className="flex justify-between text-gray-400">
              <span>They get</span>
              <span className="tabular-nums">{displayPoints(cost.net)} pts</span>
            </div>
            <div className="flex justify-between text-gray-500">
              <span>Fee (0.5%)</span>
              <span className="tabular-nums">{displayPoints(cost.fee)} pts</span>
            </div>
            {cost.burned > 0n && (
              <div className="flex justify-between text-amber-400/90">
                <span>Lost: your account is {percentHuman}% proven human</span>
                <span className="tabular-nums">{displayPoints(cost.burned)} pts</span>
              </div>
            )}
            <div className="flex justify-between text-white font-medium border-t border-navy-light pt-1">
              <span>You pay</span>
              <span className="tabular-nums">{displayPoints(toSend)} pts</span>
            </div>
          </div>
        )}

        {tooMuch && toSend !== null && (
          <p className="text-xs text-red-400">
            That costs {displayPoints(toSend)} with the fee, and you have {displayBalance} {pointTypeLabel(pointType).toLowerCase()} points. Lower the amount.
          </p>
        )}

        {/* At 0% proven human no amount of daily points delivers anything:
            all of it burns. Every new person starts there, so it blocks the
            send rather than nudging. */}
        {nothingArrives && (
          <div className="w-full text-xs bg-red-900/20 border border-red-500/40 rounded-lg py-2 px-3 text-red-300">
            Your account isn&apos;t proven human yet, so daily points you send don&apos;t reach anyone.{' '}
            <Link to="/verify" className="underline">
              Prove you are human first
            </Link>
            , or send earned points.
          </div>
        )}

        <button
          onClick={handleSend}
          disabled={toSend === null || tooMuch || sending}
          className="w-full py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
        >
          {sending ? 'Sending...' : 'Send'}
        </button>

        {result && (
          <div className={`text-sm text-center p-3 rounded-xl ${result.success ? 'bg-teal/10 text-teal' : 'bg-red-900/20 text-red-400'}`}>
            {result.message}
          </div>
        )}

        {savePrompt}
      </div>
    );
  }

  // Recipient selection screen
  return (
    <div className="p-4 space-y-4">
      <h2 className="text-xl font-serif text-white">Send Points</h2>

      {/* Tab bar */}
      <div className="flex bg-navy rounded-lg p-1 border border-navy-light">
        {([
          { key: 'recent' as Tab, label: 'Recent' },
          { key: 'contacts' as Tab, label: 'Contacts' },
          { key: 'search' as Tab, label: 'Search' },
        ]).map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`flex-1 py-2 text-sm rounded-md transition-colors ${
              tab === t.key ? 'bg-teal text-white' : 'text-gray-400 hover:text-gray-200'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Contacts tab */}
      {tab === 'contacts' && (
        <div className="space-y-2">
          {/* Adding a contact is always one tap away here, with none saved or many. */}
          {addingContact ? (
            <AddContactForm
              onSaved={(name) => { setAddingContact(false); setContactNotice(`Saved ${name}`); }}
              onCancel={() => setAddingContact(false)}
            />
          ) : (
            <div className="flex items-center justify-between gap-2">
              {contactNotice ? <p role="status" className="text-sm text-teal">{contactNotice}</p> : <span />}
              <div className="flex items-center gap-3">
                {contacts.length > 0 && <Link to="/contacts" className="text-xs text-gray-400 hover:text-white">Edit contacts</Link>}
                <button
                  onClick={() => { setAddingContact(true); setContactNotice(''); }}
                  className="px-3 py-1.5 rounded-lg bg-teal/20 text-teal text-sm font-medium hover:bg-teal/30 transition-colors"
                >
                  + Add contact
                </button>
              </div>
            </div>
          )}
          {loadingContacts ? (
            <div className="flex justify-center py-8">
              <div className="w-6 h-6 border-2 border-teal border-t-transparent rounded-full animate-spin" />
            </div>
          ) : contacts.length === 0 ? (
            <div className="text-center py-8 space-y-3">
              <p className="text-gray-400 text-sm">No contacts yet</p>
              <p className="text-gray-500 text-xs max-w-xs mx-auto">
                Like the contacts on your phone: someone gives you their account number and you save it under a name you choose.
              </p>
            </div>
          ) : (
            <>
              {/* Favorites first */}
              {contacts.filter(c => c.isFavorite).map((c) => (
                <ContactRow key={c.id} contact={c} onSelect={() => selectRecipient({ accountId: c.accountId, nickname: c.nickname })} />
              ))}
              {contacts.filter(c => !c.isFavorite).map((c) => (
                <ContactRow key={c.id} contact={c} onSelect={() => selectRecipient({ accountId: c.accountId, nickname: c.nickname })} />
              ))}
            </>
          )}
        </div>
      )}

      {/* Search tab */}
      {tab === 'search' && (
        <div className="space-y-3">
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by name or account number"
            aria-label="Search by name or account number"
            className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
          />
          {contactMatches.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs text-gray-500 uppercase tracking-wider">Your contacts</p>
              {contactMatches.map((c) => (
                <ContactRow key={c.id} contact={c} onSelect={() => selectRecipient({ accountId: c.accountId, nickname: c.nickname })} />
              ))}
            </div>
          )}
          {searching && (
            <div className="flex justify-center py-4">
              <div className="w-6 h-6 border-2 border-teal border-t-transparent rounded-full animate-spin" />
            </div>
          )}
          {searchResults.filter((acc) => !nameOf(acc.id)).map((acc) => (
            <button
              key={acc.id}
              onClick={() => selectRecipient({ accountId: acc.id })}
              className="w-full bg-navy rounded-xl p-3 border border-navy-light hover:border-teal/50 transition-colors flex items-center gap-3 text-left"
            >
              <div className="w-10 h-10 rounded-full bg-navy-light flex items-center justify-center text-gray-400 text-sm font-mono shrink-0">
                {acc.id.slice(0, 2)}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-xs text-white font-mono break-all">{acc.id}</p>
                <p className="text-xs text-gray-500">{acc.type === 'individual' ? 'Person' : 'Business'}</p>
              </div>
              <span className="text-xs text-teal">Select</span>
            </button>
          ))}
          {searchQuery.length >= 3 && !searching && searchResults.length === 0 && contactMatches.length === 0 && (
            <p className="text-gray-500 text-sm text-center py-4">No accounts found</p>
          )}

          {/* Manual entry option */}
          <div className="border-t border-navy-light pt-3">
            <p className="text-xs text-gray-500 mb-2">Or paste their full account number:</p>
            <div className="flex gap-2">
              <input
                value={directId}
                onChange={(e) => { setDirectId(e.target.value); setDirectError(''); }}
                placeholder="Paste account number"
                aria-label="Account number"
                spellCheck={false}
                className="flex-1 min-w-0 bg-navy border border-navy-light rounded-xl px-4 py-2.5 text-white text-sm font-mono placeholder-gray-600 focus:border-teal focus:outline-none"
              />
              <button
                onClick={() => {
                  const problem = accountIdProblem(directId);
                  if (problem) { setDirectError(problem); return; }
                  selectRecipient({ accountId: directId.trim().toLowerCase() });
                }}
                className="px-4 py-2.5 bg-teal text-white rounded-xl text-sm hover:bg-teal-dark transition-colors"
              >
                Go
              </button>
            </div>
            {directError && <p className="text-xs text-red-400 mt-1">{directError}</p>}
            {/* With them in person: read the code on their Receive screen. */}
            <div className="mt-3">
              {scanning ? (
                <QrScanner
                  label="Point the camera at the code on their Receive screen."
                  onText={onScanAccount}
                  onClose={() => setScanning(false)}
                />
              ) : (
                <button
                  onClick={() => { setScanning(true); setDirectError(''); }}
                  className="w-full py-2.5 rounded-xl border border-navy-light text-sm text-teal hover:border-teal/50 transition-colors"
                >
                  Scan the code on their Receive screen
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Recent tab */}
      {tab === 'recent' && (
        <div className="space-y-2">
          {recentRecipients.length === 0 ? (
            <p className="text-gray-500 text-sm text-center py-8">No recent transactions</p>
          ) : (
            recentRecipients.map((r) => (
              <button
                key={r.accountId}
                onClick={() => selectRecipient(r)}
                className="w-full bg-navy rounded-xl p-3 border border-navy-light hover:border-teal/50 transition-colors flex items-center gap-3 text-left"
              >
                <div className="w-10 h-10 rounded-full bg-navy-light flex items-center justify-center text-gray-400 text-sm font-mono shrink-0">
                  {nameOf(r.accountId) ? nameOf(r.accountId)!.charAt(0).toUpperCase() : r.accountId.slice(0, 2)}
                </div>
                <div className="flex-1 min-w-0">
                  {nameOf(r.accountId) && <p className="text-sm text-white font-medium">{nameOf(r.accountId)}</p>}
                  <p className={`font-mono break-all ${nameOf(r.accountId) ? 'text-[10px] text-gray-500' : 'text-xs text-white'}`}>{r.accountId}</p>
                </div>
                <span className="text-xs text-teal">Send</span>
              </button>
            ))
          )}
        </div>
      )}

      {result && (
        <div className={`text-sm text-center p-3 rounded-xl ${result.success ? 'bg-teal/10 text-teal' : 'bg-red-900/20 text-red-400'}`}>
          {result.message}
        </div>
      )}
      {savePrompt}
    </div>
  );
}

function ContactRow({ contact, onSelect }: { contact: Contact; onSelect: () => void }) {
  return (
    <button
      onClick={onSelect}
      className="w-full bg-navy rounded-xl p-3 border border-navy-light hover:border-teal/50 transition-colors flex items-center gap-3 text-left"
    >
      <div className="w-10 h-10 rounded-full bg-teal/20 flex items-center justify-center text-teal font-medium shrink-0">
        {contact.nickname.charAt(0).toUpperCase()}
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <p className="text-sm text-white font-medium">{contact.nickname}</p>
          {contact.isFavorite && <span className="text-gold text-xs">&#9733;</span>}
        </div>
        <p className="text-[10px] text-gray-500 font-mono break-all">{contact.accountId}</p>
      </div>
      <span className="text-xs text-teal">Send</span>
    </button>
  );
}
