// Wave 4 court fixes, from two adversarial reviews of the on-chain court.
// Each describe block is one finding; each test fails without its fix.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { DEFAULT_PARAMS } from '../src/config/defaults.js';
import { registeredParamKeys } from '../src/config/governance.js';
import { courtRoutes } from '../src/api/routes/court.js';
import { initializeSchema, SCHEMA_VERSION } from '../src/db/schema.js';

import {
  computeCourtOperationsHash,
  courtOpContentKey,
  courtOpWireBytes,
  courtOperationShapeProblem,
  courtQueueProblem,
  enqueueCourtOperation,
  pageCourtQueue,
  pendingCourtOperationCount,
  removeStaleCourtOperations,
  MAX_COURT_LANE_BYTES,
  MAX_PENDING_COURT_OPS_PER_PEER,
  type CourtOperation,
  type CourtOpFile,
} from '../src/court/court-operation.js';
import { selectCourtOperationsForBlock } from '../src/court/admission.js';
import { chainBinding, deriveCaseId } from '../src/court/court-operation.js';
import { ARGUMENT_RETENTION_DAYS, getCourtCase, JURY_SEED_BLOCKS, MAX_TEXT_CHARS_PER_PARTY, validateCourtOperationApplicable } from '../src/court/case-apply.js';
import { courtArgumentContentHash } from '../src/court/argument-hash.js';
import { eligibleJurors, jurySeed, MAX_JURY_DRAWS_PER_BLOCK } from '../src/court/jury.js';
import { PRECISION } from '../src/core/constants.js';
import { commitOp, fileCase, jurorNames, seatJury, vote } from './helpers/court-case.js';
import { applyGenesisSpec, validateGenesisSpec, type GenesisSpec } from '../src/node/genesis-config.js';
import { bindNetworkId } from '../src/core/network-id.js';
import { buildContinuationSpec, formatContinuationSpec } from '../src/node/continuation.js';
import { registerMiner } from '../src/mining/registration.js';
import { checkBlockContentIntegrity } from '../src/network/block-validator.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { checkValidatorDeregistration } from '../src/core/consensus/registration.js';
import { getLatestBlock } from '../src/core/block.js';
import { computeStateRoot, computeStateTableDigests } from '../src/core/state-root.js';
import {
  makeCourtNetwork,
  openCourtNode,
  buildCourtPayload,
  applyCourtPayload,
  commitCourt,
  advanceBlocks,
  balances,
  caseRow,
  courtState,
  type CourtNetwork,
} from './helpers/court-chain.js';

function fileWithFiles(net: CourtNetwork, db: DatabaseSync): CourtOpFile {
  return net.sign(db, 'alice', {
    type: 'court_file',
    defendantId: net.actor('bob').accountId,
    caseType: 'not_human',
    counterpartId: '',
    stakePercent: 10,
    text: 'Two files attached.',
    attachments: [
      { name: 'photo.jpg', hash: 'ab'.repeat(32) },
      { name: 'call.txt', hash: 'cd'.repeat(32) },
    ],
  } as never) as CourtOpFile;
}

describe('1. stored court JSON is canonical (no state-root split on key order)', () => {
  it('two copies of a block whose file objects list keys in a different order leave the same state', () => {
    const net = makeCourtNetwork();
    const a = openCourtNode(net);
    const b = openCourtNode(net);
    const op = fileWithFiles(net, a);
    const payload = buildCourtPayload(a, { court: [op] });

    // The same block with each file written {hash, name}: same signature bytes,
    // same lane hash, same block hash, so both copies pass every check.
    const swapped = structuredClone(payload);
    const swappedOp = swapped.courtOperations![0] as CourtOpFile;
    swappedOp.attachments = swappedOp.attachments.map((f) => ({ hash: f.hash, name: f.name }) as never);
    assert.deepEqual(Object.keys(swappedOp.attachments[0]), ['hash', 'name']);
    assert.equal(computeCourtOperationsHash(swapped.courtOperations!), computeCourtOperationsHash(payload.courtOperations!));
    assert.equal(swapped.hash, payload.hash);

    applyCourtPayload(a, payload);
    applyCourtPayload(b, swapped);
    const stored = (db: DatabaseSync) => (db.prepare('SELECT attachments FROM court_arguments').get() as { attachments: string }).attachments;
    assert.equal(stored(a), stored(b));
    assert.equal(stored(a), JSON.stringify([{ name: 'photo.jpg', hash: 'ab'.repeat(32) }, { name: 'call.txt', hash: 'cd'.repeat(32) }]));
    assert.equal(computeStateRoot(a), computeStateRoot(b));
    // And the chain goes on: the next block (carrying A's root) applies on B.
    commitCourt([a, b]);
  });
});

