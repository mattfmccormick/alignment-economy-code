// Standing orders: payments the network makes by itself until they are changed.
//
// A person signs once ("all my daily points to this account, every day") and
// the order goes on the chain. From then on every node makes the payment while
// it applies the block that crosses the day boundary, so nobody's wallet or
// computer has to be on. The white paper calls these automatic allocations
// ("directing all daily Active points to a spouse").
//
// What an order sends
//   amount   a set amount of daily or earned points, when the day starts (4:00
//            AM EST, right after the new daily points arrive)
//   all      every daily point, when the day starts. Set amounts go first, so
//            it sends what they leave
//   rest     the daily points that are left, at 3:59 AM EST, just before they
//            would expire. They arrive as earned points before the rebase
// An order that cannot pay on a day (not enough points, a closed account) is
// left out that day and tried again on the next day its schedule names.
//
// How it stays the same on every node
//   Setting, changing and stopping an order are signed operations in their own
//   block lane, like vouches and tags. Payments are made by the day cycle, from
//   chain state and the day the block crosses into, never from a clock. They
//   are not transactions (no signature of their own): each is a row in
//   standing_payments, derived alike everywhere and kept for people's history.
//   A network that was off for days makes every missed day's payments when it
//   comes back, because the day cycle runs every missed day. What an order says
//   counts from when it was signed: it never pays for a moment before that, so
//   one changed while the network was off makes no payment for the days before.
//
// Networks that were running before this existed (chain rules 2026-12-14.1)
//   The lane and the table enter the block hash and the state root only once
//   there is something in them, so everything before the first standing order is
//   exactly as it was and no network has to start over. A computer that still
//   runs the older version cannot follow a block that carries one. So the first
//   one waits until the computers on duty have the update (standingLaneOpen).

import type { DatabaseSync } from 'node:sqlite';
import { sha256, sign, verify } from './crypto.js';
import { chainDomain, chainOpSigningBytes, derivedIdSeed, type ChainDomain } from './chain-domain.js';
import { getAccount, updateBalance } from './account.js';
import { addToFeePool } from './fee-pool.js';
import { deriveSpendValue, recordLog } from './transaction.js';
import { frozenProblem } from '../court/freeze.js';
import { pausedProblem } from '../human/pause.js';
import { DAILY_ACTIVE_POINTS } from './constants.js';
import { dayOf, isSchedule, lastPayMoment, schedulePays } from './standing-schedule.js';
import { SIGNED_OP_MAX_FUTURE_SEC, lastAppliedSignedOp, recordSignedOp } from './consensus/signed-op-sequence.js';
import { quorumOf } from './consensus/quorum.js';
import { isLocalDatabaseFailure, runSavepoint } from '../db/connection.js';
import { logger } from '../node/logger.js';

/** Orders one account can have at a time. Every one costs every node a little work a day (0.1 to 0.2 ms). */
export const MAX_STANDING_ORDERS = 10;
/** Operations of this lane one block may carry. */
export const MAX_STANDING_OPS_PER_BLOCK = 100;
/** Of those, how many a proposer takes from one account. They are free, so nobody may fill the blocks. */
const PROPOSED_PER_ACCOUNT = 5;
/** Operations one account can have waiting on a node. */
const MAX_PENDING_PER_ACCOUNT = 40;
/**
 * How long a signed operation stays usable: 30 days, so that "stop paying"
 * signed while the network is down for a weekend still counts when it is back.
 */
export const STANDING_OP_MAX_AGE_SEC = 30 * 86_400;
const MAX_PENDING = 5_000;
/** How long the first order waits for computers that still run the older version (standingLaneOpen). */
const UPDATE_WAIT_SEC = 12 * 3600;

export type StandingKind = 'amount' | 'all' | 'rest';

/** Set up an order, or (with `orderId`) replace what an existing one says. */
export interface StandingOrderSet {
  type: 'standing_order_set';
  accountId: string;
  orderId: string | null;
  to: string;
  kind: StandingKind;
  pointType: 'active' | 'earned';
  /** Base units as digits for kind "amount", null otherwise. */
  amount: string | null;
  /** See standing-schedule.ts. */
  schedule: string;
  timestamp: number;
  signature: string;
}

export interface StandingOrderCancel {
  type: 'standing_order_cancel';
  accountId: string;
  orderId: string;
  timestamp: number;
  signature: string;
}

