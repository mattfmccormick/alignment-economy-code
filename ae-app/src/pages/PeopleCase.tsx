// One flag's case (lib/people.ts): who flagged whom, where it is on its way up
// the add chain, and what you can do in it. The decider says Real or Fake; the
// person who added the flagged account is asked, but only the decider decides;
// the flagger can take the flag back.

import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import { api } from '../lib/api';
import { AccountName } from '../components/AccountName';
import { CASE_STATUS_TEXT, dateText, daysLeftText, pointsText, type CaseStep, type PeopleCase as Case } from '../lib/people';
import { SENT_TEXT, loadCaseNote, reasonText, sendCaseAnswer, sendFlagWithdraw } from '../lib/people-send';

const CARD = 'bg-navy rounded-xl p-4 border border-navy-light';

const STEP_TEXT: Record<CaseStep['outcome'], string> = {
  asked: 'Asked',
  decided: 'Decided',
  passed: 'Did not answer in time: passed up',
  skipped: 'Could not decide: passed up',
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="py-2 border-b border-navy-light last:border-b-0">
      <p className="text-[11px] text-gray-500">{label}</p>
      <div className="text-sm text-white mt-0.5">{children}</div>
    </div>
  );
}

export function PeopleCase() {
  const { id = '' } = useParams();
  const wallet = loadWallet();
  const me = wallet?.accountId ?? '';
  const [c, setCase] = useState<Case | null>(null);
  const [steps, setSteps] = useState<CaseStep[]>([]);
  const [missing, setMissing] = useState(false);
  const [round, setRound] = useState(0);
  const [note, setNote] = useState('');
  const [confirm, setConfirm] = useState<'real' | 'fake' | 'withdraw' | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void api.getPeopleCase(id).then((r) => {
      if (!live) return;
      if (r.success) {
        setCase(r.data.case);
        setSteps(r.data.steps);
        setMissing(false);
      } else setMissing(true);
    });
    return () => {
      live = false;
    };
  }, [id, round]);

  // A case just sent shows up once the next block carries it.
  useEffect(() => {
    if (!missing) return;
    const t = setTimeout(() => setRound((n) => n + 1), 5_000);
    return () => clearTimeout(t);
  }, [missing, round]);

  async function act(what: 'real' | 'fake' | 'withdraw') {
    if (!wallet || !c) return;
    setBusy(true);
    const res = what === 'withdraw' ? await sendFlagWithdraw(wallet, c.id) : await sendCaseAnswer(wallet, c.id, what);
    setBusy(false);
    setConfirm(null);
    setNote(res.success ? SENT_TEXT : reasonText(res.error, 'The network did not take that.'));
    if (res.success) setTimeout(() => setRound((n) => n + 1), 12_000);
  }

  if (!c) {
    return (
      <div className="p-4 space-y-4 max-w-3xl">
        <h2 className="text-xl font-serif text-white">Flag</h2>
        <p className="text-sm text-gray-400">{missing ? 'Waiting for the network to carry this flag. This usually takes about 10 seconds.' : 'Loading...'}</p>
      </div>
    );
  }

  const open = c.status === 'open';
  const deciding = open && c.deciderId === me;
  const asked = open && c.adderId === me && c.deciderId !== me && c.adderAnswer === null;
  const flagger = open && c.flaggerId === me;
  const myNote = loadCaseNote(c.noteHash);

  const consequence = {
    real: `The account stays. The ${pointsText(c.deposit)}-point deposit goes to it, for the trouble.`,
    fake: 'The account closes and its points are burned. The person who added it gets no daily points for a while, one day for every 4 days the fake was active (half that if they flagged it themselves). Every flagger gets the deposit back; the first one gets a bounty, paid as the person who added it pays.',
    withdraw: `The flag ends. Your ${pointsText(c.deposit)}-point deposit goes to the flagged account, for the trouble.`,
  };

  return (
    <div className="p-4 space-y-5 max-w-3xl">
      <div>
        <h2 className="text-xl font-serif text-white">Flag: is this a real person?</h2>
        <p className="text-sm text-gray-400 mt-1">{CASE_STATUS_TEXT[c.status]}</p>
      </div>

      <section className={CARD}>
        <Row label="Flagged account">
          <AccountName id={c.targetId} />
        </Row>
        <Row label="Flagged by">
          <AccountName id={c.flaggerId} />
        </Row>
        {c.adderId && (
          <Row label="Added by">
            <AccountName id={c.adderId} />
            {c.adderAnswer && <p className="text-xs text-gray-400 mt-1">Their answer: {c.adderAnswer === 'real' ? 'a real person' : 'fake'} (the decider sees this)</p>}
          </Row>
        )}
        <Row label="Deposit">{pointsText(c.deposit)} points, from the flagger&apos;s savings</Row>
        <Row label="Flagged on">{dateText(c.openedAt)}</Row>
        {open && c.deciderId && (
          <Row label="Who decides now">
            <AccountName id={c.deciderId} />
            <p className="text-xs text-gray-400 mt-1">
              {c.stepDeadline ? `Has ${daysLeftText(c.stepDeadline)} to answer; then it goes one step up the chain.` : 'The founder of this part of the chain: the last step.'}
            </p>
          </Row>
        )}
        {c.status === 'fake' && (
          <Row label="Result">
            Found fake after {c.fakeDays} {c.fakeDays === 1 ? 'day' : 'days'}. Daily points held back from the adder: {pointsText(c.penalty)}. Bounty: {pointsText(c.bounty)}
            {c.bounty && c.bounty !== '0' ? ', paid as the adder pays' : ''}.
          </Row>
        )}
        {c.status === 'real' && <Row label="Result">Found real. The deposit went to the flagged account.</Row>}
        {myNote && (
          <Row label="What you saw (kept on this device only)">
            <p className="whitespace-pre-wrap break-words">{myNote}</p>
          </Row>
        )}
      </section>

      {(deciding || asked || flagger) && (
        <section className={`${CARD} space-y-3`}>
          {deciding && <p className="text-sm text-white">You decide. Is this account a real person, with only this one account?</p>}
          {asked && <p className="text-sm text-white">You added this account. Tell the person deciding what you know. You do not decide.</p>}
          {confirm ? (
            <div className="space-y-2">
              <p className="text-xs text-gray-300">{deciding || confirm === 'withdraw' ? consequence[confirm] : 'Your answer is shown to whoever decides.'}</p>
              <div className="flex gap-2">
                <button onClick={() => void act(confirm)} disabled={busy} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark disabled:opacity-50">
                  {busy ? 'Sending...' : 'Confirm'}
                </button>
                <button onClick={() => setConfirm(null)} className="px-4 py-2 rounded-lg text-sm text-gray-400 hover:text-white">
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {(deciding || asked) && (
                <>
                  <button onClick={() => setConfirm('real')} className="px-4 py-2 rounded-lg border border-teal/50 text-teal text-sm hover:bg-teal/10">
                    Real person
                  </button>
                  <button onClick={() => setConfirm('fake')} className="px-4 py-2 rounded-lg border border-red-400/50 text-red-300 text-sm hover:bg-red-500/10">
                    Fake account
                  </button>
                </>
              )}
              {flagger && (
                <button onClick={() => setConfirm('withdraw')} className="px-4 py-2 rounded-lg border border-navy-light text-gray-300 text-sm hover:text-white">
                  Take the flag back
                </button>
              )}
            </div>
          )}
          {note && <p className="text-xs text-gray-300" role="status">{note}</p>}
        </section>
      )}

      {steps.length > 0 && (
        <section className={`${CARD} space-y-2`}>
          <h3 className="text-sm text-white font-medium">Up the chain</h3>
          <ol className="space-y-2">
            {steps.map((s) => (
              <li key={s.step} className="rounded-lg border border-navy-light p-3">
                <p className="text-[11px] text-gray-500">
                  Step {s.step} · {s.accountId === c.adderId && s.step === 1 ? 'The person who added it (asked, does not decide)' : STEP_TEXT[s.outcome]} · {dateText(s.askedAt)}
                </p>
                <AccountName id={s.accountId} />
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
