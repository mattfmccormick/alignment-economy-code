// One flag: what it says, its deposit and dates, how it ended, and each check
// with the miners the network drew for it. The flagger can take it back; the
// flagged account can ask for a re-check.

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api } from '../lib/api';
import { loadWallet } from '../lib/keys';
import { displayPoints } from '../lib/formatting';
import { flagKindText, loadFlagNote, reasonText, sendFlagWithdraw, SENT_TEXT, useHumanAccount, useHumanStatus } from '../lib/human';
import { checkAsked, flagStatusMeaning, isLive, pausedIds, whenText, type FlagDetail as FlagDetailData } from '../lib/human-ops';
import { AccountName } from '../components/AccountName';
import { CheckCard, FlagStatusBadge } from '../components/human/HumanParts';
import { RecheckCard } from '../components/human/RecheckCard';

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-[11px] text-gray-500">{label}</p>
      <div className="text-sm text-white">{children}</div>
    </div>
  );
}

export function FlagDetail() {
  const { id = '' } = useParams();
  const wallet = loadWallet();
  const me = wallet?.accountId ?? '';
  const { status, active } = useHumanStatus();
  const { account, refresh: refreshAccount } = useHumanAccount(me || null, active);
  const [detail, setDetail] = useState<FlagDetailData | null>(null);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');

  // Read the flag now, and again every so often; `reload` reads it at once.
  // A flag just sent shows up with the next block: look often until it does.
  const [round, setRound] = useState(0);
  const reload = useCallback(() => setRound((n) => n + 1), []);
  const found = detail !== null;
  useEffect(() => {
    let live = true;
    const look = () => {
      api
        .getFlag(id)
        .then((r) => {
          if (!live) return;
          if (r.success) {
            setDetail(r.data);
            setError('');
          } else {
            setError(r.error?.code === 'NOT_FOUND' ? 'Waiting for this flag. A new flag shows up once a block carries it, usually within 10 seconds.' : r.error?.message || 'Could not load the flag.');
          }
        })
        .catch(() => { if (live) setError('Could not reach the node. Check it is running and try again.'); });
    };
    look();
    const t = setInterval(look, found ? 15_000 : 4_000);
    return () => { live = false; clearInterval(t); };
  }, [id, found, round]);

  if (error && !detail) {
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Flag</h2>
        <p role="alert" className="text-sm text-gray-300">{error}</p>
      </div>
    );
  }
  if (!detail) return <div className="p-4 text-sm text-gray-500">Loading the flag...</div>;

  const f = detail.flag;
  const note = loadFlagNote(f.evidenceHash);
  const iFiled = f.flaggerId === me;
  const named = f.targetId === me || f.otherId === me;
  const checks = detail.checks.filter((c) => c !== null);

  async function takeBack() {
    if (!wallet) return;
    setBusy(true);
    setActionError('');
    const res = await sendFlagWithdraw(wallet, f.id);
    setBusy(false);
    setConfirming(false);
    if (res.success) {
      setNotice(SENT_TEXT);
      setTimeout(reload, 12_000);
    } else {
      setActionError(reasonText(res.error, 'The flag was not taken back. Try again.'));
    }
  }

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-start justify-between gap-2">
        <h2 className="text-xl font-serif text-white">{flagKindText(f)}</h2>
        <FlagStatusBadge status={f.status} />
      </div>
      <p className="text-sm text-gray-300">{flagStatusMeaning(f)}</p>

      {named && isLive(f) && status && account && (
        <RecheckCard flag={f} detail={detail} settings={status.settings} pending={account.pending} showFlagLink={false} onSent={() => void refreshAccount()} />
      )}

      <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-3">
        <Row label={f.kind === 'pair' ? `Newer account${pausedIds(f).includes(f.targetId) ? ' (paused)' : ''}` : 'Flagged account'}><AccountName id={f.targetId} /></Row>
        {f.otherId && <Row label={`Older account, said to be the same person${pausedIds(f).includes(f.otherId!) ? ' (paused)' : ''}`}><AccountName id={f.otherId} /></Row>}
        <Row label="Filed by"><AccountName id={f.flaggerId} /></Row>
        <Row label="Deposit">{displayPoints(f.deposit)} earned points</Row>
        <Row label="Opened">{whenText(f.openedAt)}</Row>
        {f.status === 'open' && <Row label="Answer by">{whenText(f.respondBy)}</Row>}
        {f.settledAt !== null && <Row label={f.status === 'withdrawn' ? 'Ended' : 'Decided'}>{whenText(f.settledAt)}</Row>}
        {f.clearedAt !== null && <Row label="Cleared">{whenText(f.clearedAt)}</Row>}
        {f.outcome && <Row label="Outcome">{reasonText({ message: f.outcome }, '')}</Row>}
        <Row label="Fingerprint of what the flagger saw">
          <p className="font-mono text-xs break-all text-gray-300">{f.evidenceHash}</p>
          <p className="text-[11px] text-gray-500 mt-1">Only this fingerprint is on the network. Anyone given the note can check it matches.</p>
        </Row>
        {note !== null && (
          <Row label="Your note (kept on this device)">
            <p className="text-sm text-gray-200 whitespace-pre-wrap break-words">{note}</p>
          </Row>
        )}
      </div>

      <section className="space-y-2">
        <h3 className="text-sm font-medium text-gray-300">Checks</h3>
        {checks.length === 0 ? (
          <p className="text-sm text-gray-500 bg-navy rounded-xl p-4 border border-navy-light">
            No {f.kind === 'pair' ? 'pair check' : 're-check'} has been asked for yet.
          </p>
        ) : (
          checks.map((c) => <CheckCard key={c.draw.subject} check={c} />)
        )}
      </section>

      {notice && <p role="status" className="text-sm text-teal">{notice}</p>}
      {actionError && <p role="alert" className="text-sm text-red-400">{actionError}</p>}

      {iFiled && f.status === 'open' && !notice && checkAsked(detail) && (
        <p className="text-xs text-gray-400">A check of this flag has been asked for, so it can no longer be taken back. It ends by the check, or at its deadline.</p>
      )}
      {iFiled && f.status === 'open' && !notice && !checkAsked(detail) && (
        confirming ? (
          <div className="bg-navy rounded-xl p-4 border border-gold/40 space-y-3">
            <p className="text-sm text-gold">Take back this flag?</p>
            <p className="text-xs text-gray-300">
              The pause on the account lifts. Your deposit of {displayPoints(f.deposit)} earned points goes to{' '}
              {f.kind === 'pair' ? 'the paused account (half; the other half is burned),' : 'the flagged account,'} for their trouble. You cannot flag this account again for a while.
            </p>
            <div className="flex gap-2">
              <button onClick={() => setConfirming(false)} disabled={busy} className="flex-1 py-2.5 rounded-xl border border-navy-light text-sm text-gray-300 hover:text-white">
                Keep the flag
              </button>
              <button onClick={takeBack} disabled={busy} className="flex-1 py-2.5 bg-red-500/10 border border-red-500/40 text-red-400 rounded-xl text-sm font-medium disabled:opacity-50">
                {busy ? 'Taking back...' : 'Yes, take it back'}
              </button>
            </div>
          </div>
        ) : (
          <button onClick={() => setConfirming(true)} className="w-full py-3 rounded-xl border border-gold/40 text-sm text-gold hover:bg-gold/10">
            Take back
          </button>
        )
      )}
    </div>
  );
}
