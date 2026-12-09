// Regression tests for the wave 1 adversarial review (December 9, 2026).
//
// 1. A node restarted during the blackout minute (between expire/rebase at
//    08:59 UTC and the mint a minute later) ran an extra day: resumeCycle
//    minted at once, the schedule never advanced, and the next block expired,
//    rebased and minted again. The node split from the network.
// 2. On a disk-full error SQLite rolls the whole transaction back itself, so
//    our ROLLBACK threw "no transaction is active". That generic error hid the
//    real one (so a local failure looked like a data error), and the
//    transaction depth stayed stuck at 1, so every later transaction in the
//    process ran without BEGIN.
// 3. A miner whose account was deactivated kept its seat and its fees.
// 4. The node-local court kept settling single-validator-era cases, on one
//    node only, after more validators joined.
// 5. Starting the CLI with no genesis file on a real network's database made
//    a solo network and then advised deleting the database.
// 6. A v23 database made in a short window lacked two tables.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, getAccount, deactivateAccount } from '../src/core/account.js';
import { createGenesisBlock } from '../src/core/block.js';
import {
  applyChainDayCycle,
  getCycleState,
  getNextCycleAt,
  resumeCycle,
  runExpireAndRebase,
  isInterruptedCyclePhase,
} from '../src/core/day-cycle.js';
import { runTransaction, isLocalDatabaseFailure, LocalDatabaseFailure } from '../src/db/connection.js';
import { registerMiner, getActiveMiners, getMiner } from '../src/mining/registration.js';
import { runMinerTierEvaluation } from '../src/mining/tiers.js';
import { courtRunsOnThisNetwork } from '../src/court/court.js';
import { applySoloNetworkDefaults } from '../src/node/solo-network.js';
import type { AENodeConfig } from '../src/node/config.js';

