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
  pausedIds,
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
  const paused = pausedIds(flag).includes(me);
  // For a pair flag, the other account it names.
  const partner = flag.targetId === me ? flag.otherId ?? '' : flag.targetId;
  const partnerPaused = pausedIds(flag).includes(partner);
  const now = nowSec();
  const running = checkRunning(detail);
  const drawing = (detail?.checks ?? []).some((c) => c !== null && c.draw.status === 'drawing');
  const waiting = sent || pending.some((p) => p.type === 'recheck_request');
  const retry = retryAt(flag, settings);
  const mustWait = retry !== null && retry > now;
  const tooLate = flag.status === 'open' && now > flag.respondBy;
  // On a pair flag only the paused account asks: the free one has nothing to clear.
  const canAsk = !running && !waiting && !mustWait && !tooLate && (!pair || paused);
  const ask = pair ? 'Ask for a pair check' : 'Ask for a re-check';
  const seatHours = pair ? settings.pairCheckHours : settings.recheckSeatHours;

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
            <>Someone flagged this account and account <NameText id={partner} /> as one person with two accounts. </>
          ) : (
            <>Someone flagged this account, saying it may not be a real, unique person. </>
          )}
          Daily points are paused until a {pair ? 'pair check' : 're-check'} passes. You can still send the earned points you have.
        </p>
      ) : (
        <p className="text-xs text-gray-300">
          Someone says this account and account <NameText id={partner} /> belong to one person.{' '}
          {partnerPaused ? 'That account\'s daily points are paused, not yours. ' : ''}The paused account can ask for a pair check. If it does,
          meet the miners it draws: if you stay away from them while the other account meets them, yours are paused.
        </p>
      )}

      {pair ? (
        <>
        <p className="text-xs text-gray-400">
          In a pair check the network picks miners {DRAW_DELAY_TEXT} after you ask. Within {seatHours} hours each of them meets both
          accounts in person, one at a time, then says whether they are one person or two. If most say two people, the pause lifts. If
          most say one person, the newer account stays paused. An account that stays away from most of the miners while the other one
          meets them is paused. When a miner shows you a meeting code, open <Link to="/meeting" className="text-teal">Confirm a meeting</Link>.
        </p>
        <p className="text-xs text-gray-400">
          Are both accounts yours? Then <Link to="/close-account" className="text-teal">close the newer one</Link> instead, signing with both.
        </p>
        </>
      ) : (
        <p className="text-xs text-gray-400">
          In a re-check the network picks miners {DRAW_DELAY_TEXT} after you ask, and they have {seatHours} hours to score you. A score of{' '}
          {settings.passMark} or more lifts the pause. To give them photos or a video, add them on the{' '}
          <Link to="/verify" className="text-teal">Prove Human</Link> page and ask from there instead.
        </p>
      )}

      {flag.status === 'open' && !tooLate && (
        <p className="text-xs text-white">
          {mustWait && retry! >= flag.respondBy ? (
            <>
              Another check cannot be asked for before the time to answer this flag ends, on {whenText(flag.respondBy)}. Then the pause stays,
              the person who flagged you gets their deposit back, and you can ask again after a wait.
            </>
          ) : (
            <>
              {mustWait ? `The next check can be asked for after ${whenText(retry!)}. ` : ''}Ask by {whenText(flag.respondBy)}. If none passes
              by then, the pause stays and the person who flagged you gets their deposit back.
            </>
          )}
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
