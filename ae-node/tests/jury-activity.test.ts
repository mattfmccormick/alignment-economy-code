// Jurors who still take part (chain rules 2026-12-21.1, court/jury.ts). Once
// the chain has switched to these rules, a jury is drawn only from miners who
// kept a computer on duty, reviewed someone or voted on a jury in the last 30
// days. Before the switch every chain applies exactly as it did.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { chainBinding, deriveCaseId } from '../src/court/court-operation.js';
import { getCourtCase, validateCourtOperationApplicable } from '../src/court/case-apply.js';
import { eligibleJurors, JURY_ACTIVITY_RULES, juriesNeedActivity, prospectivePoolSize } from '../src/court/jury.js';
import { getLatestBlock } from '../src/core/block.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { chainRulesUpgrade } from '../src/core/rules-upgrade.js';
import { ELECTORATE_WINDOW_BLOCKS } from '../src/core/consensus/seats.js';
import { makeCourtNetwork, openCourtNode, commitCourt, courtState, caseRow, seatComputer, type CourtNetwork } from './helpers/court-chain.js';

const DAY = 86_400;

function fileOp(net: CourtNetwork, db: DatabaseSync) {
  return net.sign(db, 'alice', {
    type: 'court_file', defendantId: net.actor('bob').accountId, caseType: 'not_human', counterpartId: '', stakePercent: 10, text: '', attachments: [],
  });
}

function switchRules(nodes: DatabaseSync[]): void {
  commitCourt(nodes, { rulesUpgrade: JURY_ACTIVITY_RULES });
}

function now(db: DatabaseSync): number {
  return getLatestBlock(db)!.timestamp;
}

function reviewed(db: DatabaseSync, net: CourtNetwork, name: string, at: number): void {
  // A review of alice's panel, not the defendant's (whose reviewers sit out).
  db.prepare("INSERT OR IGNORE INTO verification_panels (id, account_id, status, created_at, completed_at) VALUES ('p-other', ?, 'complete', 1, 2)").run(
    net.actor('alice').accountId,
  );
  db.prepare("INSERT INTO panel_reviews (id, panel_id, miner_id, score, evidence_hash_of_review, submitted_at) VALUES (?, 'p-other', ?, 90, 'x', ?)").run(
    `r-${name}-${at}`,
    `miner-${name}`,
    at,
  );
}

function servedOnJury(db: DatabaseSync, net: CourtNetwork, name: string, at: number, noShow: boolean): void {
  db.prepare(
    `INSERT INTO court_juror_duty (case_id, round, juror_account_id, miner_id, committed, revealed, vote, matched_final, no_show, stake, paid, recorded_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, 1, ?, '0', '0', ?)`,
  ).run(`old-${name}`, net.actor(name).accountId, `miner-${name}`, noShow ? 0 : 1, noShow ? 0 : 1, noShow ? null : 'human', noShow ? 1 : 0, at);
}

