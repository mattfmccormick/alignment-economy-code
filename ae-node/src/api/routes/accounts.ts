import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { getAccount, getTotalEarnedPool, listAccounts } from '../../core/account.js';
import { getMinerByAccount } from '../../mining/registration.js';
import { SqliteValidatorSet } from '../../core/consensus/SqliteValidatorSet.js';
import type { AccountListFilter, AccountListSort } from '../../core/stores/IAccountStore.js';
import { isFrozen } from '../../court/freeze.js';
import { deriveAccountId } from '../../core/crypto.js';
import {
  isAccountRegistrationPending,
  registrationDropFor,
  requiredRegistrationPowBits,
  submitAccountRegistration,
  type AccountRegistration,
} from '../../core/account-registration.js';
import { getNetworkId } from '../../core/network-id.js';
import { transactionStore } from '../../core/transaction.js';
import { publicTx } from '../public-tx.js';
import { standingPaymentsOf } from '../../core/standing-order.js';
import { validateBody } from '../middleware/validate.js';
import * as schemas from '../schemas.js';
import type { AccountType } from '../../core/types.js';

/**
 * Gossips a pending account registration to peers so whichever validator
 * proposes next can include it. Supplied by the runner; hand-built test apps
 * omit it (their registrations still queue, and the test commits them).
 */
export type AccountBroadcaster = (reg: AccountRegistration) => void;

// Short-TTL cache for the expensive share-history computation (audit #12).
//
// share-history walks every account across up to a year of days, which is O(days
// x accounts) and blocks the event loop; the endpoint is unauthenticated, so a
// flood was a cheap way to stall the node. This bounds the common flood (the
// same account refreshing, or one attacker hammering a handful of ids) to one
// computation per account per TTL. It does NOT bound a flood across thousands of
// DISTINCT ids - only the IP limiter does that today - so the real fix remains
// the per-day snapshot table noted at the query below. Kept tiny and self-
// evicting so it cannot itself become a memory sink.
const SHARE_HISTORY_TTL_MS = 15_000;
const SHARE_HISTORY_CACHE_MAX = 500;
const shareHistoryCache = new Map<string, { at: number; body: unknown }>();

function shareHistoryCacheGet(key: string): unknown | null {
  const hit = shareHistoryCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SHARE_HISTORY_TTL_MS) {
    shareHistoryCache.delete(key);
    return null;
  }
  return hit.body;
}

function shareHistoryCacheSet(key: string, body: unknown): void {
  if (shareHistoryCache.size >= SHARE_HISTORY_CACHE_MAX) {
    // Cheapest bounded eviction: drop the oldest inserted entry.
    const oldest = shareHistoryCache.keys().next().value;
    if (oldest !== undefined) shareHistoryCache.delete(oldest);
  }
  shareHistoryCache.set(key, { at: Date.now(), body });
}

