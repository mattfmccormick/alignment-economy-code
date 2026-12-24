// Flag an account: one account that may not be a real, unique person, or two
// accounts that belong to one person. The note of what you saw stays on this
// computer; only its fingerprint (sha256) goes on the network. The deposit is
// shown before anything is sent.

import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorText, type Account } from '../lib/api';
import { loadMinerWallet } from '../lib/keys';
import { displayPoints } from '../lib/formatting';
import { accountIdProblem, saveFlagNote, sendFlagOpen, sentence, useHumanStatus } from '../lib/human';
import { flagIdOf, noteFingerprint } from '../lib/human-ops';
import { AccountLabel } from '../components/AccountLabel';
import { AccountPicker } from '../components/human/HumanParts';
import { BackLink, ErrorBox } from '../components/insights/InsightParts';

type Kind = 'single' | 'pair';
const NOTE_MIN = 10;

export default function FlagAccount() {
  const wallet = loadMinerWallet();
  const me = wallet?.accountId ?? '';
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { loaded, status, active } = useHumanStatus();
  const [account, setAccount] = useState<Account | null>(null);
  const [kind, setKind] = useState<Kind>(params.get('other') ? 'pair' : 'single');
  const [target, setTarget] = useState((params.get('target') ?? '').toLowerCase());
  const [other, setOther] = useState((params.get('other') ?? '').toLowerCase());
  const [note, setNote] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!me) return;
    api.getAccount(me).then((r) => setAccount(r.data)).catch(() => {});
  }, [me]);

  if (loaded && !active) {
    return (
      <div className="space-y-4">
        <BackLink to="/flags" label="Back to flags" />
        <h1 className="text-2xl font-bold text-white">Flag an account</h1>
        <p className="text-sm text-muted">Flags start when the network switches to the new proof-of-human rules.</p>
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
      if (other === me) return 'One of the two is your own account.';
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
    try {
      const sent = await sendFlagOpen(wallet, { targetId: target, otherId: kind === 'pair' ? other : null, evidenceHash });
      saveFlagNote(evidenceHash, text);
      navigate(`/flags/${flagIdOf(sent.op, sent.domain)}`, { replace: true });
    } catch (e) {
      setProblem(sentence(errorText(e, 'The flag was not sent. Try again.')));
    } finally {
      setBusy(false);
    }
  }

  if (step === 'confirm') {
    return (
      <div className="space-y-4 max-w-2xl">
        <h1 className="text-2xl font-bold text-white">Check the flag</h1>
        <section className="bg-panel border border-border rounded-lg p-4 space-y-3">
          <div className="text-sm text-white font-medium">{kind === 'pair' ? 'One person with two accounts' : 'This account may not be a real, unique person'}</div>
          <div className="text-xs">
            <div className="text-muted">{kind === 'pair' ? 'First account' : 'Account'}</div>
            <AccountLabel id={target} />
          </div>
          {kind === 'pair' && (
            <div className="text-xs">
              <div className="text-muted">Second account</div>
              <AccountLabel id={other} />
            </div>
          )}
          <div className="text-xs">
            <div className="text-muted">What you saw (stays on this computer)</div>
            <p className="text-sm text-white whitespace-pre-wrap break-words">{note.trim()}</p>
          </div>
        </section>
        <section className="bg-gold/10 border border-gold/40 rounded-lg p-4 space-y-2">
          <div className="text-sm text-gold font-medium">Deposit: {deposit !== null ? displayPoints(deposit) : '...'} earned points</div>
          <p className="text-sm text-muted">
            These points are locked from your earned points while the flag is open. If the account passes a re-check, or you take the flag back
            while it is open, the deposit goes to {kind === 'pair' ? 'the paused account (half of it; the other half is burned)' : 'that account'}. If no re-check passes within {status?.settings.respondDays ?? 30} days, you get it
            back.{' '}
            {kind === 'pair'
              ? 'If most of the drawn miners say they are one person, you also earn a finder\'s share.'
              : 'You may earn a finder\'s share on top.'}
          </p>
          {kind === 'pair' && <p className="text-sm text-muted">Both accounts need a passing score. The newer one is paused first and can ask for a pair check: drawn miners meet both accounts and say whether they are one person or two, and an account that stays away from most of them while the other one comes is paused; the one that came cannot be paused by this flag again.</p>}
          {earned !== null && <p className="text-xs text-muted">Your earned points now: {displayPoints(earned)}</p>}
          {short && <p className="text-sm text-red">You need at least {displayPoints(deposit!)} earned points to flag an account.</p>}
        </section>
        {problem && <ErrorBox message={problem} />}
        <div className="flex gap-2">
          <button onClick={() => setStep('form')} disabled={busy} className="px-4 py-2 rounded-lg border border-border text-sm text-muted hover:text-white">
            Change it
          </button>
          <button
            onClick={send}
            disabled={busy || short || deposit === null}
            className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark disabled:opacity-50"
          >
            {busy ? 'Sending...' : 'Flag it and lock the deposit'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 max-w-2xl">
      <BackLink to="/flags" label="Back to flags" />
      <h1 className="text-2xl font-bold text-white">Flag an account</h1>
      <p className="text-sm text-muted">
        Flag an account when you have reason to think it is not a real, unique person, or that one person has two accounts. Its daily points
        pause until a re-check by miners the network picks.
      </p>
      <fieldset className="space-y-2">
        <legend className="text-xs text-muted mb-1">What do you want to flag?</legend>
        {([
          ['single', 'One account', 'It may not be a real, unique person.'],
          ['pair', 'One person with two accounts', 'Two accounts that belong to the same person.'],
        ] as Array<[Kind, string, string]>).map(([k, label, hint]) => (
          <label key={k} className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer ${kind === k ? 'border-teal bg-teal/10' : 'border-border bg-panel'}`}>
            <input type="radio" name="flag-kind" checked={kind === k} onChange={() => { setKind(k); setProblem(''); }} className="mt-1" />
            <span>
              <span className="block text-sm text-white">{label}</span>
              <span className="block text-xs text-muted">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <AccountPicker label={kind === 'pair' ? 'First account' : 'The account'} value={target} onChange={setTarget} inputId="flag-target" />
      {kind === 'pair' && <AccountPicker label="Second account" value={other} onChange={setOther} inputId="flag-other" />}
      <div className="space-y-1.5">
        <label htmlFor="flag-note" className="block text-xs text-muted">What did you see?</label>
        <textarea
          id="flag-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="For example: the same face on both accounts' photos"
          className="w-full h-28 bg-bg border border-border rounded-lg px-3 py-2 text-sm text-white placeholder:text-muted focus:outline-none focus:border-teal"
        />
        <p className="text-xs text-muted">
          Only a fingerprint of this note goes on the network. The note stays on this computer, so you can show it to anyone who asks, and they
          can check it matches.
        </p>
      </div>
      {problem && <ErrorBox message={problem} />}
      <div className="flex gap-2">
        <button onClick={review} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
          Next: see the deposit
        </button>
        <Link to="/flags" className="px-4 py-2 rounded-lg border border-border text-sm text-muted hover:text-white">Cancel</Link>
      </div>
    </div>
  );
}
