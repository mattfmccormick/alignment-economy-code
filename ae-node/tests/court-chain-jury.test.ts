// Stage 3 of the on-chain court: the jury draw (court/jury.ts). Seeded by a
// block that did not exist when the case moved, one seat per verified human,
// a pool read from chain tables only, and the 3 / 7 / 11 size ladder.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../src/core/crypto.js';
import { PRECISION } from '../src/core/constants.js';
import { updateBalance, updatePercentHuman } from '../src/core/account.js';
import { createVouch } from '../src/verification/vouching.js';
import { chainBinding, deriveCaseId } from '../src/court/court-operation.js';
import { getCourtCase, JURY_SEED_BLOCKS, JURY_SEED_MAX_BLOCKS } from '../src/court/case-apply.js';
import { eligibleJurors, jurySeed, jurySizeFor } from '../src/court/jury.js';
import { getBlock, getLatestBlock } from '../src/core/block.js';
import { blockSeed } from '../src/core/consensus/block-vrf.js';
import {
  makeCourtNetwork,
  openCourtNode,
  commitCourt,
  courtState,
  caseRow,
  balances,
  type CourtNetwork,
} from './helpers/court-chain.js';

function openCase(net: CourtNetwork, nodes: DatabaseSync[]): string {
  const op = net.sign(nodes[0], 'alice', {
    type: 'court_file', defendantId: net.actor('bob').accountId, caseType: 'not_human', counterpartId: '', stakePercent: 10, text: '', attachments: [],
  });
  commitCourt(nodes, { court: [op] });
  return deriveCaseId(op, chainBinding(nodes[0]));
}

function demandTrial(net: CourtNetwork, nodes: DatabaseSync[], caseId: string): number {
  return commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] }).number;
}

function jurors(db: DatabaseSync, caseId: string, round = 1): string[] {
  return (db.prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ? AND round = ? ORDER BY seat').all(caseId, round) as Array<{ juror_account_id: string }>).map(
    (r) => r.juror_account_id,
  );
}

describe('jury size ladder', () => {
  it('3, then 7 at 21 eligible, then 11 at 33; never above court.jury_size; nothing under 3', () => {
    assert.equal(jurySizeFor(2, 11), 0);
    assert.equal(jurySizeFor(3, 11), 3);
    assert.equal(jurySizeFor(20, 11), 3);
    assert.equal(jurySizeFor(21, 11), 7);
    assert.equal(jurySizeFor(32, 11), 7);
    assert.equal(jurySizeFor(33, 11), 11);
    assert.equal(jurySizeFor(1000, 11), 11);
    assert.equal(jurySizeFor(1000, 7), 7);
    assert.equal(jurySizeFor(21, 5), 3);
    // A tiny-network genesis setting (solo networks use 1) still seats the minimum of 3.
    assert.equal(jurySizeFor(33, 1), 3);
  });
});

