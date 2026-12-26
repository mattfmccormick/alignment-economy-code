import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAccount } from '../hooks/useAccount';
import { loadWallet, clearWallet } from '../lib/keys';
import { api } from '../lib/api';
import { wsClient } from '../lib/websocket';
import { PendingLabel } from '../components/wallet/PendingLabel';
import { chainDay, runDueRecurringTransfers, type RecurringRunResult } from '../lib/recurring';
import { ShareDisplay } from '../components/wallet/ShareDisplay';
import { BalanceCard } from '../components/wallet/BalanceCard';
import { AllocationBar } from '../components/wallet/AllocationBar';
import { displayPoints, timeAgo, countdown, secondsUntilDailyExpiry, accountKindText } from '../lib/formatting';
import type { TransactionData, NetworkStatus } from '../lib/types';
import { useContacts } from '../lib/contacts';
import { FlagBanner } from '../components/human/FlagBanner';

/** While a payment is waiting for its block, look again this often. */
const PENDING_REFRESH_MS = 10_000;
/** A wallet left open overnight looks this often whether a recurring transfer is due. */
const RECURRING_CHECK_MS = 10 * 60_000;

export function Wallet() {
  const wallet = loadWallet();
  const { nameOf } = useContacts();
  const { account, loading, error } = useAccount(wallet?.accountId ?? null);
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [transactions, setTransactions] = useState<TransactionData[]>([]);
  const [notSent, setNotSent] = useState<RecurringRunResult['failed']>([]);
  // Real countdown to the 08:59 UTC expiry boundary. This was the literal
  // string "Expires in 14h", shown at every hour of every day — so someone
  // opening the app ten minutes before the boundary was told they had
  // fourteen hours to spend points that were about to vanish.
  const [secsToExpiry, setSecsToExpiry] = useState(() => secondsUntilDailyExpiry());

  useEffect(() => {
    const t = setInterval(() => setSecsToExpiry(secondsUntilDailyExpiry()), 60_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const look = () => api.getNetworkStatus().then((r) => {
      if (!r.success) return;
      setNetwork(r.data);

      // Fire any recurring transfers that are due.
      //
      // This runs in the WALLET, not the node, because every transaction needs
      // the user's ML-DSA signature and the node neither holds that key nor
      // should. See lib/recurring.ts for the full reasoning, including the cost:
      // transfers only fire while the app is open.
      const day = chainDay(r);
      if (wallet?.accountId && wallet.privateKey && day) {
        runDueRecurringTransfers(wallet, day)
          .then((out) => {
            if (out.failed.length > 0) setNotSent((before) => [...before, ...out.failed]);
            // Refresh the list so a transfer that just fired shows up rather
            // than appearing on the next visit.
            if (out.executed > 0 && wallet.accountId) {
              api.getTransactions(wallet.accountId, 1, 5).then((tr) => {
                if (tr.success) setTransactions(tr.data.transactions);
              });
            }
          })
          .catch(() => { /* scheduled sends must never block the wallet loading */ });
      }
    });
    look();
    const t = setInterval(look, RECURRING_CHECK_MS);
    if (wallet?.accountId) {
      api.getTransactions(wallet.accountId, 1, 5).then((r) => {
        if (r.success) setTransactions(r.data.transactions);
      });
    }
    return () => clearInterval(t);
  }, [wallet?.accountId]);

  // Settled payments lose their "Pending" label without leaving the screen: at
  // once when the balance moves, and on a timer for one that was cancelled,
  // which moves nothing.
  const accountId = wallet?.accountId;
  const anyPending = transactions.some((tx) => tx.blockNumber === null);
  useEffect(() => {
    if (!accountId) return;
    const reload = () => {
      api.getTransactions(accountId, 1, 5).then((r) => { if (r.success) setTransactions(r.data.transactions); });
    };
    const unsub = wsClient.on('balance:updated', (data) => { if (data.accountId === accountId) reload(); });
    const t = anyPending ? setInterval(reload, PENDING_REFRESH_MS) : undefined;
    return () => {
      unsub();
      clearInterval(t);
    };
  }, [accountId, anyPending]);

  if (!wallet) return null; // Should redirect to onboarding

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="w-8 h-8 border-2 border-teal border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (error || !account) {
    const notOnNode = /not found/i.test(error || '');
    return (
      <div className="p-6 max-w-md mx-auto text-center space-y-4">
        <div className="bg-red-500/10 border border-red-500/20 rounded-xl p-4">
          <p className="text-sm text-red-400 mb-1">{notOnNode ? "This wallet isn't on the connected network" : (error || 'Failed to load account')}</p>
          <p className="text-xs text-gray-400">
            {notOnNode
              ? 'This account was created on a different network or database, so the node running now does not have it. Reconnect to its original network, or start over with a new wallet.'
              : 'Could not load your account. The node may be unreachable.'}
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <button
            onClick={() => window.location.reload()}
            className="w-full py-3 bg-navy border border-navy-light text-white rounded-xl text-sm hover:border-teal transition-colors"
          >
            Retry
          </button>
          <button
            onClick={() => { clearWallet(); window.location.reload(); }}
            className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors"
          >
            Start over with a new wallet
          </button>
        </div>
        <p className="text-[11px] text-gray-500">
          "Start over" clears this saved wallet and returns to setup. Your 12-word recovery phrase still restores the old account on its original network.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <ShareDisplay
        percentOfEconomy={account.percentOfEconomy || 0}
        participantCount={network?.participantCount || 0}
      />

      <BalanceCard
        earnedBalance={account.earnedBalance}
        lockedBalance={account.lockedBalance}
      />

      {account.isEscrowed && (
        <div className="mx-4 bg-red-500/10 rounded-xl p-4 border border-red-500/40">
          <div className="flex items-start gap-3">
            <span className="text-red-400 text-lg shrink-0">⚠</span>
            <div>
              <p className="text-sm font-medium text-red-300">You have been challenged in court</p>
              <p className="text-xs text-gray-400 mt-0.5">
                A miner says this account is not a real, unique person. Your earned
                points are frozen until the case ends. Daily points still work. You
                can answer, add evidence, and ask for a jury right away.
              </p>
              <Link
                to="/court"
                className="inline-block text-xs text-red-300 mt-2 hover:text-red-200"
              >
                See the case and tell your side →
              </Link>
            </div>
          </div>
        </div>
      )}

      <FlagBanner />

      {notSent.length > 0 && (
        <div role="alert" className="mx-4 bg-gold/10 rounded-xl p-4 border border-gold/40">
          <p className="text-sm font-medium text-gold">A recurring transfer may not have gone out</p>
          {notSent.map((f) => (
            <p key={f.id} className="text-xs text-gray-300 mt-1">
              {displayPoints(f.amount)} points to {nameOf(f.toId) ?? f.toId}: {f.reason}
            </p>
          ))}
          <p className="text-xs text-gray-400 mt-1">
            It will not be tried again for this date. <Link to="/history" className="text-teal">Check your history</Link>, and if
            it is not there, <Link to="/send" className="text-teal">send it yourself</Link>.
          </p>
        </div>
      )}

      {/* A business or group gets no daily points and has nothing to prove
          (white paper section 2: only people get a daily allocation). */}
      {account.type && account.type !== 'individual' ? (
        <div className="bg-navy rounded-xl p-4 mx-4 border border-navy-light">
          <p className="text-sm font-medium text-white">{accountKindText(account.type)}</p>
          <p className="text-xs text-gray-400 mt-1">
            It gets and sends points like anyone, but gets no daily points, and it doesn&apos;t need to prove it is human.
          </p>
        </div>
      ) : (
      <>
      <VerificationStatus percentHuman={account.percentHuman ?? 0} />

      <div className="bg-navy rounded-xl p-4 mx-4 border border-navy-light space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium text-gray-300">Allocations</h3>
          <span className={`text-xs ${secsToExpiry < 7200 ? 'text-amber-400' : 'text-gray-500'}`}>
            {secsToExpiry < 7200
              ? `Resets in ${countdown(secsToExpiry)}. Spend or lose.`
              : `Resets in ${countdown(secsToExpiry)}`}
          </span>
        </div>
        <p className="text-[11px] text-gray-500 -mt-1">
          Unspent Daily, Supportive and Ambient points reset every night.
          Earned points never expire.
        </p>
        <AllocationBar label="Daily" total={String(144_000_000_000)} remaining={account.activeBalance} />
        <AllocationBar label="Supportive" total={String(14_400_000_000)} remaining={account.supportiveBalance} />
        <AllocationBar label="Ambient" total={String(1_440_000_000)} remaining={account.ambientBalance} />
      </div>
      </>
      )}

      <div className="mx-4">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-medium text-gray-300">Recent Activity</h3>
          <Link to="/history" className="text-xs text-teal hover:text-teal-dark">See all</Link>
        </div>
        {transactions.length === 0 ? (
          <p className="text-xs text-gray-500 text-center py-4">No transactions yet</p>
        ) : (
          <div className="space-y-1">
            {/* Each row opens the full detail: counterparty, exact time, memo,
                and for an outgoing payment the gap between what you paid and
                what actually arrived. All of that already came back from the
                API and was being discarded here.

                Received rows show netAmount, not amount: the recipient never
                saw the sender's fee or verification burn, so `amount` would
                overstate what landed in their balance. */}
            {transactions.map((tx) => {
              const outgoing = tx.from === wallet.accountId;
              const other = outgoing ? tx.to : tx.from;
              const otherName = nameOf(other);
              return (
                <Link
                  key={tx.id}
                  to={`/tx/${tx.id}`}
                  className="bg-navy rounded-lg p-3 flex items-center justify-between border border-navy-light hover:border-teal/40 transition-colors"
                >
                  <div className="min-w-0">
                    <p className="text-sm text-white">
                      {outgoing ? 'Sent' : 'Received'}
                      {otherName && <span className="text-gray-300">{outgoing ? ' to ' : ' from '}{otherName}</span>}
                      {tx.blockNumber === null && <PendingLabel />}
                    </p>
                    {!otherName && <p className="text-[10px] text-gray-500 font-mono break-all">{other}</p>}
                    <p className="text-xs text-gray-500">
                      {tx.blockNumber === null ? 'Waiting for the next block' : timeAgo(tx.timestamp)}
                    </p>
                  </div>
                  <p
                    className={`text-sm tabular-nums shrink-0 ${
                      outgoing ? 'text-red-400' : 'text-teal'
                    }`}
                  >
                    {outgoing ? '-' : '+'}
                    {displayPoints(outgoing ? tx.amount : tx.netAmount)}
                  </p>
                </Link>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function VerificationStatus({ percentHuman }: { percentHuman: number }) {
  const fullyVerified = percentHuman >= 100;
  const unverified = percentHuman === 0;

  if (fullyVerified) {
    return (
      <div className="mx-4 flex items-center justify-between bg-navy rounded-xl px-4 py-2 border border-teal/40">
        <span className="text-xs text-gray-400">Verification</span>
        <span className="text-sm text-teal">✓ 100% human · full spend</span>
      </div>
    );
  }

  if (unverified) {
    return (
      <Link
        to="/verify"
        className="block mx-4 bg-red-500/10 rounded-xl p-4 border border-red-500/40 hover:border-red-500/70 transition-colors"
      >
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm font-medium text-red-300">Not verified yet</p>
            {/* Said "your daily mint accumulates", which is the opposite of
                what the node does. expireDaily zeroes every non-zero daily
                balance each night regardless of verification, so an unverified
                user was told their points were piling up while they evaporated
                nightly. */}
            <p className="text-xs text-gray-400 mt-0.5">
              You get points every day, but they transfer as 0 until a miner
              verifies you. Unspent points reset each night either way.
            </p>
          </div>
          <span className="text-red-300 text-xl">→</span>
        </div>
      </Link>
    );
  }

  return (
    <Link
      to="/verify"
      className="block mx-4 bg-gold/10 rounded-xl p-4 border border-gold/40 hover:border-gold/70 transition-colors"
    >
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-medium text-gold">{percentHuman}% verified</p>
          {/* The discount applies to DAILY points only. Earned points transfer
              at full value (core/transaction.ts gates on isDailyPointType), and
              the Send screen has always said so — leaving this card claiming a
              flat multiplier meant the two screens told the same user different
              things about the same money. */}
          <p className="text-xs text-gray-400 mt-0.5">
            {percentHuman}% of a daily-point payment reaches them; the rest
            burns. Earned points always send in full.
          </p>
        </div>
        <span className="text-gold text-xl">→</span>
      </div>
    </Link>
  );
}