describe('2. the court queue cannot be blocked at its head', () => {
  function junkArgue(net: CourtNetwork, db: DatabaseSync, who: string, i: number, timestamp?: number): CourtOperation {
    return net.sign(db, who, {
      type: 'court_argue', caseId: 'f'.repeat(39) + (i % 10).toString(), text: `post ${i}`, attachments: [], offers: [],
      ...(timestamp !== undefined ? { timestamp } : {}),
    } as never);
  }

  it('a live filing behind 250 dead operations still makes the next block, and the dead ones are deleted', () => {
    const net = makeCourtNetwork({ jurors: 13 });
    const db = openCourtNode(net);
    const ts = getLatestBlock(db)!.timestamp + 10;
    // 13 accounts x 20 (the per-account cap) dead operations, queued first.
    let queued = 0;
    for (let j = 1; j <= 13; j++) {
      for (let k = 0; k < 20 && queued < 250; k++, queued++) {
        assert.equal(enqueueCourtOperation(db, junkArgue(net, db, `juror-${j}`, queued), ts - 100), true);
      }
    }
    const live = fileWithFiles(net, db);
    assert.equal(enqueueCourtOperation(db, live, ts), true);
    const picked = selectCourtOperationsForBlock(db, ts);
    assert.deepEqual(picked.map((o) => o.signature), [live.signature]);
    assert.equal(pendingCourtOperationCount(db), 1, 'the dead operations are gone; the live one waits for its block');
  });

  it('staleness is judged by when an operation was signed, not when this node queued it', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const now = getLatestBlock(db)!.timestamp + 10;
    const old = junkArgue(net, db, 'juror-1', 1, now - 2 * 86_400);
    enqueueCourtOperation(db, old, now); // queued just now, signed two days ago
    removeStaleCourtOperations(db, now);
    assert.equal(pendingCourtOperationCount(db), 0);
  });

  it('peers get a capped share: per peer, and never the part of the queue kept for local users', () => {
    const net = makeCourtNetwork({ jurors: 11 });
    const db = openCourtNode(net);
    const now = getLatestBlock(db)!.timestamp + 10;
    let n = 0;
    for (let j = 1; j <= 10; j++) for (let k = 0; k < 20; k++) enqueueCourtOperation(db, junkArgue(net, db, `juror-${j}`, n++), now, 'peer:aa');
    assert.equal(pendingCourtOperationCount(db), MAX_PENDING_COURT_OPS_PER_PEER);
    const next = junkArgue(net, db, 'juror-11', n++);
    assert.match(String(courtQueueProblem(db, next, 'peer:aa')), /this peer already has/);
    assert.equal(courtQueueProblem(db, next, 'peer:bb'), null);
    assert.equal(courtQueueProblem(db, next, 'local'), null);
    // Local users first, then each peer in turn.
    enqueueCourtOperation(db, next, now, 'local');
    const order = pageCourtQueue(db, [], 3).map((r) => r.op!.signature);
    assert.equal(order[0], next.signature);
  });

  it('one operation is one queue row however its signature is written', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const now = getLatestBlock(db)!.timestamp + 10;
    const op = junkArgue(net, db, 'juror-1', 1);
    assert.equal(enqueueCourtOperation(db, op, now), true);
    assert.equal(enqueueCourtOperation(db, { ...op, signature: op.signature + '00' }, now), false);
    assert.equal(courtOpContentKey(op), courtOpContentKey({ ...op, signature: 'ab' }));
  });
});

// ── helpers for 3 to 13 ──────────────────────────────────────────────────────

function fileOp(net: CourtNetwork, db: DatabaseSync, by: string, against: string, extra: Partial<CourtOpFile> = {}): CourtOpFile {
  return net.sign(db, by, {
    type: 'court_file', defendantId: net.actor(against).accountId, caseType: 'not_human', counterpartId: '', stakePercent: 1, text: '', attachments: [],
    ...extra,
  } as never) as CourtOpFile;
}

function openOn(net: CourtNetwork, nodes: DatabaseSync[], by = 'alice', against = 'bob'): string {
  const op = fileOp(net, nodes[0], by, against);
  commitCourt(nodes, { court: [op] });
  return deriveCaseId(op, chainBinding(nodes[0]));
}

let vouchSeq = 0;
function vouchRow(nodes: DatabaseSync[], net: CourtNetwork, voucher: string, vouched: string, active = true): string {
  const id = `vouch-test-${++vouchSeq}`;
  for (const db of nodes) {
    db.prepare('INSERT INTO vouches (id, voucher_id, vouched_id, stake_amount, staked_percentage, is_active, created_at, withdrawn_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, net.actor(voucher).accountId, net.actor(vouched).accountId, '0', 1, active ? 1 : 0, getLatestBlock(db)!.timestamp, active ? null : getLatestBlock(db)!.timestamp,
    );
  }
  return id;
}

