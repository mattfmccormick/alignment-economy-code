// Standing orders on a chain: the same on every node, on a network that was
// running before they existed, through a restart of a stopped chain, and over
// the API. What they pay: standing-orders.test.ts.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { initializeSchema } from '../src/db/schema.js';
import { computeBlockHash, getLatestBlock } from '../src/core/block.js';
import { applyChainDayCycle } from '../src/core/day-cycle.js';
import { deactivateAccount } from '../src/core/account.js';
import { runTransaction } from '../src/db/connection.js';
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import { CHAIN_RULES_VERSION, NODE_VERSION, bindNetworkId, isOutdatedVersion } from '../src/core/network-id.js';
import { computeStateRoot, computeStateTableDigests, stateRootFromTableDigests } from '../src/core/state-root.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { checkBlockContentIntegrity, validateIncomingBlock } from '../src/network/block-validator.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import { buildContinuationSpec, formatContinuationSpec } from '../src/node/continuation.js';
import { validateGenesisSpec } from '../src/node/genesis-config.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import {
  admitStandingOperation,
  applyStandingOperation,
  computeStandingOperationsHash,
  pendingStandingOperations,
  pruneStandingQueue,
  standingLaneOpen,
  standingOperationsForBlock,
  standingOperationProblem,
  standingOrdersOf,
  waitingOrderId,
  MAX_STANDING_ORDERS,
  type DutyVersion,
  type StandingOperation,
  type StandingOrderSet,
} from '../src/core/standing-order.js';
import { certificateFromAll, nextStateChainBlock, openStateChainNode, stateChainNetwork, type Lanes } from './helpers/state-chain.js';
import { DAY, START, begin, freshDb, order, paymentsIn, person, setUp, stop, type Person } from './helpers/standing.js';

const T0 = START - 3600;
/** How many changes a node keeps waiting at most (MAX_PENDING in standing-order.ts). */
const MAX_PENDING_TOTAL = 5_000;
const net = stateChainNetwork({ networkId: 'ae-test-standing', genesisTimestamp: T0 });
const payer: Person = { id: net.keystores[0].accountId, priv: net.keystores[0].account.privateKey };

/** Two nodes that apply the same blocks, sent as they would be over the wire. */
function chain() {
  const nodes = [openStateChainNode(net.spec), openStateChainNode(net.spec)];
  let cert: CommitCertificate | null = null;
  const step = (ts: number, lanes: Lanes = {}) => {
    const payload = nextStateChainBlock(nodes[0], ts, lanes, cert);
    const wire = JSON.stringify(payload);
    for (const db of nodes) applySyncedBlock(db, JSON.parse(wire) as typeof payload, new SqliteValidatorSet(db));
    cert = certificateFromAll(net.keystores, payload.number, payload.hash, ts);
    assert.equal(computeStateRoot(nodes[0]), computeStateRoot(nodes[1]), `block ${payload.number}`);
    return payload;
  };
  return { nodes, step, close: () => nodes.forEach((db) => db.close()) };
}

