import { useEffect, useRef, useState, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, getChainDomain, type CallMessage, type PanelAssignment, type PanelDetail } from '../lib/api';
import { loadMinerWallet } from '../lib/keys';
import { signPanelScore } from '../lib/crypto';
import { wsClient } from '../lib/websocket';
import { EvidenceViewer } from '../components/EvidenceViewer';
import { useHumanAccount, useHumanStatus } from '../lib/human';
import { DRAW_DELAY_TEXT, whenText } from '../lib/human-ops';

/** A panel still taking scores. withdrawn and expired are closed like complete. */
function isOpenStatus(status: string): boolean {
  return status === 'pending' || status === 'in_progress';
}

const CLOSED_LABELS: Record<string, string> = {
  withdrawn: 'Withdrawn by the applicant',
  expired: 'Closed: ran out of time',
  refused: 'Closed: a file in it already verified someone else',
};

/**
 * Human-readable names for evidence type ids, mirroring ae-node's verification
 * policy. The panel listed raw ids like "biometric_primary", which tells a
 * miner nothing about what was claimed.
 *
 * Falls back to the raw id for any type not listed, so a policy change produces
 * an unlovely label rather than a blank row.
 */
const EVIDENCE_LABELS: Record<string, string> = {
  gov_id: 'Government-issued ID',
  photo_match: 'Photo or video matched to ID',
  voice_print: 'Voice print',
  captcha: 'CAPTCHA / behavioural check',
  in_person_tx: 'In-person transaction',
  biometric_primary: 'Primary biometric',
  biometric_secondary: 'Secondary biometric',
  biometric_tertiary: 'Tertiary biometric',
  vouch: 'Vouch from a verified human (stake-backed)',
};

