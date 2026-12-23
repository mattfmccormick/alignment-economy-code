// The court op lane: signed court operations ride blocks, the block hash
// covers them, every node applies them in block order, and deadlines run from
// block timestamps. Stage 1 of the on-chain court.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema, SCHEMA_VERSION } from '../src/db/schema.js';
import {
  chainBinding,
  courtOperationShapeProblem,
  deriveCaseId,
  verifyCourtOperation,
  computeCourtOperationsHash,
  pendingCourtOperationCount,
  MAX_PENDING_COURT_OPS_PER_ACCOUNT,
  type CourtOpFile,
} from '../src/court/court-operation.js';
import { admitCourtOperation, selectCourtOperationsForBlock } from '../src/court/admission.js';
import { checkBlockContentIntegrity } from '../src/network/block-validator.js';
import { blockStore } from '../src/core/block.js';
import { COURT_CONSENSUS_TABLES } from '../src/court/tables.js';
import { HUMAN_CONSENSUS_TABLES } from '../src/human/tables.js';
import { JURY_SEED_BLOCKS } from '../src/court/case-apply.js';
import { STATE_TABLES, computeStateRoot } from '../src/core/state-root.js';
import { AENode } from '../src/network/node.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import {
  makeCourtNetwork,
  openCourtNode,
  commitCourt,
  buildCourtPayload,
  applyCourtPayload,
  advanceBlocks,
  courtState,
  caseRow,
  balances,
} from './helpers/court-chain.js';

function fileOp(net: ReturnType<typeof makeCourtNetwork>, db: Parameters<typeof net.sign>[0], extra: Partial<CourtOpFile> = {}) {
  return net.sign(db, 'alice', {
    type: 'court_file',
    defendantId: net.actor('bob').accountId,
    caseType: 'not_human',
    counterpartId: '',
    stakePercent: 10,
    text: 'I do not think this account belongs to a real person.',
    attachments: [],
    ...extra,
  } as never) as CourtOpFile;
}