const ids = (net: CourtNetwork, names: string[]) => names.map((n) => net.actor(n).accountId);
const poolIds = (db: DatabaseSync, caseId: string) =>
  eligibleJurors(db, getCourtCase(db, caseId)!, getLatestBlock(db)!.timestamp).map((j) => j.accountId);

describe('3. a freeze is never free', () => {
  it('a case nobody could hear cannot be filed', () => {
    const small = makeCourtNetwork({ jurors: 2 });
    const db = openCourtNode(small);
    const op = fileOp(small, db, 'alice', 'bob');
    assert.match(String(validateCourtOperationApplicable(db, op, op.timestamp)), /fewer than 3 miners could sit on a jury/);
    const enough = makeCourtNetwork({ jurors: 3 });
    const db2 = openCourtNode(enough);
    const op2 = fileOp(enough, db2, 'alice', 'bob');
    assert.equal(validateCourtOperationApplicable(db2, op2, op2.timestamp), null);
  });

  it('a dismissal costs the challenger the minimum stake (into the fee pool) and blocks refiling for the cooldown', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const alice = net.actor('alice').accountId;
    const bob = net.actor('bob').accountId;
    const before = { alice: balances(nodes[0], alice), bob: balances(nodes[0], bob) };
    const caseId = openOn(net, nodes);
    for (const db of nodes) db.exec("UPDATE miners SET is_active = 0 WHERE id LIKE 'miner-juror-%'");
    commitCourt(nodes, { advance: 120 });
    advanceBlocks(nodes, JURY_SEED_BLOCKS + 1);
    assert.equal(caseRow(nodes[0], caseId).status, 'dismissed');
    const fee = 100n * PRECISION;
    // alice is the only miner left: the fee pool pays her own fee back to her as
    // a miner reward. What matters here is that the defendant gets nothing.
    const aliceLoss = before.alice.earned - balances(nodes[0], alice).earned;
    assert.ok(aliceLoss >= 0n && aliceLoss <= fee);
    assert.equal(balances(nodes[0], bob).earned, before.bob.earned);
    for (const db of nodes) db.exec("UPDATE miners SET is_active = 1 WHERE id LIKE 'miner-juror-%'");
    const again = fileOp(net, nodes[0], 'alice', 'bob');
    assert.match(String(validateCourtOperationApplicable(nodes[0], again, again.timestamp)), /ended without a verdict recently/);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });
});

describe('4. the parties cannot choose who is left off the jury', () => {
  it('only vouches active at the filing block leave someone out', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const nodes = [openCourtNode(net)];
    vouchRow(nodes, net, 'juror-1', 'bob'); // active at filing: out
    vouchRow(nodes, net, 'juror-2', 'alice', false); // pulled before filing: in
    const caseId = openOn(net, nodes);
    vouchRow(nodes, net, 'juror-3', 'bob'); // made after filing: in
    for (const db of nodes) db.prepare('UPDATE vouches SET is_active = 0 WHERE voucher_id = ?').run(net.actor('juror-1').accountId); // pulled after filing: still out
    const pool = poolIds(nodes[0], caseId);
    assert.ok(!pool.includes(net.actor('juror-1').accountId));
    for (const id of ids(net, ['juror-2', 'juror-3', 'juror-4'])) assert.ok(pool.includes(id));
  });

  it('the other account of a duplicate case must be an open account that joined before the defendant', () => {
    const net = makeCourtNetwork({ jurors: 6, extra: ['carol'] });
    const db = openCourtNode(net);
    const dup = fileOp(net, db, 'alice', 'bob', { caseType: 'duplicate_account', counterpartId: net.actor('carol').accountId });
    // Joined at the same time as bob: refused.
    assert.match(String(validateCourtOperationApplicable(db, dup, dup.timestamp)), /joined before the defendant/);
    db.prepare('UPDATE accounts SET created_at = created_at - 100 WHERE id = ?').run(net.actor('carol').accountId);
    assert.equal(validateCourtOperationApplicable(db, dup, dup.timestamp), null);
    db.prepare('UPDATE accounts SET is_active = 0 WHERE id = ?').run(net.actor('carol').accountId);
    assert.match(String(validateCourtOperationApplicable(db, dup, dup.timestamp)), /open individual account/);
  });
});