export type StandingOperation = StandingOrderSet | StandingOrderCancel;
type Unsigned<T> = T extends unknown ? Omit<T, 'signature'> : never;

/**
 * The bytes a signature covers, behind the chain prefix (chain-domain.ts). The
 * wallet builds exactly the same (ae-app/src/lib/crypto.ts).
 */
export function canonicalBytesFor(op: Unsigned<StandingOperation>): string {
  return op.type === 'standing_order_set'
    ? JSON.stringify([op.type, op.accountId, op.orderId, op.to, op.kind, op.pointType, op.amount, op.schedule, op.timestamp])
    : JSON.stringify([op.type, op.accountId, op.orderId, op.timestamp]);
}

/** A new order's id. From everything that was signed, so two set-ups never share one. */
export function deriveStandingOrderId(op: Unsigned<StandingOrderSet>, domain: ChainDomain): string {
  return sha256(derivedIdSeed(domain, 'standing.order.v1', canonicalBytesFor(op))).slice(0, 40);
}

export function signStandingOperation<T extends Unsigned<StandingOperation>>(
  op: T,
  accountPrivateKey: string,
  domain: ChainDomain,
): T & { signature: string } {
  return { ...op, signature: sign(chainOpSigningBytes(domain, canonicalBytesFor(op)), accountPrivateKey) };
}

const KEYS: Record<StandingOperation['type'], readonly string[]> = {
  standing_order_set: ['type', 'accountId', 'orderId', 'to', 'kind', 'pointType', 'amount', 'schedule', 'timestamp', 'signature'],
  standing_order_cancel: ['type', 'accountId', 'orderId', 'timestamp', 'signature'],
};
const ID = /^[0-9a-f]{40}$/;
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const AMOUNT = /^[1-9][0-9]{0,29}$/;

/** Why this is not a well-formed operation, or null. Reads no state: block validation refuses a block over it. */
export function standingOperationShapeProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  const op = raw as Record<string, unknown>;
  if (op.type !== 'standing_order_set' && op.type !== 'standing_order_cancel') return 'unknown standing order operation';
  const keys = KEYS[op.type];
  for (const key of Object.keys(op)) if (!keys.includes(key)) return `unexpected field "${key}"`;
  if (!isId(op.accountId)) return 'accountId must be an account ID';
  if (!Number.isSafeInteger(op.timestamp)) return 'timestamp must be a whole number of seconds';
  if (typeof op.signature !== 'string') return 'signature must be a string';
  if (op.type === 'standing_order_cancel') return isId(op.orderId) ? null : 'orderId must name an order';
  if (op.orderId !== null && !isId(op.orderId)) return 'orderId must name an order, or be null for a new one';
  if (!isId(op.to)) return 'to must be an account ID';
  if (!isSchedule(op.schedule)) return 'schedule is not one the network knows';
  if (op.kind === 'amount') {
    if (op.pointType !== 'active' && op.pointType !== 'earned') return 'pointType must be active or earned';
    if (typeof op.amount !== 'string' || !AMOUNT.test(op.amount)) return 'amount must be a whole number of base units above zero';
    if (op.pointType === 'active' && BigInt(op.amount) > DAILY_ACTIVE_POINTS) return 'amount is more than a day\'s points';
    return null;
  }
  if (op.kind !== 'all' && op.kind !== 'rest') return 'kind must be amount, all or rest';
  if (op.pointType !== 'active') return 'only daily points can be sent as "all" or "what is left"';
  return op.amount === null ? null : 'amount must be null for "all" and "what is left"';
}

export function verifyStandingOperation(op: StandingOperation, accountPublicKey: string, domain: ChainDomain): boolean {
  try {
    if (standingOperationShapeProblem(op) !== null) return false;
    return verify(chainOpSigningBytes(domain, canonicalBytesFor(op)), op.signature, accountPublicKey);
  } catch {
    return false;
  }
}

const orderKey = (op: StandingOperation): string => `${canonicalBytesFor(op)}#${op.signature}`;

/** Folded into the block hash. Sorted, and applied in an order of its own too, so the payload's order means nothing. */
export function computeStandingOperationsHash(ops: StandingOperation[]): string {
  return sha256(ops.map(orderKey).sort().join('|'));
}

