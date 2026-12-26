// My checks (proof-of-human rules): the seats the network drew this miner for.
// A review or re-check opens the scoring screen for that review. A pair check
// asks whether two accounts are one person: the miner meets each account in
// person, one at a time ("Meet this person" signs the meeting at that moment
// and shows it as a code the person countersigns on their wallet), and once
// both meetings are on the network says whether they are one person or two.

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { strictApi as api, errorText, getChainDomain } from '../../lib/api';
import { loadWallet } from '../../lib/keys';
import { sentence, useHumanAccount, useHumanStatus } from '../../lib/human';
import {
  CHECK_KIND_TEXT,
  DRAW_DELAY_TEXT,
  MEETING_CODE_LIFETIME_SEC,
  encodeMeetingCode,
  signHumanOp,
  signMeeting,
  whenText,
  type Check,
  type MeetingAttestOp,
  type MySeat,
  type PairVerdictOp,
} from '../../lib/human-ops';
import { AccountLabel } from '../../components/AccountLabel';
import { CodeDisplay } from '../../components/human/HumanParts';
import { ErrorBox } from '../../components/insights/InsightParts';

const nowSec = () => Math.floor(Date.now() / 1000);

function clockText(sec: number): string {
  return new Date(sec * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

export default function Checks() {
  const wallet = loadWallet();
  const { loaded, active } = useHumanStatus();
  const { account, error, refresh } = useHumanAccount(wallet?.accountId ?? null, active);
  const [pair, setPair] = useState<MySeat | null>(null);

  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => void refresh(), 30_000);
    return () => clearInterval(t);
  }, [active, refresh]);

  if (loaded && !active) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold text-white">My checks</h1>
        <p className="text-sm text-muted">
          Checks start when the network switches to the new proof-of-human rules. Until then, reviews are on the{' '}
          <Link to="/mining/reviews" className="text-teal hover:underline">Reviews</Link> page.
        </p>
      </div>
    );
  }

  if (pair && wallet) {
    return <PairCheck seat={pair} me={wallet.accountId} privateKey={wallet.privateKey} onBack={() => { setPair(null); void refresh(); }} />;
  }

  const seats = account?.miner?.seats ?? [];

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold text-white">My checks</h1>
        <p className="text-sm text-muted mt-1">
          The network draws the miners for each review, re-check and pair check at random, {DRAW_DELAY_TEXT} after it opens. These are the ones
          it drew you for. Act before the deadline: a missed seat goes to an alternate, and you sit out the next draws for a week.
        </p>
      </div>

      {error && <ErrorBox message={error} />}
      {account && !account.miner && <ErrorBox message="This account is not a registered miner, so the network draws it for no checks." />}

      {account?.miner && seats.length === 0 && (
        <div className="bg-panel border border-border rounded-lg p-5 text-sm text-muted">
          Nothing to do right now. When the network draws you for a check, it shows up here.
        </div>
      )}

      {seats.length > 0 && (
        <ul className="space-y-3">
          {seats.map((s) => (
            <li key={`${s.subject}-${s.seat}`} className="bg-panel border border-border rounded-lg p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold text-white">{CHECK_KIND_TEXT[s.kind]}</span>
                {s.deadline !== null && <span className="text-xs text-gold">Due {whenText(s.deadline)}</span>}
              </div>
              {s.kind === 'pair' ? (
                <>
                  <div className="text-xs space-y-2">
                    <div>
                      <div className="text-muted">Meet this person</div>
                      <AccountLabel id={s.personId} />
                    </div>
                    {s.otherId && (
                      <div>
                        <div className="text-muted">And this person</div>
                        <AccountLabel id={s.otherId} />
                      </div>
                    )}
                  </div>
                  <p className="text-xs text-muted">
                    These two accounts are flagged as one person with two accounts. Meet each of them in person, one at a time, any time before
                    the deadline. Then say whether they are one person or two.
                  </p>
                </>
              ) : (
                <>
                  <div className="text-xs">
                    <div className="text-muted">Review this person</div>
                    <AccountLabel id={s.personId} />
                  </div>
                  <p className="text-xs text-muted">
                    {s.kind === 'recheck' ? 'This account was flagged and asked for a re-check. ' : ''}
                    Read their vouches, photos and video, then score how sure you are that this is a real, unique person.
                  </p>
                </>
              )}
              <div className="flex flex-wrap gap-2">
                {s.kind === 'pair' ? (
                  <button onClick={() => setPair(s)} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
                    Open the pair check
                  </button>
                ) : (
                  <Link to={`/mining/reviews?panel=${s.subject}`} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
                    Open the review
                  </Link>
                )}
                {s.flagId && (
                  <Link to={`/flags/${s.flagId}`} className="px-4 py-2 rounded-lg border border-border text-sm text-muted hover:text-white">
                    See the flag
                  </Link>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const ANSWER_TEXT: Record<PairVerdictOp['verdict'], string> = {
  two: 'Two different people',
  one: 'The same person',
};

/** A pair check: meet both accounts, then answer one person or two. */
function PairCheck({ seat, me, privateKey, onBack }: { seat: MySeat; me: string; privateKey: string; onBack: () => void }) {
  const [check, setCheck] = useState<Check | null>(null);
  const [meeting, setMeeting] = useState<string | null>(null);
  const [choice, setChoice] = useState<PairVerdictOp['verdict'] | null>(null);
  const [sent, setSent] = useState<PairVerdictOp['verdict'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');

  // Watch the check: the meetings the people's wallets send, and this seat's answer.
  useEffect(() => {
    let live = true;
    const look = () => {
      api.getCheck(seat.subject).then((r) => { if (live) setCheck(r.data); }).catch(() => { /* the next look tries again */ });
    };
    look();
    const t = setInterval(look, 5_000);
    return () => { live = false; clearInterval(t); };
  }, [seat.subject]);

  const people = [seat.personId, ...(seat.otherId ? [seat.otherId] : [])];
  const metAt = (id: string) => check?.meetings.find((m) => m.minerAccountId === me && m.personId === id)?.metAt ?? null;
  const metBoth = people.every((id) => metAt(id) !== null);
  const recorded = check?.seats.find((s) => s.accountId === me)?.verdict ?? null;

  if (meeting) {
    return <MeetInPerson subject={seat.subject} personId={meeting} me={me} privateKey={privateKey} met={metAt(meeting)} onBack={() => setMeeting(null)} />;
  }

  async function send(verdict: PairVerdictOp['verdict']) {
    setProblem('');
    setBusy(true);
    try {
      const domain = await getChainDomain();
      const op = signHumanOp<PairVerdictOp>({ type: 'pair_verdict', accountId: me, subject: seat.subject, verdict, timestamp: nowSec() }, privateKey, domain);
      await api.sendHumanOperation(op);
      setSent(verdict);
      setChoice(null);
    } catch (e) {
      setProblem(sentence(errorText(e, 'Your answer was not sent. Try again.')));
    } finally {
      setBusy(false);
    }
  }

  const answer = recorded ?? sent;

  return (
    <div className="space-y-4">
      <button onClick={onBack} className="text-sm text-teal hover:underline">&larr; Back to my checks</button>
      <h1 className="text-2xl font-bold text-white">Pair check</h1>
      <p className="text-sm text-muted">
        Meet each person in person, one at a time. Each one confirms the meeting on their own wallet. Once you have met both, say whether they
        are one person or two.{seat.deadline !== null ? ` Due ${whenText(seat.deadline)}.` : ''}
      </p>

      <ul className="space-y-3">
        {people.map((id, i) => {
          const at = metAt(id);
          return (
            <li key={id} className="bg-panel border border-border rounded-lg p-4 space-y-2">
              <div className="text-xs text-muted">{i === 0 ? 'First person' : 'Second person'}</div>
              <AccountLabel id={id} />
              {at !== null ? (
                <p className="text-sm text-teal">Met, signed at {clockText(at)}.</p>
              ) : (
                <button onClick={() => setMeeting(id)} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
                  Meet this person
                </button>
              )}
            </li>
          );
        })}
      </ul>

      <div className="bg-panel border border-border rounded-lg p-4 space-y-3">
        <div className="text-sm font-semibold text-white">Your answer</div>
        {answer ? (
          <div role="status" className="text-sm text-teal">
            {recorded ? `On the network: ${ANSWER_TEXT[recorded]}.` : `Sent: ${ANSWER_TEXT[answer]}. It counts once a block carries it, usually within a minute.`}
          </div>
        ) : !metBoth ? (
          <p className="text-sm text-muted">Meet both people first. Your answer opens once both meetings are on the network.</p>
        ) : choice ? (
          <div className="space-y-3">
            <p className="text-sm text-white">You are saying: {ANSWER_TEXT[choice]}. You cannot change it once it is sent.</p>
            <div className="flex flex-wrap gap-2">
              <button disabled={busy} onClick={() => void send(choice)} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark disabled:opacity-50">
                Send my answer
              </button>
              <button disabled={busy} onClick={() => setChoice(null)} className="px-4 py-2 rounded-lg border border-border text-sm text-muted hover:text-white">
                Back
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted">Were these two different people, or the same person both times?</p>
            <div className="flex flex-wrap gap-2">
              <button onClick={() => setChoice('two')} className="px-4 py-2 rounded-lg border border-border text-sm text-white hover:border-teal">
                {ANSWER_TEXT.two}
              </button>
              <button onClick={() => setChoice('one')} className="px-4 py-2 rounded-lg border border-border text-sm text-white hover:border-teal">
                {ANSWER_TEXT.one}
              </button>
            </div>
          </div>
        )}
        {problem && <ErrorBox message={problem} />}
      </div>
    </div>
  );
}

/** Sign a meeting with one person at this moment and show it as a code for their wallet. */
function MeetInPerson({ subject, personId, me, privateKey, met, onBack }: {
  subject: string;
  personId: string;
  me: string;
  privateKey: string;
  /** When the meeting landed, once the person's wallet has sent it. */
  met: number | null;
  onBack: () => void;
}) {
  const [now, setNow] = useState(nowSec);
  const [signed, setSigned] = useState<{ op: MeetingAttestOp; code: string } | null>(null);
  const [problem, setProblem] = useState('');

  useEffect(() => {
    const t = setInterval(() => setNow(nowSec()), 1000);
    return () => clearInterval(t);
  }, []);

  async function sign() {
    setProblem('');
    try {
      const domain = await getChainDomain();
      const op = signMeeting({ accountId: me, subject, personId, timestamp: nowSec() }, privateKey, domain);
      setSigned({ op, code: encodeMeetingCode(op, domain) });
    } catch {
      setProblem('Could not reach the node to sign the meeting. Check it is running and try again.');
    }
  }

  const left = signed ? signed.op.timestamp + MEETING_CODE_LIFETIME_SEC - now : 0;

  return (
    <div className="space-y-4">
      <button onClick={onBack} className="text-sm text-teal hover:underline">&larr; Back to the pair check</button>
      <h1 className="text-2xl font-bold text-white">Meet in person</h1>
      <div className="bg-panel border border-border rounded-lg p-4 space-y-2 text-sm">
        <div className="text-xs text-muted">The person you meet</div>
        <AccountLabel id={personId} />
        <p className="text-xs text-muted">Sign only when you are with this person. Meet the other person separately.</p>
        <div className="text-xs text-muted">This computer&apos;s clock: <span className="text-white tabular-nums">{clockText(now)}</span></div>
      </div>

      {met !== null ? (
        <div role="status" className="bg-teal/10 border border-teal/40 rounded-lg p-4 text-sm text-teal">
          The meeting is on the network, signed at {clockText(met)}. Thank you.
        </div>
      ) : signed ? (
        <div className="bg-panel border border-border rounded-lg p-4 space-y-3">
          <p className="text-sm text-white">Signed at {clockText(signed.op.timestamp)}.</p>
          <p className="text-sm text-muted">
            On their wallet they open <span className="text-white">Prove Human</span>, then <span className="text-white">Confirm a meeting</span>, and scan
            this code. Their wallet signs it too and sends it.
          </p>
          {left > 0 ? (
            <>
              <CodeDisplay code={signed.code} label="Meeting code" />
              <p className="text-xs text-muted">Their wallet takes this code for {left <= 60 ? `${Math.max(1, left)} more seconds` : `${Math.ceil(left / 60)} more minutes`}.</p>
            </>
          ) : (
            <p className="text-sm text-gold">This code has run out. Sign again when you are with them.</p>
          )}
          <button onClick={() => void sign()} className="px-4 py-2 rounded-lg border border-border text-sm text-muted hover:text-white">
            Sign again now
          </button>
        </div>
      ) : (
        <button onClick={() => void sign()} className="px-5 py-2.5 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
          Sign the meeting now
        </button>
      )}
      {problem && <ErrorBox message={problem} />}
    </div>
  );
}