describe('jury draw', () => {
  it('is seeded by the VRF outputs of the next JURY_SEED_BLOCKS blocks, none of which existed when the case moved, and every node seats the same jury', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const nodes = [openCourtNode(net), openCourtNode(net), openCourtNode(net)];
    const caseId = openCase(net, nodes);
    const moveHeight = demandTrial(net, nodes, caseId);
    const seedHeight = caseRow(nodes[0], caseId).jury_seed_height as number;
    assert.equal(seedHeight, moveHeight + JURY_SEED_BLOCKS);
    // The pool was fixed when the case moved, before any seed block existed.
    const pool = (nodes[0].prepare('SELECT juror_account_id FROM court_jury_pool WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{ juror_account_id: string }>).map((r) => ({ accountId: r.juror_account_id }));
    assert.deepEqual(pool.map((j) => j.accountId), eligibleJurors(nodes[0], getCourtCase(nodes[0], caseId)!, getLatestBlock(nodes[0])!.timestamp).map((j) => j.accountId).sort());
    for (let i = 1; i < JURY_SEED_BLOCKS; i++) commitCourt(nodes);
    assert.equal(jurySeed(nodes[0], getCourtCase(nodes[0], caseId)!, 1), null, 'no seed until the last seed block exists');
    commitCourt(nodes); // the last seed block
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending', 'not drawn in the seed block itself');
    commitCourt(nodes); // draw
    const seated = jurors(nodes[0], caseId);
    assert.equal(seated.length, 3);
    // Exactly the draw the seed blocks' VRF outputs dictate.
    const seed = jurySeed(nodes[0], getCourtCase(nodes[0], caseId)!, 1)!;
    const outputs: string[] = [];
    for (let h = moveHeight + 1; h <= seedHeight; h++) {
      const b = getBlock(nodes[0], h)!;
      assert.ok(b.vrfProof, 'every seed block carries its proposer VRF proof');
      outputs.push(blockSeed(b));
    }
    assert.equal(seed, sha256(`ae.court.jury.v4|${caseId}|1|${outputs.join('|')}`));
    assert.equal(nodes[0].prepare('SELECT COUNT(*) AS n FROM court_jury_pool WHERE case_id = ?').get(caseId)!.n, 0, 'the snapshot goes once drawn');
    const expected = pool
      .map((j) => ({ id: j.accountId, s: sha256(`${seed}|${j.accountId}`) }))
      .sort((a, b) => (a.s < b.s ? -1 : 1))
      .slice(0, 3)
      .map((x) => x.id);
    assert.deepEqual(seated, expected);
    for (const db of nodes) {
      const row = caseRow(db, caseId);
      assert.equal(row.status, 'voting');
      assert.equal(row.commit_deadline, (row.seated_at as number) + 100);
    }
    assert.deepEqual(courtState(nodes[1]), courtState(nodes[0]));
    assert.deepEqual(courtState(nodes[2]), courtState(nodes[0]));
  });

  it("a seed block's proposer cannot pick the jury: a seed block with other contents (here, another timestamp) draws the same jury", () => {
    // Two copies of one network diverge only in the last seed block: a
    // different timestamp, so a different block hash. Under the old hash-based
    // seed the proposer could try out timestamps (or contents, or certificate
    // signatures) until the jury suited it; the VRF output is the same.
    const net = makeCourtNetwork({ jurors: 12 });
    const a = openCourtNode(net);
    const b = openCourtNode(net);
    const op = net.sign(a, 'alice', {
      type: 'court_file', defendantId: net.actor('bob').accountId, caseType: 'not_human', counterpartId: '', stakePercent: 10, text: '', attachments: [],
    });
    commitCourt([a, b], { court: [op] });
    const caseId = deriveCaseId(op, chainBinding(a));
    commitCourt([a, b], { court: [net.sign(a, 'bob', { type: 'court_demand_trial', caseId })] });
    for (let i = 1; i < JURY_SEED_BLOCKS; i++) commitCourt([a, b]);
    // The last seed block: a different timestamp, so a different hash, on each copy.
    const seedHeight = caseRow(a, caseId).jury_seed_height as number;
    assert.equal(getLatestBlock(a)!.number + 1, seedHeight);
    commitCourt([a], { advance: 10 });
    commitCourt([b], { advance: 11 });
    assert.notEqual(getBlock(a, seedHeight)!.hash, getBlock(b, seedHeight)!.hash);
    commitCourt([a]);
    commitCourt([b]);
    assert.equal(jurors(a, caseId).length, 3);
    assert.deepEqual(jurors(b, caseId), jurors(a, caseId));
    assert.equal(jurySeed(b, getCourtCase(b, caseId)!, 1), jurySeed(a, getCourtCase(a, caseId)!, 1));
  });

  it('every one of the seed blocks counts: another output in any one of them (say, a different proposer after a withheld round) gives another seed', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const db = openCourtNode(net);
    const caseId = openCase(net, [db]);
    const moveHeight = demandTrial(net, [db], caseId);
    for (let i = 0; i < JURY_SEED_BLOCKS; i++) commitCourt([db]);
    const c = getCourtCase(db, caseId)!;
    const seed = jurySeed(db, c, 1);
    assert.ok(seed);
    // Another valid proof in place of each seed block's own, one at a time.
    const outside = getBlock(db, moveHeight)!.vrfProof!;
    for (let h = moveHeight + 1; h <= moveHeight + JURY_SEED_BLOCKS; h++) {
      const own = getBlock(db, h)!.vrfProof!;
      db.prepare('UPDATE blocks SET vrf_proof = ? WHERE number = ?').run(outside, h);
      assert.notEqual(jurySeed(db, c, 1), seed, `block ${h}`);
      db.prepare('UPDATE blocks SET vrf_proof = ? WHERE number = ?').run(own, h);
    }
    assert.equal(jurySeed(db, c, 1), seed);
    // Blocks outside the window do not count.
    db.prepare('UPDATE blocks SET vrf_proof = ? WHERE number = ?').run(getBlock(db, moveHeight + 1)!.vrfProof!, moveHeight);
    assert.equal(jurySeed(db, c, 1), seed);
  });

  it('blocks whose seed anyone can compute do not count: the draw waits for enough of the others', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    const caseId = openCase(net, nodes);
    demandTrial(net, nodes, caseId);
    // As after the voting passed to other computers: first proposed in a later round.
    const laterRound = () => {
      commitCourt(nodes);
      for (const db of nodes) {
        db.prepare('UPDATE blocks SET proposer_round = 1, parent_seed = ? WHERE number = ?').run('ab'.repeat(32), getLatestBlock(db)!.number);
      }
    };
    for (let i = 0; i < JURY_SEED_BLOCKS + 4; i++) laterRound();
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending');
    for (let i = 0; i < JURY_SEED_BLOCKS; i++) commitCourt(nodes);
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending');
    commitCourt(nodes);
    assert.equal(jurors(nodes[0], caseId).length, 3);
    assert.deepEqual(jurors(nodes[1], caseId), jurors(nodes[0], caseId));
  });

  it('does not wait for ever: after JURY_SEED_MAX_BLOCKS it draws with what there is', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const db = openCourtNode(net);
    const caseId = openCase(net, [db]);
    demandTrial(net, [db], caseId);
    for (let i = 0; i < JURY_SEED_MAX_BLOCKS; i++) {
      commitCourt([db]);
      db.prepare('UPDATE blocks SET proposer_round = 1, parent_seed = ? WHERE number = ?').run('ab'.repeat(32), getLatestBlock(db)!.number);
    }
    assert.equal(caseRow(db, caseId).status, 'jury_pending');
    commitCourt([db]);
    assert.equal(jurors(db, caseId).length, 3);
  });

  it('seats 7 once 21 are eligible, and locks each juror stake', () => {
    const net = makeCourtNetwork({ jurors: 22 });
    const nodes = [openCourtNode(net)];
    const caseId = openCase(net, nodes);
    const before = new Map(net.miners.map((n) => [net.actor(n).accountId, balances(nodes[0], net.actor(n).accountId)]));
    demandTrial(net, nodes, caseId);
    for (let i = 0; i <= JURY_SEED_BLOCKS; i++) commitCourt(nodes);
    const seated = jurors(nodes[0], caseId);
    assert.equal(seated.length, 7);
    // Everyone not drawn has its escrow back.
    for (const n of net.miners) {
      const id = net.actor(n).accountId;
      if (!seated.includes(id)) assert.equal(balances(nodes[0], id).locked, before.get(id)!.locked, `${n} got its escrow back`);
    }
    for (const id of seated) {
      const stake = BigInt((nodes[0].prepare('SELECT stake FROM court_jurors WHERE case_id = ? AND juror_account_id = ?').get(caseId, id) as { stake: string }).stake);
      // 5% of 10,000 points.
      assert.equal(stake, 500n * PRECISION);
      assert.equal(balances(nodes[0], id).locked - before.get(id)!.locked, stake);
    }
  });

  it('the pool comes from chain data and leaves out parties, their vouchers, panel reviewers, low scores, the broke and the suspended', () => {
    const net = makeCourtNetwork({ jurors: 9 });
    const db = openCourtNode(net);
    const id = (n: string) => net.actor(n).accountId;
    // juror-1 vouched for bob (out); bob vouched for juror-2 (a party's own vouch: juror-2 stays in).
    createVouch(db, id('juror-1'), id('bob'), 10, { id: 'v1', now: 1 });
    createVouch(db, id('bob'), id('juror-2'), 10, { id: 'v2', now: 1 });
    // juror-3 reviewed the panel that set bob's score (recorded at filing).
    db.prepare("INSERT INTO verification_panels (id, account_id, status, created_at, completed_at) VALUES ('p1', ?, 'complete', 1, 2)").run(id('bob'));
    db.prepare("INSERT INTO panel_reviews (id, panel_id, miner_id, score, evidence_hash_of_review, submitted_at) VALUES ('r1', 'p1', 'miner-juror-3', 90, 'x', 1)").run();
    const caseId = openCase(net, [db]);
    // juror-4 below the percent-human bar; juror-5 cannot cover the stake.
    updatePercentHuman(db, id('juror-4'), 80);
    updateBalance(db, id('juror-5'), 'earned_balance', 5n * PRECISION);
    // juror-6 skipped jury duty recently.
    db.prepare(
      `INSERT INTO court_juror_duty (case_id, round, juror_account_id, miner_id, committed, revealed, vote, matched_final, no_show, stake, paid, recorded_at)
       VALUES ('old', 1, ?, 'miner-juror-6', 0, 0, NULL, 0, 1, '0', '0', ?)`,
    ).run(id('juror-6'), getLatestBlock(db)!.timestamp - 60);
    const pool = eligibleJurors(db, getCourtCase(db, caseId)!, getLatestBlock(db)!.timestamp).map((j) => j.accountId).sort();
    assert.deepEqual(pool, [id('juror-2'), id('juror-7'), id('juror-8'), id('juror-9')].sort());
  });

  it('panel work cannot empty the pool: miners busy with verification panels stay eligible', () => {
    const net = makeCourtNetwork({ jurors: 5 });
    const db = openCourtNode(net);
    const caseId = openCase(net, [db]);
    const before = eligibleJurors(db, getCourtCase(db, caseId)!, getLatestBlock(db)!.timestamp).length;
    // Flood: every juror assigned to (and reviewing) many panels for other people.
    for (let p = 0; p < 30; p++) {
      db.prepare("INSERT INTO verification_panels (id, account_id, status, created_at) VALUES (?, ?, 'in_progress', 1)").run(`spam-${p}`, net.actor('alice').accountId);
      for (let j = 1; j <= 5; j++) {
        db.prepare('INSERT INTO miner_verification_assignments (id, miner_id, panel_id, assigned_at, deadline) VALUES (?, ?, ?, 1, 9999999999)').run(`a-${p}-${j}`, `miner-juror-${j}`, `spam-${p}`);
        db.prepare("INSERT INTO panel_reviews (id, panel_id, miner_id, score, evidence_hash_of_review, submitted_at) VALUES (?, ?, ?, 50, 'x', 1)").run(`r-${p}-${j}`, `spam-${p}`, `miner-juror-${j}`);
      }
    }
    assert.equal(eligibleJurors(db, getCourtCase(db, caseId)!, getLatestBlock(db)!.timestamp).length, before);
    assert.equal(before, 5);
  });
});
