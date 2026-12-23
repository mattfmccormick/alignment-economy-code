import { useState, useEffect, useCallback, useRef, type ChangeEvent } from 'react';
import { loadWallet } from '../lib/keys';
import { useAccount } from '../hooks/useAccount';
import { api, getChainDomain } from '../lib/api';
import type { CallMessage, EvidenceFile, MyEvidence, PanelSummary, VouchData } from '../lib/types';
import { signVouchCreate, signVouchWithdraw, signPanelCreate, signPanelWithdraw } from '../lib/crypto';
import { wsClient } from '../lib/websocket';
import { displayPoints } from '../lib/formatting';
import { AccountName, NameText } from '../components/AccountName';
import { useHumanAccount, useHumanStatus } from '../lib/human';
import { DRAW_DELAY_TEXT, REVIEW_RETRY_WAIT_SEC, whenText } from '../lib/human-ops';
import { DrawnReviewers, ScoreHoldCard } from '../components/human/ProveHumanParts';

type Modal = null | 'request-vouch' | 'submit-evidence';

// What the node accepts (it checks again, by the file's contents). Used to
// give a plain answer before a slow upload, and when the node has not said.
const DEFAULT_EVIDENCE_LIMITS = {
  maxFileBytes: 5 * 1024 * 1024,
  maxApplicationBytes: 20 * 1024 * 1024,
  maxFiles: 10,
  mediaTypes: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'],
};

const EVIDENCE_KINDS: Array<{ id: string; label: string }> = [
  { id: 'gov_id', label: 'Photo ID (passport, driver\'s license)' },
  { id: 'biometric', label: 'Photo of your face' },
  { id: 'video_call', label: 'Short video of you' },
];

