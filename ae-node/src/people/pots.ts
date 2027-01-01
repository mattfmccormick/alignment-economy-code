// The finder pot and the miner pot (docs/add-chain-plan.md).
//
// Every block, the fees collected go into two pots: people.finder_share into
// the finder pot, which pays bounties for fakes found, and the rest into the
// miner pot, which pays the daily drawing (people/node-bonus.ts). A bounty
// waits in line when the finder pot is short and is paid in order as fees
// come in. The pots sit outside every account, so the rebase leaves them alone.
//
// A bounty is backed by the penalty of the adder who let the fake in (its
// debtor): it can be paid only as far as that adder's penalty has actually
// been taken from its daily points (released at the mint, releaseBounties). If
// the adder closes before paying, the rest of the bounty goes. So the finder
// pot never pays more for fakes than their adders paid, and a ring that adds
// fakes and flags them itself cannot drain it.

import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../core/account.js';
import { getNumberParam } from '../config/params.js';
import { creditEarned } from './ledger.js';

export type PotName = 'finder' | 'miner';

/** Whole storage units per point. */
export const UNITS = 100_000_000n;

/** A points setting as storage units (a setting may have two decimals, like 14.4). */
export function pointsParamUnits(db: DatabaseSync, key: string): bigint {
  return BigInt(Math.round(getNumberParam(db, key) * 100)) * (UNITS / 100n);
}

/** `amount` x `share` (a setting from 0 to 1), rounded down, exactly on every node. */
export function shareOf(amount: bigint, share: number): bigint {
  const parts = BigInt(Math.round(share * 1_000_000));
  return (amount * parts) / 1_000_000n;
}

export function potBalance(db: DatabaseSync, name: PotName): bigint {
  const r = db.prepare('SELECT balance FROM pots WHERE name = ?').get(name) as { balance: string } | undefined;
  return r ? BigInt(r.balance) : 0n;
}

function setPot(db: DatabaseSync, name: PotName, balance: bigint): void {
  if (balance < 0n) throw new Error(`the ${name} pot cannot go below zero`);
  db.prepare('INSERT INTO pots (name, balance) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET balance = excluded.balance').run(name, balance.toString());
}

export function addToPot(db: DatabaseSync, name: PotName, amount: bigint): void {
  if (amount <= 0n) return;
  setPot(db, name, potBalance(db, name) + amount);
}

export function takeFromPot(db: DatabaseSync, name: PotName, amount: bigint): void {
  if (amount <= 0n) return;
  setPot(db, name, potBalance(db, name) - amount);
}

/** A block's fees into the two pots. Returns what each got. */
export function fillPots(db: DatabaseSync, fees: bigint): { finder: bigint; miner: bigint } {
  if (fees <= 0n) return { finder: 0n, miner: 0n };
  const finder = shareOf(fees, getNumberParam(db, 'people.finder_share'));
  const miner = fees - finder;
  addToPot(db, 'finder', finder);
  addToPot(db, 'miner', miner);
  return { finder, miner };
}

export interface BountyRow {
  caseId: string;
  hunterId: string;
  amount: bigint;
  paid: bigint;
  debtorId: string;
  released: bigint;
  createdAt: number;
  createdHeight: number;
  status: 'waiting' | 'paid' | 'void';
}

function toBounty(r: Record<string, unknown>): BountyRow {
  return {
    caseId: String(r.case_id),
    hunterId: String(r.hunter_id),
    amount: BigInt(String(r.amount)),
    paid: BigInt(String(r.paid)),
    debtorId: String(r.debtor_id),
    released: BigInt(String(r.released)),
    createdAt: Number(r.created_at),
    createdHeight: Number(r.created_height),
    status: r.status as BountyRow['status'],
  };
}

export function listBounties(db: DatabaseSync, filter: { hunterId?: string; status?: BountyRow['status'] } = {}, limit = 200): BountyRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.hunterId) {
    where.push('hunter_id = ?');
    args.push(filter.hunterId);
  }
  if (filter.status) {
    where.push('status = ?');
    args.push(filter.status);
  }
  const sql = `SELECT * FROM bounties ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_height, case_id LIMIT ?`;
  return (db.prepare(sql).all(...args, limit) as Array<Record<string, unknown>>).map(toBounty);
}

