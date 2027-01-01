// Flag an account you think is not a real person, or is a second account of
// someone (lib/people.ts). The note of what you saw stays on this device; only
// its fingerprint (sha256) goes on the network. The 1,440-point deposit comes
// from savings and is shown before anything is sent: back to you if the
// account is fake, to them if they are real.

import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import { useAccount } from '../hooks/useAccount';
import { accountIdProblem } from '../lib/contacts';
import { pointsText } from '../lib/people';
import { reasonText, sendFlagOpen, usePeopleAccount, usePeopleStatus } from '../lib/people-send';
import { AccountName } from '../components/AccountName';
import { AccountPicker } from '../components/AccountPicker';

/** Shortest note: enough to say what was seen. */
const NOTE_MIN = 10;
const UNITS = 100_000_000n;

export function FlagAccount() {
  const wallet = loadWallet();
  const me = wallet?.accountId ?? '';
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { account } = useAccount(me || null);
  const status = usePeopleStatus();
  const [target, setTarget] = useState((params.get('target') ?? '').toLowerCase());
  const lineage = usePeopleAccount(accountIdProblem(target) ? null : target);
  const [note, setNote] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  const depositPoints = status?.settings['flag.deposit_points'] ?? 1440;
  const deposit = BigInt(depositPoints) * UNITS;
  const earned = account ? BigInt(account.earnedBalance) : null;
  const short = earned !== null && earned < deposit;
  const mine = lineage.data?.account.addedBy === me;

  function formProblem(): string | null {
    const t = accountIdProblem(target);
    if (t) return t;
    if (target === me) return 'That is your own account.';
    if (note.trim().length < NOTE_MIN) return 'Say in a few words what you saw.';
    if (short) return `You need ${pointsText(deposit.toString())} points in savings for the deposit.`;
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
    const res = await sendFlagOpen(wallet, target, note.trim());
    setBusy(false);
    if (res.success && res.caseId) navigate(`/people/cases/${res.caseId}`, { replace: true });
    else setProblem(reasonText(res.error, 'The network did not take the flag.'));
  }

  if (step === 'confirm') {
    return (
      <div className="p-4 space-y-4 max-w-3xl">
        <button onClick={() => setStep('form')} className="text-sm text-teal hover:text-teal-dark">
          Change the flag
        </button>
        <h2 className="text-xl font-serif text-white">Check the flag</h2>
        <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-3">
          <div>
            <p className="text-[11px] text-gray-500">Account</p>
            <AccountName id={target} />
          </div>
          <div>
            <p className="text-[11px] text-gray-500">What you saw (stays on this device)</p>
            <p className="text-sm text-gray-200 whitespace-pre-wrap break-words">{note.trim()}</p>
          </div>
        </div>
        <div className="bg-gold/10 rounded-xl p-4 border border-gold/40 space-y-2">
          <p className="text-sm text-gold font-medium">Deposit: {pointsText(deposit.toString())} points from your savings</p>
          <p className="text-xs text-gray-300">
            If the account is found fake, you get the deposit back{mine ? '' : ', and a bounty if you were the first to flag it'}. If it is a real person, the deposit goes to them, for the trouble.
          </p>
          <p className="text-xs text-gray-300">
            The person who added the account is asked, then it goes up the add chain one person at a time, until someone who has been here a while decides.
          </p>
          {mine && <p className="text-xs text-gray-300">You added this account. Flagging it yourself halves the daily points held back from you, and there is no bounty.</p>}
        </div>
        <button onClick={() => void send()} disabled={busy} className="w-full py-3 rounded-xl bg-teal text-white text-sm font-medium hover:bg-teal-dark disabled:opacity-50">
          {busy ? 'Sending...' : 'Send the flag'}
        </button>
        {problem && <p className="text-sm text-red-400">{problem}</p>}
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4 max-w-3xl">
      <div>
        <h2 className="text-xl font-serif text-white">Flag an account</h2>
        <p className="text-sm text-gray-400 mt-1">For an account you think is not a real person, or is a second account of someone who already has one.</p>
      </div>
      <AccountPicker label="The account" value={target} onChange={setTarget} inputId="flag-target" />
      <label htmlFor="flag-note" className="text-xs text-gray-400 block">
        What did you see?
        <textarea
          id="flag-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={4}
          className="mt-1.5 w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm focus:outline-none focus:border-teal"
        />
      </label>
      <p className="text-[11px] text-gray-500">Your note stays on this device. Only a fingerprint of it goes on the network, so you can show later that it is the note you flagged with.</p>
      <p className="text-xs text-gray-300">
        Deposit: {pointsText(deposit.toString())} points from your savings.{' '}
        {earned !== null && <span className={short ? 'text-gold' : 'text-gray-400'}>You have {pointsText(earned.toString())} in savings.</span>}
      </p>
      <button onClick={review} className="w-full py-3 rounded-xl bg-teal text-white text-sm font-medium hover:bg-teal-dark">
        Next
      </button>
      {problem && <p className="text-sm text-red-400">{problem}</p>}
    </div>
  );
}
