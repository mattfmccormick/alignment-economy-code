import { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type MinerStatus, type Account, type NetworkStatus } from '../lib/api';
import { clearMinerWallet, loadMinerWallet } from '../lib/keys';
import { displayPoints } from '../lib/formatting';
import ComputerCard from '../components/ComputerCard';
import { useHumanAccount, useHumanStatus } from '../lib/human';
import {
  submitMinerRegistration,
  registrationSentAgoMs,
  clearRegistrationSent,
  REGISTRATION_STUCK_AFTER_MS,
} from '../lib/register';

// The dashboard answers four questions and nothing else:
//   1. Am I a miner right now?
//   2. What is my computer doing for the network?
//   3. Is there work waiting for me?
//   4. What have I earned?
//
// It used to carry an uptime gauge that was 100 or 0 depending on a boolean, a
// tier checklist with every box hardcoded to ticked, an "activity" panel that
// could only ever show its empty state, and the account's % Human (which
// belongs to the person in the wallet, not to the miner). Each of those looked
// like information and was not.

type RegState = 'active' | 'deactivated' | 'pending' | 'stuck' | 'none' | 'unknown';

/** Did the node answer that it has no such account (and none waiting for a block)? */
function isUnknownAccount(reason: unknown): boolean {
  const e = reason as { code?: string; error?: { pending?: unknown } } | null;
  return e?.code === 'NOT_FOUND' && e.error?.pending !== true;
}

