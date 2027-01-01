// Standing orders: payments the network makes by itself (src/core/standing-order.ts).
// On a chain, across versions, and over the API: standing-orders-chain.test.ts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { isLocalDatabaseFailure, runTransaction } from '../src/db/connection.js';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { getAccount, updateBalance, deactivateAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { DAILY_ACTIVE_POINTS } from '../src/core/constants.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { applyChainDayCycle, getCycleState } from '../src/core/day-cycle.js';
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import { getFeePool } from '../src/core/fee-pool.js';
import { dayOf, isSchedule, schedulePays } from '../src/core/standing-schedule.js';
import {
  MAX_STANDING_ORDERS,
  applyStandingOperation,
  canonicalBytesFor,
  deriveStandingOrderId,
  standingOperationProblem,
  standingOperationShapeProblem,
  standingOrdersOf,
  verifyStandingOperation,
  type StandingOrderSet,
} from '../src/core/standing-order.js';
import { falls, parseSchedule } from '../../ae-app/src/lib/schedule.js';
import { DAY, START, begin, freshDb, order, paymentsIn, person, pts, setUp, stop, type Person } from './helpers/standing.js';

const balances = (db: DatabaseSync, id: string) => {
  const a = getAccount(db, id)!;
  return { active: a.activeBalance, earned: a.earnedBalance };
};
/** What arrives from someone who is 100% human: all but the 0.5% fee. */
const afterFee = (n: bigint): bigint => n - (n * 50n) / 10_000n;
const results = (db: DatabaseSync, id: string) =>
  Object.fromEntries(standingOrdersOf(db, id).map((o) => [o.id, o.lastResult]));

describe('which days a schedule names', () => {
  it('is what the wallet shows, for every choice and every day of eight years', () => {
    const all = ['daily'];
    for (let w = 0; w < 7; w++) all.push(`weekly:${w}`);
    for (let d = 1; d <= 31; d++) all.push(`monthly:${d}`);
    for (let n = 1; n <= 5; n++) for (let w = 0; w < 7; w++) all.push(`monthly-weekday:${n}:${w}`);
    const from = dayOf(Date.UTC(2026, 0, 1, 12) / 1000);
    for (const s of all) {
      const rule = parseSchedule(s, 0)!;
      for (let day = from; day < from + 8 * 366; day++) {
        if (schedulePays(s, day) !== falls(rule, day)) assert.fail(`${s} on day ${day}`);
      }
    }
  });

  it('knows the dates people would name', () => {
    const on = (y: number, m: number, d: number) => dayOf(Date.UTC(y, m - 1, d, 12) / 1000);
    assert.equal(schedulePays('monthly-weekday:1:2', on(2027, 1, 5)), true, 'the 1st Tuesday of January 2027');
    assert.equal(schedulePays('monthly-weekday:1:2', on(2027, 1, 12)), false);
    assert.equal(schedulePays('monthly:31', on(2027, 2, 28)), true, 'the last day of February');
    assert.equal(dayOf(START - 1) + 1, dayOf(START), 'a day starts at 4:00 AM EST');
  });

  it('refuses everything else, other spellings included', () => {
    for (const s of ['', 'Daily', 'weekly', 'weekly:7', 'weekly:02', 'monthly:0', 'monthly:32', 'monthly-weekday:6:1', 'daily ', 'daily\n', 5, null]) {
      assert.equal(isSchedule(s), false, JSON.stringify(s));
    }
  });
});

