// Court (miner side). A miner meets the court in two seats: as a juror drawn
// to decide a case, and as a challenger who filed one. Each card carries the
// case's tracker, full account IDs and the claim in plain words; voting,
// evidence and withdrawing all happen on the case page, where both sides'
// evidence is in view. Every action is a court operation signed on this
// device; it lands in the next block, so the page says "sent" and refreshes.

import { useState, useEffect, useCallback, type ChangeEvent } from 'react';
import { AccountLabel } from '../../components/AccountLabel';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { strictApi as api, errorText, type JuryAssignment, type MyCase } from '../../lib/api';
import { loadWallet } from '../../lib/keys';
import { displayPoints } from '../../lib/formatting';
import { hashFileSHA256 } from '../../lib/hash';
import { wsClient } from '../../lib/websocket';
import { caseProgress, caseVerdict, claimText, minerCourtSteps, stakeNote, whereLabel } from '../../lib/courtSteps';

/** The tracker's labels in a miner's words (the labels never change with the settings). */
const MINER_STEPS = minerCourtSteps();
import { percentText, pointsText, shareText } from '../../lib/courtParams';
import { useCourtParams } from '../../lib/useCourtParams';
import { CaseTracker } from '../../components/court/CaseTracker';
import { AllCases } from '../../components/court/AllCases';
import { useHumanStatus } from '../../lib/human';
import { dayText } from '../../lib/human-ops';

type Tab = 'jury' | 'cases' | 'all' | 'file';
const TABS: Tab[] = ['jury', 'cases', 'all', 'file'];

// The tab you were on, so "Back to court" from a case returns to it.
const TAB_KEY = 'ae-miner-court-tab';
function lastTab(): Tab {
  try {
    const t = sessionStorage.getItem(TAB_KEY);
    return TABS.includes(t as Tab) ? (t as Tab) : 'jury';
  } catch {
    return 'jury';
  }
}
function rememberTab(t: Tab): void {
  try { sessionStorage.setItem(TAB_KEY, t); } catch { /* private mode: no memory, no harm */ }
}
type PendingFile = { key: string; name: string; hash: string | null };

