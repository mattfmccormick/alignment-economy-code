// One flag: what it says, its deposit and dates, how it ended, and each check
// with the miners the network drew for it. The miner who filed it can take it
// back.

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { api, ApiError, errorText } from '../lib/api';
import { loadMinerWallet } from '../lib/keys';
import { displayPoints } from '../lib/formatting';
import { flagKindText, loadFlagNote, sendFlagWithdraw, sentence, SENT_TEXT } from '../lib/human';
import { checkAsked, flagStatusMeaning, pausedIds, whenText, type FlagDetail as FlagDetailData } from '../lib/human-ops';
import { AccountLabel } from '../components/AccountLabel';
import { CheckCard, FlagStatusBadge } from '../components/human/HumanParts';
import { BackLink, ErrorBox, Loading } from '../components/insights/InsightParts';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="text-sm">
      <div className="text-xs text-muted">{label}</div>
      <div className="text-white">{children}</div>
    </div>
  );
}

export default function FlagDetail() {
  const { id = '' } = useParams();
  const wallet = loadMinerWallet();
  const [detail, setDetail] = useState<FlagDetailData | null>(null);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await api.getFlag(id);
      setDetail(r.data);
      setError('');
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 404
          ? 'Waiting for this flag. A new flag shows up once a block carries it, usually within 10 seconds.'
          : errorText(e, 'Could not load the flag.'),
      );
    }
  }, [id]);

  const found = detail !== null;
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), found ? 15_000 : 4_000);
    return () => clearInterval(t);
  }, [load, found]);

  if (!detail) {
    return (
      <div className="space-y-4">
        <BackLink to="/flags" label="Back to flags" />
        {error ? <p className="text-sm text-muted">{error}</p> : <Loading what="the flag" />}
      </div>
    );
  }

  const f = detail.flag;
  const note = loadFlagNote(f.evidenceHash);
  const iFiled = f.flaggerId === wallet?.accountId;
  const checks = detail.checks.filter((c) => c !== null);

  async function takeBack() {
    if (!wallet) return;
    setBusy(true);
    setActionError('');
    try {
      await sendFlagWithdraw(wallet, f.id);
      setNotice(SENT_TEXT);
      setTimeout(() => void load(), 12_000);
    } catch (e) {
      setActionError(sentence(errorText(e, 'The flag was not taken back. Try again.')));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <div className="space-y-4">
      <BackLink to="/flags" label="Back to flags" />
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-white">{flagKindText(f)}</h1>
        <FlagStatusBadge status={f.status} />
      </div>
      <p className="text-sm text-muted">{flagStatusMeaning(f)}</p>

      <section className="bg-panel border border-border rounded-lg p-4 grid gap-4 md:grid-cols-2">
        <Row label={f.kind === 'pair' ? `Newer account${pausedIds(f).includes(f.targetId) ? ' (paused)' : ''}` : 'Flagged account'}><AccountLabel id={f.targetId} /></Row>
        {f.otherId && <Row label={`Older account, said to be the same person${pausedIds(f).includes(f.otherId!) ? ' (paused)' : ''}`}><AccountLabel id={f.otherId} /></Row>}
        <Row label="Filed by"><AccountLabel id={f.flaggerId} /></Row>
        <Row label="Deposit">{displayPoints(f.deposit)} earned points</Row>
        <Row label="Opened">{whenText(f.openedAt)}</Row>
        {f.status === 'open' && <Row label="Answer by">{whenText(f.respondBy)}</Row>}
        {f.settledAt !== null && <Row label={f.status === 'withdrawn' ? 'Ended' : 'Decided'}>{whenText(f.settledAt)}</Row>}
        {f.clearedAt !== null && <Row label="Cleared">{whenText(f.clearedAt)}</Row>}
        {f.outcome && <Row label="Outcome">{sentence(f.outcome)}</Row>}
        <div className="md:col-span-2">
          <Row label="Fingerprint of what the flagger saw">
            <span className="font-mono text-xs break-all">{f.evidenceHash}</span>
          </Row>
          <p className="text-xs text-muted mt-1">Only this fingerprint is on the network. Anyone given the note can check it matches.</p>
        </div>
        {note !== null && (
          <div className="md:col-span-2">
            <Row label="Your note (kept on this computer)">
              <span className="whitespace-pre-wrap break-words">{note}</span>
            </Row>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-white">Checks</h2>
        {checks.length === 0 ? (
          <div className="bg-panel border border-border rounded-lg p-4 text-sm text-muted">
            The flagged account has not asked for a {f.kind === 'pair' ? 'pair check' : 're-check'} yet.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {checks.map((c) => <CheckCard key={c.draw.subject} check={c} />)}
          </div>
        )}
      </section>

      {notice && <p role="status" className="text-sm text-teal">{notice}</p>}
      {actionError && <ErrorBox message={actionError} />}

      {iFiled && f.status === 'open' && !notice && checkAsked(detail) && (
        <p className="text-sm text-muted">A check of this flag has been asked for, so it can no longer be taken back. It ends by the check, or at its deadline.</p>
      )}
      {iFiled && f.status === 'open' && !notice && !checkAsked(detail) && (
        confirming ? (
          <div className="bg-panel border border-gold/40 rounded-lg p-4 space-y-3">
            <p className="text-sm text-gold">Take back this flag?</p>
            <p className="text-sm text-muted">
              The pause on the account lifts. Your deposit of {displayPoints(f.deposit)} earned points goes to{' '}
              {f.kind === 'pair' ? 'the paused account (half; the other half is burned),' : 'the flagged account,'} for their trouble. You cannot flag this account again for a while.
            </p>
            <div className="flex gap-2">
              <button onClick={() => setConfirming(false)} disabled={busy} className="px-4 py-2 rounded-lg border border-border text-sm text-muted hover:text-white">
                Keep the flag
              </button>
              <button onClick={takeBack} disabled={busy} className="px-4 py-2 rounded-lg bg-red/10 border border-red/20 text-red text-sm font-medium disabled:opacity-50">
                {busy ? 'Taking back...' : 'Yes, take it back'}
              </button>
            </div>
          </div>
        ) : (
          <button onClick={() => setConfirming(true)} className="px-4 py-2 rounded-lg border border-gold/40 text-sm text-gold hover:bg-gold/10">
            Take back
          </button>
        )
      )}
    </div>
  );
}