describe('what a standing order pays', () => {
  it('all daily points go to the family member every morning, and arrive as earned points', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db);
    setUp(db, alice, bob.id, START + 100);
    assert.equal(balances(db, alice.id).active, DAILY_ACTIVE_POINTS, 'nothing moves until the next day starts');
    for (let d = 1; d <= 3; d++) {
      applyChainDayCycle(db, START + d * DAY - 55); // 3:59 AM: expiry and rebase
      const before = balances(db, bob.id).earned;
      applyChainDayCycle(db, START + d * DAY + 5);
      assert.equal(balances(db, alice.id).active, 0n);
      assert.equal(balances(db, bob.id).earned, before + afterFee(DAILY_ACTIVE_POINTS), `day ${d}`);
      applyChainDayCycle(db, START + d * DAY + 500);
      assert.equal(balances(db, bob.id).earned, before + afterFee(DAILY_ACTIVE_POINTS), 'once a day');
    }
    const [o] = standingOrdersOf(db, alice.id);
    assert.deepEqual([o.lastDay, o.lastResult], [getCycleState(db).currentDay, 'paid']);
    db.close();
  });

  it('what is left goes out at 3:59 AM, before it would expire and before the rebase', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db);
    setUp(db, alice, bob.id, START + 100, { kind: 'rest' });
    updateBalance(db, alice.id, 'active_balance', pts(300)); // 1,140 were spent by hand
    applyChainDayCycle(db, START + DAY - 55);
    assert.deepEqual(paymentsIn(db).map((p) => p.amount), [pts(300).toString()]);
    assert.equal(balances(db, alice.id).active, 0n);
    const expired = db
      .prepare("SELECT amount FROM transaction_log WHERE change_type = 'burn_expire' AND account_id = ? AND point_type = 'active' AND timestamp >= ?")
      .all(alice.id, START + DAY - 60) as Array<{ amount: string }>;
    assert.equal(expired.reduce((s, r) => s + BigInt(r.amount), 0n), 0n, 'none of it expired');
    const rebase = db.prepare('SELECT pre_rebase_total FROM rebase_events ORDER BY day DESC LIMIT 1').get() as { pre_rebase_total: string };
    assert.equal(BigInt(rebase.pre_rebase_total), afterFee(pts(300)), 'the rebase counted it');
    db.close();
  });

  it('set amounts go before "all", and daily points before earned ones, whoever came first', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    begin(db);
    setUp(db, bob, carol.id, START + 90, { kind: 'amount', pointType: 'earned', amount: pts(400).toString() });
    setUp(db, alice, bob.id, START + 100);
    setUp(db, alice, carol.id, START + 101, { kind: 'amount', amount: pts(700).toString() });
    applyChainDayCycle(db, START + DAY + 5);
    assert.deepEqual(
      paymentsIn(db).map((p) => [p.from_id, p.to_id, p.amount]),
      [
        [alice.id, carol.id, pts(700).toString()],
        [alice.id, bob.id, pts(740).toString()],
        [bob.id, carol.id, pts(400).toString()], // out of what alice's order just brought in
      ],
    );
    db.close();
  });

  it('charges the fee of a payment by hand, burns what an unverified sender cannot move, and loses nothing', () => {
    const db = freshDb();
    const [alice, bob] = [person(db, 60), person(db)];
    begin(db);
    setUp(db, alice, bob.id, START + 100);
    applyChainDayCycle(db, START + DAY - 55);
    const before = { bob: balances(db, bob.id).earned, pool: getFeePool(db).currentBalance };
    applyChainDayCycle(db, START + DAY + 5);
    const worth = (DAILY_ACTIVE_POINTS * 60n) / 100n;
    const fee = getFeePool(db).currentBalance - before.pool;
    assert.equal(fee, (worth * 50n) / 10_000n);
    assert.equal(balances(db, bob.id).earned - before.bob, worth - fee);
    const burned = db.prepare("SELECT amount FROM transaction_log WHERE change_type = 'burn_unverified'").get() as { amount: string };
    assert.equal(BigInt(burned.amount), DAILY_ACTIVE_POINTS - worth);
    db.close();
  });

  it('says so when nothing of it arrives', () => {
    const db = freshDb();
    const [alice, bob] = [person(db, 0), person(db)];
    begin(db);
    const id = setUp(db, alice, bob.id, START + 100);
    applyChainDayCycle(db, START + DAY + 5);
    assert.equal(results(db, alice.id)[id], 'burned');
    assert.equal(balances(db, bob.id).earned, 0n);
    db.close();
  });

  it('never pays for a moment before it was signed, also when the network makes up for missed days', () => {
    const db = freshDb();
    const [alice, bob] = [person(db, 100, pts(100_000)), person(db)];
    begin(db);
    const changed = setUp(db, alice, bob.id, START + 100, { kind: 'amount', pointType: 'earned', amount: pts(10).toString() });
    // The network is off for three mornings. Meanwhile, in the block that comes first after it:
    const at = START + 3 * DAY + 500;
    const ops = [
      order(db, alice, bob.id, START + DAY + 50, { orderId: changed, kind: 'amount', pointType: 'earned', amount: pts(20).toString() }),
      order(db, alice, bob.id, START + 2 * DAY, { kind: 'amount', pointType: 'earned', amount: pts(30).toString() }), // at 4:00 AM sharp
      order(db, alice, bob.id, START + 3 * DAY - 30, { kind: 'rest' }), // after that night's 3:59
      order(db, alice, bob.id, START + 3 * DAY + 400, { kind: 'amount', pointType: 'earned', amount: pts(40).toString() }),
    ];
    for (const op of ops) applyStandingOperation(db, op, at);
    applyChainDayCycle(db, at);
    const day = getCycleState(db).currentDay;
    assert.deepEqual(paymentsIn(db).map((p) => [p.amount, day - p.day]), [
      [pts(20).toString(), 1], [pts(30).toString(), 1],
      [pts(20).toString(), 0], [pts(30).toString(), 0],
    ]);
    db.close();
  });

  it('only on the days it names', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db); // a Friday
    setUp(db, alice, bob.id, START + 100, { schedule: 'weekly:2' });
    const weekdays: number[] = [];
    for (let d = 1; d <= 14; d++) {
      const before = paymentsIn(db).length;
      applyChainDayCycle(db, START + d * DAY + 5);
      if (paymentsIn(db).length > before) weekdays.push(new Date((START + d * DAY) * 1000).getUTCDay());
    }
    assert.deepEqual(weekdays, [2, 2]);
    db.close();
  });

  it('a network that stood still pays every day it missed, each on its own day, as if it had run', () => {
    const keys = [generateKeyPair(), generateKeyPair()];
    const run = (times: number[]) => {
      const db = freshDb();
      const [alice, bob] = keys.map((k) => person(db, 100, 0n, k));
      begin(db);
      setUp(db, alice, bob.id, START + 100, { kind: 'amount', amount: pts(1000).toString() });
      setUp(db, alice, bob.id, START + 101, { kind: 'rest', schedule: 'weekly:0' });
      setUp(db, bob, alice.id, START + 102, { kind: 'amount', pointType: 'earned', amount: pts(3).toString(), schedule: 'monthly:5' });
      for (const t of times) applyChainDayCycle(db, t);
      const out = { paid: paymentsIn(db).map((p) => [p.amount, p.day]), alice: balances(db, alice.id), bob: balances(db, bob.id) };
      db.close();
      return out;
    };
    const missed = run([START + 5 * DAY + 5]);
    assert.equal(missed.paid.length, 5 + 1 + 1);
    const eachDay = [1, 2, 3, 4, 5].flatMap((d) => [START + d * DAY - 55, START + d * DAY + 5]);
    assert.deepEqual(run(eachDay), missed);
  });

  it('leaves out what it cannot pay, says why, and tries again next time', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db, 100, pts(50)), person(db), person(db)];
    begin(db);
    const tooMuch = setUp(db, alice, bob.id, START + 100, { kind: 'amount', pointType: 'earned', amount: pts(10_000_000).toString() });
    const closed = setUp(db, alice, carol.id, START + 101, { kind: 'amount', amount: pts(1).toString() });
    setUp(db, alice, bob.id, START + 102);
    const nothing = setUp(db, alice, person(db).id, START + 103);
    deactivateAccount(db, carol.id);
    applyChainDayCycle(db, START + DAY + 5);
    assert.equal(results(db, alice.id)[tooMuch], 'not_enough');
    assert.equal(results(db, alice.id)[closed], 'recipient_closed');
    assert.equal(results(db, alice.id)[nothing], 'nothing_left');
    assert.equal(paymentsIn(db).length, 1);

    setUp(db, alice, bob.id, START + DAY + 100, { orderId: tooMuch, kind: 'amount', pointType: 'earned', amount: pts(5).toString() });
    applyChainDayCycle(db, START + DAY + 200);
    assert.equal(paymentsIn(db).length, 1, 'not on the same day');
    applyChainDayCycle(db, START + 2 * DAY - 55);
    updateBalance(db, alice.id, 'earned_balance', pts(5000));
    applyChainDayCycle(db, START + 2 * DAY + 5);
    assert.equal(results(db, alice.id)[tooMuch], 'paid');
    db.close();
  });

  it('a leftover court case freezes nothing: the court is closed', () => {
    // Orders used to hold an account's savings while a court case was open
    // against it. The court is gone (flags go up the add chain), so even a
    // case row left in the table stops no payment.
    const db = freshDb();
    const [alice, bob] = [person(db, 100, pts(5000)), person(db)];
    begin(db);
    const earned = setUp(db, alice, bob.id, START + 100, { kind: 'amount', pointType: 'earned', amount: pts(5).toString() });
    const daily = setUp(db, alice, bob.id, START + 101);
    db.prepare(
      `INSERT INTO court_cases (id, type, challenger_id, defendant_id, challenger_stake, challenger_stake_percent, status, filed_at, filed_height, arbitration_deadline)
       VALUES ('case-1', 'not_human', ?, ?, '0', 5, 'arbitration', ?, 0, ?)`,
    ).run(bob.id, alice.id, START, START + 30 * DAY);
    applyChainDayCycle(db, START + DAY + 5);
    assert.deepEqual([results(db, alice.id)[earned], results(db, alice.id)[daily]], ['paid', 'paid']);
    db.close();
  });

  it('a full disk stops the block; it does not skip payments and go on', () => {
    for (let spare = 0; spare < 12; spare++) {
      const db = new DatabaseSync(':memory:');
      db.exec('PRAGMA page_size = 512');
      initializeSchema(db);
      seedParams(db);
      const bob = person(db);
      for (let i = 0; i < 20; i++) setUp(db, person(db), bob.id, START - 4000 + i);
      applyChainDayCycle(db, START - 3600);
      const before = db.prepare('SELECT * FROM accounts ORDER BY id').all();
      const { page_count: pages } = db.prepare('PRAGMA page_count').get() as { page_count: number };
      db.exec(`PRAGMA max_page_count = ${pages + spare}`);
      assert.throws(() => runTransaction(db, () => applyChainDayCycle(db, START + 5)), isLocalDatabaseFailure, `${spare} pages left`);
      assert.equal(paymentsIn(db).length, 0);
      assert.deepEqual(db.prepare('SELECT * FROM accounts ORDER BY id').all(), before, 'nothing of the block stayed');
      db.exec('PRAGMA max_page_count = 1073741823');
      runTransaction(db, () => applyChainDayCycle(db, START + 5));
      assert.equal(paymentsIn(db).length, 20, 'with space again, all of it');
      db.close();
    }
  });

  it('is no sign of life: the inheritance clock does not start over', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db);
    setUp(db, alice, bob.id, START + 100);
    applyChainDayCycle(db, START + DAY + 5);
    assert.equal(paymentsIn(db).length, 1);
    assert.equal(getAccount(db, alice.id)!.lastActivityAt, null);
    db.close();
  });
});

