import { useEffect, useState, useCallback } from 'react';
import { AccountName } from '../components/AccountName';
import { Link } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import { api } from '../lib/api';
import { wsClient } from '../lib/websocket';
import { displayPoints } from '../lib/formatting';
import { COURT_STEPS, OPEN_CASE_STATUSES, caseProgress, caseVerdict, claimText, stakeNote, stepIndex } from '../lib/courtSteps';
import type { MyCaseData } from '../lib/types';
import { CaseTracker } from '../components/court/CaseTracker';
import { pointsText } from '../lib/courtParams';
import { useCourtParams } from '../lib/useCourtParams';
import { AllCases } from '../components/court/AllCases';
import { useHumanStatus } from '../lib/human';
import { dayText } from '../lib/human-ops';

type View = 'mine' | 'all';
// The view you were on, so going back from a case returns to it.
const VIEW_KEY = 'ae-wallet-court-view';
function lastView(): View {
  try {
    return sessionStorage.getItem(VIEW_KEY) === 'all' ? 'all' : 'mine';
  } catch {
    return 'mine';
  }
}

/** "Step 2 of 6: Respond", or how the case closed early. */
function whereLabel(status: string): string {
  const p = caseProgress(status);
  if (p.endedEarly === 'withdrawn') return 'Closed: challenger withdrew';
  if (p.endedEarly === 'dismissed') return 'Closed: dismissed';
  const i = stepIndex(p.current);
  return `Step ${i + 1} of 6: ${COURT_STEPS[i].label}`;
}

// A case this account is in, with who they are in it.
type MyCase = MyCaseData & { isDefendant: boolean; isChallenger: boolean };