export default function Dashboard() {
  // After the switch to the proof-of-human rules, the work waiting is the
  // checks the network drew this miner for (My checks).
  const humanRules = useHumanStatus();
  const { account: humanAccount, refresh: refreshSeats } = useHumanAccount(loadMinerWallet()?.accountId ?? null, humanRules.active);
  const seatCount = humanAccount?.miner ? humanAccount.miner.seats.length : null;
  useEffect(() => {
    if (!humanRules.active) return;
    const t = setInterval(() => void refreshSeats(), 30_000);
    return () => clearInterval(t);
  }, [humanRules.active, refreshSeats]);
  const [minerStatus, setMinerStatus] = useState<MinerStatus | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [toReview, setToReview] = useState<number | null>(null);
  const [votesDue, setVotesDue] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [nodeDown, setNodeDown] = useState(false);
  const [unknownAccount, setUnknownAccount] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState('');
  const [showTiers, setShowTiers] = useState(false);
  // Bumped to re-render while a registration is in flight, so "pending" can
  // roll over to "stuck" on time even when no fetch result changes.
  const [, setTick] = useState(0);
  const navigate = useNavigate();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchData = useCallback(async (): Promise<boolean> => {
    const wallet = loadMinerWallet();
    if (!wallet) return false;
    const [minerRes, accountRes, networkRes, panelsRes, juryRes] = await Promise.allSettled([
      api.getMinerStatus(wallet.accountId),
      api.getAccount(wallet.accountId),
      api.getNetworkStatus(),
      api.getAssignedPanels(wallet.accountId),
      api.getJuryDuty(wallet.accountId),
    ]);

    // The node being unreachable and "you are not a miner" are different
    // problems with different fixes. Only the status call decides which.
    setNodeDown(minerRes.status === 'rejected' && networkRes.status === 'rejected');

    let isMiner = false;
    if (minerRes.status === 'fulfilled' && minerRes.value.success) {
      setMinerStatus(minerRes.value.data);
      isMiner = minerRes.value.data.isMiner;
      if (isMiner) clearRegistrationSent();
    }
    if (accountRes.status === 'fulfilled' && accountRes.value.success) {
      setAccount(accountRes.value.data);
      setUnknownAccount(false);
    } else if (accountRes.status === 'rejected') {
      // The browser keeps a sign-in for good, so after a new network is set up
      // on the same machine it is still signed in with an account of the old one.
      setUnknownAccount(isUnknownAccount(accountRes.reason));
    }
    if (networkRes.status === 'fulfilled' && networkRes.value.success) setNetwork(networkRes.value.data);
    if (panelsRes.status === 'fulfilled' && panelsRes.value.success) {
      setToReview(
        panelsRes.value.data.assignments.filter(
          (a) => !a.myReviewSubmitted && !a.missed && a.panelStatus !== 'complete',
        ).length,
      );
    }
    if (juryRes.status === 'fulfilled' && juryRes.value.success) {
      // A vote to seal, or a sealed vote to reveal.
      setVotesDue(
        juryRes.value.data.filter((a) => (a.status === 'voting' && !a.committed) || (a.status === 'revealing' && a.committed && !a.revealed)).length,
      );
    }
    setLoading(false);
    return isMiner;
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function loop() {
      const isMiner = await fetchData().catch(() => false);
      if (cancelled) return;
      setTick((n) => n + 1);
      // Poll fast while waiting on a registration to commit, slowly once settled.
      timer.current = setTimeout(loop, isMiner ? 30000 : 3000);
    }
    loop();
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [fetchData]);

  async function handleRegister() {
    const wallet = loadMinerWallet();
    if (!wallet) return;
    setRegistering(true);
    setRegisterError('');
    const result = await submitMinerRegistration(wallet.accountId, wallet.privateKey);
    if (!result.ok) setRegisterError(result.message);
    setRegistering(false);
    fetchData().catch(() => {});
  }

  function handleSignOut() {
    clearMinerWallet();
    navigate('/login');
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="flex items-center gap-3 text-muted">
          <Spinner />
          Loading...
        </div>
      </div>
    );
  }

  if (nodeDown) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="bg-red/10 border border-red/20 rounded-lg p-6 max-w-md text-center">
          <p className="text-sm text-red mb-2">Can&apos;t reach your node.</p>
          <p className="text-xs text-muted">Make sure it is running, then this page will reconnect on its own.</p>
        </div>
      </div>
    );
  }

  const wallet = loadMinerWallet();
  const miner = minerStatus?.miner ?? null;
  const sentAgo = registrationSentAgoMs();
  const regState: RegState = miner?.isActive
    ? 'active'
    : miner
      ? 'deactivated'
      : unknownAccount
        ? 'unknown'
        : sentAgo === null
          ? 'none'
          : sentAgo < REGISTRATION_STUCK_AFTER_MS
            ? 'pending'
            : 'stuck';
  const tier = miner?.tier === 2 ? 2 : 1;
  // Tier 2 needs the miner's own account verified as human (50% or more, the
  // same floor that keeps a miner active). A miner let in early under the
  // network's start-up exemption can sit below it, and doing good work alone
  // will never move them up, so say what will.
  const needsVerification = account !== null && account.percentHuman < 50;

  return (
    <div className="space-y-5">
      {/* 1. Am I a miner right now? */}
      {regState === 'active' && (
        <div className="bg-teal/10 border border-teal/30 rounded-lg p-5">
          <div className="flex items-center gap-2.5">
            <span className="w-2.5 h-2.5 rounded-full bg-teal" />
            <h2 className="text-base font-semibold text-white">You are an active miner</h2>
            <span className="text-xs font-semibold text-teal border border-teal/40 rounded px-2 py-0.5">Tier {tier}</span>
          </div>
          <p className="text-sm text-muted mt-2">
            {tier === 2
              ? humanRules.active
                ? 'Tier 2 miners take the larger share of network fees. Finish every check you are drawn for and pass the test cases to stay here.'
                : 'Tier 2 miners take the larger share of network fees. Keep reviews accurate and never miss jury duty to stay here.'
              : needsVerification
                ? 'Tier 1 is where every miner starts. Your own account has to be verified as human before you can move up to Tier 2.'
                : humanRules.active
                  ? 'Tier 1 is where every miner starts. Finish every check you are drawn for and pass the test cases to move up to Tier 2.'
                  : 'Tier 1 is where every miner starts. Do the work accurately and show up for jury duty to move up to Tier 2.'}
            {' '}
            <button onClick={() => setShowTiers((v) => !v)} className="text-teal hover:underline">
              {showTiers ? 'Hide' : 'How tiers work'}
            </button>
          </p>
          {showTiers && <TierExplainer humanRules={humanRules.active} />}
        </div>
      )}

      {regState === 'pending' && (
        <div className="bg-gold/10 border border-gold/30 rounded-lg p-5">
          <div className="flex items-center gap-3">
            <Spinner />
            <h2 className="text-base font-semibold text-white">Registering you on the network</h2>
          </div>
          <p className="text-sm text-muted mt-2">
            Your signed registration was accepted. It takes effect when the next block is confirmed, usually about ten seconds. This page updates by itself.
          </p>
        </div>
      )}

      {regState === 'stuck' && (
        <div className="bg-red/10 border border-red/30 rounded-lg p-5">
          <h2 className="text-base font-semibold text-white">Your registration has not been confirmed</h2>
          <p className="text-sm text-muted mt-2">
            The network accepted it but has not confirmed a block since. That usually means your node is not connected to enough other nodes to confirm blocks right now. Nothing is lost. You can send it again.
          </p>
          <RegisterButton onClick={handleRegister} busy={registering} label="Send registration again" />
          {registerError && <p className="text-sm text-red mt-3">{registerError}</p>}
        </div>
      )}

      {regState === 'none' && (
        <div className="bg-panel border border-border rounded-lg p-5">
          <h2 className="text-base font-semibold text-white">This account is not a miner yet</h2>
          <p className="text-sm text-muted mt-2">
            Miners check that accounts belong to real people, sit on juries when someone is challenged, and keep the record: your computer checks and signs blocks whenever it is on. You earn a share of network fees for it.
          </p>
          <RegisterButton onClick={handleRegister} busy={registering} label="Register as Miner" />
          {registerError && <p className="text-sm text-red mt-3">{registerError}</p>}
        </div>
      )}

      {regState === 'unknown' && (
        <div className="bg-gold/10 border border-gold/30 rounded-lg p-5">
          <h2 className="text-base font-semibold text-white">This network does not know the account you are signed in with</h2>
          <p className="text-xs text-muted font-mono break-all mt-2">{loadMinerWallet()?.accountId}</p>
          <p className="text-sm text-muted mt-2">
            It was most likely made on another network, and this browser still remembers it. Sign out, then sign in with an account from this network. If your node was only just started, give it a minute to catch up first.
          </p>
          <p className="text-sm text-muted mt-2">
            Signing out removes the account&apos;s keys from this browser. If you still need it, make sure you have its 12 words or its key file.
          </p>
          <button
            onClick={handleSignOut}
            className="mt-4 px-5 py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors"
          >
            Sign out
          </button>
        </div>
      )}

      {regState === 'deactivated' && (
        <div className="bg-red/10 border border-red/30 rounded-lg p-5">
          <h2 className="text-base font-semibold text-white">Your miner is switched off</h2>
          <p className="text-sm text-muted mt-2">
            The network deactivates a miner when the person behind it is no longer verified as human. Open the wallet, go to Verify, and get reviewed again. Then come back and register.
          </p>
        </div>
      )}

      {/* 2. What is my computer doing for the network? */}
      {regState === 'active' && wallet && <ComputerCard accountId={wallet.accountId} privateKey={wallet.privateKey} />}

      {/* 3. Is there work waiting?   4. What have I earned? */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {humanRules.active ? (
          <Tile
            to="/checks"
            label="Checks to do"
            value={regState === 'active' ? fmtCount(seatCount) : '--'}
            hint={seatCount ? 'Do them before the deadline' : 'Nothing waiting'}
            highlight={regState === 'active' && !!seatCount}
          />
        ) : (
          <Tile
            to="/verify"
            label="People to verify"
            value={regState === 'active' ? fmtCount(toReview) : '--'}
            hint={toReview ? 'Review them now' : 'Nothing waiting'}
            highlight={regState === 'active' && !!toReview}
          />
        )}
        <Tile
          to="/court"
          label="Jury votes due"
          value={regState === 'active' ? fmtCount(votesDue) : '--'}
          hint={votesDue ? 'Vote before the deadline' : 'Nothing waiting'}
          highlight={regState === 'active' && !!votesDue}
        />
        <Tile
          to="/income"
          label="Earned points"
          value={account ? displayPoints(account.earnedBalance) : '--'}
          hint="See where it came from"
          gold
        />
      </div>

      {/* Network, one line */}
      <div className="bg-panel border border-border rounded-lg p-5">
        <h3 className="text-sm font-medium text-muted mb-3">Network</h3>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <Stat label="Day" value={network?.currentDay?.toLocaleString() ?? '--'} />
          <Stat label="Block" value={network?.blockHeight?.toLocaleString() ?? '--'} />
          <Link to="/accounts" className="block rounded-md -m-1 p-1 hover:bg-teal/10 transition-colors" title="See all accounts">
            <Stat label="People" value={network?.participantCount?.toLocaleString() ?? '--'} />
            <div className="text-xs text-teal mt-0.5">See all &rarr;</div>
          </Link>
          <Stat label="Miners" value={network?.minerCount?.toLocaleString() ?? '--'} />
        </div>
      </div>
    </div>
  );
}

