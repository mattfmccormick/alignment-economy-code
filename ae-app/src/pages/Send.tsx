import { Link, useSearchParams } from 'react-router-dom';
import { useState, useEffect } from 'react';
import { loadWallet } from '../lib/keys';
import { useAccount } from '../hooks/useAccount';
import { api, getChainDomain, resetNetworkId } from '../lib/api';
import { getChain, pendingPaymentText } from '../lib/chain';
import { signTransaction } from '../lib/crypto';
import { displayPoints, toBaseUnits, pointTypeLabel } from '../lib/formatting';
import type { AccountSearchResult } from '../lib/types';
import { accountIdProblem, addContact, nameProblem, NAME_MAX, useContacts, type Contact } from '../lib/contacts';
import { AddContactForm } from '../components/AddContactForm';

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
  const [pointType, setPointType] = useState<'active' | 'earned'>('active');
  const [recipient, setRecipient] = useState<Recipient | null>(null);
  const [amount, setAmount] = useState('');
  const [memo, setMemo] = useState('');
  // Optional attestation that the recipient is a real person. Rides in the
  // signed transaction payload and feeds the human-tag credits that offset
  // percentHuman decay for the recipient. Defaults to false — an attestation
  // nobody consciously made is worth nothing.
  const [recipientIsHuman, setRecipientIsHuman] = useState(false);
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

  // percentHuman discount (WP §7): daily-point (active) spends by an individual
  // are multiplied by percentHuman/100; the remainder burns to verification.
  // The sender is always debited the full amount they type. Earned spends and
  // non-individual accounts pass through at full value.
  const percentHuman = account?.percentHuman ?? 100;
  const isDiscounted = pointType === 'active' && account?.type === 'individual' && percentHuman < 100;
  const effective = isDiscounted ? amountNum * (percentHuman / 100) : amountNum;
  const verificationBurn = amountNum - effective;
  const fee = effective * 0.005;
  const net = effective - fee;
  // Gross-up target: the amount to type so the recipient receives what the user
  // originally intended (before fee), i.e. amount ÷ (percentHuman/100).
  const grossedUp = isDiscounted && percentHuman > 0 ? amountNum / (percentHuman / 100) : amountNum;

  async function handleSend() {
    if (!wallet || !recipient || !amount || amountNum <= 0) return;
    setSending(true);
    setResult(null);

    try {
      const from = wallet.accountId;
      const to = recipient.accountId;
      // Canonical base-unit string: the one value we sign AND send on the wire.
      const storageAmount = toBaseUnits(amountNum);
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
        const amountText = `${amountNum.toFixed(2)} ${pointTypeLabel(pointType).toLowerCase()} points to ${nameOf(to) ?? to}`;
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

  // If a recipient is selected, show the send form
  if (recipient) {
    return (
      <div className="p-4 space-y-4">
        <div className="flex items-center gap-3 mb-2">
          <button onClick={() => setRecipient(null)} className="text-gray-400 hover:text-white text-lg">&larr;</button>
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

        {/* Point type tabs */}
        <div className="flex bg-navy rounded-lg p-1 border border-navy-light">
          {(['active', 'earned'] as const).map((t) => (
            <button
              key={t}
              onClick={() => setPointType(t)}
              className={`flex-1 py-2 text-sm rounded-md transition-colors capitalize ${
                pointType === t ? 'bg-teal text-white' : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              {pointTypeLabel(t)}
            </button>
          ))}
        </div>

        <div className="text-xs text-gray-500 text-right">
          Available: {displayBalance}
        </div>

        {account?.isEscrowed && pointType === 'earned' && (
          <div className="bg-red-500/10 border border-red-500/30 rounded-xl p-3 text-xs text-red-300">
            Your earned points are frozen while a court case against you is open, so this send will be refused. Daily points still work.
          </div>
        )}

        {/* Amount */}
        <div>
          <label className="text-xs text-gray-400 block mb-1">Amount</label>
          {/* No MAX button. Emptying an account in one tap is the wrong thing
              to make effortless, and it invited a class of bug all of its own:
              the amount it filled in had to be exact, truncated and
              separator-free, because the human formatter abbreviates above a
              million ("1.23M", unparseable here) and rounds below it, which
              could round UP past the balance and get the send rejected. Typing
              the amount removes both the footgun and the special case. */}
          <input
            type="number"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.00"
            className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-lg tabular-nums placeholder-gray-600 focus:border-teal focus:outline-none"
          />
        </div>

        {/* Memo */}
        <div>
          <label className="text-xs text-gray-400 block mb-1">Memo (optional)</label>
          <input
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            placeholder="What's this for?"
            className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
          />
        </div>

        {/* Human attestation. Optional and off by default — the value of the
            signal is that someone chose to make it. Folded into the signed
            payload, so it is an attestation the sender cannot later deny, and
            it credits the recipient against percentHuman decay.

            A checkbox rather than a type dropdown on purpose: the protocol
            field is boolean, and asking a sender to classify someone as
            human/business/bot is more work and invites a wrong answer on a
            screen whose job is sending money. */}
        <div>
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={recipientIsHuman}
              onChange={(e) => setRecipientIsHuman(e.target.checked)}
              className="w-4 h-4 rounded border-navy-light bg-navy text-teal focus:ring-teal focus:ring-offset-0"
            />
            <span className="text-xs text-gray-400">
              This account is a human (optional)
            </span>
          </label>
        </div>

        {/* Fee preview */}
        {amountNum > 0 && (
          <div className="bg-navy rounded-xl p-3 border border-navy-light text-sm space-y-1">
            <div className="flex justify-between text-gray-400">
              <span>You spend</span>
              <span className="tabular-nums">{amountNum.toFixed(2)} pts</span>
            </div>
            {isDiscounted && (
              <div className="flex justify-between text-amber-400/90">
                <span>Verification burn ({percentHuman}% human)</span>
                <span className="tabular-nums">-{verificationBurn.toFixed(2)} pts</span>
              </div>
            )}
            <div className="flex justify-between text-gray-500">
              <span>Fee (0.5%)</span>
              <span className="tabular-nums">{fee.toFixed(2)} pts</span>
            </div>
            <div className="flex justify-between text-white font-medium border-t border-navy-light pt-1">
              <span>Recipient gets</span>
              <span className="tabular-nums">{net.toFixed(2)} pts</span>
            </div>
          </div>
        )}

        {/* At 0% verified there is no amount that delivers anything — the whole
            payment burns. The gross-up maths divides by percentHuman, so it
            fell back to the typed amount and the button read "tap to send 50.00
            so they receive the full 50.00" while the preview directly above
            correctly said the recipient gets 0.00. Tapping was a no-op. That is
            the state EVERY new joiner is in on day one, so it needs to be a
            blocker, not a nudge. */}
        {pointType === 'active' && percentHuman === 0 && amountNum > 0 && (
          <div className="w-full text-xs bg-red-900/20 border border-red-500/40 rounded-lg py-2 px-3 text-red-300">
            You're not verified yet, so none of this reaches them. Every point
            burns.{' '}
            <Link to="/verify" className="underline">
              Get verified first
            </Link>
            .
          </div>
        )}

        {/* Gross-up nudge, only where grossing up actually works: partially
            verified. Part of an active spend burns, so offer to raise the
            amount until the recipient gets what was intended. */}
        {isDiscounted && percentHuman > 0 && amountNum > 0 && (
          <button
            onClick={() => setAmount(grossedUp.toFixed(2))}
            className="w-full text-xs text-teal bg-teal/10 rounded-lg py-2 px-3 hover:bg-teal/20 transition-colors text-left"
          >
            At {percentHuman}% human, {verificationBurn.toFixed(2)} pts burn. Tap to send{' '}
            <span className="font-medium tabular-nums">{grossedUp.toFixed(2)}</span> so they receive the full {amountNum.toFixed(2)}.
          </button>
        )}

        <button
          onClick={handleSend}
          disabled={!amount || amountNum <= 0 || sending}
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
                <p className="text-xs text-gray-500">{acc.percent_human ?? 0}% human</p>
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