function isOpenPanel(p: PanelSummary): boolean {
  return p.status === 'pending' || p.status === 'in_progress';
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** The file as base64, without the data: prefix. */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

/**
 * Server minimum for a vouch stake (`minStakePercent` on the vouch evidence
 * type). Below this the API rejects with STAKE_TOO_SMALL, so the UI must not
 * offer less.
 */
const MIN_STAKE_PERCENT = 5;

interface VouchRequest {
  id: string;
  fromId: string;
  toId: string;
  message: string;
  status: string;
}

// Use the canonical wire shape rather than a local re-declaration. The local
// copy that used to live here omitted `id`, so nothing on this screen could
// reference a specific vouch — which is why withdrawal had no way in. Aliasing
// the shared type means the shape-contract suite guards this screen too.
type Vouch = VouchData;

export function Verify() {
  const wallet = loadWallet();
  const { account } = useAccount(wallet?.accountId ?? null);
  // After the switch to the proof-of-human rules the chain draws the
  // reviewers, a score holds for a while and then fades, and a new review
  // waits a week after the last one finished.
  const human = useHumanStatus();
  const { account: humanAccount } = useHumanAccount(wallet?.accountId ?? null, human.active);

  const [modal, setModal] = useState<Modal>(null);

  // Vouch request form
  const [vouchToId, setVouchToId] = useState('');
  const [vouchMessage, setVouchMessage] = useState('');
  const [vouchLoading, setVouchLoading] = useState(false);
  const [vouchError, setVouchError] = useState<string | null>(null);
  const [vouchSuccess, setVouchSuccess] = useState(false);

  // Evidence: real photos and video, kept on this account's node. Only each
  // file's sha256 goes on chain, with the review request.
  const [evidenceType, setEvidenceType] = useState('gov_id');
  const [myEvidence, setMyEvidence] = useState<MyEvidence | null>(null);
  const [uploading, setUploading] = useState(false);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [evidenceNotice, setEvidenceNotice] = useState<string | null>(null);
  // Preview addresses (object URLs) by file hash, released on unmount.
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const previewsRef = useRef<Record<string, string>>({});
  const [panelWithdrawConfirming, setPanelWithdrawConfirming] = useState(false);
  const [panelWithdrawBusy, setPanelWithdrawBusy] = useState(false);

  // Vouch data
  const [incomingRequests, setIncomingRequests] = useState<VouchRequest[]>([]);
  const [outgoingRequests, setOutgoingRequests] = useState<VouchRequest[]>([]);
  const [receivedVouches, setReceivedVouches] = useState<Vouch[]>([]);
  const [givenVouches, setGivenVouches] = useState<Vouch[]>([]);
  // Stake percentage per incoming request, keyed by request id. Defaults to the
  // server's minimum; anything lower is rejected with STAKE_TOO_SMALL.
  const [stakePercents, setStakePercents] = useState<Record<string, number>>({});
  const [vouchActionBusy, setVouchActionBusy] = useState<string | null>(null);
  const [vouchActionError, setVouchActionError] = useState<string | null>(null);
  // Withdrawal is two-step on purpose: it lowers someone else's score, so the
  // consequence gets stated before the tap rather than discovered after it.
  const [withdrawConfirming, setWithdrawConfirming] = useState<string | null>(null);
  const [withdrawBusy, setWithdrawBusy] = useState<string | null>(null);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [vouchScore, setVouchScore] = useState<{ totalScore: number; breakdown: { tierA: number; tierB: number; tierC: number }; vouchCount: number } | null>(null);

  // Verification panels (the real proof-of-human flow)
  const [panels, setPanels] = useState<PanelSummary[]>([]);
  const [panelLoading, setPanelLoading] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelRequested, setPanelRequested] = useState(false);

  const loadPanels = useCallback(async () => {
    if (!wallet?.accountId) return;
    try {
      const res = await api.getAccountPanels(wallet.accountId);
      if (res.success) setPanels(res.data.panels);
    } catch { /* ignore */ }
  }, [wallet?.accountId]);

  const addPreview = useCallback((hash: string, blob: Blob) => {
    if (previewsRef.current[hash]) return;
    const url = URL.createObjectURL(blob);
    previewsRef.current = { ...previewsRef.current, [hash]: url };
    setPreviews(previewsRef.current);
  }, []);

  useEffect(() => () => {
    for (const url of Object.values(previewsRef.current)) URL.revokeObjectURL(url);
  }, []);

  const loadMyEvidence = useCallback(async () => {
    if (!wallet?.accountId || !wallet.privateKey) return;
    try {
      const res = await api.getMyEvidence(wallet);
      if (!res?.success) return;
      setMyEvidence(res.data);
      // Fetch a preview for anything uploaded in an earlier visit.
      for (const f of res.data.files) {
        if (previewsRef.current[f.hash]) continue;
        void api.getMyEvidenceFile(f.hash, wallet).then((blob) => {
          if (blob) addPreview(f.hash, blob);
        });
      }
    } catch { /* the screen shows what it has */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet?.accountId, addPreview]);

  // Notes from miners about a live call. The miner sets the call up on their
  // own tool and sends the link; the wallet only shows it.
  const [callMessages, setCallMessages] = useState<CallMessage[]>([]);
  const loadCallMessages = useCallback(async () => {
    if (!wallet?.accountId || !wallet.privateKey) return;
    try {
      const res = await api.getMyCallMessages(wallet);
      if (res.success) setCallMessages(res.data.messages.filter((m) => m.toId === wallet.accountId));
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet?.accountId]);

  useEffect(() => {
    if (!wallet?.accountId) return;
    loadVouchData();
    loadPanels();
    loadCallMessages();
    loadMyEvidence();

    // Refresh on panel completion (server emits verification:complete + score:changed)
    const offComplete = wsClient.on('verification:complete', () => loadPanels());
    const offScore = wsClient.on('score:changed', () => loadPanels());
    const offCall = wsClient.on('verification:call-message', () => loadCallMessages());
    return () => { offComplete(); offScore(); offCall(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet?.accountId]);

  async function handleWithdrawVouch(v: Vouch) {
    if (!wallet?.accountId || !wallet.privateKey) return;
    setWithdrawError(null);
    setWithdrawBusy(v.id);
    try {
      // The withdrawal rides the chain like the vouch did: sign a
      // vouch_withdraw operation and send it inside the signed request. The
      // route answers 400 INVALID_OP to a request without one.
      const op = signVouchWithdraw(wallet.accountId, v.id, Math.floor(Date.now() / 1000), wallet.privateKey, await getChainDomain());
      const res = await api.withdrawVouch(v.id, wallet, { op });
      if (!res.success) {
        setWithdrawError(res.error?.message ?? 'Could not take that stake back.');
        return;
      }
      setWithdrawConfirming(null);
      // Reload rather than splice locally: the stake returning to the balance
      // and the other account's score dropping both happened server-side.
      loadVouchData();
    } catch (e) {
      setWithdrawError(e instanceof Error ? e.message : 'Network error.');
    } finally {
      setWithdrawBusy(null);
    }
  }

  async function loadVouchData() {
    if (!wallet?.accountId) return;
    // Load each independently so one failure doesn't block others
    // Vouch requests carry private messages, so reading them is a signed request.
    api.getVouchRequests(wallet).then(res => {
      if (res.success && res.data) {
        setIncomingRequests(res.data.incoming || []);
        setOutgoingRequests(res.data.outgoing || []);
      }
    }).catch(() => {});

    api.getVouches(wallet.accountId).then(res => {
      if (res.success && res.data) {
        setReceivedVouches(res.data.received || []);
        setGivenVouches(res.data.given || []);
      }
    }).catch(() => {});

    api.getEvidenceScore(wallet.accountId).then(res => {
      if (res.success && res.data) {
        setVouchScore({
          totalScore: res.data.score.totalScore,
          breakdown: res.data.score.breakdown,
          vouchCount: res.data.vouchCount,
        });
      }
    }).catch(() => {});
  }

  async function handleRequestVouch() {
    if (!wallet?.accountId || !vouchToId.trim()) return;
    setVouchLoading(true);
    setVouchError(null);
    setVouchSuccess(false);
    try {
      const res = await api.createVouchRequest(wallet, { toId: vouchToId.trim(), message: vouchMessage.trim() });
      if (res.success) {
        setVouchSuccess(true);
        setVouchToId('');
        setVouchMessage('');
        loadVouchData();
        setTimeout(() => setModal(null), 1500);
      } else {
        setVouchError(res.error?.message || 'Failed to send request');
      }
    } catch {
      setVouchError('Network error');
    }
    setVouchLoading(false);
  }

  /**
   * Upload the chosen photos or videos to this account's node. Each is checked
   * here first (type, size) for a quick plain answer; the node checks again by
   * the file's actual contents. A file waits on the node until the person
   * sends a review request, which commits to it on chain.
   */
  async function handleEvidencePick(e: ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const chosen = Array.from(input.files ?? []);
    input.value = ''; // so picking the same file again still fires
    if (!wallet?.accountId || !wallet.privateKey || chosen.length === 0) return;
    setEvidenceError(null);
    setEvidenceNotice(null);
    const limits = myEvidence?.limits ?? DEFAULT_EVIDENCE_LIMITS;
    const drafts = (myEvidence?.files ?? []).filter((f) => f.panelId === null);
    let count = drafts.length;
    let total = drafts.reduce((sum, f) => sum + f.sizeBytes, 0);

    setUploading(true);
    try {
      for (const file of chosen) {
        if (!limits.mediaTypes.includes(file.type)) {
          setEvidenceError(`"${file.name}" is not a type we accept. Use a JPEG, PNG or WebP photo, or an MP4 or WebM video.`);
          continue;
        }
        if (file.size > limits.maxFileBytes) {
          setEvidenceError(`"${file.name}" is ${formatSize(file.size)}. Each file can be at most ${formatSize(limits.maxFileBytes)}.`);
          continue;
        }
        if (count + 1 > limits.maxFiles || total + file.size > limits.maxApplicationBytes) {
          setEvidenceError(`That is more than one request can hold (${limits.maxFiles} files, ${formatSize(limits.maxApplicationBytes)} in all).`);
          break;
        }
        const data = await fileToBase64(file);
        const res = await api.uploadEvidence(wallet, { mimeType: file.type, data });
        if (!res.success) {
          setEvidenceError(res.error?.message ?? `Could not upload "${file.name}".`);
          continue;
        }
        count++;
        total += file.size;
        addPreview(res.data.file.hash, file);
        // Also record the fingerprint as evidence of this kind, which feeds
        // the Evidence Score miners see alongside the files.
        const scored = await api.submitEvidence(wallet, { evidenceTypeId: evidenceType, evidenceHash: res.data.file.hash });
        if (!scored.success && scored.error?.message) setEvidenceNotice(scored.error.message);
      }
    } catch {
      setEvidenceError('Could not read that file. Try another.');
    } finally {
      setUploading(false);
      await loadMyEvidence();
    }
  }

  async function handleRemoveEvidence(f: EvidenceFile) {
    if (!wallet?.accountId || !wallet.privateKey) return;
    setEvidenceError(null);
    const res = await api.deleteEvidence(f.hash, wallet);
    if (!res.success) setEvidenceError(res.error?.message ?? 'Could not remove that file.');
    await loadMyEvidence();
  }

  /**
   * Take back the open review. The withdrawal rides the chain so no miner's
   * score counts after it, and the node deletes the photos and video when that
   * block lands (until then the review is still open to miners).
   */
  async function handleWithdrawPanel(panelId: string) {
    if (!wallet?.accountId || !wallet.privateKey) return;
    setPanelWithdrawBusy(true);
    setPanelError(null);
    try {
      const op = signPanelWithdraw(wallet.accountId, panelId, Math.floor(Date.now() / 1000), wallet.privateKey, await getChainDomain());
      const res = await api.withdrawPanel(panelId, wallet, { op });
      if (!res.success) {
        setPanelError(res.error?.message ?? 'Could not withdraw the review.');
        return;
      }
      setPanelWithdrawConfirming(false);
      setPanelRequested(false);
      setEvidenceNotice('Review withdrawn. Its photos and video are deleted as soon as the network records it, usually within a minute.');
      setTimeout(() => { void loadPanels(); }, 1500);
      await Promise.all([loadPanels(), loadMyEvidence()]);
    } catch (e) {
      setPanelError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setPanelWithdrawBusy(false);
    }
  }

  /**
   * Accept a vouch request: LOCK THE STAKE FIRST, then mark the request handled.
   *
   * This used to be a single PUT that only flipped the row to 'accepted'. No
   * stake was locked, no vouch row was written, and the friend who asked got
   * nothing — while the request vanished from both inboxes forever, because the
   * server only returns rows with status='pending'. Silent, and unrecoverable
   * through the UI.
   *
   * Order matters and is the same as ae-miner's: if the stake fails we must
   * leave the request pending so it can be retried. Marking it accepted first
   * would strand it exactly the way the old code did.
   */
  async function acceptVouchRequest(req: VouchRequest, stakePercent: number) {
    if (!wallet?.accountId || !wallet.privateKey) return;
    setVouchActionError(null);
    setVouchActionBusy(req.id);
    try {
      const ts = Math.floor(Date.now() / 1000);
      // The vouch rides the chain now: sign a VouchOperation and send it inside
      // a signed request.
      const op = signVouchCreate(wallet.accountId, req.fromId, stakePercent, ts, wallet.privateKey, await getChainDomain());
      const vouchRes = await api.createVouch(wallet, { op });
      if (!vouchRes.success) {
        // Server rejects a stake below the minimum, above the balance, or one
        // that rounds to zero. Surface it — the old code swallowed everything.
        setVouchActionError(vouchRes.error?.message ?? 'Could not lock the stake.');
        return;
      }

      await api.updateVouchRequest(req.id, wallet, { status: 'accepted' });
      loadVouchData();
    } catch (e) {
      setVouchActionError(e instanceof Error ? e.message : 'Network error.');
    } finally {
      setVouchActionBusy(null);
    }
  }

  /**
   * What a given percentage would lock, as base units.
   *
   * Matches the server's computeStakeFromPercent: the percentage applies to
   * TOTAL holdings (earned + already-locked), not just spendable earned. Using
   * earned alone here would under-report the cost on any account that already
   * has a vouch out.
   */
  function previewStake(pct: number): string {
    if (!account) return '0';
    const holdings = BigInt(account.earnedBalance) + BigInt(account.lockedBalance);
    return ((holdings * BigInt(Math.max(0, Math.round(pct)))) / 100n).toString();
  }

  /** Decline stays a single PUT — nothing is staked, so there is nothing to undo. */
  async function declineVouchRequest(req: VouchRequest) {
    if (!wallet?.accountId || !wallet.privateKey) return;
    setVouchActionError(null);
    setVouchActionBusy(req.id);
    try {
      const res = await api.updateVouchRequest(req.id, wallet, { status: 'declined' });
      if (!res.success) {
        setVouchActionError(res.error?.message ?? 'Could not decline that request.');
        return;
      }
      loadVouchData();
    } catch (e) {
      setVouchActionError(e instanceof Error ? e.message : 'Network error.');
    } finally {
      setVouchActionBusy(null);
    }
  }

  // Request a verification panel — signed with the wallet's private key.
  // Miners review the evidence and submit %Human scores; the median becomes
  // our percentHuman. Any photos or video waiting on the node go with it: the
  // request commits to their fingerprints and names the node holding them.
  async function handleRequestPanel() {
    if (!wallet?.accountId || !wallet?.privateKey) return;
    setPanelLoading(true);
    setPanelError(null);
    try {
      const drafts = (myEvidence?.files ?? []).filter((f) => f.panelId === null);
      if (drafts.length > 0 && !myEvidence?.host.ready) {
        setPanelError(myEvidence?.host.message ?? 'This node cannot share files yet.');
        return;
      }
      // The panel rides the chain now: sign a panel_create operation and send
      // it. It is created deterministically at block commit on every node (panel
      // completion writes percentHuman, which must be consensus state). The op
      // travels inside a signed request.
      const timestamp = Math.floor(Date.now() / 1000);
      const op = signPanelCreate(
        wallet.accountId,
        timestamp,
        wallet.privateKey,
        await getChainDomain(),
        drafts.length > 0 ? { hashes: drafts.map((f) => f.hash), host: myEvidence!.host.url ?? '' } : undefined,
      );
      const res = await api.requestPanel(wallet, { op });
      if (res.success) {
        void loadMyEvidence();
        if (drafts.length > 0) {
          setEvidenceNotice('Sent. Miners can open your files once the request is on the chain, usually within a few seconds.');
        }
        // Chain-ordered: the panel appears once the block commits, up to one
        // block interval later. Show "Requested" now so the tap visibly did
        // something, then poll until the panel shows up.
        setPanelRequested(true);
        setTimeout(() => { void loadPanels(); }, 1500);
        setTimeout(() => { void loadPanels(); }, 12000);
        await loadPanels();
      } else {
        setPanelError(res.error?.message || 'Failed to request panel');
      }
    } catch (e) {
      setPanelError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setPanelLoading(false);
    }
  }

  const openPanel = panels.find(isOpenPanel) || null;
  // The newest review, when it closed as 'refused' (a file in it had already
  // verified another account), so the page can say why nothing changed.
  const newestPanel = [...panels].sort((a, b) => b.createdAt - a.createdAt)[0];
  const refusedPanel = !openPanel && newestPanel?.status === 'refused' ? newestPanel : null;
  const reviewRequested = !!openPanel || panelRequested;
  const evidenceFiles = myEvidence?.files ?? [];
  const draftFiles = evidenceFiles.filter((f) => f.panelId === null);
  const sharedFiles = evidenceFiles.filter((f) => f.panelId !== null);
  const evidenceLimits = myEvidence?.limits ?? DEFAULT_EVIDENCE_LIMITS;

  const score = account?.percentHuman ?? 0;
  const lastDone = panels.reduce((t, p) => (p.status === 'complete' && p.completedAt !== null ? Math.max(t, p.completedAt) : t), 0);
  const nextReviewAt = human.active && lastDone > 0 ? lastDone + REVIEW_RETRY_WAIT_SEC : 0;
  const mustWait = !openPanel && nextReviewAt > Math.floor(Date.now() / 1000);
  const pausedByPair = humanAccount?.paused?.kind === 'pair';
  const scoreColor = score >= 80 ? 'text-green-400' : score >= 50 ? 'text-yellow-400' : 'text-red-400';
  const ringColor = score >= 80 ? 'stroke-green-400' : score >= 50 ? 'stroke-yellow-400' : 'stroke-red-400';

  return (
    <div className="p-4 space-y-6">
      <h2 className="text-xl font-serif text-white">Prove Human</h2>

      {/* Circular gauge */}
      <div className="flex justify-center">
        <div className="relative w-40 h-40">
          <svg viewBox="0 0 120 120" className="w-full h-full -rotate-90">
            <circle cx="60" cy="60" r="50" fill="none" stroke="var(--color-navy-light)" strokeWidth="8" />
            <circle
              cx="60" cy="60" r="50" fill="none"
              className={ringColor}
              strokeWidth="8"
              strokeLinecap="round"
              strokeDasharray={`${score * 3.14} ${314 - score * 3.14}`}
            />
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className={`text-3xl font-serif tabular-nums ${scoreColor}`}>{score}</span>
            <span className="text-xs text-gray-500">% human</span>
          </div>
        </div>
      </div>

      {/* Evidence score.
          Two numbers on this screen move independently and people read them as
          the same thing. Evidence Score climbs as vouches and documents come
          in; the big % human gauge above does not move until a miner panel
          completes and writes the median of the reviewers' scores. Someone who
          collected five vouches and watched their spendable value stay at zero
          reasonably concluded the app was broken. Say plainly that evidence is
          the case, and the panel is the verdict. */}
      {vouchScore && (
        <div className="bg-navy rounded-xl p-3 border border-navy-light space-y-3">
          <div className="flex justify-around text-center">
            <div>
              <p className="text-lg text-white tabular-nums">{vouchScore.totalScore}</p>
              <p className="text-xs text-gray-500">Evidence Score</p>
            </div>
            <div className="w-px bg-navy-light" />
            <div>
              <p className="text-lg text-white tabular-nums">{vouchScore.vouchCount}</p>
              <p className="text-xs text-gray-500">Vouches</p>
            </div>
          </div>
          {score === 0 && vouchScore.totalScore > 0 && (
            <p className="text-xs text-gray-400 leading-relaxed border-t border-navy-light pt-3">
              Your evidence is building, but your % human is still 0. Vouches and
              documents do not set your score on their own, a miner does. Request a
              review below and the miners assigned to you will read this evidence and
              set your score between them.
            </p>
          )}
        </div>
      )}

      {/* Three steps: request a vouch, upload evidence, have a call with a
          miner. Each row carries its own button, so the card is the whole
          flow. Uploading evidence still starts a miner review on its own (see
          handleSubmitEvidence); step 3 is for people who only have vouches,
          which was the one path with no button at all. There is no live-call
          channel yet, so step 3's button opens a miner review panel; the call
          itself is still to be built. */}
      <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-3">
        <h3 className="text-sm font-medium text-white">Prove you are a unique human with one account</h3>
        <ol className="space-y-2">
          <ProveStep
            n={1}
            title="Request a vouch"
            detail="Verified friends stake their own points on you."
            action="Request a vouch"
            onClick={() => { setModal('request-vouch'); setVouchSuccess(false); setVouchError(null); }}
          />
          <ProveStep
            n={2}
            title="Add photos or a short video"
            detail="A photo of your ID, a photo of your face, or a short video of you. Only the miners reviewing you can see them."
            action={draftFiles.length > 0 ? `Photos and video (${draftFiles.length} ready)` : 'Add photos or video'}
            onClick={() => { setModal('submit-evidence'); setEvidenceError(null); setEvidenceNotice(null); void loadMyEvidence(); }}
          />
          {human.active ? (
            <ProveStep
              n={3}
              title="Ask for a Prove Human review"
              detail={`The network picks the miners who review you, ${DRAW_DELAY_TEXT} after you ask. They read your vouches, photos and video, and may meet you in person.`}
              action={panelLoading ? 'Asking…' : reviewRequested ? 'Asked' : 'Prove Human'}
              onClick={handleRequestPanel}
              disabled={panelLoading || reviewRequested || mustWait || pausedByPair}
            />
          ) : (
            <ProveStep
              n={3}
              title="Have a call with a miner"
              detail="A live call raises your % human score. The miner also reviews your vouches and evidence."
              action={panelLoading ? 'Requesting…' : reviewRequested ? 'Requested' : 'Request a call'}
              onClick={handleRequestPanel}
              disabled={panelLoading || reviewRequested}
            />
          )}
        </ol>
        {mustWait && (
          <p className="text-xs text-gray-400">
            A new review waits 7 days after the last one finished. You can ask again after {whenText(nextReviewAt)}.
          </p>
        )}
        {pausedByPair && !openPanel && (
          <p className="text-xs text-gray-400">
            This account is flagged as the same person as another. Ask for a pair check on the home screen instead of a review.
          </p>
        )}
        {human.active && openPanel && <DrawnReviewers panelId={openPanel.id} />}
        {panelError && !panelLoading && <p className="text-xs text-gold">{panelError}</p>}
        {openPanel && (
          <OpenReviewNotice
            panel={openPanel}
            confirming={panelWithdrawConfirming}
            busy={panelWithdrawBusy}
            onAsk={() => setPanelWithdrawConfirming(true)}
            onCancel={() => setPanelWithdrawConfirming(false)}
            onConfirm={() => handleWithdrawPanel(openPanel.id)}
          />
        )}
        {reviewRequested && !panelError && !panelLoading && callMessages.length === 0 && !(human.active && openPanel) && (
          <p className="text-xs text-teal">
            {human.active
              ? `Sent. The network picks your reviewers ${DRAW_DELAY_TEXT} after the next block carries it. A miner may also send you a link to talk; it shows up here.`
              : 'Request sent. When a miner sends you a call link, it shows up here.'}
          </p>
        )}
        {callMessages.length > 0 && (
          <div className="border-t border-navy-light pt-3 space-y-2">
            <p className="text-xs font-medium text-white">Message from a miner</p>
            {callMessages.map((m) => (
              <div key={m.id} className="bg-navy-dark rounded-lg p-3">
                <p className="text-sm text-gray-200 whitespace-pre-wrap break-words">
                  <Linkified text={m.text} />
                </p>
                <p className="text-[11px] text-gray-500 mt-1">{new Date(m.createdAt * 1000).toLocaleString()}</p>
              </div>
            ))}
          </div>
        )}
      </div>


      {/* Incoming vouch requests */}
      {incomingRequests.length > 0 && (
        <div>
          <h3 className="text-sm font-medium text-gray-300 mb-2">Incoming Vouch Requests</h3>
          {vouchActionError && (
            <p className="text-xs text-red-400 mb-2">{vouchActionError}</p>
          )}
          <div className="space-y-2">
            {incomingRequests.map(req => (
              <div key={req.id} className="bg-navy rounded-xl p-3 border border-navy-light">
                <div className="flex items-center justify-between mb-2">
                  <AccountName id={req.fromId} />
                  <span className={`text-xs px-2 py-0.5 rounded-full ${
                    req.status === 'pending' ? 'bg-gold/20 text-gold' : req.status === 'accepted' ? 'bg-green-900/30 text-green-400' : 'bg-red-900/30 text-red-400'
                  }`}>
                    {req.status}
                  </span>
                </div>
                {req.message && <p className="text-xs text-gray-400 mb-2">{req.message}</p>}
                {req.status === 'pending' && (
                  <>
                    {/* Vouching stakes real points. The card had no stake
                        control at all, which is part of why Accept did nothing
                        — the server requires a percentage and rejects anything
                        below the 5% minimum. Say what it costs before the tap. */}
                    <div className="flex items-center gap-2 mb-2">
                      <label className="text-xs text-gray-400 shrink-0">Stake</label>
                      <input
                        type="number"
                        min={MIN_STAKE_PERCENT}
                        max={100}
                        value={stakePercents[req.id] ?? MIN_STAKE_PERCENT}
                        onChange={(e) =>
                          setStakePercents((m) => ({ ...m, [req.id]: Number(e.target.value) }))
                        }
                        className="w-16 bg-navy-light border border-navy-light rounded px-2 py-1 text-xs text-white tabular-nums focus:border-teal focus:outline-none"
                      />
                      <span className="text-xs text-gray-400">
                        % · locks ≈{' '}
                        {displayPoints(
                          previewStake(stakePercents[req.id] ?? MIN_STAKE_PERCENT),
                        )}{' '}
                        pts
                      </span>
                    </div>
                    <p className="text-[11px] text-gray-500 mb-2">
                      You get this back if they turn out to be real. You lose it if a
                      court finds they are not.
                    </p>
                    <div className="flex gap-2">
                      <button
                        onClick={() =>
                          acceptVouchRequest(req, stakePercents[req.id] ?? MIN_STAKE_PERCENT)
                        }
                        disabled={vouchActionBusy === req.id}
                        className="flex-1 py-2 bg-teal/20 text-teal rounded-lg text-xs hover:bg-teal/30 transition-colors disabled:opacity-50"
                      >
                        {vouchActionBusy === req.id ? 'Staking…' : 'Accept & stake'}
                      </button>
                      <button
                        onClick={() => declineVouchRequest(req)}
                        disabled={vouchActionBusy === req.id}
                        className="flex-1 py-2 bg-red-900/20 text-red-400 rounded-lg text-xs hover:bg-red-900/30 transition-colors disabled:opacity-50"
                      >
                        Decline
                      </button>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Outgoing vouch requests */}
      {outgoingRequests.length > 0 && (
        <div>
          <h3 className="text-sm font-medium text-gray-300 mb-2">Outgoing Vouch Requests</h3>
          <div className="space-y-2">
            {outgoingRequests.map(req => (
              <div key={req.id} className="bg-navy rounded-xl p-3 border border-navy-light flex items-center justify-between">
                <div>
                  <AccountName id={req.toId} />
                  {req.message && <p className="text-xs text-gray-500 mt-0.5">{req.message}</p>}
                </div>
                <span className={`text-xs px-2 py-0.5 rounded-full ${
                  req.status === 'pending' ? 'bg-gold/20 text-gold' : req.status === 'accepted' ? 'bg-green-900/30 text-green-400' : 'bg-red-900/30 text-red-400'
                }`}>
                  {req.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Received vouches */}
      {receivedVouches.length > 0 && (
        <div>
          <h3 className="text-sm font-medium text-gray-300 mb-2">Who Has Vouched for You</h3>
          <div className="space-y-2">
            {receivedVouches.map((v, i) => (
              <div key={i} className="bg-navy rounded-xl p-3 border border-navy-light flex items-center justify-between">
                <AccountName id={v.voucherId} />
                <div className="text-right">
                  <p className="text-xs text-gray-400 tabular-nums">{v.stakedPercentage ?? '--'}%</p>
                  <p className="text-[11px] text-gray-500 tabular-nums">{displayPoints(String(v.stakeAmount))} pts</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Given vouches */}
      {givenVouches.length > 0 && (
        <div>
          <h3 className="text-sm font-medium text-gray-300 mb-2">Your Vouches for Others</h3>
          <div className="space-y-2">
            {givenVouches.map((v, i) => (
              <div key={i} className="bg-navy rounded-xl p-3 border border-navy-light">
                <div className="flex items-center justify-between">
                  <AccountName id={v.vouchedId} />
                  <div className="text-right">
                    <p className="text-xs text-gray-400 tabular-nums">{v.stakedPercentage ?? '--'}%</p>
                    <p className="text-[11px] text-gray-500 tabular-nums">{displayPoints(String(v.stakeAmount))} pts</p>
                  </div>
                </div>

                {withdrawConfirming === v.id ? (
                  <div className="mt-3 pt-3 border-t border-navy-light">
                    {/* Say the cost out loud before the tap. The person who
                        loses the score is not here to object, and the drop is
                        immediate — it can take them below what they need to
                        spend at all. */}
                    <p className="text-xs text-red-400">
                      Taking back your {displayPoints(String(v.stakeAmount))} points drops{' '}
                      <NameText id={v.vouchedId} />'s human score by {v.stakedPercentage ?? 0} points
                      right away. They may not be able to spend afterwards.
                    </p>
                    <div className="flex gap-2 mt-2">
                      <button
                        onClick={() => setWithdrawConfirming(null)}
                        disabled={withdrawBusy === v.id}
                        className="flex-1 text-xs py-2 rounded-lg border border-navy-light text-gray-300 disabled:opacity-50"
                      >
                        Keep vouching
                      </button>
                      <button
                        onClick={() => handleWithdrawVouch(v)}
                        disabled={withdrawBusy === v.id}
                        className="flex-1 text-xs py-2 rounded-lg bg-red-600 text-white disabled:opacity-50"
                      >
                        {withdrawBusy === v.id ? 'Taking back…' : 'Take back stake'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    onClick={() => { setWithdrawError(null); setWithdrawConfirming(v.id); }}
                    className="mt-2 text-xs text-gray-400 underline underline-offset-2"
                  >
                    Take back this stake
                  </button>
                )}
              </div>
            ))}
          </div>
          {withdrawError && <p className="text-xs text-red-400 mt-2">{withdrawError}</p>}
        </div>
      )}

      {/* How long the score holds (after the switch), or the old decay card */}
      {human.active && human.status ? (
        <ScoreHoldCard account={humanAccount} settings={human.status.settings} percentHuman={score} />
      ) : (
      <div className="bg-navy rounded-xl p-4 border border-navy-light">
        <h3 className="text-sm font-medium text-gray-300 mb-2">Decay Status</h3>
        <p className="text-xs text-gray-400">
          Scores decay 10% per 30 days without activity.
          In-person transactions offset decay.
        </p>
        <div className="mt-2 flex justify-between text-xs">
          <span className="text-gray-500">In-person tx this month</span>
          <span className="text-white">0 / 5 for offset</span>
        </div>
      </div>
      )}

      {/* Request Vouch Modal */}
      {modal === 'request-vouch' && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-end sm:items-center justify-center p-4">
          <div className="bg-navy-dark rounded-2xl w-full max-w-md p-6 border border-navy-light">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-serif text-white">Request Vouch</h3>
              <button onClick={() => setModal(null)} className="text-gray-500 hover:text-white text-xl">&times;</button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="text-xs text-gray-400 block mb-1">Friend's Account ID</label>
                <input
                  value={vouchToId}
                  onChange={(e) => setVouchToId(e.target.value)}
                  placeholder="Paste their account ID"
                  className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm font-mono placeholder-gray-600 focus:border-teal focus:outline-none"
                />
              </div>
              <div>
                <label className="text-xs text-gray-400 block mb-1">Message (optional)</label>
                <textarea
                  value={vouchMessage}
                  onChange={(e) => setVouchMessage(e.target.value)}
                  placeholder="Hey, can you vouch for me?"
                  rows={2}
                  className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none resize-none"
                />
              </div>

              {vouchError && <p className="text-xs text-red-400">{vouchError}</p>}
              {vouchSuccess && <p className="text-xs text-teal">Vouch request sent!</p>}

              <button
                onClick={handleRequestVouch}
                disabled={vouchLoading || !vouchToId.trim()}
                className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
              >
                {vouchLoading ? 'Sending...' : 'Send Request'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Evidence screen: real photos and video for the miners. */}
      {modal === 'submit-evidence' && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-end sm:items-center justify-center p-4">
          <div className="bg-navy-dark rounded-2xl w-full max-w-md p-6 border border-navy-light max-h-[90vh] overflow-y-auto">
            <div className="flex items-center gap-3 mb-4">
              <button
                onClick={() => setModal(null)}
                className="text-sm text-teal hover:underline"
                aria-label="Back"
              >
                &larr; Back
              </button>
              <h3 className="text-lg font-serif text-white">Photos and video</h3>
            </div>

            <div className="space-y-4">
              <div className="bg-navy rounded-xl p-3 border border-navy-light space-y-2 text-xs text-gray-300 leading-relaxed">
                <p>
                  Miners look at these to decide you are a real person with only one account.
                </p>
                <p>
                  <span className="text-white">Who can see them:</span> the miners reviewing your request, only
                  while it is open, and the person who runs the Alignment Economy computer your app connects to.
                  They are not put on the public record. Only a fingerprint of each file is, so miners can check
                  nothing was swapped.
                </p>
                <p>
                  They are deleted when your review finishes, runs out of time, or you withdraw it. If that
                  computer is switched off, miners cannot see them, and the review closes on its own.
                </p>
              </div>

              {myEvidence && !myEvidence.host.ready && (
                <p className="text-xs text-gold">{myEvidence.host.message ?? 'This node cannot take photos or video yet.'}</p>
              )}

              {!openPanel && (
                <>
                  <div>
                    <label htmlFor="evidence-kind" className="text-xs text-gray-400 block mb-1">What are you adding?</label>
                    <select
                      id="evidence-kind"
                      value={evidenceType}
                      onChange={(e) => setEvidenceType(e.target.value)}
                      className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white text-sm focus:border-teal focus:outline-none"
                    >
                      {EVIDENCE_KINDS.map((k) => (
                        <option key={k.id} value={k.id}>{k.label}</option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex items-center justify-center text-center bg-navy border border-dashed border-navy-light rounded-xl px-3 py-4 text-sm text-gray-300 cursor-pointer hover:border-teal transition-colors">
                      {uploading ? 'Uploading…' : 'Choose a photo or video'}
                      <input
                        type="file"
                        className="hidden"
                        multiple
                        accept={evidenceLimits.mediaTypes.join(',')}
                        onChange={handleEvidencePick}
                        disabled={uploading}
                        data-testid="evidence-file-input"
                      />
                    </label>
                    <label className="flex items-center justify-center text-center bg-navy border border-dashed border-navy-light rounded-xl px-3 py-4 text-sm text-gray-300 cursor-pointer hover:border-teal transition-colors">
                      Take a photo
                      {/* capture opens the camera on a phone; a computer shows the file picker. */}
                      <input
                        type="file"
                        className="hidden"
                        accept="image/jpeg,image/png,image/webp"
                        capture="user"
                        onChange={handleEvidencePick}
                        disabled={uploading}
                      />
                    </label>
                  </div>
                  <p className="text-[11px] text-gray-500">
                    Photos: JPEG, PNG or WebP. Video: MP4 or WebM. Up to {formatSize(evidenceLimits.maxFileBytes)} each,
                    {' '}{formatSize(evidenceLimits.maxApplicationBytes)} in all.
                  </p>
                </>
              )}

              {evidenceFiles.length > 0 && (
                <ul className="space-y-2" aria-label="Your photos and video">
                  {[...draftFiles, ...sharedFiles].map((f) => (
                    <li key={f.hash} className="flex items-center gap-3 bg-navy rounded-xl p-2 border border-navy-light">
                      <EvidenceThumb file={f} url={previews[f.hash]} />
                      <div className="flex-1 min-w-0">
                        <p className="text-xs text-white">{f.mimeType.startsWith('video/') ? 'Video' : 'Photo'} · {formatSize(f.sizeBytes)}</p>
                        <p className="text-[11px] text-gray-500">
                          {f.panelId === null ? 'Ready to send' : 'Shared with your open review'}
                        </p>
                      </div>
                      {f.panelId === null && (
                        <button
                          onClick={() => handleRemoveEvidence(f)}
                          className="text-xs text-red-400 hover:underline px-2"
                        >
                          Remove
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {evidenceError && <p className="text-xs text-red-400">{evidenceError}</p>}
              {evidenceNotice && <p className="text-xs text-teal">{evidenceNotice}</p>}
              {refusedPanel && (
                <p className="text-xs text-gold">
                  Your last review closed without a score: one of its files had already been used to verify
                  another account, and each file can prove only one person. Add your own photos and send a new review.
                </p>
              )}

              {openPanel ? (
                <p className="text-xs text-gray-400">
                  Your review is open, so its files are fixed. To change them, withdraw the review on the
                  Prove Human screen and start a new one.
                </p>
              ) : (
                <>
                  <button
                    onClick={async () => { await handleRequestPanel(); }}
                    disabled={panelLoading || uploading || draftFiles.length === 0}
                    className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
                  >
                    {panelLoading ? 'Sending…' : 'Send to miners for review'}
                  </button>
                  <p className="text-[11px] text-gray-500">Once sent, these files are fixed for this review.</p>
                  {panelError && <p className="text-xs text-gold">{panelError}</p>}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A miner's note with its http(s) links made tappable. Only http and https
 * become links; any other scheme (javascript:, data:) stays plain text.
 */
function Linkified({ text }: { text: string }) {
  return (
    <>
      {text.split(/(https?:\/\/[^\s]+)/g).map((part, i) =>
        /^https?:\/\//.test(part) ? (
          <a key={i} href={part} target="_blank" rel="noopener noreferrer" className="text-teal underline break-all">
            {part}
          </a>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

function ProveStep({
  n,
  title,
  detail,
  action,
  onClick,
  disabled = false,
}: {
  n: number;
  title: string;
  detail: string;
  action: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <li className="flex items-start gap-3 bg-navy-dark/60 rounded-lg p-3">
      <span className="w-6 h-6 rounded-full bg-teal/20 text-teal text-xs font-medium flex items-center justify-center shrink-0">
        {n}
      </span>
      <div className="flex-1 min-w-0">
        <p className="text-sm text-white">{title}</p>
        <p className="text-[11px] text-gray-500 mt-0.5 leading-relaxed">{detail}</p>
        <button
          onClick={onClick}
          disabled={disabled}
          className="mt-2 px-3 py-1.5 bg-teal text-white rounded-lg text-xs font-medium hover:bg-teal-dark transition-colors disabled:opacity-50 disabled:cursor-default"
        >
          {action}
        </button>
      </div>
    </li>
  );
}

function EvidenceThumb({ file, url }: { file: EvidenceFile; url: string | undefined }) {
  const box = 'w-14 h-14 rounded-lg bg-navy-dark shrink-0 object-cover';
  if (!url) return <div className={box} aria-hidden="true" />;
  if (file.mimeType.startsWith('video/')) {
    return <video src={url} className={box} muted playsInline aria-label="Your video" />;
  }
  return <img src={url} className={box} alt="Your upload" />;
}

/**
 * The open review: when it closes on its own, and a two-step withdraw. The
 * confirm step says what withdrawing does before the tap, because it deletes
 * the files and any scores already in stop counting.
 */
function OpenReviewNotice({
  panel,
  confirming,
  busy,
  onAsk,
  onCancel,
  onConfirm,
}: {
  panel: PanelSummary;
  confirming: boolean;
  busy: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const files = panel.evidenceHashes?.length ?? 0;
  return (
    <div className="border-t border-navy-light pt-3 space-y-2">
      <p className="text-xs text-gray-300">
        Your review is open{panel.deadline ? ` until ${new Date(panel.deadline * 1000).toLocaleString()}` : ''}.
        {files > 0 ? ` Miners can see your ${files === 1 ? 'file' : `${files} files`} until then.` : ''}
      </p>
      {confirming ? (
        <div className="bg-navy-dark rounded-lg p-3 space-y-2">
          <p className="text-xs text-gold">
            Withdraw this review? Your photos and video are deleted once the network records it, and no miner's score counts after that.
          </p>
          <div className="flex gap-2">
            <button
              onClick={onConfirm}
              disabled={busy}
              className="flex-1 py-2 bg-red-900/30 text-red-300 rounded-lg text-xs disabled:opacity-50"
            >
              {busy ? 'Withdrawing…' : 'Yes, withdraw'}
            </button>
            <button onClick={onCancel} disabled={busy} className="flex-1 py-2 bg-navy-light text-gray-300 rounded-lg text-xs">
              Keep it open
            </button>
          </div>
        </div>
      ) : (
        <button onClick={onAsk} className="text-xs text-red-400 hover:underline">
          Withdraw my review
        </button>
      )}
    </div>
  );
}
