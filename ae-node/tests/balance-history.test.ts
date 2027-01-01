// What an account held on each past day (core/balance-history.ts), read back
// from the balance log: GET /accounts/:id/balance-history and /share-history.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createAccount, getAccount, updateBalance } from '../src/core/account.js';
import { recordLog } from '../src/core/transaction.js';
import { balanceHistory, historyDay, shareHistory } from '../src/core/balance-history.js';
import { createApp } from '../src/api/server.js';
import type { ChangeType } from '../src/core/types.js';

// The court is closed (core/consensus/closed-lanes.ts), but a chain that ran
// it keeps its stake rows in the balance log: a lock and an unlock
// (vouch_lock, vouch_unlock) and a burn out of the locked balance
// (court_burn). The history still reads them, so these write the same rows
// and balances the court's stake helpers did.
function lockStake(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): void {
  const a = getAccount(db, accountId)!;
  updateBalance(db, accountId, 'earned_balance', a.earnedBalance - amount);
  updateBalance(db, accountId, 'locked_balance', a.lockedBalance + amount);
  recordLog(db, accountId, 'vouch_lock', 'earned', amount, a.earnedBalance, a.earnedBalance - amount, ref, now);
}

/** Take up to `amount` out of the locked balance; returns what was taken. */
function takeLocked(db: DatabaseSync, accountId: string, amount: bigint): bigint {
  const a = getAccount(db, accountId)!;
  const take = amount > a.lockedBalance ? a.lockedBalance : amount;
  if (take > 0n) updateBalance(db, accountId, 'locked_balance', a.lockedBalance - take);
  return take;
}

function unlockStake(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): void {
  const moved = takeLocked(db, accountId, amount);
  const a = getAccount(db, accountId)!;
  updateBalance(db, accountId, 'earned_balance', a.earnedBalance + moved);
  recordLog(db, accountId, 'vouch_unlock', 'earned', moved, a.earnedBalance, a.earnedBalance + moved, ref, now);
}

/** A burn's row: it only logs (the amount already left the locked balance), with no earned balance before or after. */
function recordCourtBurn(db: DatabaseSync, accountId: string, amount: bigint, ref: string, now: number): void {
  recordLog(db, accountId, 'court_burn', 'earned', amount, 0n, 0n, ref, now);
}

const P = 100_000_000n;
/** 08:59 UTC on December 14, 2026: the start of a day. */
const D0 = Date.UTC(2026, 11, 14, 8, 59) / 1000;
const at = (day: number, hours: number) => D0 + day * 86_400 + Math.round(hours * 3600);

function network(names: string[]) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  const id = Object.fromEntries(names.map((n) => [n, createAccount(db, 'individual', 1, 100).account.id]));
  for (const n of names) db.prepare('UPDATE accounts SET created_at = ? WHERE id = ?').run(at(0, 1), id[n]);
  const earned = (n: string) => getAccount(db, id[n])!.earnedBalance;
  const change = (n: string, type: ChangeType, amount: bigint, when: number, ref = 'r') => {
    const before = earned(n);
    updateBalance(db, id[n], 'earned_balance', before + amount);
    recordLog(db, id[n], type, 'earned', amount < 0n ? -amount : amount, before, before + amount, ref, when);
  };
  /** The day's rebase as day-cycle.ts does it: earned with a row, locked without. */
  const rebase = (day: number, num: bigint, den: bigint) => {
    const all = names.map((n) => getAccount(db, id[n])!);
    const before = all.reduce((s, a) => s + a.earnedBalance + a.lockedBalance, 0n);
    for (const a of all) {
      const e = (a.earnedBalance * num) / den;
      if (a.earnedBalance > 0n) recordLog(db, a.id, 'rebase', 'earned', e - a.earnedBalance, a.earnedBalance, e, `rebase-day-${day}`, at(day, 0));
      updateBalance(db, a.id, 'earned_balance', e);
      updateBalance(db, a.id, 'locked_balance', (a.lockedBalance * num) / den);
    }
    db.prepare('INSERT INTO rebase_events (day, participant_count, pre_rebase_total, target_total, rebase_multiplier, post_rebase_total) VALUES (?, ?, ?, ?, 1, ?)').run(
      day, names.length, before.toString(), ((before * num) / den).toString(), ((before * num) / den).toString(),
    );
  };
  const balances = (n: string, now: number) => balanceHistory(db, getAccount(db, id[n])!, now);
  const shares = (n: string, now: number) => shareHistory(db, getAccount(db, id[n])!, now).map((d) => d.percentOfEconomy);
  return { db, id, earned, change, rebase, balances, shares };
}