describe('5. the jury cannot be shaped after the seed is known', () => {
  it('the pool is fixed when the case moves to trial: a vouch made afterwards removes nobody', () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseId = openOn(net, nodes);
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    // Between the move and the draw, juror-1 vouches for bob.
    vouchRow(nodes, net, 'juror-1', 'bob');
    advanceBlocks(nodes, JURY_SEED_BLOCKS + 1);
    const row = caseRow(nodes[0], caseId);
    assert.equal(row.status, 'voting', 'drawn from the snapshot, not dismissed');
    const seated = (nodes[0].prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ?').all(caseId) as Array<{ juror_account_id: string }>).map((r) => r.juror_account_id);
    assert.ok(seated.includes(net.actor('juror-1').accountId));
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('the pool is fixed when the case moves to trial: miners who sign up afterwards are not drawn', () => {
    const late = Array.from({ length: 18 }, (_, i) => `late-${i + 1}`);
    const net = makeCourtNetwork({ jurors: 3, extra: late });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseId = openOn(net, nodes);
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    // 18 more miners sign up after the move: with them the pool would be 21
    // (a jury of 7), and any of them could be drawn.
    for (const db of nodes) for (const n of late) registerMiner(db, net.actor(n).accountId, { id: `miner-${n}`, now: getLatestBlock(db)!.timestamp });
    advanceBlocks(nodes, JURY_SEED_BLOCKS + 1);
    assert.equal(caseRow(nodes[0], caseId).status, 'voting');
    const seated = (nodes[0].prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{ juror_account_id: string }>).map((r) => r.juror_account_id);
    assert.deepEqual(seated, ids(net, ['juror-1', 'juror-2', 'juror-3']).sort());
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('the seed is the seed blocks\' VRF outputs alone: neither a seed block\'s hash nor the certificate sealed after it moves the jury', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const a = openCourtNode(net);
    const b = openCourtNode(net);
    const caseId = openOn(net, [a, b]);
    commitCourt([a, b], { court: [net.sign(a, 'bob', { type: 'court_demand_trial', caseId })] });
    advanceBlocks([a, b], JURY_SEED_BLOCKS); // up to the last seed block: same blocks on both copies
    const seedHeight = caseRow(a, caseId).jury_seed_height as number;
    assert.equal(getLatestBlock(a)!.number, seedHeight);
    assert.notEqual(jurySeed(a, getCourtCase(a, caseId)!, 1), null);
    // The copies differ in everything about the seed block but its proof:
    // its stored hash and the certificate a later block seals over it.
    a.prepare('UPDATE blocks SET hash = ? WHERE number = ?').run('11'.repeat(32), seedHeight);
    b.prepare('UPDATE blocks SET hash = ? WHERE number = ?').run('22'.repeat(32), seedHeight);
    a.prepare('UPDATE blocks SET prev_commit_cert_hash = ? WHERE number = ?').run('33'.repeat(32), seedHeight);
    b.prepare('UPDATE blocks SET prev_commit_cert_hash = ? WHERE number = ?').run('44'.repeat(32), seedHeight);
    assert.equal(jurySeed(a, getCourtCase(a, caseId)!, 1), jurySeed(b, getCourtCase(b, caseId)!, 1));
  });
});

describe('9. jury draws are capped per block', () => {
  it(`at most ${MAX_JURY_DRAWS_PER_BLOCK} juries are drawn in one block; the rest follow in the next`, () => {
    const defendants = Array.from({ length: MAX_JURY_DRAWS_PER_BLOCK + 2 }, (_, i) => `defendant-${i + 1}`);
    const net = makeCourtNetwork({ jurors: 6, extra: defendants });
    const nodes = [openCourtNode(net)];
    const files = defendants.map((d) => fileOp(net, nodes[0], 'alice', d));
    commitCourt(nodes, { court: files });
    const caseIds = files.map((f) => deriveCaseId(f, chainBinding(nodes[0])));
    commitCourt(nodes, { court: defendants.map((d, i) => net.sign(nodes[0], d, { type: 'court_demand_trial', caseId: caseIds[i] })) });
    const seated = () => caseIds.filter((id) => caseRow(nodes[0], id).status === 'voting').length;
    advanceBlocks(nodes, JURY_SEED_BLOCKS);
    assert.equal(seated(), 0);
    commitCourt(nodes);
    assert.equal(seated(), MAX_JURY_DRAWS_PER_BLOCK);
    commitCourt(nodes);
    assert.equal(seated(), defendants.length);
  });
});

describe('13. protection after an innocent verdict', () => {
  it('protects from the same challenger for the full window, and from everyone else for the shorter one', () => {
    const net = makeCourtNetwork({
      jurors: 6,
      protocolParams: { 'court.protection_window_days': 30, 'court.protection_window_others_days': 1 },
    });
    const nodes = [openCourtNode(net)];
    const caseId = fileCase(net, nodes);
    const jury = seatJury(net, nodes, caseId);
    vote(net, nodes, caseId, Object.fromEntries(jury.map((n) => [n, 'human' as const])));
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).final_verdict, 'innocent');
    const other = net.miners.find((n) => n !== 'alice' && !jury.includes(n))!;
    const check = (by: string) => {
      const op = fileOp(net, nodes[0], by, 'bob');
      return validateCourtOperationApplicable(nodes[0], op, op.timestamp);
    };
    assert.match(String(check('alice')), /protected from your challenges/);
    assert.match(String(check(other)), /found human recently/);
    commitCourt(nodes, { advance: 86_400 + 600 });
    assert.match(String(check('alice')), /protected from your challenges/);
    assert.equal(check(other), null);
  });
});

describe('7. court messages stay small on the wire', () => {
  const argue = (net: CourtNetwork, db: DatabaseSync, who: string, text: string, attachments: Array<{ name: string; hash: string }> = []) =>
    net.sign(db, who, { type: 'court_argue', caseId: 'e'.repeat(40), text, attachments, offers: [] } as never);

  it('text may not carry control characters or broken characters; tabs, line breaks and emoji are fine', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    for (const bad of ['a\u0000b', 'esc \u001b[31m', 'del \u007f', 'half \ud83d alone', 'nel \u0085']) {
      assert.match(String(courtOperationShapeProblem(argue(net, db, 'alice', bad))), /control characters|broken characters/, JSON.stringify(bad));
    }
    assert.equal(courtOperationShapeProblem(argue(net, db, 'alice', 'line one\nline two\r\n\tindented 😀')), null);
    assert.match(String(courtOperationShapeProblem(argue(net, db, 'alice', 'see file', [{ name: 'a\nb.txt', hash: 'ab'.repeat(32) }]))), /file names/);
  });

  it(`a block whose court operations pass ${MAX_COURT_LANE_BYTES} bytes is refused, and the producer never builds one`, () => {
    const net = makeCourtNetwork({ jurors: 13 });
    const db = openCourtNode(net);
    const big = '€'.repeat(4990); // about 15,000 bytes of text each
    const caseId = openOn(net, [db]);
    const ops: CourtOperation[] = [];
    for (const who of ['alice', 'bob']) {
      for (let k = 0; k < 50; k++) ops.push(net.sign(db, who, { type: 'court_argue', caseId, text: `${big} ${k}`, attachments: [], offers: [] } as never));
    }
    const bytes = ops.reduce((n, op) => n + courtOpWireBytes(op), 0);
    assert.ok(bytes > MAX_COURT_LANE_BYTES && ops.length <= 200);
    const result = checkBlockContentIntegrity(buildCourtPayload(db, { court: ops }));
    assert.equal(result.valid, false);
    assert.match(String(result.error), /bytes, more than/);
    // The producer stops at the budget.
    const now = getLatestBlock(db)!.timestamp + 10;
    for (const op of ops) enqueueCourtOperation(db, op, now);
    const picked = selectCourtOperationsForBlock(db, now);
    assert.ok(picked.length > 0 && picked.length < ops.length);
    assert.ok(picked.reduce((n, op) => n + courtOpWireBytes(op), 0) <= MAX_COURT_LANE_BYTES);
    assert.equal(checkBlockContentIntegrity(buildCourtPayload(db, { court: picked })).valid, true);
  });

  it('a block may not carry one operation twice under two spellings of its signature', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const op = argue(net, db, 'alice', 'hello');
    const result = checkBlockContentIntegrity(buildCourtPayload(db, { court: [op, { ...op, signature: op.signature + '00' }] }));
    assert.equal(result.valid, false);
    assert.match(String(result.error), /repeats an operation/);
  });
});