function fmtCount(n: number | null): string {
  return n === null ? '--' : n.toLocaleString();
}

function Spinner() {
  return (
    <svg className="w-5 h-5 animate-spin text-gold flex-shrink-0" fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

function RegisterButton({ onClick, busy, label }: { onClick: () => void; busy: boolean; label: string }) {
  return (
    <button
      onClick={onClick}
      disabled={busy}
      className="mt-4 px-5 py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
    >
      {busy ? 'Sending...' : label}
    </button>
  );
}

function Tile({
  to, label, value, hint, highlight, gold,
}: { to: string; label: string; value: string; hint: string; highlight?: boolean; gold?: boolean }) {
  return (
    <Link
      to={to}
      className={`block rounded-lg border p-5 transition-colors ${
        highlight ? 'bg-teal/10 border-teal/40 hover:border-teal' : 'bg-panel border-border hover:border-teal/40'
      }`}
    >
      <div className="text-sm font-medium text-muted">{label}</div>
      <div className={`text-3xl font-bold mt-1 ${gold ? 'text-gold' : 'text-white'}`}>{value}</div>
      <div className={`text-xs mt-2 ${highlight ? 'text-teal' : 'text-muted'}`}>{hint} &rarr;</div>
    </Link>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] text-muted uppercase tracking-wider">{label}</div>
      <div className="text-lg font-semibold font-mono mt-0.5">{value}</div>
    </div>
  );
}

// The numbers behind tiers are network parameters that can be changed by
// governance, so this states the rules without quoting figures that would go
// stale. The old card listed stake and uptime thresholds the protocol never had,
// and later an "online reliably" rule that was dropped in December 2026.
// Mirrors ae-node/src/mining/tiers.ts.
function TierExplainer({ humanRules }: { humanRules: boolean }) {
  return (
    <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div className="bg-bg border border-border rounded-lg p-4">
        <div className="text-sm font-semibold text-white mb-1">Tier 1</div>
        <p className="text-xs text-muted leading-relaxed">
          Every registered miner. Runs a node that helps keep the record, verifies people, and shares the smaller part of network fees while their computer is on duty.
        </p>
      </div>
      <div className="bg-bg border border-border rounded-lg p-4">
        <div className="text-sm font-semibold text-white mb-1">Tier 2</div>
        <p className="text-xs text-muted leading-relaxed">
          {humanRules
            ? 'Miners at least 50% human who finish every check they are drawn for and pass the hidden test cases. They share the larger part of fees while their computer is on duty. Tiers are checked once a day. Slip on any of those and you drop back to Tier 1.'
            : 'Verified miners with a track record: accurate reviews, every assignment finished, no missed jury duty. They share the larger part of fees while their computer is on duty. Tiers are checked once a day. Slip on any of those and you drop back to Tier 1.'}
        </p>
      </div>
    </div>
  );
}