export function Court() {
  const p = useCourtParams();
  const wallet = loadWallet();
  // After the switch to the proof-of-human rules the court takes no new
  // cases; the ones filed before it finish under the old rules.
  const human = useHumanStatus();
  const [cases, setCases] = useState<MyCase[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [acting, setActing] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setViewState] = useState<View>(lastView());
  const [caseCount, setCaseCount] = useState<number | null>(null);
  function setView(v: View) {
    setViewState(v);
    try { sessionStorage.setItem(VIEW_KEY, v); } catch { /* private mode: no memory, no harm */ }
  }

  const load = useCallback(async () => {
    if (!wallet?.accountId) {
      setLoading(false);
      return;
    }
    try {
      const [res, all] = await Promise.all([api.getMyCases(wallet.accountId), api.listCases({ limit: 1 })]);
      if (all.success) setCaseCount(all.meta.counts.all);
      if (res.success) {
        setCases(res.data.map((c) => ({ ...c, isDefendant: c.role === 'defendant', isChallenger: c.role === 'challenger' })));
      } else {
        setError(res.error?.message || 'Failed to load cases');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setLoading(false);
    }
  }, [wallet?.accountId]);

  useEffect(() => {
    load();
    // Live refresh on summons + verdicts
    const offs = ['court:filed-against', 'court:verdict', 'court:withdrawn', 'court:trial-demanded', 'court:appeal']
      .map((evt) => wsClient.on(evt, () => load()));
    return () => { for (const off of offs) off(); };
  }, [load]);

  async function act(caseId: string, action: 'withdraw' | 'demand-trial') {
    if (!wallet?.privateKey) return;
    setActing(caseId);
    try {
      const res = action === 'withdraw'
        ? await api.withdrawCase(caseId, wallet)
        : await api.demandTrial(caseId, wallet);
      if (res.success) {
        // Signed here, it lands in the next block; reload as it does.
        setNotice('Sent. It takes effect in the next block, usually within a few seconds.');
        for (const ms of [2500, 6000, 12000]) setTimeout(load, ms);
      } else {
        setError(res.error?.message || 'That did not go through');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setActing(null);
    }
  }

  return (
    <div className="p-4 space-y-4">
      <h2 className="text-xl font-serif text-white">{human.active ? 'Old court cases' : 'Court Cases'}</h2>
      {human.active && (
        <div className="bg-navy rounded-xl p-4 border border-navy-light text-sm text-gray-300 space-y-1">
          <p>
            The court takes no new cases{human.status?.since ? ` since ${dayText(human.status.since)}` : ''}. Cases filed before then finish
            under the old rules.
          </p>
          <p>
            To report an account now, <Link to="/flags/new" className="text-teal">flag it</Link>.
          </p>
        </div>
      )}

      <div className="flex bg-navy rounded-lg p-1 border border-navy-light">
        {(['mine', 'all'] as View[]).map((v) => (
          <button
            key={v}
            onClick={() => { setView(v); setNotice(null); }}
            className={`flex-1 py-2 rounded-md text-sm font-medium transition-colors ${view === v ? 'bg-teal text-white' : 'text-gray-400 hover:text-white'}`}
          >
            {v === 'mine' ? `Your cases (${cases.length})` : `All cases${caseCount === null ? '' : ` (${caseCount})`}`}
          </button>
        ))}
      </div>

      {view === 'all' ? (
        <AllCases me={wallet?.accountId ?? null} />
      ) : loading ? (
        <p className="text-sm text-gray-500">Loading cases…</p>
      ) : (
      <>

      {error && (
        <div className="p-3 bg-red-900/20 border border-red-900/30 rounded-lg text-sm text-red-400">{error}</div>
      )}
      {notice && !error && (
        <div className="p-3 bg-teal/10 border border-teal/30 rounded-lg text-sm text-teal">{notice}</div>
      )}

      {cases.length === 0 ? (
        <div className="bg-navy rounded-xl p-6 border border-navy-light text-center">
          <p className="text-gray-500">No active cases involving your account</p>
          <p className="text-xs text-gray-500 mt-2">
            {human.active ? 'Cases filed before the switch to flags show up here.' : 'If someone challenges your identity verification, it will appear here.'}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {cases.map((c) => (
            <div key={c.id} className="bg-navy rounded-xl border border-navy-light hover:border-teal/40 transition-colors">
              <Link to={`/court/${c.id}`} className="block p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-gold uppercase tracking-wider">
                    {c.isDefendant ? 'You are the defendant' : 'You filed this'}
                  </span>
                  <span className="text-[11px] text-teal">{whereLabel(c.status)}</span>
                </div>
                <p className="text-sm text-white">
                  {c.isDefendant ? `The challenger ${claimText(c.type)}` : `You say ${claimText(c.type).replace(/^says /, '')}`}
                </p>
                <div className="text-xs">
                  <div className="text-gray-500 mb-0.5">{c.isDefendant ? 'Challenger' : 'Defendant'}</div>
                  <AccountName id={c.isDefendant ? c.challengerId : c.defendantId} />
                </div>
                <CaseTracker progress={caseProgress(c.status)} compact />
                <p className="text-xs text-gray-500">
                  Challenger staked {displayPoints(c.challengerStake)} pts
                  {' '}{stakeNote(c.challengerStake, c.challengerStakePercent, p.minChallengeStake)}
                </p>
                {c.isDefendant && OPEN_CASE_STATUSES.has(c.status) && (
                  <p className="text-xs text-red-400">Your earned points are frozen until the case ends</p>
                )}
                {caseVerdict(c) && (
                  <p className={`text-sm font-medium ${caseVerdict(c) === 'guilty' ? 'text-red-400' : 'text-teal'}`}>
                    The jury says: {caseVerdict(c) === 'guilty' ? 'not human' : 'human'}
                    {c.status === 'verdict_pending' && (
                      <span className="block text-xs font-normal text-gray-400 mt-0.5">
                        Final after the 7-day appeal window. Nothing moves until then.
                      </span>
                    )}
                  </p>
                )}
                <p className="text-xs text-teal">See the evidence and respond →</p>
              </Link>
              {c.status === 'arbitration' && c.isChallenger && (
                <div className="px-4 pb-4">
                  <button
                    onClick={() => act(c.id, 'withdraw')}
                    disabled={acting === c.id}
                    className="w-full py-2 bg-orange-500/20 text-orange-300 rounded-lg text-xs hover:bg-orange-500/30 transition-colors disabled:opacity-50"
                  >
                    {acting === c.id ? 'Withdrawing…' : 'Withdraw case'}
                  </button>
                  <p className="text-[11px] text-gray-500 mt-1.5">
                    {pointsText(p.minChallengeStake)} points of your stake go to the network&apos;s fee pool. Otherwise the case goes to a jury when the response window ends.
                  </p>
                </div>
              )}
              {c.status === 'arbitration' && c.isDefendant && (
                <div className="px-4 pb-4">
                  <button
                    onClick={() => act(c.id, 'demand-trial')}
                    disabled={acting === c.id}
                    className="w-full py-2 bg-teal/20 text-teal rounded-lg text-xs hover:bg-teal/30 transition-colors disabled:opacity-50"
                  >
                    {acting === c.id ? 'Sending…' : 'Ask for a jury now'}
                  </button>
                  <p className="text-[11px] text-gray-500 mt-1.5">
                    Otherwise your case goes to a jury on day 7, unless the challenger withdraws.
                  </p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      </>
      )}
    </div>
  );
}