describe('8. court text does not make every block slower', () => {
  const post = (net: CourtNetwork, db: DatabaseSync, who: string, caseId: string, text: string) =>
    net.sign(db, who, { type: 'court_argue', caseId, text, attachments: [], offers: [] } as never);

  it('the state root holds a digest of each post, not its text', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const caseId = openOn(net, [db]);
    commitCourt([db], { court: [post(net, db, 'bob', caseId, 'I am a person. '.repeat(300))] });
    const row = db.prepare("SELECT text, attachments, offers, content_hash FROM court_arguments WHERE role = 'defendant'").get() as {
      text: string; attachments: string | null; offers: string | null; content_hash: string;
    };
    assert.equal(row.content_hash, courtArgumentContentHash(row.text, row.attachments, row.offers));
    const before = computeStateTableDigests(db).court_arguments;
    // The long text itself is not re-hashed by every block...
    db.prepare("UPDATE court_arguments SET text = text || '!' WHERE role = 'defendant'").run();
    assert.equal(computeStateTableDigests(db).court_arguments, before);
    // ...because the digest commits to it.
    db.prepare("UPDATE court_arguments SET content_hash = ? WHERE role = 'defendant'").run('00'.repeat(32));
    assert.notEqual(computeStateTableDigests(db).court_arguments, before);
  });

  it(`one party may post at most ${MAX_TEXT_CHARS_PER_PARTY} characters across a case`, () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const caseId = openOn(net, [db]);
    const full = 'x'.repeat(4999);
    commitCourt([db], { court: Array.from({ length: 10 }, (_, i) => post(net, db, 'bob', caseId, `${full}${i}`)) });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM court_arguments WHERE role = 'defendant'").get()!.n, 10);
    const more = post(net, db, 'bob', caseId, 'one more thing');
    assert.match(String(validateCourtOperationApplicable(db, more, more.timestamp)), /characters per party per case/);
  });

  it(`posts of a case closed ${ARGUMENT_RETENTION_DAYS} days ago leave chain state, on every node at the same block`, () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const op = fileOp(net, nodes[0], 'alice', 'bob', { text: 'opening' });
    commitCourt(nodes, { court: [op] });
    const caseId = deriveCaseId(op, chainBinding(nodes[0]));
    commitCourt(nodes, { court: [net.sign(nodes[0], 'alice', { type: 'court_withdraw', caseId })] });
    assert.equal(caseRow(nodes[0], caseId).status, 'withdrawn');
    const count = (db: DatabaseSync) => (db.prepare('SELECT COUNT(*) AS n FROM court_arguments WHERE case_id = ?').get(caseId) as { n: number }).n;
    for (const db of nodes) db.prepare('UPDATE court_cases SET closed_at = closed_at - ? WHERE id = ?').run((ARGUMENT_RETENTION_DAYS - 1) * 86_400, caseId);
    commitCourt(nodes);
    assert.equal(count(nodes[0]), 1, 'kept before the retention period ends');
    for (const db of nodes) db.prepare('UPDATE court_cases SET closed_at = closed_at - ? WHERE id = ?').run(2 * 86_400, caseId);
    commitCourt(nodes);
    for (const db of nodes) assert.equal(count(db), 0);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });
});