describe('standing orders on a chain', () => {
  it('every node sets one up and pays it from the same blocks', () => {
    const { nodes, step, close } = chain();
    step(T0 + 10);
    const op = order(nodes[0], payer, net.alice.id, T0 + 15);
    step(T0 + 20, { standingOperations: [op] });
    for (const db of nodes) assert.deepEqual(getLatestBlock(db)!.standingOperations, [op], 'kept with the block, so others can sync it');
    step(START + 5);
    step(START + 2 * DAY + 5);
    assert.equal(paymentsIn(nodes[0]).length, 3);
    assert.deepEqual(paymentsIn(nodes[0]), paymentsIn(nodes[1]));
    close();
  });

  it('the block hash covers them, whatever sequence they come in', () => {
    const { nodes, step, close } = chain();
    step(T0 + 10);
    const ops: StandingOperation[] = [1, 2].map((i) => order(nodes[0], payer, net.alice.id, T0 + 10 + i, { schedule: `weekly:${i}` }));
    const p = nextStateChainBlock(nodes[0], T0 + 20, { standingOperations: ops }, null);
    const check = (standingOperations: unknown) => checkBlockContentIntegrity({ ...p, standingOperations: standingOperations as never });
    assert.equal(check(ops).valid, true);
    assert.equal(check([...ops].reverse()).valid, true);
    assert.equal(computeStandingOperationsHash(ops), computeStandingOperationsHash([...ops].reverse()));
    for (const other of [[ops[0]], [], undefined, 'x', [{ ...ops[0], x: 1 }, ops[1]], Array(101).fill(ops[0])]) {
      assert.equal(check(other).valid, false, JSON.stringify(other)?.slice(0, 60));
    }
    assert.match(String(check(Array(101).fill(ops[0])).error), /more than 100/);
    close();
  });

  it('a block with a forged one is refused', () => {
    // At the time it is now: a block from another time is refused before its contents are looked at.
    const now = Math.floor(Date.now() / 1000);
    const a = openStateChainNode({ ...net.spec, genesisTimestamp: now - 60 });
    const verdict = (op: StandingOperation) =>
      validateIncomingBlock(a, { validateBlockProducer: () => false } as never, nextStateChainBlock(a, now, { standingOperations: [op] }, null), 'peer', '', {
        bftValidatorSet: new SqliteValidatorSet(a),
        skipProducerCheck: true,
      } as never);
    const real = order(a, payer, net.alice.id, now - 5);
    assert.match(String(verdict({ ...real, to: net.keystores[1].accountId }).error), /standingOperations\[0\] signature does not verify/);
    assert.match(String(verdict(order(a, { id: 'ab'.repeat(20), priv: payer.priv }, net.alice.id, now - 5)).error), /not signed by a known account/);
    assert.doesNotMatch(String(verdict(real).error), /standingOperations/);
    a.close();
  });

  it('a stopped chain takes them along when it is restarted, and a file without any is as before', () => {
    const { nodes, step, close } = chain();
    const [old] = nodes;
    const spec = () => {
      const head = getLatestBlock(old)!;
      const made = buildContinuationSpec(old, { height: head.number, networkId: 'ae-test-standing-2', genesisTimestamp: head.timestamp + 100 });
      return JSON.parse(formatContinuationSpec(made)) as { continuation: { state: Record<string, unknown> } };
    };
    const open = (raw: unknown) => openStateChainNode(validateGenesisSpec(raw), { continuation: { previousChainDb: old } });

    step(T0 + 10);
    const without = spec();
    assert.ok(!('standing_orders' in without.continuation.state));
    open(without).close();

    step(T0 + 20, { standingOperations: [order(old, payer, net.alice.id, T0 + 15)] });
    step(START + 5);
    const next = open(spec());
    assert.equal(standingOrdersOf(old, payer.id).length, 1);
    assert.deepEqual(standingOrdersOf(next, payer.id), standingOrdersOf(old, payer.id));
    applyChainDayCycle(next, START + DAY + 5);
    assert.equal(paymentsIn(next).length, 1, 'and goes on paying');
    next.close();

    const left = spec();
    delete left.continuation.state.standing_orders;
    assert.throws(() => open(left));
    const added = spec();
    (added.continuation.state.standing_orders as { rows: unknown[][] }).rows[0][2] = payer.id;
    assert.throws(() => open(added));
    close();
  });
});

