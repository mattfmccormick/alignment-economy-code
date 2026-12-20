// People, days and signed standing orders for the standing order tests.

import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../../src/db/schema.js';
import { seedParams } from '../../src/config/params.js';
import { createAccount, updateBalance } from '../../src/core/account.js';
import { generateKeyPair } from '../../src/core/crypto.js';
import { PRECISION } from '../../src/core/constants.js';
import { chainDomain } from '../../src/core/chain-domain.js';
import { applyChainDayCycle } from '../../src/core/day-cycle.js';
import {
  applyStandingOperation,
  deriveStandingOrderId,
  signStandingOperation,
  type StandingOrderCancel,
  type StandingOrderSet,
} from '../../src/core/standing-order.js';

export interface Person {
  id: string;
  priv: string;
}

export const DAY = 86_400;
/** 4:00 AM EST, when a day starts, on Friday January 2, 2026. */
export const START = Date.UTC(2026, 0, 2, 9, 0, 0) / 1000;
/** Whole points in base units. */
export const pts = (n: number): bigint => BigInt(n) * PRECISION;

export function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

export function person(db: DatabaseSync, percentHuman = 100, earned = 0n, kp = generateKeyPair()): Person {
  const { id } = createAccount(db, 'individual', 1, percentHuman, kp.publicKey).account;
  if (earned > 0n) updateBalance(db, id, 'earned_balance', earned);
  return { id, priv: kp.privateKey };
}

/** Run the chain's clock into START: everyone has the day's points. */
export function begin(db: DatabaseSync): void {
  applyChainDayCycle(db, START - 3600);
  applyChainDayCycle(db, START);
}

/** A signed order, by default "all daily points, every day". */
export function order(db: DatabaseSync, from: Person, to: string, timestamp: number, what: Partial<StandingOrderSet> = {}): StandingOrderSet {
  return signStandingOperation(
    {
      type: 'standing_order_set' as const,
      accountId: from.id,
      orderId: null,
      to,
      kind: 'all' as const,
      pointType: 'active' as const,
      amount: null,
      schedule: 'daily',
      timestamp,
      ...what,
    },
    from.priv,
    chainDomain(db),
  );
}

export function stop(db: DatabaseSync, from: Person, orderId: string, timestamp: number): StandingOrderCancel {
  return signStandingOperation({ type: 'standing_order_cancel' as const, accountId: from.id, orderId, timestamp }, from.priv, chainDomain(db));
}

/** Sign and apply an order in one go. Returns its id. */
export function setUp(db: DatabaseSync, from: Person, to: string, at: number, what: Partial<StandingOrderSet> = {}): string {
  const op = order(db, from, to, at, what);
  applyStandingOperation(db, op, at);
  return op.orderId ?? deriveStandingOrderId(op, chainDomain(db));
}

/** What standing orders paid so far, in the order it was paid. */
export function paymentsIn(db: DatabaseSync): Array<{ from_id: string; to_id: string; amount: string; day: number }> {
  const rows = db.prepare('SELECT from_id, to_id, amount, day FROM standing_payments ORDER BY rowid').all();
  return rows.map((r) => ({ ...r })) as Array<{ from_id: string; to_id: string; amount: string; day: number }>;
}