describe('jurors who still take part', () => {
  it('before the switch nothing changes: miners who never took part still sit, as on every older chain', () => {
    const net = makeCourtNetwork({ jurors: 4 });
    const db = openCourtNode(net);
    assert.equal(juriesNeedActivity(db), false);
    assert.equal(chainRulesUpgrade(db), null);
    // alice files, so the four jurors are the pool, though none of them ever did anything.
    assert.equal(prospectivePoolSize(db, net.actor('alice').accountId, net.actor('bob').accountId, null, now(db)), 4);
  });

  it('after the switch a case nobody active could hear is refused, and says why', () => {
    const net = makeCourtNetwork({ jurors: 4 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    switchRules(nodes);
    for (const db of nodes) {
      assert.equal(chainRulesUpgrade(db), JURY_ACTIVITY_RULES);
      assert.equal(juriesNeedActivity(db), true);
    }
    assert.equal(prospectivePoolSize(nodes[0], net.actor('alice').accountId, net.actor('bob').accountId, null, now(nodes[0])), 0);
    const op = fileOp(net, nodes[0]);
    commitCourt(nodes, { court: [op] });
    const caseId = deriveCaseId(op, chainBinding(nodes[0]));
    assert.equal(getCourtCase(nodes[0], caseId), null, 'the filing was skipped on every node');
    // The same refusal the wallet shows when it submits the filing.
    const why = validateCourtOperationApplicable(nodes[0], fileOp(net, nodes[0]), now(nodes[0]) + 10);
    assert.match(why ?? '', /kept a computer on duty, reviewed someone or voted on a jury in the last 30 days/);
    assert.deepEqual(courtState(nodes[0]), courtState(nodes[1]));
    assert.equal(computeStateRoot(nodes[0]), computeStateRoot(nodes[1]));
  });

  it('each way of taking part counts for 30 days: a computer on duty, a review, a jury vote, a sealed vote', () => {
    const net = makeCourtNetwork({ jurors: 8 });
    const nodes = [openCourtNode(net)];
    const db = nodes[0];
    seatComputer(net, nodes, 'juror-1');
    switchRules(nodes);
    commitCourt(nodes); // juror-1's computer comes on duty
    const t = now(db);
    reviewed(db, net, 'juror-2', t - 29 * DAY);
    servedOnJury(db, net, 'juror-3', t - 2 * DAY, false);
    db.prepare("INSERT INTO court_votes (case_id, round, juror_account_id, commitment, committed_at) VALUES ('other', 1, ?, 'c', ?)").run(net.actor('juror-4').accountId, t - DAY);
    // Too long ago, or not taking part at all.
    reviewed(db, net, 'juror-5', t - 31 * DAY);
    servedOnJury(db, net, 'juror-6', t - DAY, true); // a no-show is not taking part
    // juror-7 went off duty long ago; juror-8 never did anything.
    db.prepare('INSERT INTO validators (account_id, node_public_key, vrf_public_key, is_active, registered_at, off_height) VALUES (?, ?, ?, 0, 1, 5)').run(
      net.actor('juror-7').accountId,
      'aa'.repeat(32),
      'bb'.repeat(32),
    );

    const op = fileOp(net, db);
    commitCourt(nodes, { court: [op] });
    const c = getCourtCase(db, deriveCaseId(op, chainBinding(db)))!;
    assert.ok(c, 'four miners took part, so the case can be heard');
    const names = new Map([...net.actors.values()].map((a) => [a.accountId, a.name]));
    const pool = (height?: number) => eligibleJurors(db, c, now(db), height).map((j) => names.get(j.accountId)).sort();
    const ids = (...list: string[]) => list.sort();
    // juror-7 went off at block 5, within 30 days of the filing: it counts for
    // this case even long after. A case filed that late would not count it.
    const late = 5 + ELECTORATE_WINDOW_BLOCKS + 1;
    assert.deepEqual(pool(), ids('juror-1', 'juror-2', 'juror-3', 'juror-4', 'juror-7'));
    assert.deepEqual(pool(late), ids('juror-1', 'juror-2', 'juror-3', 'juror-4', 'juror-7'));
    const fresh = (height?: number) => prospectivePoolSize(db, net.actor('alice').accountId, net.actor('bob').accountId, null, now(db), height);
    assert.equal(fresh(), 5);
    assert.equal(fresh(late), 4);
    // A review counts again the moment it is made: whoever comes back is in.
    reviewed(db, net, 'juror-8', now(db));
    assert.ok(pool().includes('juror-8'));
  });

  it('for a case, taking part counts back from its filing: waiting for a review to grow old strikes nobody', () => {
    const net = makeCourtNetwork({ jurors: 5 });
    const nodes = [openCourtNode(net)];
    const db = nodes[0];
    switchRules(nodes);
    for (const n of ['juror-1', 'juror-2', 'juror-3']) reviewed(db, net, n, now(db) - 20 * DAY);
    const op = fileOp(net, db);
    commitCourt(nodes, { court: [op] });
    const caseId = deriveCaseId(op, chainBinding(db));
    assert.equal(caseRow(db, caseId).status, 'arbitration');
    // Eleven days on (the reviews are now 31 days old), arbitration runs out and
    // the case goes to trial in this block.
    commitCourt(nodes, { advance: 11 * DAY });
    assert.equal(caseRow(db, caseId).status, 'jury_pending', 'not dismissed for want of jurors');
    const pool = (db.prepare('SELECT juror_account_id FROM court_jury_pool WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{
      juror_account_id: string;
    }>).map((r) => r.juror_account_id);
    assert.deepEqual(pool, ['juror-1', 'juror-2', 'juror-3'].map((n) => net.actor(n).accountId).sort());
    // A new case today could not use them: their reviews are too old for it.
    assert.equal(prospectivePoolSize(db, net.actor('alice').accountId, net.actor('juror-4').accountId, null, now(db)), 0);
  });

  it('the jury is drawn from the active miners only, the same on every node', () => {
    const net = makeCourtNetwork({ jurors: 6 });
    const nodes = [openCourtNode(net), openCourtNode(net)];
    switchRules(nodes);
    for (const db of nodes) for (const n of ['juror-1', 'juror-2', 'juror-3']) reviewed(db, net, n, now(db));
    const op = fileOp(net, nodes[0]);
    commitCourt(nodes, { court: [op] });
    const caseId = deriveCaseId(op, chainBinding(nodes[0]));
    commitCourt(nodes, { court: [net.sign(nodes[0], 'bob', { type: 'court_demand_trial', caseId })] });
    assert.equal(caseRow(nodes[0], caseId).status, 'jury_pending');
    const pool = (nodes[0].prepare('SELECT juror_account_id FROM court_jury_pool WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{
      juror_account_id: string;
    }>).map((r) => r.juror_account_id);
    assert.deepEqual(pool, ['juror-1', 'juror-2', 'juror-3'].map((n) => net.actor(n).accountId).sort());
    assert.deepEqual(courtState(nodes[0]), courtState(nodes[1]));
    assert.equal(computeStateRoot(nodes[0]), computeStateRoot(nodes[1]));
  });
});
