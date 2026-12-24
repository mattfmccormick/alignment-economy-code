// Flag an account: one account that may not be a real, unique person, or two
// accounts that belong to one person. The note of what you saw stays on this
// device; only its fingerprint (sha256) goes on the network. The deposit is
// shown before anything is sent.

import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import { useAccount } from '../hooks/useAccount';
import { displayPoints } from '../lib/formatting';
import { accountIdProblem } from '../lib/contacts';
import { reasonText, saveFlagNote, sendFlagOpen, useHumanStatus } from '../lib/human';
import { flagIdOf, noteFingerprint } from '../lib/human-ops';
import { AccountName } from '../components/AccountName';
import { AccountPicker } from '../components/human/HumanParts';

type Kind = 'single' | 'pair';

/** Shortest note: enough to say what was seen. */
const NOTE_MIN = 10;

export function FlagAccount() {
  const wallet = loadWallet();
  const me = wallet?.accountId ?? '';
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { account } = useAccount(me || null);
  const { loaded, status, active } = useHumanStatus();
  const [kind, setKind] = useState<Kind>(params.get('other') ? 'pair' : 'single');
  const [target, setTarget] = useState((params.get('target') ?? '').toLowerCase());
  const [other, setOther] = useState((params.get('other') ?? '').toLowerCase());
  const [note, setNote] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  if (loaded && !active) {
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Flag an account</h2>
        <p className="text-sm text-gray-300">Flags start when the network switches to the new proof-of-human rules.</p>
      </div>
    );
  }

  const deposit = status?.settings.flagDeposit ?? null;
  const earned = account ? BigInt(account.earnedBalance) : null;
  const short = deposit !== null && earned !== null && earned < BigInt(deposit);

  function formProblem(): string | null {
    const t = accountIdProblem(target);
    if (t) return kind === 'pair' ? `First account: ${t}` : t;
    if (target === me) return 'That is your own account.';
    if (kind === 'pair') {
      const o = accountIdProblem(other);
      if (o) return `Second account: ${o}`;
      if (other === target) return 'Name two different accounts.';
      if (other === me) return 'One of the two is your own account. To close a second account of your own, use Close a second account.';
    }
    if (note.trim().length < NOTE_MIN) return 'Say in a few words what you saw.';
    return null;
  }

  function review() {
    const p = formProblem();
    setProblem(p ?? '');
    if (!p) setStep('confirm');
  }

  async function send() {
    if (!wallet) return;
    setBusy(true);
    setProblem('');
    const text = note.trim();
    const evidenceHash = noteFingerprint(text);
    const res = await sendFlagOpen(wallet, { targetId: target, otherId: kind === 'pair' ? other : null, evidenceHash });
    setBusy(false);
    if (res.success && res.sent) {
      saveFlagNote(evidenceHash, text);
      navigate(`/flags/${flagIdOf(res.sent.op, res.sent.domain)}`, { replace: true });
    } else {
      setProblem(reasonText(res.error, 'The flag was not sent. Try again.'));
    }
  }

  if (step === 'confirm') {
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Check the flag</h2>
        <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-3">
          <p className="text-sm text-white font-medium">{kind === 'pair' ? 'One person with two accounts' : 'This account may not be a real, unique person'}</p>
          <div>
            <p className="text-[11px] text-gray-500">{kind === 'pair' ? 'First account' : 'Account'}</p>
            <AccountName id={target} />
          </div>
          {kind === 'pair' && (
            <div>
              <p className="text-[11px] text-gray-500">Second account</p>
              <AccountName id={other} />
            </div>
          )}
          <div>
            <p className="text-[11px] text-gray-500">What you saw (stays on this device)</p>
            <p className="text-sm text-gray-200 whitespace-pre-wrap break-words">{note.trim()}</p>
          </div>
        </div>

        <div className="bg-gold/10 rounded-xl p-4 border border-gold/40 space-y-2">
          <p className="text-sm text-gold font-medium">Deposit: {deposit !== null ? displayPoints(deposit) : '...'} earned points</p>
          <p className="text-xs text-gray-300">
            These points are locked from your earned points while the flag is open. If the account passes a re-check, or you take the flag
            back while it is open, the deposit goes to {kind === 'pair' ? 'the paused account (half of it; the other half is burned)' : 'that account'}. If no re-check passes within {status?.settings.respondDays ?? 30} days,
            you get it back.{' '}
            {kind === 'pair'
              ? 'If most of the drawn miners say they are one person, you also earn a finder\'s share.'
              : 'You may earn a finder\'s share on top.'}
          </p>
          {kind === 'pair' && (
            <p className="text-xs text-gray-300">Both accounts need a passing score. The newer one is paused first and can ask for a pair check: drawn miners meet both accounts and say whether they are one person or two, and an account that stays away from most of them while the other one comes is paused; the one that came cannot be paused by this flag again.</p>
          )}
          {earned !== null && <p className="text-xs text-gray-400">Your earned points now: {displayPoints(earned)}</p>}
          {short && <p className="text-xs text-red-400">You need at least {displayPoints(deposit!)} earned points to flag an account.</p>}
        </div>

        {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}

        <div className="flex gap-2">
          <button onClick={() => setStep('form')} disabled={busy} className="flex-1 py-3 rounded-xl border border-navy-light text-sm text-gray-300 hover:text-white">
            Change it
          </button>
          <button
            onClick={send}
            disabled={busy || short || deposit === null}
            className="flex-1 py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
          >
            {busy ? 'Sending...' : 'Flag it and lock the deposit'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4">
      <h2 className="text-xl font-serif text-white">Flag an account</h2>
      <p className="text-sm text-gray-300">
        Flag an account when you have reason to think it is not a real, unique person, or that one person has two accounts. Its daily points
        pause until a re-check by miners the network picks.
      </p>

      <fieldset className="space-y-2">
        <legend className="text-xs text-gray-400 mb-1">What do you want to flag?</legend>
        {([
          ['single', 'One account', 'It may not be a real, unique person.'],
          ['pair', 'One person with two accounts', 'Two accounts that belong to the same person.'],
        ] as Array<[Kind, string, string]>).map(([k, label, hint]) => (
          <label
            key={k}
            className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer ${kind === k ? 'border-teal bg-teal/10' : 'border-navy-light bg-navy'}`}
          >
            <input type="radio" name="flag-kind" checked={kind === k} onChange={() => { setKind(k); setProblem(''); }} className="mt-1" />
            <span>
              <span className="block text-sm text-white">{label}</span>
              <span className="block text-xs text-gray-400">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <AccountPicker label={kind === 'pair' ? 'First account' : 'The account'} value={target} onChange={setTarget} inputId="flag-target" />
      {kind === 'pair' && <AccountPicker label="Second account" value={other} onChange={setOther} inputId="flag-other" />}

      <label htmlFor="flag-note" className="text-xs text-gray-400 block">
        What did you see?
        <textarea
          id="flag-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="For example: the same face on both accounts' photos"
          className="w-full mt-1 h-28 bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none"
        />
      </label>
      <p className="text-[11px] text-gray-500">
        Only a fingerprint of this note goes on the network. The note stays on this device, so you can show it to anyone who asks, and they
        can check it matches.
      </p>

      {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}

      <button onClick={review} className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors">
        Next: see the deposit
      </button>
      <Link to="/flags" className="block text-center text-sm text-gray-400 hover:text-white">Cancel</Link>
    </div>
  );
}
