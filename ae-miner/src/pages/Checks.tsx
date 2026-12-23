// My checks (proof-of-human rules): the seats the network drew this miner for.
// A review or re-check opens the scoring screen for that review. A pair check
// is a meeting in person: "Meet in person" signs the meeting at that moment and
// shows it as a code for the person to countersign on their wallet.

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, getChainDomain } from '../lib/api';
import { loadMinerWallet } from '../lib/keys';
import { useHumanAccount, useHumanStatus } from '../lib/human';
import {
  CHECK_KIND_TEXT,
  DRAW_DELAY_TEXT,
  MEETING_CODE_LIFETIME_SEC,
  encodeMeetingCode,
  signMeeting,
  whenText,
  type Check,
  type MeetingAttestOp,
  type MySeat,
} from '../lib/human-ops';
import { AccountLabel } from '../components/AccountLabel';
import { CodeDisplay } from '../components/human/HumanParts';
import { ErrorBox } from '../components/insights/InsightParts';

const nowSec = () => Math.floor(Date.now() / 1000);

function clockText(sec: number): string {
  return new Date(sec * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

export default function Checks() {
  const wallet = loadMinerWallet();
  const { loaded, status, active } = useHumanStatus();
  const { account, error, refresh } = useHumanAccount(wallet?.accountId ?? null, active);
  const [meeting, setMeeting] = useState<MySeat | null>(null);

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
          <Link to="/verify" className="text-teal hover:underline">Verify</Link> page.
        </p>
      </div>
    );
  }

  if (meeting && wallet && status) {
    return <MeetInPerson seat={meeting} me={wallet.accountId} privateKey={wallet.privateKey} sameMomentSeconds={status.settings.sameMomentSeconds} onBack={() => setMeeting(null)} />;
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
              <div className="text-xs">
                <div className="text-muted">{s.kind === 'pair' ? 'Meet this person' : 'Review this person'}</div>
                <AccountLabel id={s.personId} />
              </div>
              {s.kind === 'pair' ? (
                <p className="text-xs text-muted">
                  This person&apos;s account is flagged as the same person as another account. Another miner meets the other account. Both of
                  you must sign within {status?.settings.sameMomentSeconds ?? 60} seconds of each other, so agree the exact time with the
                  people you meet and with the other miner.
                </p>
              ) : (
                <p className="text-xs text-muted">
                  {s.kind === 'recheck' ? 'This account was flagged and asked for a re-check. ' : ''}
                  Read their vouches, photos and video, then score how sure you are that this is a real, unique person.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {s.kind === 'pair' ? (
                  <button onClick={() => setMeeting(s)} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
                    Meet in person
                  </button>
                ) : (
                  <Link to={`/verify?panel=${s.subject}`} className="px-4 py-2 rounded-lg bg-teal text-white text-sm font-medium hover:bg-teal-dark">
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

/** Sign a meeting at this moment and show it as a code for the person's wallet. */
function MeetInPerson({ seat, me, privateKey, sameMomentSeconds, onBack }: {
  seat: MySeat;
  me: string;
  privateKey: string;
  sameMomentSeconds: number;
  onBack: () => void;
}) {
  const [now, setNow] = useState(nowSec);
  const [signed, setSigned] = useState<{ op: MeetingAttestOp; code: string } | null>(null);
  const [problem, setProblem] = useState('');
  const [check, setCheck] = useState<Check | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(nowSec()), 1000);
    return () => clearInterval(t);
  }, []);

  // Watch for the meeting to land (the person's wallet sends it).
  useEffect(() => {
    if (!signed) return;
    let live = true;
    const look = () => {
      api.getCheck(seat.subject).then((r) => { if (live) setCheck(r.data); }).catch(() => { /* the next look tries again */ });
    };
    look();
    const t = setInterval(look, 5_000);
    return () => { live = false; clearInterval(t); };
  }, [signed, seat.subject]);

  async function sign() {
    setProblem('');
    try {
      const domain = await getChainDomain();
      const op = signMeeting({ accountId: me, subject: seat.subject, personId: seat.personId, timestamp: nowSec() }, privateKey, domain);
      setSigned({ op, code: encodeMeetingCode(op, domain) });
    } catch {
      setProblem('Could not reach the node to sign the meeting. Check it is running and try again.');
    }
  }

  const met = check?.meetings.find((m) => m.minerAccountId === me) ?? null;
  const left = signed ? signed.op.timestamp + MEETING_CODE_LIFETIME_SEC - now : 0;

  return (
    <div className="space-y-4">
      <button onClick={onBack} className="text-sm text-teal hover:underline">&larr; Back to my checks</button>
      <h1 className="text-2xl font-bold text-white">Meet in person</h1>
      <div className="bg-panel border border-border rounded-lg p-4 space-y-2 text-sm">
        <div className="text-xs text-muted">The person you meet</div>
        <AccountLabel id={seat.personId} />
        <p className="text-xs text-muted">
          Both miners of a pair check must sign within {sameMomentSeconds} seconds of each other, so agree the time with the people you meet and
          with the other miner. Sign only when you are with this person.
        </p>
        <div className="text-xs text-muted">This computer&apos;s clock: <span className="text-white tabular-nums">{clockText(now)}</span></div>
      </div>

      {met ? (
        <div role="status" className="bg-teal/10 border border-teal/40 rounded-lg p-4 text-sm text-teal">
          The meeting is on the network, signed at {clockText(met.metAt)}. Thank you.
        </div>
      ) : signed ? (
        <div className="bg-panel border border-border rounded-lg p-4 space-y-3">
          <p className="text-sm text-white">Signed at {clockText(signed.op.timestamp)}.</p>
          <p className="text-sm text-muted">
            On their wallet they open <span className="text-white">More</span>, then <span className="text-white">Confirm a meeting</span>, and scan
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