describe('a network that was running before standing orders existed', () => {
  it('keeps its block hashes and state roots to the last bit', () => {
    // What the version before them (chain rules 2026-12-14.1) computes for the same input.
    const db = freshDb();
    const add = db.prepare("INSERT INTO accounts (id, public_key, type, percent_human, joined_day, is_active, created_at) VALUES (?, ?, 'individual', 100, 1, 1, 1790000000)");
    add.run('aa'.repeat(20), 'a1');
    add.run('bb'.repeat(20), 'b1');
    assert.equal(computeStateRoot(db), '880568b5a3af34560c3ae27d10a9cec6ccca1df09c2d46f5c11b1c4c5f4da846');
    applyChainDayCycle(db, 1_790_000_000);
    applyChainDayCycle(db, 1_790_000_000 + 3 * DAY);
    assert.equal(computeStateRoot(db), '18d965f1124006b63b8dd23434b1f3e48b477e4f65de2d004a569bf5573a64d4');
    const h = (c: string) => c.repeat(64);
    assert.equal(
      computeBlockHash(7, h('1'), 1_790_000_000, h('2'), 3, h('4'), h('5'), h('6'), h('7'), h('8'), h('9'), h('a'), h('b'), h('c'), h('d'), h('e'), {
        proposerId: 'f'.repeat(40), proposerRound: 1, vrfProof: 'ab'.repeat(80), parentSeed: h('1'),
      }),
      '89619489897990570ee80681aa3f82e2fa542867fab6b15acdbedf8162d861d8',
    );
    db.close();
  });

  it('counts the new table only while it holds an order', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db);
    assert.ok(!('standing_orders' in computeStateTableDigests(db)));
    const id = setUp(db, alice, bob.id, START + 100);
    const tables = computeStateTableDigests(db);
    assert.ok('standing_orders' in tables);
    assert.equal(stateRootFromTableDigests(tables), computeStateRoot(db));
    const { standing_orders: _, ...without } = tables;
    assert.notEqual(stateRootFromTableDigests(without), computeStateRoot(db));
    applyStandingOperation(db, stop(db, alice, id, START + 200), START + 200);
    assert.ok(!('standing_orders' in computeStateTableDigests(db)));
    db.close();
  });

  it('carries its database on, history and all; one from before that is still refused', () => {
    const db = openStateChainNode(net.spec);
    applySyncedBlock(db, nextStateChainBlock(db, T0 + 10, {}, null), new SqliteValidatorSet(db));
    const root = computeStateRoot(db);
    // Back to how the older version left it.
    for (const t of ['standing_orders', 'standing_payments', 'pending_standing_operations']) db.exec(`DROP TABLE ${t}`);
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'blocks'").get() as { sql: string };
    const before = sql.replace(/,\s*(--[^\n]*\n\s*)*standing_operations TEXT/, '');
    assert.notEqual(before, sql);
    db.exec(before.replace('blocks', 'blocks_before'));
    const columns = (db.prepare('PRAGMA table_info(blocks_before)').all() as Array<{ name: string }>).map((c) => c.name).join(', ');
    db.exec(`INSERT INTO blocks_before SELECT ${columns} FROM blocks; DROP TABLE blocks; ALTER TABLE blocks_before RENAME TO blocks`);
    db.exec('UPDATE schema_version SET version = 35');
    db.exec("UPDATE chain_meta SET value = '2026-12-14.1' WHERE key = 'chain_rules'");
    assert.equal(computeStateRoot(db), root, 'readable as it is');

    initializeSchema(db);
    bindNetworkId(db, 'ae-test-standing');
    assert.equal(computeStateRoot(db), root);
    const rules = () => (db.prepare("SELECT value FROM chain_meta WHERE key = 'chain_rules'").get() as { value: string }).value;
    assert.equal(rules(), CHAIN_RULES_VERSION);
    const cert = certificateFromAll(net.keystores, 1, getLatestBlock(db)!.hash, T0 + 10);
    applySyncedBlock(db, nextStateChainBlock(db, T0 + 20, { standingOperations: [order(db, payer, net.alice.id, T0 + 15)] }, cert), new SqliteValidatorSet(db));
    assert.equal(standingOrdersOf(db, payer.id).length, 1);

    db.exec("UPDATE chain_meta SET value = '2026-12-12.1' WHERE key = 'chain_rules'");
    assert.throws(() => bindNetworkId(db, 'ae-test-standing'));
    assert.equal(rules(), '2026-12-12.1');
    db.close();
  });

  it('waits with its first order until the computers on duty can follow it', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    const old = { votes: true, outdated: true };
    const updated = { votes: true, outdated: false };
    const unseen = { votes: true, outdated: null };
    const oldStandby = { votes: false, outdated: true };
    const state = (...onDuty: DutyVersion[]) => standingLaneOpen(db, onDuty).state;
    assert.equal(state(), 'open', 'a network without voting computers');
    assert.equal(state(updated), 'open', 'a network of one');
    assert.equal(state(updated, updated, updated), 'open');
    assert.equal(state(updated, { votes: false, outdated: false }), 'open');
    assert.equal(state(updated, updated, unseen), 'waiting');
    assert.equal(state(updated, updated, old), 'waiting');
    assert.equal(state(updated, old, old), 'blocked', 'the others would refuse the block');
    assert.equal(state(updated, oldStandby), 'blocked', 'the one standing by may have to take over');

    const now = Math.floor(Date.now() / 1000);
    assert.equal(admitStandingOperation(db, order(db, alice, bob.id, now)).ok, true);
    db.prepare('UPDATE pending_standing_operations SET created_at = ?').run(now - 12 * 3600 - 1);
    assert.equal(state(updated, updated, old), 'open', 'half a day later it no longer waits for one that cannot stop the network');
    assert.equal(state(updated, updated, unseen), 'open');
    assert.equal(state(updated, unseen, unseen), 'waiting', 'not seen is not updated');
    assert.equal(state(updated, { votes: false, outdated: null }), 'waiting');
    assert.equal(state(updated, old, unseen), 'waiting');
    assert.equal(state(updated, oldStandby), 'blocked');
    assert.deepEqual(standingLaneOpen(db, [updated, old, old]), { state: 'blocked', computers: 3, outdated: 2 });

    applyStandingOperation(db, order(db, bob, alice.id, now + 1), now);
    assert.equal(state(updated, old, old), 'open', 'the chain has one, so whoever follows it can');
    db.close();
  });

  it('tells versions apart by what they say when they connect', () => {
    assert.equal(isOutdatedVersion(NODE_VERSION), false);
    assert.ok(NODE_VERSION.length <= 64, 'older versions drop a longer one');
    for (const v of ['0.1.0', '', '0.2.0+rules.2026-12-14.1', 'rules.2027-01-01.1']) assert.equal(isOutdatedVersion(v), true, v);
    assert.equal(isOutdatedVersion('0.3.0+rules.2027-02-01.3'), false);
  });
});