/** A finder is owed a bounty for a fake it found, backed by `debtorId`'s penalty. It waits until that penalty is paid. */
export function queueBounty(db: DatabaseSync, caseId: string, hunterId: string, amount: bigint, debtorId: string, ts: number, height: number): void {
  if (amount <= 0n) return;
  db.prepare(
    "INSERT OR IGNORE INTO bounties (case_id, hunter_id, amount, paid, debtor_id, released, created_at, created_height, status) VALUES (?, ?, ?, '0', ?, '0', ?, ?, 'waiting')",
  ).run(caseId, hunterId, amount.toString(), debtorId, ts, height);
}

/**
 * `debtorId` just paid `amount` of its penalty (the mint kept it back): that
 * much of the bounties it backs becomes payable, oldest first.
 */
export function releaseBounties(db: DatabaseSync, debtorId: string, amount: bigint): void {
  let left = amount;
  if (left <= 0n) return;
  const rows = db
    .prepare("SELECT * FROM bounties WHERE debtor_id = ? AND status = 'waiting' ORDER BY created_height, case_id")
    .all(debtorId) as Array<Record<string, unknown>>;
  const upd = db.prepare('UPDATE bounties SET released = ? WHERE case_id = ?');
  for (const raw of rows) {
    if (left <= 0n) break;
    const b = toBounty(raw);
    const room = b.amount - b.released;
    if (room <= 0n) continue;
    const add = room < left ? room : left;
    upd.run((b.released + add).toString(), b.caseId);
    left -= add;
  }
}

/** `debtorId` closed with its penalty unpaid: the bounties it backs shrink to what it did pay. */
export function capBountiesOf(db: DatabaseSync, debtorId: string): void {
  const rows = db.prepare("SELECT * FROM bounties WHERE debtor_id = ? AND status = 'waiting' ORDER BY case_id").all(debtorId) as Array<Record<string, unknown>>;
  const upd = db.prepare('UPDATE bounties SET amount = ?, status = ? WHERE case_id = ?');
  for (const raw of rows) {
    const b = toBounty(raw);
    const status = b.paid >= b.released ? (b.paid > 0n ? 'paid' : 'void') : 'waiting';
    upd.run(b.released.toString(), status, b.caseId);
  }
}

/** Pay the payable part of waiting bounties in the order they were won, as far as the finder pot goes. */
export function payBounties(db: DatabaseSync, ts: number): bigint {
  let pot = potBalance(db, 'finder');
  let total = 0n;
  if (pot <= 0n) return 0n;
  const rows = db
    // Only bounties with something released and not yet paid (a partial index),
    // so thousands waiting on their adders cost nothing a block.
    .prepare("SELECT * FROM bounties WHERE status = 'waiting' AND released <> paid ORDER BY created_height, case_id")
    .all() as Array<Record<string, unknown>>;
  const upd = db.prepare('UPDATE bounties SET paid = ?, status = ? WHERE case_id = ?');
  for (const raw of rows) {
    if (pot <= 0n) break;
    const b = toBounty(raw);
    const hunter = getAccount(db, b.hunterId);
    if (!hunter || !hunter.isActive) {
      upd.run(b.paid.toString(), 'void', b.caseId);
      continue;
    }
    const due = b.released - b.paid;
    if (due <= 0n) continue;
    const pay = due < pot ? due : pot;
    creditEarned(db, b.hunterId, pay, 'finder_bounty', `bounty-${b.caseId}`, ts);
    pot -= pay;
    total += pay;
    upd.run((b.paid + pay).toString(), b.paid + pay >= b.amount ? 'paid' : 'waiting', b.caseId);
  }
  takeFromPot(db, 'finder', total);
  return total;
}

/** A closing account's unpaid bounties go. */
export function voidBountiesOf(db: DatabaseSync, hunterId: string): void {
  db.prepare("UPDATE bounties SET status = 'void' WHERE hunter_id = ? AND status = 'waiting'").run(hunterId);
}