describe('schema v32 migration', () => {
  it('rebuilds the court queue and fills content_hash for posts already stored', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    db.exec(`
      DROP TABLE court_arguments; DROP TABLE pending_court_operations; DROP TABLE court_case_conflicts; DROP TABLE court_jury_pool;
      CREATE TABLE court_arguments (id TEXT PRIMARY KEY, case_id TEXT NOT NULL, seq INTEGER NOT NULL, submitter_id TEXT NOT NULL, role TEXT NOT NULL,
        text TEXT NOT NULL, attachments TEXT, offers TEXT, created_at INTEGER NOT NULL, height INTEGER NOT NULL, UNIQUE (case_id, seq));
      INSERT INTO court_arguments VALUES ('arg-1', 'case-1', 1, 'acct', 'challenger', 'hello', NULL, '["call"]', 1, 1);
      CREATE TABLE pending_court_operations (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT, signature TEXT, op_json TEXT, created_at INTEGER);
      UPDATE schema_version SET version = 31;
    `);
    initializeSchema(db);
    const row = db.prepare('SELECT content_hash FROM court_arguments').get() as { content_hash: string };
    assert.equal(row.content_hash, courtArgumentContentHash('hello', null, '["call"]'));
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    for (const c of ['source', 'op_key', 'op_timestamp', 'op_bytes']) assert.ok(cols('pending_court_operations').includes(c), c);
    assert.ok(cols('court_case_conflicts').length > 0 && cols('court_jury_pool').length > 0);
    assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION);
  });
});

describe('10. a guilty last validator', () => {
  it('stays in the set with its stake still bonded, so its records agree and it can leave later', () => {
    const net = makeCourtNetwork({ validators: 1 });
    const nodes = [openCourtNode(net)];
    const v = nodes[0].prepare('SELECT account_id, stake FROM validators WHERE is_active = 1').get() as { account_id: string; stake: string };
    const op = net.sign(nodes[0], 'alice', {
      type: 'court_file', defendantId: v.account_id, caseType: 'not_human', counterpartId: '', stakePercent: 1, text: '', attachments: [],
    });
    commitCourt(nodes, { court: [op] });
    const caseId = deriveCaseId(op, chainBinding(nodes[0]));
    commitCourt(nodes, { advance: 120 }); // the response window closes
    for (let i = 0; i < 24 && caseRow(nodes[0], caseId).status === 'jury_pending'; i++) commitCourt(nodes);
    const jury = (nodes[0].prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ?').all(caseId) as Array<{ juror_account_id: string }>).map(
      (r) => [...net.actors.values()].find((a) => a.accountId === r.juror_account_id)!.name,
    );
    vote(net, nodes, caseId, Object.fromEntries(jury.map((n) => [n, 'not_human' as const])));
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseId).final_verdict, 'guilty');
    const after = balances(nodes[0], v.account_id);
    assert.equal(after.earned, 0n);
    assert.equal(after.locked, BigInt(v.stake), 'the bonded stake is still there');
    assert.equal(new SqliteValidatorSet(nodes[0]).findByAccountId(v.account_id)!.isActive, true);
    // The only reason it cannot leave yet is that it is the last validator.
    assert.match(String(checkValidatorDeregistration(nodes[0], v.account_id)), /last active validator/);
  });
});

