// The state root registry: every table and column is classified, values are
// encoded exactly, and a mismatch names the table that differs.
//
// The root is enforced, so a table that silently falls out of the registry is
// state nodes can disagree on without anyone noticing, and a column hashed by
// mistake (a local clock, a node-only path) stops honest nodes. A new table or
// column added to the schema fails the first two tests here until someone
// decides which list it belongs on.

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount } from '../src/core/account.js';
import { createGenesisBlock } from '../src/core/block.js';
import { generateKeyPair } from '../src/core/crypto.js';
import {
  STATE_TABLES,
  EXCLUDED_TABLES,
  STATE_ROOT_VERSION,
  canonicalStateValue,
  checkParentStateRoot,
  computeStateRoot,
  computeStateTableDigests,
  firstDifferingTable,
  stateRootFromTableDigests,
  StateRootMismatchError,
} from '../src/core/state-root.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

function schemaTables(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
  ).map((r) => r.name);
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name);
}

/** A node holding one account and one miner, the miner row as given. */
function nodeWithMiner(pub: string, tier: number): DatabaseSync {
  const db = freshDb();
  createGenesisBlock(db);
  const { id } = createAccount(db, 'individual', 1, 100, pub).account;
  db.prepare(
    `INSERT INTO miners (id, account_id, tier, is_active, registered_at)
     VALUES ('miner-1', ?, ?, 1, 1700000000)`,
  ).run(id, tier);
  return db;
}

