import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { strictApi as api, type MinerStatus, type Account, type NetworkStatus } from '../../lib/api';
import { clearWallet, loadWallet } from '../../lib/keys';
import { displayPoints } from '../../lib/formatting';
import ComputerCard from '../../components/ComputerCard';
import { usePeopleAccount, usePeopleStatus } from '../../lib/people-send';
import {
  submitMinerRegistration,
  registrationSentAgoMs,
  clearRegistrationSent,
  REGISTRATION_STUCK_AFTER_MS,
} from '../../lib/register';

// The dashboard answers four questions and nothing else:
//   1. Am I a miner right now?
//   2. What is my computer doing for the network?
//   3. Did my computer earn today's node bonus?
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
  // The node bonus (people/node-bonus.ts): blocks this account signed today,
  // out of the day's blocks, and its tickets for the daily drawing.
  const people = usePeopleAccount(loadWallet()?.accountId ?? null);
  const peopleStatus = usePeopleStatus();
  const refreshPeople = people.refresh;
  useEffect(() => {
    const t = setInterval(refreshPeople, 30_000);
    return () => clearInterval(t);
  }, [refreshPeople]);
  const [minerStatus, setMinerStatus] = useState<MinerStatus | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [nodeDown, setNodeDown] = useState(false);
  const [unknownAccount, setUnknownAccount] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState('');
  // Bumped to re-render while a registration is in flight, so "pending" can
  // roll over to "stuck" on time even when no fetch result changes.
  const [, setTick] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchData = useCallback(async (): Promise<boolean> => {
    const wallet = loadWallet();
    if (!wallet) return false;
    const [minerRes, accountRes, networkRes] = await Promise.allSettled([
      api.getMinerStatus(wallet.accountId),
      api.getAccount(wallet.accountId),
      api.getNetworkStatus(),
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
    const wallet = loadWallet();
    if (!wallet) return;
    setRegistering(true);
    setRegisterError('');
    const result = await submitMinerRegistration(wallet.accountId, wallet.privateKey);
    if (!result.ok) setRegisterError(result.message);
    setRegistering(false);
    fetchData().catch(() => {});
  }

  function handleSignOut() {
    clearWallet();
    window.location.reload();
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

  const wallet = loadWallet();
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
  const today = people.data?.today ?? null;
  const uptime = peopleStatus?.settings['people.node_bonus_uptime'] ?? 0.99;
  const bonusPoints = peopleStatus?.settings['people.node_bonus_points'] ?? 144;
  const ticketDays = peopleStatus?.settings['people.ticket_window_days'] ?? 30;
  const onTrack = today !== null && today.blocks > 0 && today.signed >= today.blocks * uptime;

  return (
    <div className="space-y-5">
      {/* 1. Am I a miner right now? */}
      {regState === 'active' && (
        <div className="bg-teal/10 border border-teal/30 rounded-lg p-5">
          <div className="flex items-center gap-2.5">
            <span className="w-2.5 h-2.5 rounded-full bg-teal" />
            <h2 className="text-base font-semibold text-white">You are an active miner</h2>
          </div>
          <p className="text-sm text-muted mt-2">
            Keep your computer on. Each day it signs {Math.round(uptime * 100)}% or more of the blocks on time, you get {bonusPoints} earned points and one
            ticket in the daily drawing. Tickets count for {ticketDays} days.
          </p>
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
            Miners keep the record: your computer checks and signs blocks whenever it is on. Each day it signs nearly all of them, you get {bonusPoints} earned points and a ticket in the daily drawing of network fees.
          </p>
          <RegisterButton onClick={handleRegister} busy={registering} label="Become a miner" />
          {registerError && <p className="text-sm text-red mt-3">{registerError}</p>}
        </div>
      )}

      {regState === 'unknown' && (
        <div className="bg-gold/10 border border-gold/30 rounded-lg p-5">
          <h2 className="text-base font-semibold text-white">This network does not know the account you are signed in with</h2>
          <p className="text-xs text-muted font-mono break-all mt-2">{loadWallet()?.accountId}</p>
          <p className="text-sm text-muted mt-2">
            It was most likely made on another network, and this browser still remembers it. Log out, then sign in with an account from this network. If your node was only just started, give it a minute to catch up first.
          </p>
          <p className="text-sm text-muted mt-2">
            Logging out removes the account&apos;s keys from this browser. If you still need it, make sure you have its 12 words or its key file.
          </p>
          <button
            onClick={handleSignOut}
            className="mt-4 px-5 py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors"
          >
            Log out
          </button>
        </div>
      )}

      {regState === 'deactivated' && (
        <div className="bg-red/10 border border-red/30 rounded-lg p-5">
          <h2 className="text-base font-semibold text-white">Your miner is switched off</h2>
          <p className="text-sm text-muted mt-2">
            The network switches a miner off when its account is closed, or when the miner leaves. A paused account keeps its miner but gets no node bonus until someone adds it back.
          </p>
        </div>
      )}

      {/* 2. What is my computer doing for the network? */}
      {regState === 'active' && wallet && <ComputerCard accountId={wallet.accountId} privateKey={wallet.privateKey} />}

      {/* 3. Is there work waiting?   4. What have I earned? */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Tile
          to="/mining/income"
          label="Blocks signed today"
          value={regState === 'active' && today ? `${today.signed.toLocaleString()} of ${today.blocks.toLocaleString()}` : '--'}
          hint={regState !== 'active' ? 'Once you are a miner' : onTrack ? 'On track for the node bonus' : `Needs ${Math.round(uptime * 100)}% for the node bonus`}
          highlight={regState === 'active' && onTrack}
        />
        <Tile
          to="/mining/income"
          label="Drawing tickets"
          value={people.data ? people.data.tickets.toLocaleString() : '--'}
          hint={`Days with the node bonus, last ${ticketDays} days`}
        />
        <Tile
          to="/mining/income"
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
          <Link to="/mining/accounts" className="block rounded-md -m-1 p-1 hover:bg-teal/10 transition-colors" title="See all accounts">
            <Stat label="People" value={network?.participantCount?.toLocaleString() ?? '--'} />
            <div className="text-xs text-teal mt-0.5">See all &rarr;</div>
          </Link>
          <Stat label="Miners" value={network?.minerCount?.toLocaleString() ?? '--'} />
        </div>
      </div>
    </div>
  );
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