describe('11. a frozen challenger cannot pay anyone out of their stakes', () => {
  /** alice challenges bob (case A); juror-6 then challenges alice (case B), freezing her; case A ends with bob found human. */
  function setup() {
    const net = makeCourtNetwork({ jurors: 9 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseA = openOn(net, nodes, 'alice', 'bob');
    const caseB = openOn(net, nodes, 'juror-6', 'alice');
    const withdraw = net.sign(nodes[0], 'alice', { type: 'court_withdraw', caseId: caseA });
    assert.match(String(validateCourtOperationApplicable(nodes[0], withdraw, withdraw.timestamp)), /cannot withdraw while a case against your own account/);
    const jury = seatJury(net, nodes, caseA);
    vote(net, nodes, caseA, Object.fromEntries(jury.map((n) => [n, 'human' as const])));
    const bob = net.actor('bob').accountId;
    const bobBefore = balances(nodes[0], bob).earned;
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseA).final_verdict, 'innocent');
    return { net, nodes, caseA, caseB, bob, bobBefore };
  }

  it('the share owed to the defendant is held while the challenger is frozen, and paid first if the challenger is found not human', () => {
    const { net, nodes, caseB, bob, bobBefore } = setup();
    assert.equal(balances(nodes[0], bob).earned, bobBefore, 'nothing paid yet');
    const held = nodes[0].prepare('SELECT holder_id, recipient_id, amount FROM court_deferred_payouts').all() as Array<{ holder_id: string; recipient_id: string; amount: string }>;
    const amount = BigInt(held[0].amount);
    assert.equal(held.length, 1);
    assert.equal(held[0].holder_id, net.actor('alice').accountId);
    assert.equal(held[0].recipient_id, bob);
    // Case B: alice is found not human.
    const jury = seatJury(net, nodes, caseB);
    vote(net, nodes, caseB, Object.fromEntries(jury.map((n) => [n, 'not_human' as const])));
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseB).final_verdict, 'guilty');
    // Another verdict awarded it: paid before alice's points are taken (wave 5, item 9).
    assert.equal(balances(nodes[0], bob).earned, bobBefore + amount);
    assert.equal(nodes[0].prepare('SELECT COUNT(*) AS n FROM court_deferred_payouts').get()!.n, 0);
    assert.deepEqual(balances(nodes[0], net.actor('alice').accountId), { earned: 0n, locked: 0n });
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });

  it('and paid once the challenger\'s own case ends without a guilty verdict', () => {
    const { net, nodes, caseB, bob, bobBefore } = setup();
    const amount = BigInt((nodes[0].prepare('SELECT amount FROM court_deferred_payouts').get() as { amount: string }).amount);
    // Case B: alice is found human.
    const jury = seatJury(net, nodes, caseB);
    vote(net, nodes, caseB, Object.fromEntries(jury.map((n) => [n, 'human' as const])));
    commitCourt(nodes, { advance: 120 });
    assert.equal(caseRow(nodes[0], caseB).final_verdict, 'innocent');
    assert.equal(balances(nodes[0], bob).earned, bobBefore + amount);
    assert.equal(nodes[0].prepare('SELECT COUNT(*) AS n FROM court_deferred_payouts').get()!.n, 0);
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });
});

/** A node started from a continuation genesis, checked against its operator's database of the stopped chain. */
function openContinuationNode(spec: GenesisSpec, previousChainDb: DatabaseSync): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  applyGenesisSpec(db, spec, { continuation: { previousChainDb } });
  bindNetworkId(db, spec.networkId);
  return db;
}