describe('court op lane', () => {
  it('signs over the network id and the genesis hash; derived ids change with them', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const op = fileOp(net, db);
    const b = chainBinding(db);
    assert.ok(b.genesisHash.length === 64);
    assert.equal(courtOperationShapeProblem(op), null);
    assert.equal(verifyCourtOperation(op, net.actor('alice').publicKey, b), true);
    // Same keys, another network or another genesis: the signature does not verify.
    assert.equal(verifyCourtOperation(op, net.actor('alice').publicKey, { ...b, networkId: 'ae-other-net' }), false);
    assert.equal(verifyCourtOperation(op, net.actor('alice').publicKey, { ...b, genesisHash: 'ab'.repeat(32) }), false);
    assert.notEqual(deriveCaseId(op, b), deriveCaseId(op, { ...b, genesisHash: 'ab'.repeat(32) }));
    // An unsigned extra field is refused.
    assert.match(String(courtOperationShapeProblem({ ...op, note: 'x' })), /unexpected field/);
  });

  it('refuses an operation signed on another genesis of the same network', () => {
    const netA = makeCourtNetwork();
    const dbA = openCourtNode(netA);
    // Same people, same network id, different genesis (another validator set).
    const netB = makeCourtNetwork();
    netB.set.spec.accounts.splice(3, netB.set.spec.accounts.length - 3, ...netA.set.spec.accounts.slice(3));
    for (const [k, v] of netA.actors) netB.actors.set(k, v);
    const dbB = openCourtNode(netB);
    assert.notEqual(chainBinding(dbA).genesisHash, chainBinding(dbB).genesisHash);
    const op = fileOp(netA, dbA);
    const r = admitCourtOperation(dbB, op, op.timestamp);
    assert.equal(r.ok, false);
    assert.match((r as { error: string }).error, /signature does not verify/);
  });

  it('the block hash covers the lane; tampering, junk fields, repeats and oversize lanes are refused', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const op = fileOp(net, db);
    const payload = buildCourtPayload(db, { court: [op] });
    assert.equal(checkBlockContentIntegrity(payload).valid, true);
    const tampered = { ...payload, courtOperations: [{ ...op, stakePercent: 50 }] };
    assert.equal(checkBlockContentIntegrity(tampered).valid, false);
    const junk = buildCourtPayload(db, { court: [{ ...op, extra: 1 } as never] });
    assert.match(String(checkBlockContentIntegrity(junk).error), /unexpected field/);
    const repeat = buildCourtPayload(db, { court: [op, op] });
    assert.match(String(checkBlockContentIntegrity(repeat).error), /repeats/);
    assert.notEqual(computeCourtOperationsHash([op]), computeCourtOperationsHash([]));
  });

  it('three nodes apply filing and arguments identically; the block store keeps the lane', () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net), openCourtNode(net), openCourtNode(net)];
    const aliceBefore = balances(nodes[0], net.actor('alice').accountId);
    const file = fileOp(net, nodes[0]);
    const p = commitCourt(nodes, { court: [file] });
    const caseId = deriveCaseId(file, chainBinding(nodes[0]));
    const reply = net.sign(nodes[0], 'bob', {
      type: 'court_argue',
      caseId,
      text: 'I am a real person. Happy to get on a call.',
      attachments: [{ name: 'photo.jpg', hash: 'cd'.repeat(32) }],
      offers: ['call'],
    });
    commitCourt(nodes, { court: [reply] });

    for (const db of nodes) {
      const row = caseRow(db, caseId);
      assert.equal(row.status, 'arbitration');
      assert.equal(row.filed_height, p.number);
      const args = db.prepare('SELECT role, seq FROM court_arguments WHERE case_id = ? ORDER BY seq').all(caseId) as Array<{ role: string; seq: number }>;
      assert.deepEqual(args.map((a) => [a.role, a.seq]), [['challenger', 1], ['defendant', 2]]);
    }
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
    assert.deepEqual(courtState(nodes[2]), courtState(nodes[0]));

    // 10% of 10,000 points is staked: earned to locked.
    const after = balances(nodes[0], net.actor('alice').accountId);
    assert.equal(aliceBefore.earned - after.earned, 1000n * 100_000_000n);
    assert.equal(after.locked - aliceBefore.locked, 1000n * 100_000_000n);

    const stored = blockStore(nodes[0]).findByNumber(p.number)!;
    assert.deepEqual(stored.courtOperations, [file]);
  });

  it('deadlines run from block timestamps: the response window closing moves the case on every node at the same block', () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const file = fileOp(net, nodes[0]);
    commitCourt(nodes, { court: [file] });
    const caseId = deriveCaseId(file, chainBinding(nodes[0]));
    advanceBlocks(nodes, 5, 10); // 50 s: still inside the 100 s window
    assert.equal(caseRow(nodes[0], caseId).status, 'arbitration');
    const p = commitCourt(nodes, { advance: 60 });
    for (const db of nodes) {
      const row = caseRow(db, caseId);
      assert.equal(row.status, 'jury_pending');
      // Seeded by blocks that did not exist yet when the case moved.
      assert.equal(row.jury_seed_height, p.number + JURY_SEED_BLOCKS);
    }
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('an operation that no longer fits is skipped at apply, never thrown', () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const stray = net.sign(nodes[0], 'bob', { type: 'court_withdraw', caseId: 'ab'.repeat(20) });
    commitCourt(nodes, { court: [stray] });
    assert.equal((nodes[0].prepare('SELECT COUNT(*) AS n FROM court_cases').get() as { n: number }).n, 0);
    // A replay of an applied filing in a later block is skipped too.
    const file = fileOp(net, nodes[0]);
    commitCourt(nodes, { court: [file] });
    const payload = buildCourtPayload(nodes[0], { court: [file] });
    for (const db of nodes) applyCourtPayload(db, payload);
    assert.equal((nodes[0].prepare('SELECT COUNT(*) AS n FROM court_cases').get() as { n: number }).n, 1);
  });

  it('admission runs the full check and caps the queue; the proposer takes only what fits', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const file = fileOp(net, db);
    const now = file.timestamp;
    assert.deepEqual(admitCourtOperation(db, file, now), { ok: true });
    assert.equal(admitCourtOperation(db, file, now).ok, false); // already queued
    assert.equal(admitCourtOperation(db, { ...file, signature: 'ab'.repeat(10) }, now).ok, false);
    assert.equal(admitCourtOperation(db, { ...file, junk: true }, now).ok, false);
    // Stale: more than a day old at admission.
    assert.equal(admitCourtOperation(db, file, now + 2 * 86_400).ok, false);
    assert.deepEqual(selectCourtOperationsForBlock(db, now), [file]);

    // Per-account cap.
    const caseId = deriveCaseId(file, chainBinding(db));
    commitCourt([db], { court: [file] });
    let admitted = 0;
    for (let i = 0; i < MAX_PENDING_COURT_OPS_PER_ACCOUNT + 5; i++) {
      const op = net.sign(db, 'bob', { type: 'court_argue', caseId, text: `post ${i}`, attachments: [], offers: [], timestamp: now + 10 + i });
      if (admitCourtOperation(db, op, now + 10).ok) admitted++;
    }
    assert.equal(admitted, MAX_PENDING_COURT_OPS_PER_ACCOUNT);
    assert.ok(pendingCourtOperationCount(db) >= MAX_PENDING_COURT_OPS_PER_ACCOUNT);
  });

  it('migrates a v29 database: old court tables replaced, court lane column and queue added', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    const blocksSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'blocks'").get() as { sql: string }).sql;
    const v29Blocks = blocksSql.replace(/,(\s*--[^\n]*\n)*\s*court_operations TEXT/, '');
    assert.notEqual(v29Blocks, blocksSql);
    db.exec(`DROP TABLE blocks; ${v29Blocks};`);
    db.exec(`
      DROP TABLE court_cases; DROP TABLE court_jurors; DROP TABLE court_votes; DROP TABLE court_arguments;
      DROP TABLE pending_court_operations;
      CREATE TABLE court_cases (id TEXT PRIMARY KEY, verdict TEXT, appeal_of TEXT);
      CREATE TABLE court_jury (id TEXT PRIMARY KEY);
      CREATE TABLE court_arguments (id TEXT PRIMARY KEY, attachment_hash TEXT);
      UPDATE schema_version SET version = 29;
    `);
    initializeSchema(db);
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols('blocks').includes('parent_state_root'), 'the state-root column survives');
    assert.ok(cols('blocks').includes('court_operations'));
    assert.ok(cols('court_cases').includes('jury_seed_height'));
    assert.ok(!cols('court_cases').includes('appeal_of'));
    assert.ok(cols('court_arguments').includes('seq'));
    assert.equal(cols('court_jury').length, 0);
    assert.ok(cols('pending_court_operations').includes('signature'));
    assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION);
  });

  it('lists every court consensus table in one constant', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    for (const t of COURT_CONSENSUS_TABLES) {
      assert.ok(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t.table), t.table);
    }
    assert.ok(!COURT_CONSENSUS_TABLES.some((t) => (t.table as string) === 'pending_court_operations'));
    // Every one of them is in the enforced state root, in this order, as one
    // block, followed only by the proof-of-human tables (human/tables.ts).
    const registered = STATE_TABLES.map((s) => s.table);
    const end = registered.length - HUMAN_CONSENSUS_TABLES.length;
    assert.deepEqual(registered.slice(end - COURT_CONSENSUS_TABLES.length, end), COURT_CONSENSUS_TABLES.map((t) => t.table));
    assert.deepEqual(registered.slice(end), HUMAN_CONSENSUS_TABLES.map((t) => t.table));
  });

  it('state root: two nodes with the same court agree, and a node whose court rows differ refuses the next block', () => {
    const net = makeCourtNetwork();
    const honest = openCourtNode(net);
    const other = openCourtNode(net);
    commitCourt([honest, other], { court: [fileOp(net, honest)] });
    advanceBlocks([honest, other], 2);
    assert.equal(computeStateRoot(honest), computeStateRoot(other));

    // A queued op is node-local: a node with a longer queue still agrees.
    const withdraw = net.sign(other, 'alice', { type: 'court_withdraw', caseId: caseIdOf(honest) } as never);
    assert.deepEqual(admitCourtOperation(other, withdraw, withdraw.timestamp), { ok: true });
    assert.equal(pendingCourtOperationCount(other), 1);
    assert.equal(computeStateRoot(honest), computeStateRoot(other));

    // One node edits a case it holds (say, pushes the arbitration deadline out).
    other.prepare('UPDATE court_cases SET arbitration_deadline = arbitration_deadline + 1').run();
    assert.notEqual(computeStateRoot(honest), computeStateRoot(other));
    const next = buildCourtPayload(honest);
    assert.throws(() => applyCourtPayload(other, next), /State fingerprint mismatch.*"court_cases"/);
    applyCourtPayload(honest, next);
  });

  it('gossip: the node queues a court op it checked and relays it once; one that cannot apply is neither', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const n = new AENode(db, {
      nodeId: 'validator-1',
      genesisHash: chainBinding(db).genesisHash,
      networkId: chainBinding(db).networkId,
      p2pPort: 0,
      identity: generateNodeIdentity(),
      validatorSet: new SqliteValidatorSet(db),
    });
    let relayed = 0;
    const now = Math.floor(Date.now() / 1000);
    // bob is not a miner, so he cannot file: not queued, not relayed.
    const bad = net.sign(db, 'bob', { type: 'court_file', defendantId: net.actor('alice').accountId, caseType: 'not_human', counterpartId: '', stakePercent: 10, text: 'x', attachments: [], timestamp: now } as never);
    n.peerManager.emit('court_op:received', bad, 'peer-1', undefined, () => relayed++);
    assert.equal(pendingCourtOperationCount(db), 0);
    assert.equal(relayed, 0);

    const good = fileOp(net, db, { timestamp: now });
    n.peerManager.emit('court_op:received', good, 'peer-1', undefined, () => relayed++);
    assert.equal(pendingCourtOperationCount(db), 1);
    assert.equal(relayed, 1);
    // The same op again (say, from a second peer): already queued, not relayed again.
    n.peerManager.emit('court_op:received', good, 'peer-2', undefined, () => relayed++);
    assert.equal(pendingCourtOperationCount(db), 1);
    assert.equal(relayed, 1);
  });
});

function caseIdOf(db: DatabaseSync): string {
  return (db.prepare('SELECT id FROM court_cases LIMIT 1').get() as { id: string }).id;
}