function freshDb(path = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

/** 08:59:00 UTC on 2026-05-01: a day boundary. */
const BOUNDARY = Math.floor(Date.UTC(2026, 4, 1, 8, 59, 0) / 1000);

function account(db: DatabaseSync, id: string, percentHuman = 100): string {
  const a = createAccount(db, 'individual', 1, percentHuman);
  db.prepare('UPDATE accounts SET id = ? WHERE id = ?').run(id, a.account.id);
  return id;
}

/** Balances and cycle state, everything a restart must not change. */
function snapshot(db: DatabaseSync) {
  return {
    cycle: getCycleState(db),
    nextAt: getNextCycleAt(db),
    accounts: db
      .prepare('SELECT id, earned_balance, active_balance, supportive_balance, ambient_balance FROM accounts ORDER BY id')
      .all(),
  };
}

describe('restart during the blackout minute', () => {
  it('runs exactly one day, the same as a node that never restarted', () => {
    const control = freshDb();
    const restarted = freshDb();
    for (const db of [control, restarted]) {
      account(db, 'a'.repeat(40));
      account(db, 'b'.repeat(40));
      applyChainDayCycle(db, BOUNDARY - 3600); // first block anchors the schedule
    }

    // The block that crosses 08:59 expires and rebases: blackout minute.
    for (const db of [control, restarted]) applyChainDayCycle(db, BOUNDARY + 5);
    assert.equal(getCycleState(restarted).cyclePhase, 'between_cycles');

    // Restart here. Resume must leave the blackout alone.
    assert.equal(isInterruptedCyclePhase('between_cycles'), false);
    resumeCycle(restarted, BOUNDARY + 5);
    assert.equal(getCycleState(restarted).cyclePhase, 'between_cycles', 'resume does not mint early');

    // Blocks during and after the blackout minute.
    for (const ts of [BOUNDARY + 30, BOUNDARY + 65, BOUNDARY + 120]) {
      applyChainDayCycle(control, ts);
      applyChainDayCycle(restarted, ts);
    }

    assert.deepEqual(snapshot(restarted), snapshot(control));
    assert.equal(getCycleState(restarted).currentDay, getCycleState(control).currentDay);
  });

  it('a phase stamp is the block time, not this machine\'s clock', () => {
    const db = freshDb();
    account(db, 'a'.repeat(40));
    applyChainDayCycle(db, BOUNDARY - 3600);
    applyChainDayCycle(db, BOUNDARY + 65); // expire, rebase and mint in one block
    assert.equal(getCycleState(db).phaseStartedAt, BOUNDARY + 65);
  });

  it('only mid-step phases count as interrupted', () => {
    for (const p of ['expiring', 'rebasing', 'minting'] as const) assert.equal(isInterruptedCyclePhase(p), true);
    for (const p of ['active', 'idle', 'between_cycles'] as const) assert.equal(isInterruptedCyclePhase(p), false);
  });
});

describe('a transaction whose rollback fails (SQLite already rolled it back)', () => {
  function tinyDb(dir: string): DatabaseSync {
    const db = new DatabaseSync(join(dir, 'full.db'));
    db.exec('CREATE TABLE t (x TEXT)');
    // Cap the file so a large insert hits "database or disk is full".
    const pages = (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
    db.exec(`PRAGMA max_page_count = ${pages + 2}`);
    return db;
  }

  it('reports a local failure and leaves the next transaction atomic', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ae-full-'));
    const db = tinyDb(dir);
    try {
      let caught: unknown;
      try {
        runTransaction(db, () => {
          db.prepare('INSERT INTO t (x) VALUES (?)').run('x'.repeat(200_000));
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, 'the insert must fail on a full database');
      assert.ok(isLocalDatabaseFailure(caught), `a full disk is local, got: ${String(caught)}`);

      // The depth was reset: this transaction really rolls back.
      db.exec('PRAGMA max_page_count = 1000000');
      assert.throws(() =>
        runTransaction(db, () => {
          db.prepare('INSERT INTO t (x) VALUES (?)').run('kept?');
          throw new Error('data error');
        }),
      );
      const n = (db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n;
      assert.equal(n, 0, 'the second transaction rolled back, so BEGIN ran');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an application error that quotes a SQLite phrase is still a data error', () => {
    assert.equal(isLocalDatabaseFailure(new Error('memo: database is locked lol')), false);
    assert.equal(isLocalDatabaseFailure(new LocalDatabaseFailure('x')), true);
  });
});

describe('a deactivated account loses its miner seat', () => {
  it('is hidden from fee and tier readers at once, and deactivated at the boundary', () => {
    const db = freshDb();
    const acct = account(db, 'c'.repeat(40), 100);
    const minerId = 'miner-c';
    registerMiner(db, acct, { id: minerId, now: BOUNDARY - 86400 });
    assert.equal(getActiveMiners(db).length, 1);

    deactivateAccount(db, acct);
    assert.equal(getActiveMiners(db).length, 0, 'no fees or panels for a closed account');

    runMinerTierEvaluation(db, BOUNDARY);
    assert.equal(getMiner(db, minerId)?.isActive, false);
  });

  it('an active account keeps its seat', () => {
    const db = freshDb();
    const acct = account(db, 'd'.repeat(40), 100);
    registerMiner(db, acct, { id: 'miner-d', now: BOUNDARY - 86400 });
    runMinerTierEvaluation(db, BOUNDARY);
    assert.equal(getMiner(db, 'miner-d')?.isActive, true);
    assert.ok(getAccount(db, acct)?.isActive);
  });
});

describe('the node-local court only runs on a single-validator network', () => {
  function addValidator(db: DatabaseSync, accountId: string): void {
    db.prepare(
      `INSERT INTO validators (account_id, node_public_key, vrf_public_key, stake, registered_at, is_active)
       VALUES (?, ?, ?, '0', 0, 1)`,
    ).run(accountId, accountId.slice(0, 2).repeat(32), accountId.slice(2, 4).repeat(32));
  }

  it('runs with one validator and stops with two', () => {
    const db = freshDb();
    addValidator(db, account(db, 'e'.repeat(40)));
    assert.equal(courtRunsOnThisNetwork(db), true);
    addValidator(db, account(db, 'f'.repeat(40)));
    assert.equal(courtRunsOnThisNetwork(db), false);
    // The day cycle still completes with the court sweep skipped.
    runExpireAndRebase(db, BOUNDARY);
    assert.equal(getCycleState(db).cyclePhase, 'between_cycles');
  });
});

describe('starting with no genesis file', () => {
  function cfg(dbPath: string): AENodeConfig {
    return { dbPath, seedNodes: [] } as unknown as AENodeConfig;
  }

  it('refuses a database that already holds another network\'s chain, and changes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ae-nogenesis-'));
    try {
      const dbPath = join(dir, 'ae-node.db');
      const db = freshDb(dbPath);
      createGenesisBlock(db);
      db.prepare("INSERT INTO chain_meta (key, value) VALUES ('network_id', 'ae-realnet')").run();
      db.close();
      assert.throws(() => applySoloNetworkDefaults(cfg(dbPath)), /already holds a chain \(network "ae-realnet"\)/);
      assert.equal(existsSync(join(dir, 'solo-network')), false, 'no solo network was made');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still makes a solo network for a fresh database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ae-nogenesis-'));
    try {
      const config = cfg(join(dir, 'ae-node.db'));
      const solo = applySoloNetworkDefaults(config);
      assert.ok(solo);
      assert.equal(config.genesisConfigPath, solo!.genesisPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('schema v24 migration', () => {
  it('adds tables a v23 database from the short window may lack', () => {
    const db = freshDb();
    db.exec('DROP TABLE chain_meta');
    db.exec('DROP TABLE signed_op_sequence');
    db.prepare('UPDATE schema_version SET version = 23').run();
    initializeSchema(db);
    for (const t of ['chain_meta', 'signed_op_sequence', 'request_nonces']) {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
      assert.ok(row, `${t} exists after migrating`);
    }
  });
});