function shortDate(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

export default function Court() {
  const p = useCourtParams();
  // After the switch to the proof-of-human rules the court takes no new cases
  // (flags replace it); the ones filed before it finish under the old rules.
  const human = useHumanStatus();
  // The All Accounts page sends ?challenge=<account ID> to open the form with
  // that account filled in.
  const [searchParams] = useSearchParams();
  const challengeId = (searchParams.get('challenge') ?? '').trim();
  const [tab, setTabState] = useState<Tab>(challengeId ? 'file' : lastTab());
  const setTab = (t: Tab) => { setTabState(t); rememberTab(t); };
  const [caseCount, setCaseCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [assignments, setAssignments] = useState<JuryAssignment[]>([]);
  const [myCases, setMyCases] = useState<MyCase[]>([]);

  // File-challenge form state
  const [defendantId, setDefendantId] = useState(challengeId);
  const [caseType, setCaseType] = useState<'not_human' | 'duplicate_account'>('not_human');
  const [counterpartId, setCounterpartId] = useState('');
  const [stakePercent, setStakePercent] = useState(5);
  const [openingArgument, setOpeningArgument] = useState('');
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [filing, setFiling] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    const wallet = loadWallet();
    if (!wallet?.accountId) {
      setLoading(false);
      return;
    }
    try {
      const [juryRes, casesRes, allRes] = await Promise.all([
        api.getJuryDuty(wallet.accountId),
        api.getMyCases(wallet.accountId),
        // Only the count for the tab: the page works without it.
        Promise.resolve().then(() => api.listCases({ limit: 1 })).catch(() => null),
      ]);
      if (juryRes.success) setAssignments(juryRes.data);
      if (allRes?.success) setCaseCount(allRes.meta.counts.all);
      if (casesRes.success) setMyCases(casesRes.data.filter((c) => c.role === 'challenger'));
      setError('');
    } catch (e) {
      setError(errorText(e, 'Could not load the court'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const offs = ['jury:called', 'court:verdict', 'court:argument', 'court:trial-demanded', 'court:appeal', 'court:withdrawn'].map((evt) =>
      wsClient.on(evt, () => load()),
    );
    return () => { for (const off of offs) off(); };
  }, [load]);

  async function addFiles(e: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    for (const file of picked) {
      const key = `${file.name}-${file.size}-${Math.random()}`;
      setFiles((fs) => [...fs, { key, name: file.name, hash: null }]);
      try {
        const hash = await hashFileSHA256(file);
        setFiles((fs) => fs.map((f) => (f.key === key ? { ...f, hash } : f)));
      } catch {
        setFiles((fs) => fs.filter((f) => f.key !== key));
        setError(`Could not read ${file.name}`);
      }
    }
  }

  async function fileChallenge() {
    const wallet = loadWallet();
    if (!wallet?.privateKey) return;
    if (!defendantId.trim()) {
      setError("Enter the defendant's account ID");
      return;
    }
    if (caseType === 'duplicate_account' && !counterpartId.trim()) {
      setError('Name the earlier account this one duplicates');
      return;
    }
    setFiling(true);
    setError('');
    try {
      const ready = files.filter((f): f is PendingFile & { hash: string } => f.hash !== null);
      const res = await api.fileChallenge(wallet, {
        defendantId: defendantId.trim(),
        caseType,
        counterpartId: caseType === 'duplicate_account' ? counterpartId.trim() : '',
        stakePercent,
        text: openingArgument.trim(),
        attachments: ready.map((f) => ({ name: f.name, hash: f.hash })),
      });
      if (res.success) {
        setDefendantId('');
        setCounterpartId('');
        setOpeningArgument('');
        setFiles([]);
        setTab('cases');
        setNotice('Challenge sent. It is filed in the next block, usually within a few seconds, and then shows up here.');
        for (const ms of [2500, 6000, 12000]) setTimeout(load, ms);
      } else {
        setError(res.error?.message || 'Failed to file challenge');
      }
    } catch (e) {
      setError(errorText(e, 'The challenge was not filed'));
    } finally {
      setFiling(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-sm text-muted">Loading court data…</p>
      </div>
    );
  }

  // Seats that need this miner now: a vote to seal, or a sealed vote to reveal.
  const needsMe = (a: JuryAssignment) => (a.status === 'voting' && !a.committed) || (a.status === 'revealing' && a.committed && !a.revealed);
  const votesNeeded = assignments.filter(needsMe).length;
  const hashing = files.some((f) => f.hash === null);

  // The All Accounts page's "challenge" link goes to the flag form now.
  if (human.active && challengeId) return <Navigate to={`/flags/new?target=${challengeId}`} replace />;
  const tabs = human.active ? TABS.filter((t) => t !== 'file') : TABS;
  const view: Tab = human.active && tab === 'file' ? 'jury' : tab;

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold text-white">{human.active ? 'Old court cases' : 'Court'}</h1>
      {human.active && (
        <div className="bg-panel border border-border rounded-lg p-4 text-sm text-muted space-y-1">
          <p>
            The court takes no new cases{human.status?.since ? ` since ${dayText(human.status.since)}` : ''}. Cases filed before then finish under
            the old rules, so jurors still vote on them here.
          </p>
          <p>
            To report an account now, <Link to="/flags/new" className="text-teal hover:underline">flag it</Link>.
          </p>
        </div>
      )}

      <div className="flex gap-1 bg-panel border border-border rounded-lg p-1">
        {tabs.map((t) => (
          <button
            key={t}
            onClick={() => { setTab(t); setError(''); setNotice(''); }}
            className={`flex-1 px-2 sm:px-4 py-2.5 rounded-md text-xs sm:text-sm font-medium transition-colors ${
              view === t ? 'bg-teal/10 text-teal' : 'text-muted hover:text-white'
            }`}
          >
            {t === 'jury'
              ? `Jury Duty (${votesNeeded})`
              : t === 'cases'
                ? `Your Cases (${myCases.length})`
                : t === 'all'
                  ? `All Cases${caseCount === null ? '' : ` (${caseCount})`}`
                  : 'File Challenge'}
          </button>
        ))}
      </div>

      {error && <div className="p-3 bg-red/10 border border-red/20 rounded-lg text-sm text-red">{error}</div>}
      {notice && !error && <div className="p-3 bg-teal/10 border border-teal/20 rounded-lg text-sm text-teal">{notice}</div>}

      {view === 'jury' &&
        (assignments.length === 0 ? (
          <div className="bg-panel border border-border rounded-lg p-8 text-center space-y-1">
            <p className="text-sm text-white">No jury duty right now.</p>
            <p className="text-xs text-muted">
              Jurors are drawn at random from miners who are at least {percentText(p.jurorMinPercentHuman)} human and took part in the last 30
              days: kept a computer on duty, reviewed someone or voted on a jury. When you&apos;re drawn, the case shows up here.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {assignments.map((a) => (
              <Link
                key={`${a.caseId}-${a.round}`}
                to={`/mining/court/${a.caseId}`}
                className="block bg-panel border border-border rounded-lg p-4 space-y-3 hover:border-teal/40 transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-gold uppercase tracking-wider">
                    {a.round === 2 ? 'You\u2019re on the appeal jury' : 'You\u2019re on the jury'}
                  </span>
                  <span className="text-[11px] text-teal">{whereLabel(a.status)}</span>
                </div>
                <p className="text-sm text-white">The challenger {claimText(a.caseType)}</p>
                <div className="text-xs">
                  <div className="text-muted mb-0.5">Defendant</div>
                  <AccountLabel id={a.defendantId} />
                </div>
                <CaseTracker progress={caseProgress(a.status)} compact steps={MINER_STEPS} />
                <p className="text-xs text-muted">Your juror stake: {displayPoints(a.stake)} pts</p>
                {a.status === 'voting' && !a.committed ? (
                  <p className="text-xs text-gold">
                    Your sealed vote is needed{a.commitDeadline ? ` by ${shortDate(a.commitDeadline)}` : ''}.
                  </p>
                ) : a.status === 'revealing' && !a.revealed ? (
                  <p className="text-xs text-gold">
                    Reveal your vote{a.revealDeadline ? ` by ${shortDate(a.revealDeadline)}` : ''}, or you lose your stake.
                  </p>
                ) : a.revealed ? (
                  <p className="text-xs text-teal">Your vote is revealed. Waiting for the verdict.</p>
                ) : a.committed ? (
                  <p className="text-xs text-teal">Your vote is sealed. You reveal it once voting closes.</p>
                ) : (
                  <p className="text-xs text-muted">Waiting for the case to reach a vote.</p>
                )}
                <p className="text-xs text-teal">{needsMe(a) ? 'Read both sides and vote →' : 'See the case →'}</p>
              </Link>
            ))}
          </div>
        ))}

      {view === 'cases' &&
        (myCases.length === 0 ? (
          <div className="bg-panel border border-border rounded-lg p-8 text-center space-y-1">
            <p className="text-sm text-white">You haven&apos;t filed any cases.</p>
            <p className="text-xs text-muted">
              {human.active ? 'If you think an account is not a real, unique person, flag it.' : "If you think an account isn't a real, unique person, file a challenge."}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {myCases.map((c) => (
              <Link
                key={c.id}
                to={`/mining/court/${c.id}`}
                className="block bg-panel border border-border rounded-lg p-4 space-y-3 hover:border-teal/40 transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-gold uppercase tracking-wider">You filed this</span>
                  <span className="text-[11px] text-teal">{whereLabel(c.status)}</span>
                </div>
                <p className="text-sm text-white">You say {claimText(c.type).replace(/^says /, '')}</p>
                <div className="text-xs">
                  <div className="text-muted mb-0.5">Defendant</div>
                  <AccountLabel id={c.defendantId} />
                </div>
                <CaseTracker progress={caseProgress(c.status)} compact steps={MINER_STEPS} />
                <p className="text-xs text-muted">
                  You staked {displayPoints(c.challengerStake)} pts {stakeNote(c.challengerStake, c.challengerStakePercent, p.minChallengeStake)}
                </p>
                {caseVerdict(c) && (
                  <p className={`text-sm font-medium ${caseVerdict(c) === 'guilty' ? 'text-red' : 'text-teal'}`}>
                    The jury says: {caseVerdict(c) === 'guilty' ? 'not human' : 'human'}
                  </p>
                )}
                <p className="text-xs text-teal">See the evidence and their side →</p>
              </Link>
            ))}
          </div>
        ))}

      {view === 'all' && <AllCases me={loadWallet()?.accountId ?? null} base="/mining/court" />}

      {view === 'file' && !human.active && (
        <div className="bg-panel border border-border rounded-lg p-6 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-white">File a challenge</h3>
            <p className="text-xs text-muted mt-1 leading-relaxed">
              You stake your own earned points that this account isn&apos;t a real, unique person. Win and you get your stake back plus{' '}
              {percentText(p.bountyPercent)} of their savings. Lose and you lose your stake: {shareText(p.defendantSharePercent)} goes to them, the
              rest is burned. Their earned points freeze the moment the case is filed. A case can only be filed when at least 3 miners
              could sit on its jury. Everything you write here goes on the public chain.
            </p>
          </div>
          <div>
            <label className="block text-xs text-muted mb-1.5">Defendant&apos;s account ID</label>
            <input
              value={defendantId}
              onChange={(e) => setDefendantId(e.target.value)}
              placeholder="Their full account ID"
              className="w-full bg-bg border border-border rounded-lg px-3 py-2.5 text-sm font-mono text-white placeholder-muted focus:outline-none focus:border-teal"
            />
          </div>
          <div>
            <label className="block text-xs text-muted mb-1.5">What are you claiming?</label>
            <select
              value={caseType}
              onChange={(e) => setCaseType(e.target.value as 'not_human' | 'duplicate_account')}
              className="w-full bg-bg border border-border rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-teal"
            >
              <option value="not_human">No real person is behind it (bot or AI)</option>
              <option value="duplicate_account">It&apos;s a second account of someone who already has one</option>
            </select>
          </div>
          {caseType === 'duplicate_account' && (
            <div>
              <label className="block text-xs text-muted mb-1.5">
                Their earlier account <span className="text-muted">(the one that stays open)</span>
              </label>
              <input
                value={counterpartId}
                onChange={(e) => setCounterpartId(e.target.value)}
                placeholder="Full account ID (must have joined before the defendant)"
                className="w-full bg-bg border border-border rounded-lg px-3 py-2.5 text-sm font-mono text-white placeholder-muted focus:outline-none focus:border-teal"
              />
            </div>
          )}
          <div>
            <label className="block text-xs text-muted mb-1.5">Stake: {stakePercent}% of your earned points</label>
            <input type="range" min={1} max={50} value={stakePercent} onChange={(e) => setStakePercent(parseInt(e.target.value))} className="w-full" />
            <p className="text-[11px] text-muted mt-1">Never less than {pointsText(p.minChallengeStake)} points. A higher stake tells the jury you&apos;re more confident.</p>
          </div>
          <div>
            <label className="block text-xs text-muted mb-1.5">
              Your evidence <span className="text-muted">(the defendant and the jury read this)</span>
            </label>
            <textarea
              value={openingArgument}
              onChange={(e) => setOpeningArgument(e.target.value)}
              placeholder="Lay out your evidence: what makes you think this account isn't a real human? Specific behaviors, timing patterns, anything the defendant and the jury should weigh."
              rows={4}
              maxLength={5000}
              className="w-full bg-bg border border-border rounded px-3 py-2 text-sm text-white placeholder-muted focus:outline-none focus:border-teal"
            />
            <div className="text-[11px] text-muted mt-1">{openingArgument.length} / 5,000</div>
          </div>
          <div className="space-y-2">
            <label className="flex items-center justify-center gap-2 w-full bg-bg border border-dashed border-border rounded-lg px-4 py-3 text-sm text-white/80 cursor-pointer hover:border-teal transition-colors">
              <span>📎</span>
              <span>Attach screenshots, logs or documents</span>
              <input type="file" multiple onChange={addFiles} className="hidden" aria-label="Attach files" />
            </label>
            {files.map((f) => (
              <div key={f.key} className="flex items-center justify-between gap-2 bg-bg rounded px-2.5 py-1.5">
                <span className="text-xs text-white truncate">{f.name}</span>
                <span className="flex items-center gap-2 shrink-0">
                  <span className="text-[10px] text-muted">{f.hash ? 'Ready' : 'Reading…'}</span>
                  <button
                    onClick={() => setFiles((fs) => fs.filter((x) => x.key !== f.key))}
                    className="text-muted hover:text-white text-sm leading-none"
                    aria-label={`Remove ${f.name}`}
                  >
                    ×
                  </button>
                </span>
              </div>
            ))}
            <p className="text-[11px] text-muted">Files stay on this device. The case records each file&apos;s name and fingerprint.</p>
          </div>
          <button
            onClick={fileChallenge}
            disabled={filing || hashing || !defendantId.trim() || (caseType === 'duplicate_account' && !counterpartId.trim())}
            className="w-full py-2.5 bg-red text-white rounded-lg text-sm font-medium hover:bg-red/80 transition-colors disabled:opacity-50"
          >
            {filing ? 'Filing…' : `File challenge with a ${stakePercent}% stake`}
          </button>
        </div>
      )}
    </div>
  );
}
