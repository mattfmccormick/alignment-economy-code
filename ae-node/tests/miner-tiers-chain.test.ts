// Miner tiers come from chain state alone, at the day boundary, on block time.
//
// Tier sets the fee split, so it is consensus state. It used to depend on an
// uptime figure built from self-reported heartbeats (POST /miners/heartbeat)
// kept in a node-local table: no client sent them, so nobody reached Tier 2
// honestly, a script could fake them in hours, and two nodes would have
// computed different tiers the moment anyone used it. The evaluation also read
// the wall clock for its writes.
//
// Now: no uptime rule and no heartbeats. The evaluation runs at the block that
// crosses the day boundary, reads only chain-applied state (plus court records,
// which stay empty on multi-validator networks while COURT_NOT_ON_CHAIN holds),
// and stamps every write with the block's timestamp. These tests pin that:
//   (a) a miner meeting the rules reaches Tier 2 at the boundary, and one who
//       does not stays at Tier 1;
//   (b) two separately built databases with the same chain state reach the
//       same tiers, byte for byte, even when their wall clocks disagree;
//   (c) junk in a leftover node-local table (an old database's heartbeats, the
//       local operation queues) changes nothing.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:http';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams, getParam } from '../src/config/params.js';
import { validateParamChange } from '../src/config/governance.js';
import { createAccount, updatePercentHuman } from '../src/core/account.js';
import { createGenesisBlock } from '../src/core/block.js';
import { sha256 } from '../src/core/crypto.js';
import { applyChainDayCycle, setNextCycleAt } from '../src/core/day-cycle.js';
import { registerMiner, setMinerTier, getMiner } from '../src/mining/registration.js';
import { runMinerTierEvaluation } from '../src/mining/tiers.js';
import { createApp } from '../src/api/server.js';
import { signedBody } from './helpers/auth.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

/** 08:59:00 UTC on 2026-05-01: a day boundary. */
const ANCHOR = Math.floor(Date.UTC(2026, 4, 1, 8, 59, 0) / 1000);
/** When the miners in these tests registered (a block timestamp, days before the boundary). */
const REGISTERED_AT = ANCHOR - 5 * 86400;

/** An individual account with a fixed id, so two databases can hold identical state. */
function account(db: DatabaseSync, id: string, percentHuman: number): string {
  const a = createAccount(db, 'individual', 1, percentHuman);
  db.prepare('UPDATE accounts SET id = ? WHERE id = ?').run(id, a.account.id);
  return id;
}

/** Register a miner the way the on-chain miner lane does: fixed id, block time. */
function miner(db: DatabaseSync, id: string, accountId: string): string {
  registerMiner(db, accountId, { id, now: REGISTERED_AT });
  return id;
}

/** The id setMinerTier derives for a tier change at a block timestamp. */
function tierChangeId(minerId: string, from: 1 | 2, to: 1 | 2, atSec: number): string {
  return sha256(`miner.tier-change.v1|${minerId}|${from}|${to}|${atSec}`).slice(0, 40);
}

/**
 * A small network in every state the evaluator distinguishes, built only from
 * what the chain applies: account rows, percentHuman, and miner registrations.
 * Order matters for the bootstrap window (the first 3 miners may join below
 * the floor), exactly as it would on chain.
 */
function buildNetwork(db: DatabaseSync): void {
  // Bootstrap-admitted at 0, never verified: stays active at Tier 1.
  miner(db, 'miner-bootstrap', account(db, 'acct-bootstrap', 0));
  // Bootstrap-admitted at 0, later verified to 80: graduates and is promoted.
  miner(db, 'miner-graduate', account(db, 'acct-graduate', 0));
  updatePercentHuman(db, 'acct-graduate', 80);
  // Registered verified, clean record: promoted.
  miner(db, 'miner-alice', account(db, 'acct-alice', 100));
  // Registered verified, then the score collapses: deactivated.
  miner(db, 'miner-bob', account(db, 'acct-bob', 100));
  updatePercentHuman(db, 'acct-bob', 40);
  // Already Tier 2 and still clean: stays.
  miner(db, 'miner-carol', account(db, 'acct-carol', 95));
  setMinerTier(db, 'miner-carol', 2, 'promoted at an earlier boundary', REGISTERED_AT + 86400);

  setNextCycleAt(db, ANCHOR);
}