describe('waiting for a block, and the API', () => {
  beforeEach(() => resetRateLimits());
  const now = () => Math.floor(Date.now() / 1000);

  it('queues each request once, hands a block what can apply, and forgets what was in one', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    const t = now();
    const op = order(db, alice, bob.id, t);
    assert.deepEqual(admitStandingOperation(db, op), { ok: true, fresh: true });
    assert.deepEqual(admitStandingOperation(db, op), { ok: true, fresh: false });
    assert.equal(admitStandingOperation(db, { ...op, timestamp: t - 1 }).ok, false, 'a changed one does not verify');
    assert.equal(admitStandingOperation(db, order(db, alice, bob.id, t + 1, { schedule: 'weekly:1' })).ok, true);
    assert.deepEqual(standingOperationsForBlock(db, t).map((o) => o.timestamp), [t, t + 1]);

    applyStandingOperation(db, op, t);
    pruneStandingQueue(db, t);
    assert.deepEqual(pendingStandingOperations(db).map((o) => o.timestamp), [t + 1]);
    pruneStandingQueue(db, t + 2 * DAY);
    assert.equal(pendingStandingOperations(db).length, 1, 'kept while the network is down for a weekend');
    pruneStandingQueue(db, t + 30 * DAY + 2);
    assert.deepEqual(pendingStandingOperations(db), [], 'too old to ever apply');
    db.close();
  });

  it('the same transfer is never taken twice, and the limit counts what still waits', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    const t = now() - 100;
    const admit = (i: number, what: Partial<StandingOrderSet>) => admitStandingOperation(db, order(db, alice, bob.id, t + i, what)) as { ok: boolean; error?: string };
    assert.equal(admit(0, {}).ok, true);
    assert.match(admit(1, {}).error!, /just like this one/);
    for (let i = 1; i < MAX_STANDING_ORDERS; i++) assert.equal(admit(i, { schedule: `monthly:${i}` }).ok, true);
    assert.match(admit(50, { schedule: 'weekly:2' }).error!, /at most/);
    const id = waitingOrderId(db, order(db, alice, bob.id, t))!;
    assert.equal(admit(60, { orderId: id, schedule: 'weekly:3' }).ok, true);
    assert.match(admit(60, { orderId: id, schedule: 'weekly:4' }).error!, /same second/, 'two changes of one order');
    db.close();
  });

  it('one that still waits can be changed and stopped, and what can no longer apply leaves the queue', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    const t = now() - 100;
    const first = order(db, alice, bob.id, t);
    const id = waitingOrderId(db, first)!;
    assert.match((admitStandingOperation(db, stop(db, alice, id, t + 5)) as { error: string }).error, /no such standing order/);
    for (const op of [first, stop(db, alice, id, t + 5), order(db, bob, carol.id, t)]) assert.equal(admitStandingOperation(db, op).ok, true);
    pruneStandingQueue(db, t + 10);
    assert.equal(pendingStandingOperations(db).length, 3, 'the stop waits behind what it stops');
    assert.deepEqual(standingOperationsForBlock(db, t + 10).map((o) => o.type), ['standing_order_set', 'standing_order_set', 'standing_order_cancel'], 'and goes in with it');
    applyStandingOperation(db, first, t + 10);
    deactivateAccount(db, carol.id);
    pruneStandingQueue(db, t + 10);
    const [last, ...more] = pendingStandingOperations(db);
    assert.deepEqual([last.type, more.length], ['standing_order_cancel', 0]);
    applyStandingOperation(db, standingOperationsForBlock(db, t + 11)[0], t + 11);
    assert.deepEqual(standingOrdersOf(db, alice.id), []);
    db.close();
  });

  it('a block that makes the morning\'s payments leaves later changes for the next one', () => {
    const { nodes: [db], step, close } = chain();
    step(T0 + 10);
    const waitAt = (timestamp: number) => {
      const op = order(db, payer, net.alice.id, timestamp, { schedule: `monthly:${(timestamp % 28) + 1}` });
      db.prepare('INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, 0)')
        .run(op.accountId, String(timestamp), JSON.stringify(op), timestamp);
    };
    for (const ts of [START - 61, START - 59, START, START + 1]) waitAt(ts);
    const carried = (ts: number) => standingOperationsForBlock(db, ts).map((o) => o.timestamp - START);
    assert.deepEqual(carried(START - 55), [-61], 'at 3:59 AM');
    assert.deepEqual(carried(START + 5), [-61, -59, 0], 'at 4:00 AM');
    step(START + 5);
    assert.deepEqual(carried(START + 15), [-61, -59, 0, 1]);
    close();
  });

  it('a stop signed before the morning goes in with it, even when its account has used its share of the block', () => {
    const { nodes: [db], step, close } = chain();
    step(T0 + 10);
    const wait = db.prepare('INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, 0)');
    const queue = (op: StandingOperation) => wait.run(op.accountId, String(op.timestamp), JSON.stringify(op), op.timestamp);
    const first = order(db, payer, net.alice.id, START - 100, { schedule: 'daily' });
    queue(first);
    for (let i = 1; i < 5; i++) queue(order(db, payer, net.alice.id, START - 100 + i, { schedule: `monthly:${i}` }));
    queue(stop(db, payer, waitingOrderId(db, first)!, START - 50));
    assert.deepEqual(standingOperationsForBlock(db, START + 5).map((o) => o.timestamp - START), [-100, -99, -98, -97, -96, -50]);
    assert.deepEqual(standingOperationsForBlock(db, START - 40).length, 5, 'only the morning\'s block');
    close();
  });

  it('in the morning\'s block, one that must wait does not keep out a stop of its account', () => {
    const { nodes: [db], step, close } = chain();
    step(T0 + 10);
    const live = setUp(db, payer, net.alice.id, T0 + 10, { schedule: 'daily' });
    const wait = db.prepare('INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, 0)');
    const queue = (op: StandingOperation) => wait.run(op.accountId, String(op.timestamp), JSON.stringify(op), op.timestamp);
    const gone = person(db);
    const stuck = order(db, payer, gone.id, START - 100, { schedule: 'monthly:3' });
    queue(stuck);
    deactivateAccount(db, gone.id);
    queue(stop(db, payer, waitingOrderId(db, stuck)!, START - 90));
    queue(order(db, payer, net.alice.id, START - 80, { schedule: 'monthly:4' }));
    queue(stop(db, payer, live, START - 70));
    assert.deepEqual(standingOperationsForBlock(db, START + 5).map((o) => o.timestamp - START), [-70], 'only the stop');
    assert.deepEqual(standingOperationsForBlock(db, START - 65).length, 0, 'in a block before 3:59 AM, the account waits as before');
    assert.deepEqual(standingOperationsForBlock(db, START - 50).map((o) => o.timestamp - START), [-70], 'the 3:59 AM block pays too');
    close();
  });

  it('a few accounts with many changes do not keep the others out of a block', () => {
    const db = freshDb();
    const t = now() - 100;
    const wait = db.prepare('INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, 0)');
    const queue = (op: StandingOperation) => wait.run(op.accountId, `${op.accountId}:${op.timestamp}`, JSON.stringify(op), op.timestamp);
    const [bob, ...busy] = Array.from({ length: 26 }, () => person(db));
    for (const who of busy) for (let i = 0; i < 8; i++) queue(order(db, who, bob.id, t + i, { schedule: `monthly:${i + 1}` }));
    queue(order(db, bob, busy[0].id, t + 50));
    const ops = standingOperationsForBlock(db, t + 60);
    assert.equal(ops.length, 100);
    assert.equal(ops.filter((op) => op.accountId === bob.id).length, 1, 'signed last, and in all the same');
    assert.ok(busy.every((who) => ops.filter((op) => op.accountId === who.id).length <= 5));
    assert.ok(pendingStandingOperations(db, undefined, 50).some((op) => op.accountId === bob.id), 'and passed on to others');
    db.close();
  });

  it('stopped while it still waits, and set up again right: only the right one starts', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    const t = now() - 100;
    const wrong = order(db, alice, bob.id, t, { kind: 'amount', amount: '10000000000' });
    const right = order(db, alice, bob.id, t + 2, { kind: 'amount', amount: '1000000000' });
    for (const op of [wrong, stop(db, alice, waitingOrderId(db, wrong)!, t + 1), right]) assert.equal(admitStandingOperation(db, op).ok, true);
    const ops = standingOperationsForBlock(db, t + 10);
    assert.deepEqual(ops.map((o) => o.timestamp - t), [0, 1, 2], 'all three, in the order they were signed');
    assert.deepEqual(pendingStandingOperations(db).length, 3, 'only tried out, not applied');
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: ops }, t + 10, 1));
    assert.deepEqual(standingOrdersOf(db, alice.id).map((o) => o.amount), ['1000000000']);
    db.close();
  });

  it('one change that cannot go in yet holds back the later ones of that account, not of others', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    const t = now() - 100;
    const late = order(db, alice, bob.id, t + 200);
    const after = order(db, alice, bob.id, t + 201, { schedule: 'weekly:1' });
    for (const op of [late, after, order(db, carol, bob.id, t)]) assert.equal(admitStandingOperation(db, op).ok, true);
    assert.deepEqual(standingOperationsForBlock(db, t - 150).map((o) => o.accountId), [carol.id], 'signed too far ahead of this block');
    assert.deepEqual(standingOperationsForBlock(db, t + 210).length, 3);
    db.close();
  });

  it('old signing dates do not jump the line, and a full queue makes room at the account with the most', () => {
    const db = freshDb();
    const [alice, bob, ...spam] = Array.from({ length: 5 }, () => person(db));
    const t = now() - 100;
    const id = setUp(db, alice, bob.id, t - 50);
    const wait = db.prepare('INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, 0)');
    assert.equal(admitStandingOperation(db, stop(db, alice, id, t)).ok, true);
    for (const who of spam) for (let i = 0; i < 2; i++) {
      const op = order(db, who, bob.id, t - 20 * DAY + i, { schedule: `monthly:${i + 1}` });
      wait.run(op.accountId, `${who.id}:${i}`, JSON.stringify(op), op.timestamp);
    }
    assert.equal(pendingStandingOperations(db, undefined, 1)[0].accountId, alice.id, 'here first, so first, though the others say they signed weeks ago');

    for (let i = 0; i < MAX_PENDING_TOTAL - 7; i++) wait.run(spam[0].id, `fill:${i}`, '{}', t - 30 * DAY + 10 + i);
    assert.equal(admitStandingOperation(db, order(db, bob, alice.id, t)).ok, true, 'someone new still gets in');
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM pending_standing_operations').get() as { n: number };
    assert.equal(n, MAX_PENDING_TOTAL);
    db.close();
  });

  it('a stop that another computer did not have yet still counts, whatever went into blocks before it', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    const t = now() - 100;
    const x = setUp(db, alice, bob.id, t - 50);
    const stopX = stop(db, alice, x, t);
    const z = order(db, alice, carol.id, t + 1);
    const change = order(db, alice, carol.id, t + 2, { orderId: x, kind: 'amount', amount: '5' });
    // A block from a computer that missed the stop carries what came after it.
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: [z] }, t + 10, 1));
    assert.equal(standingOperationProblem(db, stopX, t + 20), null, 'still good');
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: [stopX] }, t + 20, 2));
    assert.deepEqual(standingOrdersOf(db, alice.id).map((o) => o.to), [carol.id]);
    assert.match(standingOperationProblem(db, change, t + 30)!, /no such standing order/, 'and a stop is final');

    // A stop wins over a change signed after it, whichever block each is in.
    const w = setUp(db, carol, bob.id, t - 30);
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: [order(db, carol, bob.id, t + 2, { orderId: w, kind: 'amount', amount: '7' })] }, t + 10, 5));
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: [stop(db, carol, w, t + 1)] }, t + 20, 6));
    assert.deepEqual(standingOrdersOf(db, carol.id), []);

    // Two changes of one order that arrive the other way round: the newer one stands.
    const y = setUp(db, bob, carol.id, t - 40);
    const [first, second] = [1, 2].map((i) => order(db, bob, carol.id, t + i, { orderId: y, kind: 'amount', amount: String(i) }));
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: [second] }, t + 10, 3));
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: [first] }, t + 20, 4));
    assert.deepEqual(standingOrdersOf(db, bob.id).map((o) => o.amount), ['2']);
    db.close();
  });

  it('new orders of one account go in as they were signed, and a copy of an old set-up starts nothing', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    const t = now() - 100;
    const [first, second] = [order(db, alice, bob.id, t), order(db, alice, carol.id, t + 1)];
    for (const op of [first, second]) assert.equal(admitStandingOperation(db, op).ok, true);
    assert.deepEqual(standingOperationsForBlock(db, t + 10).map((o) => o.timestamp - t), [0, 1]);
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: [second] }, t + 10, 1));
    assert.match(standingOperationProblem(db, first, t + 20)!, /replay or out of date/, 'one that a computer missed loses out, and nothing pays twice');
    applyStandingOperation(db, stop(db, alice, waitingOrderId(db, second)!, t + 2), t + 20);
    assert.match(standingOperationProblem(db, second, t + 25 * DAY)!, /replay/);
    db.close();
  });

  it('what went into a block with its own stop leaves the queue, and holds up nothing of its account', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    const t = now() - 100;
    const y = setUp(db, alice, carol.id, t - 50);
    const x = order(db, alice, bob.id, t);
    const ops = [x, stop(db, alice, waitingOrderId(db, x)!, t + 1), stop(db, alice, y, t + 2)];
    for (const op of ops) assert.equal(admitStandingOperation(db, op).ok, true);
    runTransaction(db, () => applyBlockOperations(db, { standingOperations: ops.slice(0, 2) }, t + 10, 1));
    pruneStandingQueue(db, t + 10);
    assert.deepEqual(pendingStandingOperations(db).map((o) => o.orderId), [y]);
    assert.deepEqual(standingOperationsForBlock(db, t + 20).map((o) => o.orderId), [y]);
    db.close();
  });

  it('one that can never apply is left out, not in the way of the rest of its account', () => {
    const db = freshDb();
    const [alice, carol] = [person(db), person(db)];
    const t = now() - 100;
    const y = setUp(db, alice, carol.id, t - 50);
    const wait = db.prepare('INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, 0)');
    const gone = stop(db, alice, 'cd'.repeat(20), t);
    wait.run(alice.id, 'gone', JSON.stringify(gone), gone.timestamp);
    assert.equal(admitStandingOperation(db, stop(db, alice, y, t + 1)).ok, true);
    assert.deepEqual(standingOperationsForBlock(db, t + 10).map((o) => o.orderId), [y]);
    db.close();
  });

  it('two new orders of one account signed in the same second: the second is refused at once, not lost later', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    const t = now() - 100;
    assert.equal(admitStandingOperation(db, order(db, alice, bob.id, t)).ok, true);
    assert.equal(admitStandingOperation(db, order(db, alice, carol.id, t)).ok, false);
    assert.equal(admitStandingOperation(db, order(db, alice, carol.id, t + 1)).ok, true);
    const dave = person(db);
    assert.equal(admitStandingOperation(db, order(db, alice, dave.id, t - 5)).ok, true, 'an older one that comes late from another computer');
    assert.deepEqual(standingOperationsForBlock(db, t + 10).map((o) => o.timestamp - t), [-5, 0, 1], 'all, as they were signed');
    db.close();
  });

  it('one about an order in the same block that can never apply does not hold up the rest of its account', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    const t = now() - 100;
    const y = setUp(db, alice, carol.id, t - 50);
    const x = order(db, alice, bob.id, t);
    assert.equal(admitStandingOperation(db, x).ok, true);
    const wait = db.prepare('INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, 0)');
    const twin = order(db, alice, carol.id, t + 1, { orderId: waitingOrderId(db, x)! }); // the same as y: never applies
    wait.run(alice.id, 'twin', JSON.stringify(twin), twin.timestamp);
    assert.equal(admitStandingOperation(db, stop(db, alice, y, t + 2)).ok, true);
    assert.deepEqual(standingOperationsForBlock(db, t + 10).map((o) => o.timestamp - t), [0, 2]);
    db.close();
  });

  it('a full queue never makes room by dropping a stop', () => {
    const db = freshDb();
    const [alice, bob, carol] = [person(db), person(db), person(db)];
    const t = now() - 100;
    const x = setUp(db, alice, bob.id, t - 50);
    assert.equal(admitStandingOperation(db, stop(db, alice, x, t)).ok, true);
    const wait = db.prepare('INSERT INTO pending_standing_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, 0)');
    for (let i = 1; i < MAX_PENDING_TOTAL; i++) {
      wait.run(alice.id, `stop:${i}`, JSON.stringify({ type: 'standing_order_cancel', accountId: alice.id, orderId: x, timestamp: t - i, signature: '' }), t - i);
    }
    assert.match((admitStandingOperation(db, order(db, carol, bob.id, t)) as { error: string }).error, /too many changes/);
    db.close();
  });

  it('one account cannot fill the queue', () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    const t = now() - 100;
    const id = setUp(db, alice, bob.id, t - 1);
    const edit = (i: number) => order(db, alice, bob.id, t + i, { orderId: id, kind: 'amount', amount: String(i + 1) });
    const refused = Array.from({ length: 45 }, (_, i) => admitStandingOperation(db, edit(i))).filter((r) => !r.ok);
    assert.equal(refused.length, 5);
    assert.equal(admitStandingOperation(db, order(db, bob, alice.id, t)).ok, true, 'others still get in');
    db.close();
  });

  it('says what is set up and what waits, and shows the payments in both histories', async () => {
    const db = freshDb();
    const [alice, bob] = [person(db), person(db)];
    begin(db);
    const sent: StandingOperation[] = [];
    const server = createApp(db, {
      standingOrders: { broadcast: (op) => sent.push(op), readiness: () => ({ state: 'waiting', computers: 3, outdated: 1 }) },
    }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const get = async (path: string) => (await (await fetch(base + path)).json()) as { data: any; error?: { code: string } };
    const post = async (body: unknown) => {
      const res = await fetch(`${base}/standing-orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, code: ((await res.json()) as { error?: { code: string } }).error?.code };
    };
    try {
      const op = order(db, alice, bob.id, now());
      assert.equal((await post({ op })).status, 202);
      assert.equal((await post({ op })).status, 202, 'sent twice by an impatient wallet');
      assert.deepEqual(sent, [op], 'passed on once');
      assert.deepEqual(await post({ op: { ...op, to: alice.id } }), { status: 400, code: 'STANDING_ORDER_REFUSED' });
      for (const body of [{}, { op: null }, { op: 'x' }, []]) assert.equal((await post(body)).status, 400);
      assert.equal(sent.length, 1);

      let mine = (await get(`/standing-orders/${alice.id}`)).data;
      assert.deepEqual([mine.orders.length, mine.pending.length, mine.lastChangeAt], [0, 1, null]);
      assert.ok(!('signature' in mine.pending[0]));
      const { newId } = mine.pending[0];
      assert.deepEqual(mine.network, { state: 'waiting', computers: 3, outdated: 1 });

      applyStandingOperation(db, op, now());
      pruneStandingQueue(db, now());
      applyChainDayCycle(db, now() + DAY);
      mine = (await get(`/standing-orders/${alice.id}`)).data;
      assert.deepEqual([mine.orders.length, mine.pending.length, mine.lastChangeAt], [1, 0, op.timestamp]);
      assert.deepEqual([mine.orders[0].lastResult, mine.orders[0].id], ['paid', newId]);
      assert.equal((await get('/network/status')).data.transactionsToday, 1);

      for (const who of [alice, bob]) {
        const { transactions, total } = (await get(`/accounts/${who.id}/transactions`)).data;
        assert.equal(total, 1);
        assert.deepEqual([transactions[0].from, transactions[0].to, transactions[0].memo], [alice.id, bob.id, 'Recurring transfer']);
        assert.deepEqual((await get(`/transactions/${transactions[0].id}`)).data, transactions[0]);
      }
      assert.equal((await get('/standing-orders/nobody')).error!.code, 'NOT_FOUND');
    } finally {
      await new Promise((r) => server.close(r));
      db.close();
    }
  });
});
