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
import { getCourtCase } from '../src/court/case-apply.js';
import { eligibleJurors, jurySeed, jurySizeFor } from '../src/court/jury.js';
import { getLatestBlock } from '../src/core/block.js';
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
  it('is seeded by a block that did not exist when the case moved, and every node seats the same jury', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const nodes = [openCourtNode(net), openCourtNode(net), openCourtNode(net)];
    const caseId = openCase(net, nodes);
    const moveHeight = demandTrial(net, nodes, caseId);
    const seedHeight = caseRow(nodes[0], caseId).jury_seed_height as number;
    assert.equal(seedHeight, moveHeight + 2);
    commitCourt(nodes); // moveHeight + 1
    commitCourt(nodes); // the seed block
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending', 'not drawn in the seed block itself');
    // The pool was fixed when the case moved, before the seed block existed.
    const pool = (nodes[0].prepare('SELECT juror_account_id FROM court_jury_pool WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{ juror_account_id: string }>).map((r) => ({ accountId: r.juror_account_id }));
    assert.deepEqual(pool.map((j) => j.accountId), eligibleJurors(nodes[0], getCourtCase(nodes[0], caseId)!, getLatestBlock(nodes[0])!.timestamp).map((j) => j.accountId));
    commitCourt(nodes); // seals the seed block's certificate
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending', 'not drawn in the block that seals the seed');
    commitCourt(nodes); // draw
    const seated = jurors(nodes[0], caseId);
    assert.equal(seated.length, 3);
    // Exactly the draw the seed block and the block after it dictate (these
    // test chains seal no certificates, so the next block's hash stands in).
    const seed = jurySeed(nodes[0], getCourtCase(nodes[0], caseId)!, 1)!;
    const hashAt = (h: number) => (nodes[0].prepare('SELECT hash FROM blocks WHERE number = ?').get(h) as { hash: string }).hash;
    assert.equal(seed, sha256(`ae.court.jury.v2|${caseId}|1|${hashAt(seedHeight)}|next:${hashAt(seedHeight + 1)}`));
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

  it('timing cannot pick the jury: the same move at the same height draws differently only if the later seed block differs', () => {
    // Two copies of one network diverge only AFTER the case moves (a different
    // seed-block timestamp). The mover made the same move in both, and could
    // not know which jury either would get.
    const net = makeCourtNetwork({ jurors: 12 });
    const a = openCourtNode(net);
    const b = openCourtNode(net);
    const op = net.sign(a, 'alice', {
      type: 'court_file', defendantId: net.actor('bob').accountId, caseType: 'not_human', counterpartId: '', stakePercent: 10, text: '', attachments: [],
    });
    commitCourt([a, b], { court: [op] });
    const caseId = deriveCaseId(op, chainBinding(a));
    commitCourt([a, b], { court: [net.sign(a, 'bob', { type: 'court_demand_trial', caseId })] });
    commitCourt([a, b]);
    // The seed block: different on the two copies.
    commitCourt([a], { advance: 10 });
    commitCourt([b], { advance: 11 });
    commitCourt([a]);
    commitCourt([b]);
    commitCourt([a]);
    commitCourt([b]);
    assert.equal(jurors(a, caseId).length, 3);
    assert.equal(jurors(b, caseId).length, 3);
    // The draws are each a pure function of their own seed block (checked
    // above); here the point is only that the move fixed neither.
    const seedA = jurySeed(a, getCourtCase(a, caseId)!, 1);
    const seedB = jurySeed(b, getCourtCase(b, caseId)!, 1);
    assert.notEqual(seedA, seedB);
  });

  it('seats 7 once 21 are eligible, and locks each juror stake', () => {
    const net = makeCourtNetwork({ jurors: 22 });
    const nodes = [openCourtNode(net)];
    const caseId = openCase(net, nodes);
    demandTrial(net, nodes, caseId);
    const before = new Map(net.miners.map((n) => [net.actor(n).accountId, balances(nodes[0], net.actor(n).accountId)]));
    commitCourt(nodes);
    commitCourt(nodes);
    commitCourt(nodes);
    commitCourt(nodes);
    const seated = jurors(nodes[0], caseId);
    assert.equal(seated.length, 7);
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
    const caseId = openCase(net, [db]);
    // juror-3 reviewed bob's verification panel.
    db.prepare("INSERT INTO verification_panels (id, account_id, status, created_at) VALUES ('p1', ?, 'complete', 1)").run(id('bob'));
    db.prepare("INSERT INTO panel_reviews (id, panel_id, miner_id, score, evidence_hash_of_review, submitted_at) VALUES ('r1', 'p1', 'miner-juror-3', 90, 'x', 1)").run();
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