describe('setting up, changing and stopping', () => {
  it('a change counts from the next payment, and a stopped order is gone', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    begin(db);
    const id = setUp(db, alice, bob.id, START + 100);
    applyChainDayCycle(db, START + DAY + 5);
    setUp(db, alice, carol.id, START + DAY + 100, { orderId: id, kind: 'amount', amount: pts(10).toString() });
    assert.equal(standingOrdersOf(db, alice.id).length, 1);
    assert.equal(results(db, alice.id)[id], null, 'the old result says nothing about the new terms');
    applyChainDayCycle(db, START + 2 * DAY + 5);
    assert.deepEqual(paymentsIn(db).map((p) => p.to_id), [bob.id, carol.id]);

    applyStandingOperation(db, stop(db, alice, id, START + 2 * DAY + 100), START + 2 * DAY + 100);
    applyChainDayCycle(db, START + 3 * DAY + 5);
    assert.deepEqual(standingOrdersOf(db, alice.id), []);
    assert.equal(paymentsIn(db).length, 2);
    db.close();
  });

  it('turned from a morning amount into "what is left", it still goes out tonight', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db);
    const id = setUp(db, alice, bob.id, START + 100, { kind: 'amount', amount: pts(10).toString() });
    applyChainDayCycle(db, START + DAY + 5);
    setUp(db, alice, bob.id, START + DAY + 100, { orderId: id, kind: 'rest' });
    applyChainDayCycle(db, START + 2 * DAY - 55);
    assert.deepEqual(paymentsIn(db).map((p) => p.amount), [pts(10).toString(), pts(1430).toString()]);
    db.close();
  });

  it('only the account itself can, and a copy of an old order does nothing', () => {
    const db = freshDb();
    const [alice, mallory] = [person(db), person(db)];
    const domain = chainDomain(db);
    const pub = (p: Person) => getAccount(db, p.id)!.publicKey;
    begin(db);
    const op = order(db, alice, mallory.id, START + 100);
    assert.equal(verifyStandingOperation(op, pub(alice), domain), true);
    assert.equal(verifyStandingOperation(op, pub(mallory), domain), false);
    for (const change of [{ to: alice.id }, { amount: '5', kind: 'amount' as const }, { schedule: 'weekly:1' }, { timestamp: START + 101 }, { orderId: 'ab'.repeat(20) }]) {
      assert.equal(verifyStandingOperation({ ...op, ...change }, pub(alice), domain), false, JSON.stringify(change));
    }
    assert.equal(verifyStandingOperation(op, pub(alice), { ...domain, networkId: 'ae-other' }), false, 'on another network');
    assert.equal(verifyStandingOperation(op, pub(alice), { ...domain, genesisHash: 'ab'.repeat(32) }), false, 'on a relaunched one');

    applyStandingOperation(db, op, START + 100);
    const id = deriveStandingOrderId(op, domain);
    assert.match(standingOperationProblem(db, order(db, mallory, alice.id, START + 200, { orderId: id }), START + 200)!, /no such standing order/);
    assert.match(standingOperationProblem(db, stop(db, mallory, id, START + 200), START + 200)!, /no such standing order/);

    applyStandingOperation(db, stop(db, alice, id, START + 300), START + 300);
    assert.throws(() => applyStandingOperation(db, op, START + 301), /replay/);
    assert.deepEqual(standingOrdersOf(db, alice.id), []);
    db.close();
  });

  it('refuses what could never be right', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db);
    const bad = (what: Partial<StandingOrderSet>) => standingOperationShapeProblem(order(db, alice, bob.id, START + 1, what));
    assert.equal(bad({}), null);
    assert.equal(bad({ kind: 'amount', amount: DAILY_ACTIVE_POINTS.toString() }), null);
    assert.match(bad({ kind: 'amount', amount: (DAILY_ACTIVE_POINTS + 1n).toString() })!, /more than a day/);
    for (const amount of ['0', '-5', '1e9', '007', '', null, 5 as never]) assert.match(bad({ kind: 'amount', amount })!, /above zero/);
    assert.match(bad({ amount: '5' })!, /must be null/);
    assert.match(bad({ pointType: 'earned' })!, /only daily points/);
    assert.match(bad({ kind: 'amount', amount: '5', pointType: 'supportive' as never })!, /active or earned/);
    assert.match(bad({ schedule: 'weekly' })!, /schedule/);
    assert.match(bad({ to: 'bob' })!, /account ID/);
    assert.match(standingOperationShapeProblem({ ...order(db, alice, bob.id, START), note: 'x' })!, /unexpected field "note"/);
    for (const raw of [null, 5, 'x', [], {}, { type: 'x' }]) assert.ok(standingOperationShapeProblem(raw));

    const at = START + 1000;
    const problem = (what: Partial<StandingOrderSet> = {}, signed = at, to = bob.id) =>
      standingOperationProblem(db, order(db, alice, to, signed, what), at);
    assert.equal(problem(), null);
    assert.match(problem({}, at, alice.id)!, /cannot pay the account it comes from/);
    assert.match(problem({}, at, 'ab'.repeat(20))!, /recipient account not found/);
    assert.match(problem({ orderId: 'ab'.repeat(20) })!, /no such standing order/);
    assert.equal(problem({}, at - 30 * DAY), null, 'signed while the network was down for weeks');
    assert.match(problem({}, at - 30 * DAY - 1)!, /expired/);
    assert.match(problem({}, at + 301)!, /future/);
    setUp(db, alice, bob.id, START + 10);
    assert.match(problem()!, /already has a recurring transfer just like this one/);
    for (let i = 1; i < MAX_STANDING_ORDERS; i++) setUp(db, alice, bob.id, START + 10 + i, { schedule: `monthly:${i}` });
    assert.match(problem({ schedule: 'weekly:1' })!, /at most/);
    db.close();
  });

  it('one that cannot apply is left out, and the rest of the block stands', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db);
    const at = START + 100;
    const ops = [order(db, bob, 'ab'.repeat(20), at), order(db, alice, bob.id, at)];
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: ops }, at, 1));
    assert.equal(standingOrdersOf(db, alice.id).length, 1);
    assert.deepEqual(standingOrdersOf(db, bob.id), []);
    db.close();
  });

  it('signs the bytes the wallet signs (ae-app/src/lib/standing.test.ts pins the same)', () => {
    const base = { accountId: 'aa'.repeat(20), timestamp: 1_790_000_000 };
    assert.equal(
      canonicalBytesFor({ ...base, type: 'standing_order_set', orderId: null, to: 'bb'.repeat(20), kind: 'all', pointType: 'active', amount: null, schedule: 'daily' }),
      `["standing_order_set","${'aa'.repeat(20)}",null,"${'bb'.repeat(20)}","all","active",null,"daily",1790000000]`,
    );
    assert.equal(
      canonicalBytesFor({ ...base, type: 'standing_order_cancel', orderId: 'cc'.repeat(20) }),
      `["standing_order_cancel","${'aa'.repeat(20)}","${'cc'.repeat(20)}",1790000000]`,
    );
  });
});