describe('state root registry', () => {
  it('classifies every table in the schema exactly once', () => {
    const db = freshDb();
    // sqlite_sequence only appears once an AUTOINCREMENT table has a row.
    db.prepare("INSERT INTO protocol_param_changes (key, old_value, new_value, updated_at) VALUES ('k', '1', '2', 0)").run();
    const registered = new Set(STATE_TABLES.map((s) => s.table));
    const excluded = new Set(Object.keys(EXCLUDED_TABLES));
    for (const t of registered) assert.ok(!excluded.has(t), `${t} is both registered and excluded`);
    assert.equal(registered.size, STATE_TABLES.length, 'a table is registered twice');

    const unclassified = schemaTables(db).filter((t) => !registered.has(t) && !excluded.has(t));
    assert.deepEqual(
      unclassified,
      [],
      'every new table must be added to STATE_TABLES (consensus state) or EXCLUDED_TABLES (with the reason)',
    );
    const missing = [...registered, ...excluded].filter((t) => !schemaTables(db).includes(t));
    assert.deepEqual(missing, [], 'the registry names tables the schema does not have');
    for (const [t, why] of Object.entries(EXCLUDED_TABLES)) assert.ok(why.trim().length > 10, `${t} needs a reason`);
    db.close();
  });

  it('classifies every column of a registered table exactly once', () => {
    const db = freshDb();
    for (const spec of STATE_TABLES) {
      const actual = columnsOf(db, spec.table);
      const excluded = Object.keys(spec.excludedColumns ?? {});
      for (const c of spec.columns) {
        assert.ok(actual.includes(c), `${spec.table}.${c} is hashed but not in the schema`);
        assert.ok(!excluded.includes(c), `${spec.table}.${c} is both hashed and excluded`);
      }
      assert.equal(new Set(spec.columns).size, spec.columns.length, `${spec.table} hashes a column twice`);
      for (const c of excluded) assert.ok(actual.includes(c), `${spec.table}.${c} is excluded but not in the schema`);
      const unclassified = actual.filter((c) => !spec.columns.includes(c) && !excluded.includes(c));
      assert.deepEqual(unclassified, [], `${spec.table}: new columns must be hashed or listed in excludedColumns`);
      for (const c of spec.orderBy) assert.ok(spec.columns.includes(c), `${spec.table} orders by unhashed ${c}`);
      assert.ok(spec.why.trim().length > 10, `${spec.table} needs a reason`);
    }
    db.close();
  });

  it('keeps node-local and local-clock data out', () => {
    // The ones a reviewer would reach for first. Each was set from this
    // computer's clock or by a path that runs on one node only.
    const spec = (t: string) => STATE_TABLES.find((s) => s.table === t)!;
    assert.ok(!spec('protocol_params').columns.includes('updated_at'));
    assert.ok(!spec('accounts').columns.includes('public_key'), 'pinned by the id, which hashes it');
    assert.ok(!spec('protocol_param_changes').columns.includes('id'), 'a local autoincrement');
    for (const t of ['pending_court_operations', 'verification_evidence', 'blocks', 'transactions']) {
      assert.ok(t in EXCLUDED_TABLES, `${t} must stay out of the root for now`);
    }
  });

  it('covers every on-chain court table with every column, and none of the queue', () => {
    const db = freshDb();
    for (const t of [
      'court_cases',
      'court_case_parties',
      'court_jurors',
      'court_votes',
      'court_arguments',
      'court_held_stakes',
      'court_juror_duty',
      'miner_jury_service',
      'court_case_conflicts',
      'court_jury_pool',
      'court_deferred_payouts',
    ]) {
      const spec = STATE_TABLES.find((s) => s.table === t);
      assert.ok(spec, `${t} is consensus state`);
      assert.ok(!(t in EXCLUDED_TABLES), `${t} cannot be both hashed and excluded`);
      // Every column comes from block data, so every column is hashed, or
      // (a post's text, files and offers) committed through a hashed digest.
      const viaDigest = t === 'court_arguments' ? ['text', 'attachments', 'offers'] : [];
      assert.deepEqual(Object.keys(spec.excludedColumns ?? {}).sort(), [...viaDigest].sort());
      assert.deepEqual(
        [...spec.columns, ...viaDigest].sort(),
        columnsOf(db, t).sort(),
        `${t}: every column comes from block data, so every column is hashed`,
      );
    }
    assert.ok(STATE_TABLES.find((s) => s.table === 'court_arguments')!.columns.includes('content_hash'));
    assert.ok(!STATE_TABLES.some((s) => s.table === 'pending_court_operations'));
    assert.ok(!('court_jury' in EXCLUDED_TABLES), 'the node-local court table is gone');
    db.close();
  });

  it('encodes values exactly and keeps types apart', () => {
    assert.equal(canonicalStateValue(null), 'null');
    assert.equal(canonicalStateValue(12345678901234567890n), '12345678901234567890');
    assert.equal(canonicalStateValue(1.5), '1.5');
    assert.equal(canonicalStateValue('1'), '"1"');
    assert.notEqual(canonicalStateValue('1'), canonicalStateValue(1n));
    assert.equal(canonicalStateValue('a,"b"]'), JSON.stringify('a,"b"]'));
    assert.equal(canonicalStateValue(new Uint8Array([1, 255])), "x'01ff'");
    assert.throws(() => canonicalStateValue(Number.NaN));
  });

  it('builds the root only from exactly the registered tables', () => {
    const db = freshDb();
    const d = computeStateTableDigests(db);
    // One that counts once it is used is not there yet (tests/standing-orders.test.ts).
    assert.deepEqual(Object.keys(d), STATE_TABLES.filter((s) => !s.countsOnceUsed).map((s) => s.table));
    assert.equal(stateRootFromTableDigests(d), computeStateRoot(db));
    assert.match(computeStateRoot(db), /^[0-9a-f]{64}$/);

    const { miners: _drop, ...missing } = d;
    assert.equal(stateRootFromTableDigests(missing), null, 'a table missing');
    assert.equal(stateRootFromTableDigests({ ...d, extra: 'ab'.repeat(32) }), null, 'an unknown table');
    assert.equal(stateRootFromTableDigests({ ...d, miners: 'XYZ' }), null, 'a malformed digest');
    assert.equal(stateRootFromTableDigests(null), null);
    assert.equal(stateRootFromTableDigests([]), null);
    assert.ok(STATE_ROOT_VERSION.length > 0);
    db.close();
  });

  it('a difference in the miners table changes the root and is named', () => {
    const pub = generateKeyPair().publicKey;
    const a = nodeWithMiner(pub, 1);
    const b = nodeWithMiner(pub, 2);
    const da = computeStateTableDigests(a);
    const db = computeStateTableDigests(b);
    assert.notEqual(stateRootFromTableDigests(da), stateRootFromTableDigests(db));
    assert.equal(firstDifferingTable(da, db), 'miners');

    // What a node does with a block built on the other state.
    const claimed = stateRootFromTableDigests(db)!;
    const m = checkParentStateRoot(a, { number: 7, parentStateRoot: claimed, parentStateTables: db });
    assert.ok(m);
    assert.equal(m.firstTable, 'miners');
    assert.equal(m.height, 7);
    assert.match(m.message, /height 7/);
    assert.match(m.message, /"miners"/);

    // Without per-table digests (or with ones that do not hash to the claim)
    // the mismatch still stands, just unnamed.
    const bare = checkParentStateRoot(a, { number: 7, parentStateRoot: claimed });
    assert.ok(bare);
    assert.equal(bare.firstTable, null);
    const forged = checkParentStateRoot(a, { number: 7, parentStateRoot: claimed, parentStateTables: da });
    assert.equal(forged!.firstTable, null, 'digests that do not hash to the claimed root are ignored');

    assert.equal(checkParentStateRoot(b, { number: 7, parentStateRoot: claimed }), null, 'matching state passes');
    const none = checkParentStateRoot(b, { number: 7 });
    assert.ok(none, 'a block with no root is a mismatch');
    assert.match(none.message, /carries no state fingerprint/);

    const err = new StateRootMismatchError(m, 'The network committed block 7 anyway.');
    assert.equal(err.firstTable, 'miners');
    assert.match(err.message, /"miners"/);
    assert.match(err.message, /stopped at height 6/);
    a.close();
    b.close();
  });

  it('createAccount stamps createdAt from the chain head, never the local clock', () => {
    // createdAt is hashed. The test/dev helper used to stamp Date.now, so two
    // databases built a second apart never agreed.
    const pub = generateKeyPair().publicKey;
    const at = (ms: number) => {
      mock.timers.enable({ apis: ['Date'], now: ms });
      try {
        const db = freshDb();
        createGenesisBlock(db);
        db.prepare('UPDATE blocks SET timestamp = 1700000000 WHERE number = 0').run();
        const acct = createAccount(db, 'individual', 1, 100, pub).account;
        const root = computeStateRoot(db);
        db.close();
        return { createdAt: acct.createdAt, root };
      } finally {
        mock.timers.reset();
      }
    };
    const a = at(1_800_000_000_000);
    const b = at(1_900_000_000_000);
    assert.equal(a.createdAt, 1700000000);
    assert.equal(a.root, b.root);
  });

  it('ignores rows outside the registered filter', () => {
    // Only active tags count: a finalized tag is already in the balances.
    const db = freshDb();
    const before = computeStateRoot(db);
    db.prepare(
      `INSERT INTO protocol_param_changes (proposal_id, key, old_value, new_value, updated_at, updated_by)
       VALUES (NULL, 'k', '1', '2', 0, 'local')`,
    ).run();
    assert.equal(computeStateRoot(db), before, 'a local (proposal-less) param change is not consensus state');
    db.close();
  });
});
