// What a flagged account sees: its daily points are paused, what it can still
// do, and the button to ask for a re-check (or, for a same-person flag, a pair
// check). Shown on the home screen and on the flag's own page.

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { NameText } from '../AccountName';
import { loadWallet } from '../../lib/keys';
import { reasonText, sendRecheckRequest, SENT_TEXT } from '../../lib/human';
import {
  DRAW_DELAY_TEXT,
  checkRunning,
  retryAt,
  whenText,
  type Flag,
  type FlagDetail,
  type HumanAccount,
  type HumanSettings,
} from '../../lib/human-ops';

const nowSec = () => Math.floor(Date.now() / 1000);

export function RecheckCard({
  flag,
  detail,
  settings,
  pending,
  showFlagLink = true,
  onSent,
}: {
  flag: Flag;
  detail: FlagDetail | null;
  settings: HumanSettings;
  pending: HumanAccount['pending'];
  showFlagLink?: boolean;
  onSent?: () => void;
}) {
  const wallet = loadWallet();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  if (!wallet) return null;
  const me = wallet.accountId;
  const pair = flag.kind === 'pair';
  const paused = flag.targetId === me;
  const now = nowSec();
  const running = checkRunning(detail);
  const drawing = (detail?.checks ?? []).some((c) => c !== null && c.draw.status === 'drawing');
  const waiting = sent || pending.some((p) => p.type === 'recheck_request');
  const retry = retryAt(flag, settings);
  const mustWait = retry !== null && retry > now;
  const tooLate = flag.status === 'open' && now > flag.respondBy;
  const canAsk = !running && !waiting && !mustWait && !tooLate;
  const ask = pair ? 'Ask for a pair check' : 'Ask for a re-check';
  const seatHours = settings.recheckSeatHours;

  async function send() {
    if (!wallet) return;
    setBusy(true);
    setError('');
    const res = await sendRecheckRequest(wallet, flag.id);
    setBusy(false);
    if (res.success) {
      setSent(true);
      onSent?.();
    } else {
      setError(reasonText(res.error, 'The request was not sent. Try again.'));
    }
  }

  return (
    <div role="status" className="bg-gold/10 rounded-xl p-4 border border-gold/40 space-y-2">
      <p className="text-sm font-medium text-gold">
        {paused ? 'Your daily points are paused' : 'Your account is named in a same-person flag'}
      </p>
      {paused ? (
        <p className="text-xs text-gray-300">
          {pair ? (
            <>Someone flagged this account as a second account of the same person as account <NameText id={flag.otherId ?? ''} />. </>
          ) : (
            <>Someone flagged this account, saying it may not be a real, unique person. </>
          )}
          Daily points are paused until a {pair ? 'pair check' : 're-check'} passes. You can still send the earned points you have.
        </p>
      ) : (
        <p className="text-xs text-gray-300">
          Someone says this account and account <NameText id={flag.targetId} /> belong to one person. That account&apos;s daily points are
          paused, not yours. Either account can ask for a pair check. If that account comes to one and yours never does by{' '}
          {whenText(flag.respondBy)}, yours is paused instead.
        </p>
      )}

      {pair ? (
        <p className="text-xs text-gray-400">
          In a pair check the network picks two different miners, one for each account, {DRAW_DELAY_TEXT} after you ask. Each
          account&apos;s owner meets their miner in person within {seatHours} hours, and the two meetings must be signed within{' '}
          {settings.sameMomentSeconds} seconds of each other, so two people have to be in two places at once. When your miner shows you a
          meeting code, open <Link to="/meeting" className="text-teal">Confirm a meeting</Link>.
        </p>
      ) : (
        <p className="text-xs text-gray-400">
          In a re-check the network picks miners {DRAW_DELAY_TEXT} after you ask, and they have {seatHours} hours to score you. A score of{' '}
          {settings.passMark} or more lifts the pause. To give them photos or a video, add them on the{' '}
          <Link to="/verify" className="text-teal">Prove Human</Link> page and ask from there instead.
        </p>
      )}

      {flag.status === 'open' && !tooLate && (
        <p className="text-xs text-white">
          Ask by {whenText(flag.respondBy)}. If none passes by then, the pause stays and the person who flagged you gets their deposit back.
        </p>
      )}
      {flag.status === 'failed' && (
        <p className="text-xs text-white">
          {mustWait
            ? `A ${pair ? 'pair check' : 're-check'} did not pass, or no answer came in time. You can ask again after ${whenText(retry!)}.`
            : `A ${pair ? 'pair check' : 're-check'} did not pass, or no answer came in time. The pause stays until a later one passes. You can ask again now.`}
        </p>
      )}
      {tooLate && <p className="text-xs text-white">The time to answer has passed. The network is closing this flag.</p>}

      {running && (
        <p className="text-xs text-teal">
          {drawing ? `A check is starting. The network picks the miners ${DRAW_DELAY_TEXT} after the request.` : 'A check is under way.'}
          {showFlagLink && ' See the flag for who was picked.'}
        </p>
      )}
      {!running && waiting && <p className="text-xs text-teal">{sent ? SENT_TEXT : 'Your request is waiting for the next block.'}</p>}
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}

      <div className="flex flex-wrap gap-2 pt-1">
        {canAsk && (
          <button
            onClick={send}
            disabled={busy}
            className="px-4 py-2 bg-teal text-white rounded-lg text-xs font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
          >
            {busy ? 'Sending...' : ask}
          </button>
        )}
        {showFlagLink && (
          <Link to={`/flags/${flag.id}`} className="px-4 py-2 rounded-lg border border-gold/40 text-xs text-gold hover:bg-gold/10">
            See the flag
          </Link>
        )}
      </div>
    </div>
  );
}