describe('balance history', () => {
  it('gives every day its start, end and what moved it, today included', () => {
    const { change, rebase, balances } = network(['ann']);
    change('ann', 'tx_receive', 100n * P, at(0, 2));
    // A send of 10 with its fee: two rows about one change of 10.
    change('ann', 'tx_send', -10n * P, at(0, 3), 'tx');
    // nothing on day 1
    rebase(2, 2n, 1n);
    change('ann', 'fee_distribution', 5n * P, at(2, 1));
    change('ann', 'fee_distribution', 1n * P, at(2, 1));
    assert.deepEqual(balances('ann', at(2, 5)), [
      { day: historyDay(at(0, 1)), date: '2026-12-14', start: 0n, end: 90n * P, changes: [{ type: 'tx_receive', amount: 100n * P }, { type: 'tx_send', amount: -10n * P }] },
      { day: historyDay(at(1, 1)), date: '2026-12-15', start: 90n * P, end: 90n * P, changes: [] },
      { day: historyDay(at(2, 1)), date: '2026-12-16', start: 90n * P, end: 186n * P, changes: [{ type: 'rebase', amount: 90n * P }, { type: 'fee_distribution', amount: 6n * P }] },
    ]);
  });

  it('counts a send once, not again for its fee row', () => {
    const { db, id, change, balances } = network(['ann']);
    change('ann', 'tx_receive', 100n * P, at(0, 2));
    recordLog(db, id.ann, 'tx_send', 'earned', 10n * P, 100n * P, 90n * P, 'tx', at(0, 3));
    recordLog(db, id.ann, 'fee', 'earned', P / 20n, 100n * P, 90n * P, 'tx', at(0, 3));
    updateBalance(db, id.ann, 'earned_balance', 90n * P);
    assert.deepEqual(balances('ann', at(0, 5))[0].changes, [{ type: 'tx_receive', amount: 100n * P }, { type: 'tx_send', amount: -10n * P }]);
  });

  it('a payment signed before the nightly rebase but applied after it stays after it', () => {
    const { change, rebase, balances } = network(['ann']);
    change('ann', 'tx_receive', 100n * P, at(0, 2));
    rebase(1, 2n, 1n);
    change('ann', 'tx_receive', 7n * P, at(1, 0) - 20); // signed 20 seconds before the day turned
    assert.deepEqual(balances('ann', at(1, 5)).map((d) => [d.start, d.end]), [[0n, 100n * P], [100n * P, 207n * P]]);
  });

  it('names what is missing when old payments were trimmed from the log', () => {
    const { db, change, balances } = network(['ann']);
    change('ann', 'tx_receive', 100n * P, at(0, 2), 'kept');
    change('ann', 'tx_receive', 40n * P, at(0, 3), 'trimmed');
    db.prepare("DELETE FROM transaction_log WHERE reference_id = 'trimmed'").run();
    assert.deepEqual(balances('ann', at(0, 5))[0].changes, [{ type: 'tx_receive', amount: 100n * P }, { type: 'other', amount: 40n * P }]);
  });
});

describe('share history', () => {
  it('several payments in the same second are undone in the order they came', () => {
    const { change, shares } = network(['ann', 'ben']);
    change('ann', 'tx_receive', 50n * P, at(0, 2));
    change('ben', 'tx_receive', 50n * P, at(0, 2));
    for (let i = 0; i < 3; i++) change('ann', 'tx_receive', 50n * P, at(1, 1));
    assert.deepEqual(shares('ann', at(1, 5)), [50, 80]);
  });

  it('points locked as a court stake count for their owner, before, during and after a rebase', () => {
    const { db, id, change, rebase, shares } = network(['ann', 'ben']);
    change('ann', 'tx_receive', 60n * P, at(0, 2));
    change('ben', 'tx_receive', 40n * P, at(0, 2));
    lockStake(db, id.ann, 20n * P, 'court:1', at(1, 1));
    rebase(2, 3n, 1n);
    unlockStake(db, id.ann, 60n * P, 'court:1', at(3, 1));
    assert.deepEqual(shares('ann', at(3, 5)), [60, 60, 60, 60]);
    assert.deepEqual(shares('ben', at(3, 5)), [40, 40, 40, 40]);
  });

  it('a stake burned in court lowers the share only from the day it burned', () => {
    const { db, id, change, shares, balances } = network(['ann', 'ben']);
    change('ann', 'tx_receive', 50n * P, at(0, 2));
    change('ben', 'tx_receive', 50n * P, at(0, 2));
    lockStake(db, id.ann, 25n * P, 'court:1', at(1, 1));
    takeLocked(db, id.ann, 25n * P);
    recordCourtBurn(db, id.ann, 25n * P, 'court:1', at(2, 1));
    assert.deepEqual(shares('ann', at(2, 5)).map((s) => s.toFixed(4)), ['50.0000', '50.0000', '33.3333']);
    // The burn's row holds no earned balance (0 and 0): it must not empty the account.
    assert.deepEqual(balances('ann', at(2, 5)).map((d) => d.end), [50n * P, 25n * P, 25n * P]);
  });
});

describe('GET /accounts/:id/balance-history', () => {
  it('serves amounts as text, today equal to the live balance, and 404 for an unknown account', async () => {
    const { db, id, change, earned } = network(['ann', 'ben']);
    change('ann', 'tx_receive', 1_400_000n * P, Math.floor(Date.now() / 1000) - 5);
    change('ben', 'tx_receive', 2_434_567n * P, Math.floor(Date.now() / 1000) - 5);
    const server = createServer(createApp(db));
    const port: number = await new Promise((done) => server.listen(0, '127.0.0.1', () => done((server.address() as { port: number }).port)));
    try {
      const url = `http://127.0.0.1:${port}/api/v1/accounts`;
      const body = (await (await fetch(`${url}/${id.ann}/balance-history`)).json()) as { data: { days: Array<{ end: string }>; currentDay: number } };
      const days = body.data.days;
      assert.equal(days[days.length - 1].end, earned('ann').toString());
      assert.equal(body.data.currentDay, historyDay(Date.now() / 1000));
      const share = (await (await fetch(`${url}/${id.ann}/share-history`)).json()) as { data: { points: Array<{ percentOfEconomy: number }> } };
      const live = (await (await fetch(`${url}/${id.ann}`)).json()) as { data: { percentOfEconomy: number } };
      assert.equal(share.data.points.at(-1)!.percentOfEconomy, live.data.percentOfEconomy, 'the history ends at the figure on the home screen');
      assert.equal((await fetch(`${url}/${'0'.repeat(40)}/balance-history`)).status, 404);
    } finally {
      server.close();
    }
  });
});