/** Everything the tier mechanism writes, in a stable order. */
function tierState(db: DatabaseSync): unknown {
  return {
    miners: db
      .prepare(
        `SELECT id, account_id, tier, is_active, registered_at, deactivated_at, bootstrap_admitted
           FROM miners ORDER BY id`,
      )
      .all(),
    tierChanges: db
      .prepare('SELECT id, miner_id, from_tier, to_tier, reason, timestamp FROM miner_tier_changes ORDER BY id')
      .all(),
  };
}

/** The block timestamps both nodes commit: before, at, and across two boundaries. */
const BLOCKS = [ANCHOR - 100, ANCHOR + 5, ANCHOR + 70, ANCHOR + 86400 + 5, ANCHOR + 86400 + 70];

function commitBlocks(db: DatabaseSync): void {
  for (const ts of BLOCKS) applyChainDayCycle(db, ts);
}

/** Run fn with Date.now() reporting a different moment, as a node with a wrong clock would. */
function withClockOffset<T>(offsetMs: number, fn: () => T): T {
  const realNow = Date.now;
  Date.now = () => realNow() + offsetMs;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

describe('miner tiers: chain rules at the day boundary (a)', () => {
  let db: DatabaseSync;
  beforeEach(() => { db = freshDb(); });

  it('a miner meeting the chain-based rules reaches Tier 2 at the boundary, stamped with the block time', () => {
    miner(db, 'miner-alice', account(db, 'acct-alice', 100));
    setNextCycleAt(db, ANCHOR);

    applyChainDayCycle(db, ANCHOR - 60);
    assert.equal(getMiner(db, 'miner-alice')!.tier, 1, 'nothing moves before the boundary');

    applyChainDayCycle(db, ANCHOR + 5);
    assert.equal(
      getMiner(db, 'miner-alice')!.tier,
      2,
      'no heartbeat was ever sent; chain state alone qualifies a miner for Tier 2',
    );

    const log = db.prepare('SELECT id, from_tier, to_tier, timestamp FROM miner_tier_changes').all() as Array<{
      id: string; from_tier: number; to_tier: number; timestamp: number;
    }>;
    assert.equal(log.length, 1);
    assert.equal(log[0].timestamp, ANCHOR + 5, 'the change is stamped with the boundary block, not the wall clock');
    assert.equal(log[0].id, tierChangeId('miner-alice', 1, 2, ANCHOR + 5), 'the log row id is derived, not random');
    db.close();
  });

  it('a miner who misses a chain-based rule stays at Tier 1', () => {
    // Below the 50 floor, kept active only by the bootstrap exemption.
    miner(db, 'miner-bootstrap', account(db, 'acct-bootstrap', 0));
    // Called to a jury and never voted (a court record; see COURT_NOT_ON_CHAIN).
    miner(db, 'miner-noshow', account(db, 'acct-noshow', 100));
    db.prepare(
      `INSERT INTO miner_jury_service (id, miner_id, case_id, called_at, voted, vote_matched_verdict)
       VALUES ('jury-1', 'miner-noshow', 'case-1', ?, 0, NULL)`,
    ).run(REGISTERED_AT);
    setNextCycleAt(db, ANCHOR);

    applyChainDayCycle(db, ANCHOR + 70);

    const bootstrap = getMiner(db, 'miner-bootstrap')!;
    assert.equal(bootstrap.isActive, true, 'the bootstrap exemption keeps the miner active');
    assert.equal(bootstrap.tier, 1, 'but an unverified miner never gets the larger fee share');
    assert.equal(getMiner(db, 'miner-noshow')!.tier, 1, 'a missed jury duty blocks Tier 2');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM miner_tier_changes').get()!.c, 0);
    db.close();
  });

  it('demotes a Tier 2 miner who falls below a rule, at the block time', () => {
    miner(db, 'miner-alice', account(db, 'acct-alice', 100));
    setMinerTier(db, 'miner-alice', 2, 'setup', REGISTERED_AT);
    db.prepare(
      `INSERT INTO miner_jury_service (id, miner_id, case_id, called_at, voted, vote_matched_verdict)
       VALUES ('jury-1', 'miner-alice', 'case-1', ?, 0, NULL)`,
    ).run(REGISTERED_AT);

    const out = runMinerTierEvaluation(db, ANCHOR + 5);

    assert.equal(getMiner(db, 'miner-alice')!.tier, 1);
    assert.equal(out.changed.length, 1);
    assert.match(out.changed[0].reason, /jury/i);
    const row = db
      .prepare('SELECT timestamp FROM miner_tier_changes WHERE id = ?')
      .get(tierChangeId('miner-alice', 2, 1, ANCHOR + 5)) as { timestamp: number } | undefined;
    assert.equal(row?.timestamp, ANCHOR + 5);
    db.close();
  });

  it('deactivates a miner whose percentHuman fell below 50, stamped with the block time', () => {
    miner(db, 'miner-bob', account(db, 'acct-bob', 100));
    updatePercentHuman(db, 'acct-bob', 40);

    withClockOffset(9 * 86400 * 1000, () => runMinerTierEvaluation(db, ANCHOR + 5));

    const bob = getMiner(db, 'miner-bob')!;
    assert.equal(bob.isActive, false);
    assert.equal(bob.deactivatedAt, ANCHOR + 5, 'the block time, whatever this machine\'s clock says');
    db.close();
  });
});

describe('miner tiers: identical on every node (b)', () => {
  it('two separately built databases with the same chain state reach the same tiers', () => {
    const nodeA = freshDb();
    const nodeB = freshDb();
    buildNetwork(nodeA);
    buildNetwork(nodeB);

    // Node B's clock is three days fast. Nothing in the tier mechanism may care.
    commitBlocks(nodeA);
    withClockOffset(3 * 86400 * 1000, () => commitBlocks(nodeB));

    assert.deepEqual(tierState(nodeB), tierState(nodeA), 'two validators must hold identical tier state');

    // And the state is the interesting one, not two empty tables.
    const tier = (db: DatabaseSync, id: string) => getMiner(db, id)!;
    assert.equal(tier(nodeA, 'miner-alice').tier, 2);
    assert.equal(tier(nodeA, 'miner-graduate').tier, 2);
    assert.equal(tier(nodeA, 'miner-graduate').bootstrapAdmitted, false, 'graduating clears the exemption');
    assert.equal(tier(nodeA, 'miner-carol').tier, 2);
    assert.equal(tier(nodeA, 'miner-bootstrap').tier, 1);
    assert.equal(tier(nodeA, 'miner-bootstrap').isActive, true);
    assert.equal(tier(nodeA, 'miner-bob').isActive, false);
    assert.equal(tier(nodeA, 'miner-bob').deactivatedAt, ANCHOR + 5);
    nodeA.close();
    nodeB.close();
  });

  it('the same chain state evaluated at different block timestamps writes different change times (the time really comes from the block)', () => {
    const nodeA = freshDb();
    const nodeB = freshDb();
    buildNetwork(nodeA);
    buildNetwork(nodeB);

    runMinerTierEvaluation(nodeA, ANCHOR + 5);
    runMinerTierEvaluation(nodeB, ANCHOR + 6);

    const times = (db: DatabaseSync) =>
      (db.prepare("SELECT timestamp FROM miner_tier_changes WHERE miner_id = 'miner-alice'").all() as Array<{
        timestamp: number;
      }>).map((r) => r.timestamp);
    assert.deepEqual(times(nodeA), [ANCHOR + 5]);
    assert.deepEqual(times(nodeB), [ANCHOR + 6]);
    assert.notDeepEqual(tierState(nodeA), tierState(nodeB));
    nodeA.close();
    nodeB.close();
  });
});

describe('miner tiers: node-local leftovers change nothing (c)', () => {
  it('a node with junk in leftover node-local tables computes the same tiers', () => {
    const clean = freshDb();
    const junky = freshDb();
    buildNetwork(clean);
    buildNetwork(junky);

    // The heartbeat table an older database still carries, stuffed with junk:
    // a flood of recent "I am online" rows for one miner, a single ancient one
    // for another, and rows for a miner that does not exist.
    junky.exec(`
      CREATE TABLE IF NOT EXISTS miner_heartbeats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        miner_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        block_height INTEGER NOT NULL
      )
    `);
    const beat = junky.prepare('INSERT INTO miner_heartbeats (miner_id, timestamp, block_height) VALUES (?, ?, ?)');
    for (let i = 0; i < 2000; i++) beat.run('miner-bootstrap', ANCHOR - i * 60, i);
    beat.run('miner-carol', 1, 0);
    beat.run('miner-nobody', ANCHOR, 0);

    // The node-local operation queues: things this node heard about but no
    // block has applied. They must not count.
    junky
      .prepare('INSERT INTO pending_miner_operations (account_id, op_json, created_at) VALUES (?, ?, ?)')
      .run('acct-bootstrap', '{"type":"miner_deregister","accountId":"acct-bootstrap"}', ANCHOR);
    junky
      .prepare('INSERT INTO pending_panel_operations (account_id, op_json, created_at) VALUES (?, ?, ?)')
      .run('acct-alice', 'not even json', ANCHOR);

    commitBlocks(clean);
    commitBlocks(junky);

    assert.deepEqual(tierState(junky), tierState(clean));
    assert.equal(getMiner(junky, 'miner-carol')!.tier, 2, 'one ancient heartbeat does not cost Tier 2');
    assert.equal(getMiner(junky, 'miner-bootstrap')!.tier, 1, 'a flood of heartbeats does not buy Tier 2');
    clean.close();
    junky.close();
  });
});

describe('miner tiers: one bad miner does not stop the rest', () => {
  it('rolls back a failed evaluation and carries on with the other miners', () => {
    const db = freshDb();
    miner(db, 'miner-alice', account(db, 'acct-alice', 100));
    miner(db, 'miner-dave', account(db, 'acct-dave', 100));
    // Something already holds the id dave's promotion log row would take, so
    // recording it fails AFTER his tier has been updated.
    db.prepare(
      `INSERT INTO miner_tier_changes (id, miner_id, from_tier, to_tier, reason, timestamp)
       VALUES (?, 'miner-dave', 1, 2, 'squatter', 0)`,
    ).run(tierChangeId('miner-dave', 1, 2, ANCHOR + 5));

    const out = runMinerTierEvaluation(db, ANCHOR + 5);

    assert.equal(out.failed, 1);
    assert.equal(out.evaluated, 1);
    assert.equal(getMiner(db, 'miner-alice')!.tier, 2, 'the other miner is still evaluated');
    assert.equal(
      getMiner(db, 'miner-dave')!.tier,
      1,
      'the half-done promotion rolled back with its savepoint; he keeps his tier until tomorrow',
    );
    db.close();
  });

  it('a failure of this machine\'s database is not skipped: it stops the evaluation', () => {
    const db = freshDb();
    miner(db, 'miner-alice', account(db, 'acct-alice', 100));
    // Every write now fails the way a read-only or full disk would.
    db.exec('PRAGMA query_only = ON');

    assert.throws(
      () => runMinerTierEvaluation(db, ANCHOR + 5),
      /readonly/i,
      'skipping a local failure would leave this node quietly holding different tiers',
    );
    db.exec('PRAGMA query_only = OFF');
    assert.equal(getMiner(db, 'miner-alice')!.tier, 1);
    db.close();
  });
});

describe('heartbeats and the uptime rule are gone', () => {
  it('the uptime and heartbeat parameters no longer exist', () => {
    const db = freshDb();
    for (const key of ['mining.tier1_uptime_threshold', 'mining.heartbeat_interval_seconds', 'mining.rolling_window_days']) {
      assert.throws(() => getParam(db, key), /Unknown protocol param/, key);
      assert.throws(() => validateParamChange(key, 1), undefined, key);
    }
    // The rules that remain are still governed.
    assert.equal(getParam(db, 'mining.tier2_accuracy_threshold'), 0.8);
    assert.equal(getParam(db, 'mining.tier2_jury_attendance_required'), 1);
    db.close();
  });

  it('POST /miners/heartbeat is gone, and a miner\'s tier does not depend on it', async () => {
    const db = freshDb();
    createGenesisBlock(db);
    const a = createAccount(db, 'individual', 1, 100);
    const m = registerMiner(db, a.account.id);

    const server: Server = createServer(createApp(db));
    const port: number = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });
    try {
      const path = '/api/v1/miners/heartbeat';
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signedBody('POST', path, a.account.id, a.privateKey, {})),
      });
      assert.equal(res.status, 404, 'a properly signed heartbeat from an active miner finds no route');
    } finally {
      server.close();
    }

    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'miner_heartbeats'")
      .get();
    assert.equal(table, undefined, 'a new database no longer has a heartbeat table');

    runMinerTierEvaluation(db, ANCHOR + 5);
    assert.equal(getMiner(db, m.id)!.tier, 2);
    db.close();
  });
});