export default function Verify() {
  // After the switch to the proof-of-human rules the chain draws the miners
  // for each review, and only a drawn miner can score it: the queue lists only
  // the reviews this miner holds a seat on (from My checks).
  const human = useHumanStatus();
  const { account: humanAccount, refresh: refreshSeats } = useHumanAccount(loadMinerWallet()?.accountId ?? null, human.active);
  // My checks opens a review here with ?panel=<id>.
  const [search] = useSearchParams();
  const askedPanel = search.get('panel');
  const openedAsked = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [assignments, setAssignments] = useState<PanelAssignment[]>([]);
  const [minerRegistered, setMinerRegistered] = useState(false);
  const [selectedPanelId, setSelectedPanelId] = useState<string | null>(null);
  const [panelDetail, setPanelDetail] = useState<PanelDetail | null>(null);
  // Deliberately NOT pre-filled.
  //
  // This defaulted to 80, which meant a miner could seat a panel and submit a
  // passing score in one click without forming a judgement. On a proof-of-human
  // network, the screen that decides whether a stranger is real should not ship
  // with the answer already typed in. Null forces a choice.
  const [proposedScore, setProposedScore] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Live call: the miner sets up the call on their own tool and sends the
  // applicant the link. We only carry the note.
  const [callMessages, setCallMessages] = useState<CallMessage[]>([]);
  const [callDraft, setCallDraft] = useState('');
  const [callSending, setCallSending] = useState(false);
  const [callError, setCallError] = useState('');

  const loadCallMessages = useCallback(async () => {
    const wallet = loadMinerWallet();
    if (!wallet?.privateKey) return;
    try {
      const res = await api.getMyCallMessages(wallet);
      if (res.success) setCallMessages(res.data.messages);
    } catch {
      // Non-critical; the queue still works without the sent-notes list.
    }
  }, []);

  const loadAssignments = useCallback(async () => {
    const wallet = loadMinerWallet();
    if (!wallet?.accountId) {
      setError('No wallet found. Sign in first.');
      setLoading(false);
      return;
    }
    try {
      const res = await api.getAssignedPanels(wallet.accountId);
      if (res.success) {
        setAssignments(res.data.assignments);
        setMinerRegistered(res.data.minerRegistered);
        setError('');
      } else {
        setError(res.error?.message || 'Failed to load assignments');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAssignments();
    loadCallMessages();

    // Live refresh when a new verification is assigned to this miner
    const offAssigned = wsClient.on('verification:assigned', () => { void loadAssignments(); void refreshSeats(); });
    return () => { offAssigned(); };
  }, [loadAssignments, loadCallMessages, refreshSeats]);

  useEffect(() => {
    if (!askedPanel || openedAsked.current || loading) return;
    openedAsked.current = true;
    void openPanel(askedPanel);
  }, [askedPanel, loading]);

  async function openPanel(panelId: string) {
    setSelectedPanelId(panelId);
    setPanelDetail(null);
    setCallDraft('');
    setCallError('');
    try {
      const res = await api.getPanel(panelId);
      if (res.success) setPanelDetail(res.data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load panel');
    }
  }

  async function submitScore() {
    if (!selectedPanelId) return;
    const wallet = loadMinerWallet();
    if (!wallet?.privateKey) {
      setError('Private key missing. Sign in again.');
      return;
    }

    setSubmitting(true);
    try {
      if (proposedScore === null) return;
      // The score rides the chain now: sign a panel_score operation and send it.
      // It applies deterministically at block commit on every node, and when
      // enough scores are in, completion writes the applicant's percentHuman
      // there — so this returns pending, not a final result. The auth envelope
      // signs the same { op } payload.
      const timestamp = Math.floor(Date.now() / 1000);
      const op = signPanelScore(
        wallet.accountId,
        selectedPanelId,
        proposedScore,
        timestamp,
        wallet.privateKey,
        await getChainDomain(),
      );
      const res = await api.submitPanelScore(selectedPanelId, wallet, { op });
      if (res.success) {
        // Chain-ordered: the review shows up once the block commits. Poll shortly
        // after, and refresh now for anything already applied.
        setTimeout(() => { void loadAssignments(); }, 1500);
        await loadAssignments();
        await openPanel(selectedPanelId);
      } else {
        setError(res.error?.message || 'Failed to submit score');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setSubmitting(false);
    }
  }

  async function sendCallMessage() {
    if (!selectedPanelId || !callDraft.trim()) return;
    const wallet = loadMinerWallet();
    if (!wallet?.privateKey) {
      setCallError('Private key missing. Sign in again.');
      return;
    }
    setCallSending(true);
    setCallError('');
    try {
      const res = await api.sendCallMessage(selectedPanelId, wallet, { text: callDraft.trim() });
      if (res.success) {
        setCallDraft('');
        await loadCallMessages();
      } else {
        setCallError(res.error?.message || 'Could not send the message');
      }
    } catch {
      setCallError('Could not send the message. Try again.');
    } finally {
      setCallSending(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="flex items-center gap-3 text-muted">
          <svg className="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          Loading verification queue...
        </div>
      </div>
    );
  }

  if (!minerRegistered) {
    return (
      <div className="max-w-2xl mx-auto">
        <div className="bg-panel border border-border rounded-xl p-8 text-center">
          <p className="text-lg font-semibold text-white mb-2">You are not an active miner yet</p>
          <p className="text-sm text-muted">If you just registered, it takes effect with the next block, usually about ten seconds. The Dashboard shows where your registration stands.</p>
        </div>
      </div>
    );
  }

  const seats = new Map((humanAccount?.miner?.seats ?? []).map((s) => [s.subject, s]));
  const pending = assignments.filter((a) => !a.myReviewSubmitted && isOpenStatus(a.panelStatus) && (!human.active || seats.has(a.panelId)));
  const past = assignments.filter((a) => a.myReviewSubmitted || !isOpenStatus(a.panelStatus));
  const selected = assignments.find((a) => a.panelId === selectedPanelId);

  return (
    <div className="space-y-6">
      <div className="flex items-baseline justify-between">
        <div>
          <h1 className="text-2xl font-bold text-white">{human.active ? 'Prove Human reviews' : 'Verification Queue'}</h1>
          <p className="text-sm text-muted mt-1">
            {human.active
              ? `Prove Human reviews the network drew you for. It picks the miners for each review at random, ${DRAW_DELAY_TEXT} after the person asks, and only drawn miners can score.`
              : 'Open verification requests awaiting your %Human score.'}
          </p>
        </div>
        <button
          onClick={loadAssignments}
          className="text-xs text-teal hover:underline"
        >
          Refresh
        </button>
      </div>

      {error && (
        <div className="p-3 bg-red/10 border border-red/20 rounded-lg text-sm text-red">{error}</div>
      )}

      <div className="grid lg:grid-cols-5 gap-6">
        {/* Queue list */}
        <div className="lg:col-span-2 space-y-3">
          <div className="text-xs uppercase tracking-wider text-muted">Pending ({pending.length})</div>
          {pending.length === 0 ? (
            <div className="bg-panel border border-border rounded-xl p-6 text-center text-sm text-muted">
              {human.active
                ? 'Nothing to review. When the network draws you for a review, it shows up here and on My checks.'
                : 'Queue is empty. New assignments arrive in FIFO order.'}
            </div>
          ) : (
            pending.map((a) => (
              <button
                key={a.panelId}
                onClick={() => openPanel(a.panelId)}
                className={`w-full text-left bg-panel border rounded-xl p-4 transition-colors ${
                  selectedPanelId === a.panelId ? 'border-teal ring-2 ring-teal/20' : 'border-border hover:border-border/60'
                }`}
              >
                <div className="text-sm font-medium text-white font-mono break-all">
                  {a.applicantAccountId}
                </div>
                <div className="text-xs text-muted mt-1">
                  {seats.get(a.panelId)?.deadline
                    ? `${seats.get(a.panelId)!.kind === 'recheck' ? 'Re-check. ' : ''}Score by ${whenText(seats.get(a.panelId)!.deadline!)}`
                    : `Assigned ${new Date(a.assignedAt * 1000).toLocaleString()}`}
                </div>
              </button>
            ))
          )}

          {past.length > 0 && (
            <>
              <div className="text-xs uppercase tracking-wider text-muted mt-6">History ({past.length})</div>
              {past.map((a) => (
                <button
                  key={a.panelId}
                  onClick={() => openPanel(a.panelId)}
                  className={`w-full text-left bg-panel border rounded-xl p-4 transition-colors ${
                    selectedPanelId === a.panelId ? 'border-teal ring-2 ring-teal/20' : 'border-border'
                  }`}
                >
                  <div className="text-sm font-medium text-white font-mono break-all">
                    {a.applicantAccountId}
                  </div>
                  <div className="text-xs text-muted mt-1 flex items-center gap-2">
                    <span className={a.panelStatus === 'complete' ? 'text-green' : 'text-muted'}>
                      {a.panelStatus === 'complete'
                        ? `Median ${a.medianScore}%`
                        : CLOSED_LABELS[a.panelStatus] ?? 'Awaiting other miners'}
                    </span>
                  </div>
                </button>
              ))}
            </>
          )}
        </div>

        {/* Detail */}
        <div className="lg:col-span-3">
          {!selected || !panelDetail ? (
            <div className="bg-panel border border-border rounded-xl p-12 text-center text-muted">
              <p>Select a panel to review the applicant&apos;s evidence and submit a score.</p>
            </div>
          ) : (
            <div className="bg-panel border border-border rounded-xl p-6 space-y-5">
              <div>
                <button
                  onClick={() => { setSelectedPanelId(null); setPanelDetail(null); }}
                  className="text-xs text-teal hover:underline mb-2"
                >
                  &larr; Back to queue
                </button>
                <h2 className="text-lg font-semibold text-white">Review applicant</h2>
                <p className="text-xs font-mono text-muted mt-1">{panelDetail.panel.accountId}</p>
              </div>

              {/* The applicant's photos and video: fetched from the node that
                  holds them and checked against the on-chain fingerprints.
                  Only while the panel is open; the host stops serving them,
                  and deletes them, once it closes. */}
              {isOpenStatus(panelDetail.panel.status) && (
                <div className="bg-bg rounded-lg p-4 space-y-3">
                  <h3 className="text-xs uppercase tracking-wider text-muted">Photos and video</h3>
                  <EvidenceViewer
                    key={panelDetail.panel.id}
                    panelId={panelDetail.panel.id}
                    hashes={panelDetail.panel.evidenceHashes ?? []}
                    host={panelDetail.panel.evidenceHost ?? null}
                    signer={loadMinerWallet()}
                  />
                </div>
              )}

              {isOpenStatus(panelDetail.panel.status) && (
                <div className="bg-bg rounded-lg p-4 space-y-3">
                  <h3 className="text-xs uppercase tracking-wider text-muted">Live call</h3>
                  <p className="text-sm text-white">
                    Want to meet this person on a call? Set it up on your own video tool,
                    then send them the link and a time. It shows up in their wallet.
                  </p>
                  {callMessages
                    .filter((m) => m.panelId === panelDetail.panel.id)
                    .map((m) => (
                      <div key={m.id} className="border border-border rounded-md p-3">
                        <p className="text-xs text-muted mb-1">
                          Sent {new Date(m.createdAt * 1000).toLocaleString()}
                        </p>
                        <p className="text-sm text-white whitespace-pre-wrap break-words">{m.text}</p>
                      </div>
                    ))}
                  <textarea
                    value={callDraft}
                    onChange={(e) => setCallDraft(e.target.value)}
                    maxLength={1000}
                    rows={3}
                    placeholder="Paste a meeting link and a time"
                    className="w-full bg-panel border border-border rounded-md px-3 py-2 text-sm text-white placeholder:text-muted focus:border-teal focus:outline-none"
                  />
                  {callError && <p className="text-xs text-red">{callError}</p>}
                  <button
                    onClick={sendCallMessage}
                    disabled={callSending || !callDraft.trim()}
                    className="w-full py-2 border border-teal text-teal rounded-lg text-sm font-medium hover:bg-teal/10 transition-colors disabled:opacity-50"
                  >
                    {callSending ? 'Sending…' : 'Send to their wallet'}
                  </button>
                </div>
              )}

              <div className="bg-bg rounded-lg p-4">
                <h3 className="text-xs uppercase tracking-wider text-muted mb-2">Evidence claims</h3>
                {panelDetail.evidence.length === 0 ? (
                  <p className="text-sm text-muted italic">
                    Nothing submitted. An applicant who has supplied no evidence
                    should score low, not score a default.
                  </p>
                ) : (
                  <ul className="space-y-1.5 text-sm">
                    {panelDetail.evidence.map((e) => (
                      <li key={e.id} className="flex justify-between text-white gap-3">
                        <span>{EVIDENCE_LABELS[e.evidenceTypeId] ?? e.evidenceTypeId}</span>
                        <span
                          className="font-mono text-xs text-muted shrink-0"
                          title={e.evidenceHash}
                        >
                          {e.evidenceHash.slice(0, 12)}…
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {/* Say plainly what this list is: the kind of evidence the
                    applicant claimed and its fingerprint, which feed the
                    auto-score. The files themselves, when the applicant added
                    any, are in Photos and video above. */}
                <p className="text-[11px] text-muted mt-3 leading-relaxed">
                  What the applicant says each item is, with its fingerprint. Any photos or video they
                  shared are shown above; the chain itself only keeps fingerprints.
                </p>
              </div>

              <div className="bg-bg rounded-lg p-4">
                <h3 className="text-xs uppercase tracking-wider text-muted mb-2">Live Auto-Score (informational)</h3>
                <div className="text-2xl font-bold text-teal">{panelDetail.liveScore.totalScore}%</div>
                <div className="text-xs text-muted mt-1">
                  Tier A {panelDetail.liveScore.breakdown.tierA} · Tier B {panelDetail.liveScore.breakdown.tierB} · Tier C {panelDetail.liveScore.breakdown.tierC}
                </div>
                <p className="text-xs text-muted mt-2">
                  Final score is the median of submitted miner reviews, not this auto-score.
                </p>
              </div>

              {CLOSED_LABELS[panelDetail.panel.status] ? (
                <div className="bg-bg border border-border rounded-lg p-4">
                  <div className="text-xs uppercase tracking-wider text-muted mb-1">{CLOSED_LABELS[panelDetail.panel.status]}</div>
                  <p className="text-sm text-muted">
                    This review is closed. No more scores count, and its photos and video have been deleted.
                  </p>
                </div>
              ) : panelDetail.panel.status === 'complete' ? (
                <div className="bg-green/10 border border-green/20 rounded-lg p-4">
                  <div className="text-xs uppercase tracking-wider text-green mb-1">Panel Complete</div>
                  <div className="text-2xl font-bold text-white">Median {panelDetail.panel.medianScore}%</div>
                  <p className="text-xs text-muted mt-1">
                    Applicant&apos;s percentHuman has been updated.
                  </p>
                </div>
              ) : selected.myReviewSubmitted ? (
                <div className="bg-bg border border-border rounded-lg p-4">
                  <p className="text-sm text-muted">
                    You&apos;ve already scored this panel. Waiting for other miners.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  <h3 className="text-xs uppercase tracking-wider text-muted">Your Score</h3>
                  <div className="flex items-center gap-4">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={proposedScore ?? 50}
                      onChange={(e) => setProposedScore(parseInt(e.target.value))}
                      className="flex-1"
                    />
                    <div className="bg-bg border border-border rounded-md px-3 py-1.5 w-20 text-center">
                      <span className="text-lg font-mono text-white">
                        {proposedScore ?? '--'}
                      </span>
                      <span className="text-xs text-muted">%</span>
                    </div>
                  </div>
                  <p className="text-xs text-muted">
                    Per the white paper, you decide the weight. Tier classifications are hints, not caps.
                    Your accuracy is measured against court outcomes, so a score you
                    cannot justify can cost you your tier.
                  </p>
                  <button
                    onClick={submitScore}
                    disabled={submitting || proposedScore === null}
                    className="w-full py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
                  >
                    {submitting
                      ? 'Submitting…'
                      : proposedScore === null
                        ? 'Move the slider to set a score'
                        : `Submit ${proposedScore}% human score`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