describe('6. open cases carry across a continuation genesis', () => {
  it('converts heights, gives a waiting case a fresh seed, and gives a voting jury its stakes back and a fresh round', () => {
    const net = makeCourtNetwork({ jurors: 9, extra: ['carol'] });
    const old = openCourtNode(net);
    // Case A: its jury has sealed its votes (revealing) when the chain stops.
    const caseA = openOn(net, [old], 'alice', 'bob');
    const jury = seatJury(net, [old], caseA);
    const stakesBack = new Map(jury.map((n) => [n, balances(old, net.actor(n).accountId)]));
    const lockedBefore = new Map(jury.map((n) => [n, stakesBack.get(n)!.locked - BigInt((old.prepare('SELECT stake FROM court_jurors WHERE case_id = ? AND juror_account_id = ?').get(caseA, net.actor(n).accountId) as { stake: string }).stake)]));
    commitCourt([old], { court: jury.map((n) => commitOp(net, old, n, caseA, 1, 'human')) });
    assert.equal(caseRow(old, caseA).status, 'revealing');
    // Case B: moved to trial in the last block, its seed block not yet made.
    const caseB = openOn(net, [old], 'alice', 'carol');
    commitCourt([old], { court: [net.sign(old, 'carol', { type: 'court_demand_trial', caseId: caseB })] });
    const head = getLatestBlock(old)!;
    assert.equal(caseRow(old, caseB).jury_seed_height, head.number + JURY_SEED_BLOCKS);
    const filedA = caseRow(old, caseA).filed_height as number;

    const spec = validateGenesisSpec(
      JSON.parse(formatContinuationSpec(buildContinuationSpec(old, { height: head.number, networkId: 'ae-test-court-next', genesisTimestamp: head.timestamp + 100 }))),
    );
    const nodes = [openContinuationNode(spec, old), openContinuationNode(spec, old)];
    for (const db of nodes) {
      assert.equal(caseRow(db, caseA).status, 'jury_pending');
      assert.equal(caseRow(db, caseA).jury_seed_height, JURY_SEED_BLOCKS);
      assert.equal(caseRow(db, caseA).filed_height, filedA - head.number);
      assert.equal(caseRow(db, caseB).jury_seed_height, JURY_SEED_BLOCKS);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM court_votes WHERE case_id = ?').get(caseA)!.n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM court_jurors WHERE case_id = ?').get(caseA)!.n, 0);
      // Stake back in full; what is still locked beyond that is escrow for the pools now fixed (case B's, carried; case A's, new).
      const escrow = (id: string) =>
        (db.prepare('SELECT stake FROM court_jury_pool WHERE juror_account_id = ?').all(id) as Array<{ stake: string }>).reduce((s, r) => s + BigInt(r.stake), 0n);
      for (const n of jury) {
        const id = net.actor(n).accountId;
        assert.equal(balances(db, id).locked, lockedBefore.get(n)! + escrow(id), `${n}: stake back in full`);
      }
    }
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
    // The new chain draws new juries for both, and their votes can be revealed.
    advanceBlocks(nodes, JURY_SEED_BLOCKS + 1);
    for (const id of [caseA, caseB]) assert.equal(caseRow(nodes[0], id).status, 'voting');
    const newJury = jurorNames(net, nodes[0], caseA, 1);
    vote(net, nodes, caseA, Object.fromEntries(newJury.map((n) => [n, 'human' as const])));
    assert.equal(caseRow(nodes[0], caseA).status, 'verdict_pending');
    assert.equal(caseRow(nodes[0], caseA).first_verdict, 'innocent');
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
  });
});

describe('12. court settings', () => {
  it('has no settings that nothing reads', () => {
    for (const key of ['court.jury_wait_days', 'court.burn_percent', 'court.evidence_deadline_days', 'court.duplicate_penalty_multiplier']) {
      assert.ok(!(key in DEFAULT_PARAMS), `${key} has no default`);
      assert.ok(!registeredParamKeys().includes(key), `${key} cannot be changed by governance`);
    }
    // Every court setting that remains is read by the court.
    const courtSrc = ['case-apply.ts', 'jury.ts', 'settlement.ts', 'stakes.ts', 'votes.ts', 'sweep.ts']
      .map((f) => readFileSync(new URL(`../src/court/${f}`, import.meta.url), 'utf8'))
      .join('\n');
    for (const key of Object.keys(DEFAULT_PARAMS).filter((k) => k.startsWith('court.'))) {
      assert.ok(courtSrc.includes(`'${key}'`), `${key} is read by the court`);
    }
  });

  it('tells the apps what an appeal would cost the challenger', () => {
    const net = makeCourtNetwork();
    const nodes = [openCourtNode(net)];
    const caseId = fileCase(net, nodes);
    const jury = seatJury(net, nodes, caseId);
    vote(net, nodes, caseId, Object.fromEntries(jury.map((n) => [n, 'human' as const])));
    assert.equal(caseRow(nodes[0], caseId).status, 'verdict_pending');
    const res = { json: (b: unknown) => (body = b) } as never;
    let body: unknown;
    const route = (courtRoutes(nodes[0]) as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => void }> } }> }).stack.find(
      (l) => l.route?.path === '/cases/:id' && l.route.methods.get,
    )!.route!;
    route.stack[0].handle({ params: { id: caseId } }, res, (e: unknown) => { throw e; });
    const c = (body as { data: { case: { challengerAppealStake: string | null } } }).data.case;
    // 10% of alice's savings now (her stake is locked, so 10% of what is left), never below the minimum.
    const earned = balances(nodes[0], net.actor('alice').accountId).earned;
    assert.equal(c.challengerAppealStake, ((earned * 1000n) / 10_000n).toString());
  });
});