export function accountRoutes(db: DatabaseSync, accountBroadcaster?: AccountBroadcaster): Router {
  const router = Router();

  // POST /accounts - ask the network to create an account (no auth).
  //
  // Body: { type, publicKey, nonce, signature }. The client makes its ML-DSA
  // keypair on the device (from a BIP39 mnemonic in the apps) and sends ONLY
  // the public key, plus two proofs (core/account-registration.ts):
  //   - signature: by the account's own key over
  //     "ae-account-register-v2\n<networkId>\n<genesisHash>\n<accountId>\n<type>";
  //   - nonce: proof of work over that signature, sha256 of
  //     "ae-account-pow-v2\n<networkId>\n<publicKey>\n<sha256 of the signature bytes>\n<nonce>"
  //     must start with the zero bits GET /status accountRegistration.powBits
  //     reports (the base, plus more in a busy hour).
  //
  // This does NOT create the account. It checks the registration, queues it
  // for the next block, gossips it, and answers 202 { accountId, pending: true }.
  // The account exists once a committed block carries it; poll
  // GET /accounts/:id until it answers 200. Sending the same registration
  // again is harmless (still pending, or the existing account once it landed).
  //
  // A request without a publicKey is refused: the server never generates
  // keys (it used to, and returned the private key over HTTP). New accounts
  // always start at percentHuman 0; score is earned through verification.
  router.post('/', validateBody(schemas.createAccount), (req, res, next) => {
    try {
      const body = req.body?.payload || req.body || {};
      const { type, nonce, signature } = body;
      const validTypes: AccountType[] = ['individual', 'company', 'government', 'ai_bot'];
      if (!validTypes.includes(type)) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_TYPE', message: `Invalid account type. Must be one of: ${validTypes.join(', ')}` },
        });
        return;
      }

      if (body.publicKey === undefined || body.publicKey === null || body.publicKey === '') {
        res.status(400).json({
          success: false,
          error: {
            code: 'PUBLIC_KEY_REQUIRED',
            message: 'publicKey is required. Generate the keypair on your own device and send only the public key.',
          },
        });
        return;
      }

      // Validate the public key shape (hex, ML-DSA-65 = 1952 bytes = 3904 hex chars)
      const rawKey = body.publicKey;
      if (typeof rawKey !== 'string' || rawKey.length !== 3904 || !/^[0-9a-fA-F]+$/.test(rawKey)) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_PUBLIC_KEY', message: 'publicKey must be a 1952-byte hex string (ML-DSA-65)' },
        });
        return;
      }
      // The proofs are defined over the lowercase key, so a client that sends
      // upper case but follows the spec still verifies.
      const publicKey = rawKey.toLowerCase();
      const accountId = deriveAccountId(publicKey);

      // Already on the chain: nothing to do, and no proof needed to say so.
      // Lets a wallet that is restoring, or retrying after its registration
      // landed, get the account back instead of an error.
      const existing = getAccount(db, accountId);
      if (existing) {
        res.json({
          success: true,
          data: {
            accountId,
            pending: false,
            alreadyRegistered: true,
            account: serializeAccount(db, existing),
            publicKey: existing.publicKey,
          },
          meta: { timestamp: Math.floor(Date.now() / 1000) },
        });
        return;
      }

      if (nonce === undefined || signature === undefined) {
        res.status(400).json({
          success: false,
          error: {
            code: 'REGISTRATION_PROOF_REQUIRED',
            message:
              `A new account needs a proof of work (nonce, ${requiredRegistrationPowBits(db)} leading zero bits) and a ` +
              `signature by the account's own key, both for network ${getNetworkId(db)}. ` +
              'Update the wallet, or see core/account-registration.ts for the format.',
          },
        });
        return;
      }

      const reg = { accountId, publicKey, type, nonce, signature };
      // Throws a ValidationError (bad proof) or UnavailableError (queue full);
      // the error handler turns those into 400 / 503 with their codes.
      submitAccountRegistration(db, reg, 'local');

      // Tell the network on every submission, a repeat included: gossip is
      // best effort, and a retry is the client's way of saying it may have
      // been lost. Peers dedupe. Never fail the request on a gossip error; the
      // registration is already queued here.
      if (accountBroadcaster) {
        try {
          accountBroadcaster(reg as AccountRegistration);
        } catch {
          // Intentionally swallowed. See above.
        }
      }

      res.status(202).json({
        success: true,
        data: { accountId, publicKey, type, pending: true },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // GET /accounts - every account on the chain, a page at a time.
  //
  // Query: sort = joined | human | earned (default joined), order = asc | desc
  // (default desc), filter = all | verified | partly | unverified | miners |
  // closed (default all), q = the start of an account ID (hex), page (from 1),
  // limit (1 to 100, default 50). A value outside these is refused with 400
  // rather than quietly replaced, so a typo never shows the wrong list.
  //
  // Each row adds what a miner needs to judge it: whether it mines, whether it
  // has a computer keeping the record, and whether a court case is open against
  // it. Everything here is public chain state, the same as GET /accounts/:id.
  router.get('/', (req, res, next) => {
    try {
      const bad = (message: string) => {
        res.status(400).json({ success: false, error: { code: 'INVALID_QUERY', message } });
      };
      const pick = <T extends string>(name: string, allowed: readonly T[], fallback: T): T | null => {
        const raw = req.query[name];
        if (raw === undefined || raw === '') return fallback;
        if (typeof raw !== 'string' || !(allowed as readonly string[]).includes(raw)) {
          bad(`${name} must be one of: ${allowed.join(', ')}`);
          return null;
        }
        return raw as T;
      };
      const whole = (name: string, min: number, max: number, fallback: number): number | null => {
        const raw = req.query[name];
        if (raw === undefined || raw === '') return fallback;
        const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(n) || n < min || n > max) {
          bad(`${name} must be a whole number from ${min} to ${max}`);
          return null;
        }
        return n;
      };

      const sort = pick<AccountListSort>('sort', ['joined', 'human', 'earned'], 'joined');
      if (sort === null) return;
      const order = pick<'asc' | 'desc'>('order', ['asc', 'desc'], 'desc');
      if (order === null) return;
      const filter = pick<AccountListFilter>('filter', ['all', 'verified', 'partly', 'unverified', 'miners', 'closed'], 'all');
      if (filter === null) return;
      const page = whole('page', 1, 1_000_000, 1);
      if (page === null) return;
      const limit = whole('limit', 1, 100, 50);
      if (limit === null) return;
      const q = req.query.q;
      if (q !== undefined && (typeof q !== 'string' || (q !== '' && !/^[0-9a-fA-F]{1,40}$/.test(q)))) {
        bad('q must be the start of an account ID: up to 40 characters, 0-9 and a-f');
        return;
      }
      const idPrefix = typeof q === 'string' && q !== '' ? q.toLowerCase() : undefined;

      const { accounts, total } = listAccounts(db, { sort, order, filter, idPrefix, limit, offset: (page - 1) * limit });
      const computers = new SqliteValidatorSet(db);
      res.json({
        success: true,
        data: {
          accounts: accounts.map((a) => {
            const miner = getMinerByAccount(db, a.id);
            return {
              id: a.id,
              type: a.type,
              percentHuman: a.percentHuman,
              isActive: a.isActive,
              createdAt: a.createdAt,
              earnedBalance: a.earnedBalance.toString(),
              lockedBalance: a.lockedBalance.toString(),
              isMiner: miner?.isActive === true,
              minerTier: miner?.isActive ? miner.tier : null,
              hasComputer: computers.findByAccountId(a.id)?.isActive === true,
              onTrial: isFrozen(db, a.id),
            };
          }),
          total,
          page,
          limit,
        },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // GET /accounts/:id
  router.get('/:id', (req, res, next) => {
    try {
      const account = getAccount(db, req.params.id);
      if (!account) {
        // pending: this node holds a registration for the account that has
        // not reached a block yet, so a waiting wallet knows to keep waiting.
        // dropped: this node held one and let it go (it waited too long, or a
        // busier hour now asks more proof of work), with the reason, so the
        // wallet sends a fresh registration instead of waiting forever.
        const pending = isAccountRegistrationPending(db, req.params.id);
        const dropped = pending ? null : registrationDropFor(db, req.params.id);
        res.status(404).json({
          success: false,
          error: {
            code: 'NOT_FOUND',
            message: pending
              ? `Account ${req.params.id} is waiting for the next block`
              : dropped
                ? `Account ${req.params.id} is not waiting here any more. ${dropped.message}`
                : `Account not found: ${req.params.id}`,
            pending,
            ...(dropped ? { dropped: { reason: dropped.reason, message: dropped.message } } : {}),
          },
        });
        return;
      }

      const totalEarned = getTotalEarnedPool(db);
      const percentOfEconomy = totalEarned > 0n
        ? Number((account.earnedBalance + account.lockedBalance) * 10000n / totalEarned) / 100
        : 0;

      res.json({
        success: true,
        data: {
          ...serializeAccount(db, account),
          percentOfEconomy,
          dailyAllocationEligible: account.type === 'individual' && account.isActive,
          spendMultiplier: account.percentHuman / 100,
        },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // GET /accounts/:id/transactions
  router.get('/:id/transactions', (req, res, next) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
      const offset = (page - 1) * limit;

      const txStore = transactionStore(db);
      const accountId = req.params.id as string;
      // What standing orders paid is not a transaction (nobody signed that one
      // payment), but it belongs in a person's history like any other.
      const paid = standingPaymentsOf(db, accountId, offset + limit);
      const total = txStore.countTransactionsByAccount(accountId) + paid.total;
      const txs =
        paid.total === 0
          ? txStore.findTransactionsByAccount(accountId, { limit, offset }).map(publicTx)
          : [...txStore.findTransactionsByAccount(accountId, { limit: offset + limit, offset: 0 }).map(publicTx), ...paid.payments]
              .sort((a, b) => Number(b.timestamp) - Number(a.timestamp))
              .slice(offset, offset + limit);

      res.json({
        success: true,
        data: {
          // Strip signature and receiverSignature (audit #2/#3). A transaction
          // signature is a valid ML-DSA signature over the sender's payload, and
          // because the auth scheme signs the same way, publishing it here handed
          // anyone a replayable transaction AND, within the 5-minute auth window,
          // a usable login token for the signer. Nothing legitimate needs these
          // over the API; the chain keeps them, the client never re-reads them.
          transactions: txs,
          total,
          page,
          limit,
        },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // GET /accounts/:id/ledger — the transaction_log audit trail: every balance
  // change for this account (receives, fees, daily mint, fee-pool / mining
  // distributions, court bounties, burns, vouch locks/unlocks). Newest first.
  // Powers the miner Income and Audit pages. Route-level pagination is fine at
  // Phase 1 scale; a paginated store query is the Phase 2 optimization.
  router.get('/:id/ledger', (req, res, next) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
      const offset = (page - 1) * limit;
      const accountId = req.params.id as string;

      const txStore = transactionStore(db);
      const all = txStore.findLogsByAccount(accountId).reverse(); // newest first
      const entries = all.slice(offset, offset + limit);

      res.json({
        success: true,
        data: { entries, total: all.length, page, limit },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // GET /accounts/:id/share-history — the account's share of the total economy
  // (same ratio shown on the wallet home screen) reconstructed day-by-day for
  // the life of the account. Returns one point per protocol day from the day
  // the account joined up to today, oldest first.
  //
  // How it's derived: there is no per-day snapshot table (Phase 1). Instead we
  // start from every account's CURRENT earned+locked balance and walk the
  // transaction_log backwards, undoing each logged change day by day. That
  // makes today's point exactly match the live figure, and each earlier day is
  // the balances as they stood at that day's close. The daily rebase scales
  // everyone equally, so it cancels in the ratio and needs no special handling.
  // A snapshot table can replace this behind the same endpoint at Phase 2.
  router.get('/:id/share-history', (req, res, next) => {
    try {
      const accountId = req.params.id as string;
      const account = getAccount(db, accountId);
      if (!account) {
        res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: `Account not found: ${accountId}` },
        });
        return;
      }

      const cached = shareHistoryCacheGet(accountId);
      if (cached !== null) {
        res.json(cached);
        return;
      }

      // Protocol day boundary is 08:59 UTC (32340s past midnight). A timestamp
      // belongs to the day that opened at the most recent 09:00 UTC mint.
      const ANCHOR = 8 * 3600 + 59 * 60;
      const dayKey = (tsSec: number) => Math.floor((tsSec - ANCHOR) / 86400);
      const nowSec = Math.floor(Date.now() / 1000);
      const today = dayKey(nowSec);

      // Live balances + join day for every account. `state` is mutated backwards.
      const accts = db.prepare(
        'SELECT id, earned_balance, locked_balance, created_at FROM accounts'
      ).all() as Array<{ id: string; earned_balance: string; locked_balance: string; created_at: number }>;
      const state = new Map<string, { e: bigint; l: bigint }>();
      const joinDay = new Map<string, number>();
      for (const a of accts) {
        state.set(a.id, { e: BigInt(a.earned_balance), l: BigInt(a.locked_balance) });
        joinDay.set(a.id, dayKey(a.created_at));
      }

      // Every earned/locked balance change, grouped by the day it landed on.
      const rows = db.prepare(
        `SELECT account_id, point_type, balance_before, timestamp
           FROM transaction_log
          WHERE point_type IN ('earned','locked')
          ORDER BY timestamp ASC`
      ).all() as Array<{ account_id: string; point_type: string; balance_before: string; timestamp: number }>;
      const byDay = new Map<number, typeof rows>();
      for (const r of rows) {
        const d = dayKey(r.timestamp);
        const list = byDay.get(d);
        if (list) list.push(r); else byDay.set(d, [r]);
      }

      // Share of the economy as of the end of day k: this account's
      // earned+locked over the sum across every account that had joined by k.
      const shareAt = (k: number): number => {
        let mine = 0n, total = 0n;
        for (const [id, b] of state) {
          if ((joinDay.get(id) ?? 0) > k) continue; // didn't exist yet
          const v = b.e + b.l;
          total += v;
          if (id === accountId) mine += v;
        }
        return total > 0n ? Number((mine * 10000n) / total) / 100 : 0;
      };

      const startDay = Math.max(dayKey(account.createdAt), today - 364); // cap at ~1yr
      const dateFor = (k: number) =>
        new Date((ANCHOR + k * 86400 + 43200) * 1000).toISOString().slice(0, 10);

      const points: Array<{ day: number; date: string; percentOfEconomy: number }> = [
        { day: today, date: dateFor(today), percentOfEconomy: shareAt(today) },
      ];
      // Undo one day at a time: endState(k) = endState(k+1) minus day (k+1)'s rows.
      for (let k = today - 1; k >= startDay; k--) {
        const undo = (byDay.get(k + 1) ?? []).slice().sort((a, b) => b.timestamp - a.timestamp);
        for (const r of undo) {
          const b = state.get(r.account_id);
          if (!b) continue;
          if (r.point_type === 'earned') b.e = BigInt(r.balance_before);
          else b.l = BigInt(r.balance_before);
        }
        points.push({ day: k, date: dateFor(k), percentOfEconomy: shareAt(k) });
      }
      points.reverse(); // oldest first

      const body = {
        success: true,
        data: { points, currentDay: today, joinedDay: account.joinedDay },
        meta: { timestamp: nowSec },
      };
      shareHistoryCacheSet(accountId, body);
      res.json(body);
    } catch (e) { next(e); }
  });

  return router;
}

function serializeAccount(db: DatabaseSync, acct: NonNullable<ReturnType<typeof getAccount>>) {
  return {
    id: acct.id,
    type: acct.type,
    publicKey: acct.publicKey,
    earnedBalance: acct.earnedBalance.toString(),
    activeBalance: acct.activeBalance.toString(),
    supportiveBalance: acct.supportiveBalance.toString(),
    ambientBalance: acct.ambientBalance.toString(),
    lockedBalance: acct.lockedBalance.toString(),
    percentHuman: acct.percentHuman,
    joinedDay: acct.joinedDay,
    isActive: acct.isActive,
    // Frozen by an open court case against it (court/freeze.ts).
    isEscrowed: isFrozen(db, acct.id),
    protectionWindowEnd: acct.protectionWindowEnd,
    createdAt: acct.createdAt,
  };
}