/** The order a block's operations apply in: as they were signed, so a person's changes land in the order they made them. */
export function orderStandingOperationsForApply(ops: StandingOperation[]): StandingOperation[] {
  return [...ops].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    const [x, y] = [orderKey(a), orderKey(b)];
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

// ── Orders on the chain ─────────────────────────────────────────────────

export interface StandingOrder {
  id: string;
  from: string;
  to: string;
  kind: StandingKind;
  pointType: 'active' | 'earned';
  amount: string | null;
  schedule: string;
  createdAt: number;
  /** When its owner signed what it says now. It pays from then on. */
  updatedAt: number;
  /** Protocol day it last came due, and how that went: 'paid', or why not. The result is null again after a change. */
  lastDay: number | null;
  lastResult: string | null;
}

const toOrder = (r: Record<string, unknown>): StandingOrder => ({
  id: r.id as string,
  from: r.from_id as string,
  to: r.to_id as string,
  kind: r.kind as StandingKind,
  pointType: r.point_type as 'active' | 'earned',
  amount: r.amount as string | null,
  schedule: r.schedule as string,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
  lastDay: r.last_day as number | null,
  lastResult: r.last_result as string | null,
});

export function standingOrdersOf(db: DatabaseSync, accountId: string): StandingOrder[] {
  return (
    db.prepare('SELECT * FROM standing_orders WHERE from_id = ? ORDER BY created_at, id').all(accountId) as Array<Record<string, unknown>>
  ).map(toOrder);
}

/**
 * Why this operation cannot apply to the chain as it stands, or null. Chain
 * state and `nowSec` only. `orderWaits` is for a node's own queue: the order it
 * names is on its way into a block.
 */
export function standingOperationProblem(db: DatabaseSync, op: StandingOperation, nowSec: number, orderWaits = false): string | null {
  const shape = standingOperationShapeProblem(op);
  if (shape) return shape;
  if (op.timestamp > nowSec + SIGNED_OP_MAX_FUTURE_SEC) return `signed ${op.timestamp - nowSec}s in the future, the limit is ${SIGNED_OP_MAX_FUTURE_SEC}s`;
  if (nowSec - op.timestamp > STANDING_OP_MAX_AGE_SEC) return `expired: signed ${nowSec - op.timestamp}s before, the limit is ${STANDING_OP_MAX_AGE_SEC}s`;
  const from = getAccount(db, op.accountId);
  if (!from) return `account not found: ${op.accountId}`;
  // What one operation needs does not depend on operations on other orders, so
  // whatever reaches a block first, a stop is never made to count as old.
  //   stop     the order exists and is the signer's. A stop always wins.
  //   change   ...and it was signed after what the order says now.
  //   new      signed after the account's newest new order, so a copy of an
  //            old set-up can never start an order again.
  if (op.orderId !== null && !orderWaits) {
    const row = db.prepare('SELECT from_id, updated_at FROM standing_orders WHERE id = ?').get(op.orderId) as
      | { from_id: string; updated_at: number }
      | undefined;
    if (row?.from_id !== op.accountId) return 'this account has no such standing order';
    if (op.type === 'standing_order_set' && op.timestamp <= row.updated_at) {
      return `a newer change of this standing order was signed at ${row.updated_at}; this one is a replay or out of date`;
    }
  }
  if (op.type === 'standing_order_cancel') return null;
  if (!from.isActive) return 'this account is closed';
  if (op.to === op.accountId) return 'a standing order cannot pay the account it comes from';
  const to = getAccount(db, op.to);
  if (!to) return `recipient account not found: ${op.to}`;
  if (!to.isActive) return 'the recipient\'s account is closed';
  if (op.pointType === 'active' && from.type !== 'individual') return 'only people receive daily points';
  if (op.orderId === null) {
    const last = lastAppliedSignedOp(db, 'standing_order', op.accountId);
    if (last !== null && op.timestamp <= last) {
      return `a newer recurring transfer of this account was set up (signed at ${last}); this one is a replay or out of date`;
    }
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM standing_orders WHERE from_id = ?').get(op.accountId) as { n: number };
    if (n >= MAX_STANDING_ORDERS) return TOO_MANY;
  }
  // A wallet that asked again because an answer got lost must not pay twice a day.
  const twin = db
    .prepare(
      `SELECT 1 FROM standing_orders WHERE from_id = ? AND to_id = ? AND kind = ? AND point_type = ? AND amount IS ? AND schedule = ?
         AND id IS NOT ?`,
    )
    .get(op.accountId, op.to, op.kind, op.pointType, op.amount, op.schedule, op.orderId);
  return twin ? ALREADY : null;
}

const TOO_MANY = `an account can have ${MAX_STANDING_ORDERS} recurring transfers at most`;
const ALREADY = 'this account already has a recurring transfer just like this one';

/** Apply one operation of a committed block. Throws when it cannot apply; the block skips it, on every node alike. */
export function applyStandingOperation(db: DatabaseSync, op: StandingOperation, blockTimestampSec: number): void {
  const problem = standingOperationProblem(db, op, blockTimestampSec);
  if (problem) throw new Error(problem);
  if (op.type === 'standing_order_cancel') {
    db.prepare('DELETE FROM standing_orders WHERE id = ?').run(op.orderId);
  } else if (op.orderId === null) {
    db.prepare(
      `INSERT INTO standing_orders (id, from_id, to_id, kind, point_type, amount, schedule, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      deriveStandingOrderId(op, chainDomain(db)), op.accountId, op.to, op.kind, op.pointType, op.amount, op.schedule,
      blockTimestampSec, op.timestamp,
    );
    recordSignedOp(db, 'standing_order', op.accountId, op.timestamp);
  } else {
    // last_day stays, so an order changed after it paid today pays next time.
    // Except when it moves between the start and the end of the day: that is
    // another moment, and tonight's "what is left" has not gone out yet.
    db.prepare(
      `UPDATE standing_orders SET
         last_day = CASE WHEN (kind = 'rest') = (?2 = 'rest') THEN last_day END,
         last_result = NULL,
         to_id = ?1, kind = ?2, point_type = ?3, amount = ?4, schedule = ?5, updated_at = ?6
       WHERE id = ?7`,
    ).run(op.to, op.kind, op.pointType, op.amount, op.schedule, op.timestamp, op.orderId);
  }
}

// ── Paying ──────────────────────────────────────────────────────────────

/**
 * Make the payments due at one of a day's two moments. Called by the day cycle
 * (day-cycle.ts), so inside the block that crosses the boundary:
 *   'start'  after the new daily points arrived: set amounts, then "all"
 *   'end'    before the unspent ones expire: "rest"
 * `momentSec` is the moment itself, which says which day it is, also when
 * several missed days are made up in one block.
 *
 * Orders paid from daily points come before those paid from earned points, so
 * what one person's daily order brings in can pay another's earned one.
 */
export function runStandingOrders(db: DatabaseSync, when: 'start' | 'end', momentSec: number, nowSec: number): void {
  const orders = db
    .prepare(
      `SELECT * FROM standing_orders WHERE ${when === 'end' ? "kind = 'rest'" : "kind != 'rest'"}
       ORDER BY point_type, kind = 'all', created_at, id`,
    )
    .all() as Array<Record<string, unknown>>;
  if (orders.length === 0) return;
  const { current_day: day } = db.prepare('SELECT current_day FROM day_cycle_state WHERE id = 1').get() as { current_day: number };
  const date = dayOf(momentSec);
  const counts = { paid: 0, missed: 0 };
  for (const order of orders.map(toOrder)) {
    if (order.updatedAt > momentSec || order.lastDay === day || !schedulePays(order.schedule, date)) continue;
    let result: string;
    try {
      result = runSavepoint(db, () => pay(db, order, day, when, nowSec));
    } catch (err) {
      // This computer's own trouble (a full disk) stops the block here, as
      // everywhere. Anything else fails on every node alike, and one order
      // must never stop the network's day.
      if (isLocalDatabaseFailure(err)) throw err;
      logger.error('cycle', `Standing order ${order.id} failed on day ${day}: ${err instanceof Error ? err.message : String(err)}`);
      result = 'failed';
    }
    db.prepare('UPDATE standing_orders SET last_day = ?, last_result = ? WHERE id = ?').run(day, result, order.id);
    counts[result === 'paid' || result === 'burned' ? 'paid' : 'missed']++;
  }
  if (counts.paid + counts.missed > 0) {
    logger.info('cycle', `Standing orders on day ${day}: ${counts.paid} paid, ${counts.missed} could not be paid`);
  }
}

/**
 * Make one payment, under the same rules as a signed one (transaction.ts).
 * Returns 'paid', 'burned' when nothing of it arrived (a sender at 0% human), or
 * why it was not made.
 */
function pay(db: DatabaseSync, order: StandingOrder, day: number, when: 'start' | 'end', nowSec: number): string {
  const from = getAccount(db, order.from);
  const to = getAccount(db, order.to);
  if (!from?.isActive) return 'sender_closed';
  if (!to?.isActive) return 'recipient_closed';
  if (order.pointType === 'earned' && frozenProblem(db, order.from)) return 'frozen';
  if (order.pointType !== 'earned' && pausedProblem(db, order.from)) return 'paused';
  const field = order.pointType === 'earned' ? 'earned_balance' : 'active_balance';
  const balance = order.pointType === 'earned' ? from.earnedBalance : from.activeBalance;
  const amount = order.amount === null ? balance : BigInt(order.amount);
  if (amount === 0n) return 'nothing_left';
  if (amount > balance) return 'not_enough';

  const { fee, netAmount, burnedUnverified } = deriveSpendValue(amount, order.pointType, from.type, from.percentHuman);
  const id = sha256(`standing.payment.v1\n${order.id}\n${day}\n${when}`);
  const left = balance - amount;
  updateBalance(db, from.id, field, left);
  updateBalance(db, to.id, 'earned_balance', to.earnedBalance + netAmount);
  addToFeePool(db, fee);
  recordLog(db, from.id, 'tx_send', order.pointType, amount, balance, left, id, nowSec);
  recordLog(db, to.id, 'tx_receive', 'earned', netAmount, to.earnedBalance, to.earnedBalance + netAmount, id, nowSec);
  recordLog(db, from.id, 'fee', order.pointType, fee, balance, left, id, nowSec);
  if (burnedUnverified > 0n) recordLog(db, from.id, 'burn_unverified', order.pointType, burnedUnverified, balance, left, id, nowSec);
  // Not setLastActivity: an order that goes on paying is no sign of life, and
  // the inheritance switch (inheritance.ts) must still notice that its owner is gone.
  db.prepare(
    `INSERT INTO standing_payments (id, order_id, day, from_id, to_id, amount, fee, net_amount, point_type, block_number, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(number), 0) FROM blocks), ?)`,
  ).run(id, order.id, day, from.id, to.id, amount.toString(), fee.toString(), netAmount.toString(), order.pointType, nowSec);
  return netAmount > 0n ? 'paid' : 'burned';
}

// ── History ─────────────────────────────────────────────────────────────

/** A payment an order made, in the shape of a transaction (api/public-tx.ts), so people see one history. */
export interface StandingPayment {
  id: string;
  from: string;
  to: string;
  amount: string;
  fee: string;
  netAmount: string;
  pointType: string;
  isInPerson: false;
  recipientIsHuman: false;
  memo: string;
  timestamp: number;
  blockNumber: number;
  standingOrderId: string;
}

const toPayment = (r: Record<string, unknown>): StandingPayment => ({
  id: r.id as string,
  from: r.from_id as string,
  to: r.to_id as string,
  amount: r.amount as string,
  fee: r.fee as string,
  netAmount: r.net_amount as string,
  pointType: r.point_type as string,
  isInPerson: false,
  recipientIsHuman: false,
  memo: 'Recurring transfer',
  timestamp: r.timestamp as number,
  blockNumber: r.block_number as number,
  standingOrderId: r.order_id as string,
});

export function getStandingPayment(db: DatabaseSync, id: string): StandingPayment | null {
  const row = db.prepare('SELECT * FROM standing_payments WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? toPayment(row) : null;
}

/** The newest `limit` payments from or to an account, and how many there are. */
export function standingPaymentsOf(db: DatabaseSync, accountId: string, limit: number): { payments: StandingPayment[]; total: number } {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM standing_payments WHERE from_id = ?1 OR to_id = ?1').get(accountId) as { n: number };
  if (n === 0) return { payments: [], total: 0 };
  const rows = db
    .prepare('SELECT * FROM standing_payments WHERE from_id = ?1 OR to_id = ?1 ORDER BY timestamp DESC, rowid DESC LIMIT ?2')
    .all(accountId, limit) as Array<Record<string, unknown>>;
  return { payments: rows.map(toPayment), total: n };
}

export function standingPaymentsOfBlock(db: DatabaseSync, blockNumber: number): StandingPayment[] {
  return (
    db.prepare('SELECT * FROM standing_payments WHERE block_number = ? ORDER BY rowid').all(blockNumber) as Array<Record<string, unknown>>
  ).map(toPayment);
}

// ── This node's queue ───────────────────────────────────────────────────

const now = (): number => Math.floor(Date.now() / 1000);

/**
 * What waits here: of one account, oldest signed first, or of everyone, in
 * turns (each account's oldest, then each one's second), so that an account with
 * many waiting does not hold up the others. Within a turn, first come first: a
 * signing date is the signer's to pick, so an old one must not jump the line.
 */
export function pendingStandingOperations(db: DatabaseSync, accountId?: string, limit = -1): StandingOperation[] {
  const rows = (
    accountId === undefined
      ? db.prepare(
          `SELECT op_json FROM pending_standing_operations
           ORDER BY ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY op_timestamp, id), id LIMIT ?`,
        ).all(limit)
      : db.prepare('SELECT op_json FROM pending_standing_operations WHERE account_id = ? ORDER BY op_timestamp, id LIMIT ?').all(accountId, limit)
  ) as Array<{ op_json: string }>;
  return rows.map((r) => JSON.parse(r.op_json) as StandingOperation);
}

/** The id an order that still waits for a block will have. */
export const waitingOrderId = (db: DatabaseSync, op: Unsigned<StandingOperation>): string | null =>
  op.type === 'standing_order_set' && op.orderId === null ? deriveStandingOrderId(op, chainDomain(db)) : null;

/** Does this change or stop an order that itself still waits for a block? Then it waits behind it. */
const followsWaiting = (db: DatabaseSync, op: StandingOperation, own: StandingOperation[]): boolean =>
  op.orderId !== null && own.some((p) => p.timestamp < op.timestamp && waitingOrderId(db, p) === op.orderId);

/** Why this operation does not fit with what its account has waiting here, or null. */
function queueProblem(db: DatabaseSync, op: StandingOperation, own: StandingOperation[]): string | null {
  if (own.length >= MAX_PENDING_PER_ACCOUNT) return QUEUE_FULL;
  // Only one of two changes of an order signed in the same second can ever apply.
  const target = (p: StandingOperation) => p.orderId ?? waitingOrderId(db, p);
  if (own.some((p) => p.timestamp === op.timestamp && target(p) === target(op))) return 'another change was signed in the same second; try again';
  if (op.type === 'standing_order_cancel') return null;
  const sets = own.filter((p) => p.type === 'standing_order_set');
  const terms = (p: StandingOrderSet) => JSON.stringify([p.to, p.kind, p.pointType, p.amount, p.schedule]);
  if (sets.some((p) => (p.orderId === null || p.orderId !== op.orderId) && terms(p) === terms(op))) return ALREADY;
  if (op.orderId !== null) return null;
  // Two new orders of one account signed in the same second (two tabs, say):
  // the chain takes only one, so the other is refused now, not dropped later.
  // An older one that arrives after a newer one is fine: blocks take them in
  // the order they were signed.
  if (sets.some((p) => p.orderId === null && p.timestamp === op.timestamp)) return 'another new recurring transfer was signed at the same time; try again';
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM standing_orders WHERE from_id = ?').get(op.accountId) as { n: number };
  return n + sets.filter((p) => p.orderId === null).length >= MAX_STANDING_ORDERS ? TOO_MANY : null;
}

const QUEUE_FULL = 'too many changes are waiting already; try again in a minute';

/**
 * Check a signed operation in full and queue it for a block: the one way in,
 * for the API and for other computers' messages. `fresh` is false when it was
 * waiting here already.
 */
export function admitStandingOperation(db: DatabaseSync, raw: unknown): { ok: true; fresh: boolean } | { ok: false; error: string } {
  const shape = standingOperationShapeProblem(raw);
  if (shape) return { ok: false, error: shape };
  const op = raw as StandingOperation;
  // Without the signature: the same request signed twice is one request.
  const key = sha256(canonicalBytesFor(op));
  if (db.prepare('SELECT 1 FROM pending_standing_operations WHERE op_key = ?').get(key)) return { ok: true, fresh: false };
  const own = pendingStandingOperations(db, op.accountId);
  const problem = standingOperationProblem(db, op, now(), followsWaiting(db, op, own)) ?? queueProblem(db, op, own);
  if (problem) return { ok: false, error: problem };
  if (!verifyStandingOperation(op, getAccount(db, op.accountId)!.publicKey, chainDomain(db))) {
    return { ok: false, error: 'the signature does not verify' };
  }
  // Full: room is made at the account with the most waiting, so that a few
  // accounts cannot shut everyone else out. Its newest goes, never a stop; it
  // can send it again.
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM pending_standing_operations').get() as { n: number };
  if (n >= MAX_PENDING) {
    const most = db
      .prepare('SELECT account_id, COUNT(*) AS n FROM pending_standing_operations GROUP BY account_id ORDER BY n DESC, account_id LIMIT 1')
      .get() as { account_id: string; n: number };
    const evict = most.n > own.length + 1 &&
      db.prepare(
        `DELETE FROM pending_standing_operations WHERE id = (SELECT id FROM pending_standing_operations
           WHERE account_id = ? AND json_extract(op_json, '$.type') IS NOT 'standing_order_cancel' ORDER BY op_timestamp DESC, id DESC LIMIT 1)`,
      ).run(most.account_id).changes > 0;
    if (!evict) return { ok: false, error: QUEUE_FULL };
  }
  db.prepare(
    'INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(op.accountId, key, JSON.stringify(op), op.timestamp, now());
  return { ok: true, fresh: true };
}

/** How many waiting operations a proposer looks at. */
const PROPOSER_WINDOW = 1_000;

class TriedOut extends Error {}

/**
 * What a block at `blockTimestampSec` should carry.
 *
 * Each account's changes go in in the order they were signed, as long as each
 * one applies on top of the ones before it, which is tried out here and undone.
 * One that cannot go in yet (signed ahead of this block's time, or a change of
 * an order that itself still waits) holds back the rest of its account, so that
 * a newer new order never goes in before an older one. One that never can is
 * left out; the queue drops it after the block.
 *
 * A block applies its operations before it makes the payments that came due.
 * So one that makes payments leaves out what was signed after all of them, for
 * the next block: an order changed at 4:00:01 still pays this morning as it was.
 * One that crosses two moments (no block in the minute from 3:59 to 4:00) takes
 * what was signed between them, which then counts for the first one too. That
 * errs on the side of the newest wish: a stop is never paid past.
 */
export function standingOperationsForBlock(db: DatabaseSync, blockTimestampSec: number): StandingOperation[] {
  const parent = db.prepare('SELECT timestamp FROM blocks ORDER BY number DESC LIMIT 1').get() as { timestamp: number } | undefined;
  const moment = lastPayMoment(blockTimestampSec);
  const paysNow = parent !== undefined && parent.timestamp < moment;
  const taken = new Map<string, number>(); // -1: nothing more of this account in this block
  const ops: StandingOperation[] = [];
  const inBlock = new Set<string>();
  // May it apply in a later block? Signed ahead of this one's time, or about an order that waits and is not in this block.
  const later = (op: StandingOperation): boolean =>
    op.timestamp > blockTimestampSec + SIGNED_OP_MAX_FUTURE_SEC ||
    followsWaiting(db, op, pendingStandingOperations(db, op.accountId).filter((p) => !inBlock.has(canonicalBytesFor(p))));
  const fits = (op: StandingOperation): boolean => {
    try {
      runSavepoint(db, () => applyStandingOperation(db, op, blockTimestampSec));
      return true;
    } catch (err) {
      if (isLocalDatabaseFailure(err)) throw err;
      return false;
    }
  };
  try {
    runSavepoint(db, () => {
      for (const op of pendingStandingOperations(db, undefined, PROPOSER_WINDOW)) {
        const mine = taken.get(op.accountId) ?? 0;
        if (mine < 0) continue;
        if (paysNow && op.timestamp > moment) {
          taken.set(op.accountId, -1);
          continue;
        }
        // A stop signed before the morning's payments still goes in when its
        // account has used its share of the block, so the payment it stops is
        // not made. (There are as many as it has orders, at most.)
        if (mine >= PROPOSED_PER_ACCOUNT && !(paysNow && op.type === 'standing_order_cancel')) continue;
        if (!fits(op)) {
          // One that may still go in later holds back what its account signed
          // after it, but in the morning's block not its stops: they need
          // nothing before them and stop a payment.
          if (later(op)) taken.set(op.accountId, paysNow ? Math.max(mine, PROPOSED_PER_ACCOUNT) : -1);
          continue;
        }
        taken.set(op.accountId, mine + 1);
        inBlock.add(canonicalBytesFor(op));
        if (ops.push(op) >= MAX_STANDING_OPS_PER_BLOCK) break;
      }
      throw new TriedOut();
    });
  } catch (err) {
    if (!(err instanceof TriedOut)) throw err;
  }
  return ops;
}

/** How many waiting operations are looked at after each block. */
const PRUNE_CHECKS = 500;

/** After a block: what was in one, was overtaken, got too old or can no longer apply leaves the queue. */
export function pruneStandingQueue(db: DatabaseSync, nowSec: number): void {
  db.prepare('DELETE FROM pending_standing_operations WHERE op_timestamp < ?').run(nowSec - STANDING_OP_MAX_AGE_SEC);
  // Nobody should wait for what will never come, such as a transfer to an account closed since.
  // Each against what is kept of its account: an order that just went into a
  // block no longer waits, so a stop of it that was in the same block goes too.
  const kept = new Map<string, StandingOperation[]>();
  for (const op of pendingStandingOperations(db, undefined, PRUNE_CHECKS)) {
    const own = kept.get(op.accountId) ?? [];
    if (standingOperationProblem(db, op, Math.max(nowSec, op.timestamp), followsWaiting(db, op, own)) === null) {
      kept.set(op.accountId, [...own, op]);
      continue;
    }
    db.prepare('DELETE FROM pending_standing_operations WHERE op_key = ?').run(sha256(canonicalBytesFor(op)));
  }
}

// ── The first one, on a network that was running before this version ────

export interface StandingReadiness {
  /**
   * open     blocks carry standing orders
   * waiting  enough computers have the update; the first order waits for the rest (12 hours at most)
   * blocked  too few have it: the others would refuse the block
   */
  state: 'open' | 'waiting' | 'blocked';
  /** Computers on duty, and how many of those we are connected to run an older version. */
  computers: number;
  outdated: number;
}

/** A computer on duty (voting or standing by), and what this node knows of its version: null when not connected to it. */
export interface DutyVersion {
  votes: boolean;
  outdated: boolean | null;
}

/**
 * May this node put standing orders in a block? Always, once the chain has had
 * one. Before that, when every computer on duty can follow it. One with an older
 * version votes NIL on such a block and stops there until its owner updates it.
 * Those standing by count too: with two computers on, the one that votes can
 * hand over to the other at any moment, and an older one could not go on.
 *
 * After 12 hours it no longer waits for a few that could not stop the network
 * anyway: it opens once the computers known to have the update would be enough
 * without all the others.
 *
 * Only a proposer's manners. Every updated node accepts the lane at any time.
 */
export function standingLaneOpen(db: DatabaseSync, onDuty: DutyVersion[]): StandingReadiness {
  // Would these be enough to make blocks, of those that vote and of all who could come to?
  const enough = (which: (c: DutyVersion) => boolean): boolean =>
    [onDuty, onDuty.filter((c) => c.votes)].every((all) => all.filter(which).length >= quorumOf(all.length));
  const outdated = onDuty.filter((c) => c.outdated === true).length;
  const answer = (state: StandingReadiness['state']): StandingReadiness => ({ state, computers: onDuty.length, outdated });
  if (db.prepare("SELECT 1 FROM signed_op_sequence WHERE lane = 'standing_order' LIMIT 1").get()) return answer('open');
  if (onDuty.every((c) => c.outdated === false)) return answer('open');
  if (!enough((c) => c.outdated !== true)) return answer('blocked');
  const { first } = db.prepare('SELECT MIN(created_at) AS first FROM pending_standing_operations').get() as { first: number | null };
  if (first === null || now() - first < UPDATE_WAIT_SEC) return answer('waiting');
  return answer(enough((c) => c.outdated === false) ? 'open' : 'waiting');
}

/** The newest change of this account the chain applied. The next one must be signed later. */
export function lastStandingChange(db: DatabaseSync, accountId: string): number | null {
  const { t } = db.prepare('SELECT MAX(updated_at) AS t FROM standing_orders WHERE from_id = ?').get(accountId) as { t: number | null };
  const last = lastAppliedSignedOp(db, 'standing_order', accountId);
  return t === null ? last : last === null ? t : Math.max(t, last);
}
