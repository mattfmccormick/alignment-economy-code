// Proof of human, part 3: test cases and Tier 2, two-key proofs, score fade,
// pay per check, the queue, the API, late settings and chain restarts
// (human/, rules 2026-12-23.1).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createServer } from 'http';
import {
  advanceHuman,
  balances,
  buildHumanPayload,
  commitHuman,
  evidence,
  humanPayloadProblem,
  makeHumanNetwork,
  openHumanNode,
  panelIdOf,
  percentHuman,
  seatedNames,
  switchToHumanRules,
  waitForDraw,
  type HumanNetwork,
} from './helpers/human-chain.js';
import { canaryCommitHash, type CanaryCommit, type CanaryReveal, type FlagOpen, type SameOwnerProof } from '../src/human/operations.js';
import { canaryRecord } from '../src/human/canary.js';
import { evaluateMinerTier } from '../src/mining/tiers.js';
import { leakReport } from '../src/human/same-owner.js';
import { nextFadeAt, renewBy, runScoreFade } from '../src/human/fade.js';
import { lotteryTickets, lotteryWinnerByTickets } from '../src/human/rewards.js';
import { admitHumanOperation, humanOperationsForBlock, pendingHumanOperations } from '../src/human/queue.js';
import { humanRulesSince } from '../src/human/rules.js';
import { carryHumanIntoContinuation } from '../src/human/continuation.js';
import { getDraw } from '../src/human/seats.js';
import { listFlags } from '../src/human/flags.js';
import { PRECISION } from '../src/core/constants.js';
import { getLatestBlock } from '../src/core/block.js';
import { addToFeePool } from '../src/core/fee-pool.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { fullGenesisParams } from '../src/node/genesis-config.js';
import { paramSince } from '../src/config/governance.js';
import { JURY_SEED_BLOCKS } from '../src/court/case-apply.js';

const DAY = 86_400;
const SALT = 'ab'.repeat(32);

function setParam(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare("INSERT OR REPLACE INTO protocol_params (key, value, updated_at, updated_by, signature) VALUES (?, ?, 0, 'test', NULL)").run(key, JSON.stringify(value));
}

function now(db: DatabaseSync): number {
  return getLatestBlock(db)!.timestamp;
}

/** A review of `name` drawn and scored by its seated miners with these scores. */
function reviewScored(net: HumanNetwork, db: DatabaseSync, name: string, scores: number[]): { panelId: string; seated: string[] } {
  commitHuman([db], { panel: [net.requestReview(db, name)] });
  const panelId = panelIdOf(db, net.id(name));
  waitForDraw([db]);
  const seated = seatedNames(net, db, panelId);
  commitHuman([db], { panel: seated.map((m, i) => net.score(db, m, panelId, scores[i])) });
  return { panelId, seated };
}

describe('proof of human: test cases and Tier 2', () => {
  function setup() {
    const net = makeHumanNetwork({ miners: 3, people: { maker: {}, fake: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    setParam(db, 'canary.makers', [net.id('maker')]);
    setParam(db, 'canary.window', 1);
    return { net, db };
  }

  it('grades every score a sealed fake applicant got: below the pass mark passes; the test account closes; a miner who failed it drops out of Tier 2', () => {
    const { net, db } = setup();
    commitHuman([db], { human: [net.sign<CanaryCommit>(db, 'maker', { type: 'canary_commit', commitHash: canaryCommitHash('fake', net.id('fake'), null, SALT) })] });
    const canaryId = (db.prepare('SELECT id FROM canaries').get() as { id: string }).id;
    const { seated } = reviewScored(net, db, 'fake', [20, 30, 90]);
    const reveal = net.sign<CanaryReveal>(db, 'maker', {
      type: 'canary_reveal', canaryId, kind: 'fake', subjectId: net.id('fake'), otherId: null, salt: SALT, subjectSignature: '', otherSignature: null,
    } as never);
    commitHuman([db], { human: [{ ...reveal, subjectSignature: net.cosign(db, 'fake', reveal) }] });

    const grades = db.prepare('SELECT miner_account_id AS m, passed FROM canary_grades ORDER BY miner_account_id').all() as Array<{ m: string; passed: number }>;
    assert.equal(grades.length, 3);
    const byScore = new Map(seated.map((m, i) => [m, [20, 30, 90][i]]));
    for (const g of grades) {
      const name = [...byScore.keys()].find((m) => net.id(m) === g.m)!;
      assert.equal(g.passed, byScore.get(name)! < 50 ? 1 : 0, `${name} scored ${byScore.get(name)}`);
    }
    assert.equal((db.prepare('SELECT is_active FROM accounts WHERE id = ?').get(net.id('fake')) as { is_active: number }).is_active, 0);

    const fooled = seated[2];
    const careful = seated[0];
    assert.equal(canaryRecord(db, net.id(fooled)).passing, false);
    assert.equal(canaryRecord(db, net.id(careful)).passing, true);
    // A Tier 2 miner who failed it is demoted, and told why.
    db.prepare('UPDATE miners SET tier = 2 WHERE id = ?').run(`miner-${fooled}`);
    const demoted = evaluateMinerTier(db, `miner-${fooled}`, now(db));
    assert.equal(demoted.newTier, 1);
    assert.match(demoted.reason, /passed 0 of its last 1 test cases/);
    assert.equal(evaluateMinerTier(db, `miner-${careful}`, now(db)).newTier, 2);
  });

  it('refuses a test case from someone not listed, a reveal that is not what was sealed, and a reveal the test account did not sign', () => {
    const { net, db } = setup();
    commitHuman([db], { human: [net.sign<CanaryCommit>(db, 'miner-1', { type: 'canary_commit', commitHash: canaryCommitHash('fake', net.id('fake'), null, SALT) })] });
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM canaries').get() as { c: number }).c, 0);
    commitHuman([db], { human: [net.sign<CanaryCommit>(db, 'maker', { type: 'canary_commit', commitHash: canaryCommitHash('fake', net.id('fake'), null, SALT) })] });
    const canaryId = (db.prepare('SELECT id FROM canaries').get() as { id: string }).id;
    const wrong = net.sign<CanaryReveal>(db, 'maker', {
      type: 'canary_reveal', canaryId, kind: 'real', subjectId: net.id('fake'), otherId: null, salt: SALT, subjectSignature: '', otherSignature: null,
    } as never);
    commitHuman([db], { human: [{ ...wrong, subjectSignature: net.cosign(db, 'fake', wrong) }] });
    assert.equal((db.prepare('SELECT status FROM canaries').get() as { status: string }).status, 'committed');
    const unsigned = net.sign<CanaryReveal>(db, 'maker', {
      type: 'canary_reveal', canaryId, kind: 'fake', subjectId: net.id('fake'), otherId: null, salt: SALT, subjectSignature: 'ab', otherSignature: null,
    } as never);
    assert.match(humanPayloadProblem(db, buildHumanPayload(db, { human: [unsigned] })) ?? '', /signature/i);
  });
});

describe('proof of human: two-key proofs', () => {
  function setup() {
    const net = makeHumanNetwork({ miners: 3, people: { older: {}, newer: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    switchToHumanRules([db]);
    // The newer account paid the older one 100 points.
    db.prepare(
      `INSERT INTO transactions (id, "from", "to", amount, fee, net_amount, point_type, is_in_person, memo, signature, timestamp, block_number)
       VALUES ('t-1', ?, ?, '10000000000', '0', '10000000000', 'active', 0, '', 'x', ?, 1)`,
    ).run(net.id('newer'), net.id('older'), now(db));
    return { net, db };
  }

  function proof(net: HumanNetwork, db: DatabaseSync, by: string, olderName: string, newerName: string): SameOwnerProof {
    const op = net.sign<SameOwnerProof>(db, by, { type: 'same_owner_proof', olderId: net.id(olderName), newerId: net.id(newerName), olderSignature: '', newerSignature: '' } as never);
    return { ...op, olderSignature: net.cosign(db, olderName, op), newerSignature: net.cosign(db, newerName, op) };
  }

  it('closes the newer account, burns what it paid the older, records the proof for the leak count, and pays no finder for a fresh account', () => {
    const { net, db } = setup();
    commitHuman([db], { human: [proof(net, db, 'miner-1', 'older', 'newer')] });
    assert.equal((db.prepare('SELECT is_active FROM accounts WHERE id = ?').get(net.id('newer')) as { is_active: number }).is_active, 0);
    assert.equal(balances(db, net.id('newer')).earned, 0n);
    assert.equal(balances(db, net.id('older')).earned, 9_900n * PRECISION);
    const row = db.prepare('SELECT clawback, prover_id FROM same_owner_proofs').get() as { clawback: string; prover_id: string };
    assert.equal(BigInt(row.clawback), 100n * PRECISION);
    assert.equal(leakReport(db).total, 1);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM findings').get() as { c: number }).c, 0);
  });

  it('pays a finder share, at most half the take-back, when the newer account had passed a review 90 days before', () => {
    const { net, db } = setup();
    db.prepare(
      `INSERT INTO verification_panels (id, account_id, status, created_at, completed_at, median_score, target_reviews, deadline, evidence_hashes, evidence_host)
       VALUES (?, ?, 'complete', ?, ?, 80, 3, NULL, NULL, NULL)`,
    ).run('p'.repeat(40), net.id('newer'), now(db) - 100 * DAY, now(db) - 95 * DAY);
    commitHuman([db], { human: [proof(net, db, 'miner-1', 'older', 'newer')] });
    const f = db.prepare('SELECT finder_id, cap FROM findings').get() as { finder_id: string; cap: string };
    assert.equal(f.finder_id, net.id('miner-1'));
    assert.equal(BigInt(f.cap), 50n * PRECISION);
  });

  it('refuses a proof that names the older account as the newer, one the newer did not sign, and one while an old court case holds the account', () => {
    const { net, db } = setup();
    commitHuman([db], { human: [proof(net, db, 'miner-1', 'newer', 'older')] });
    assert.equal(leakReport(db).total, 0);
    const half = { ...proof(net, db, 'miner-1', 'older', 'newer'), newerSignature: 'ab' };
    assert.match(humanPayloadProblem(db, buildHumanPayload(db, { human: [half] })) ?? '', /signature/i);
    db.prepare(
      `INSERT INTO court_cases (id, type, challenger_id, defendant_id, challenger_stake, challenger_stake_percent, status, filed_at, filed_height, arbitration_deadline)
       VALUES ('c1', 'not_human', ?, ?, '0', 10, 'voting', 0, 0, 0)`,
    ).run(net.id('miner-2'), net.id('older'));
    commitHuman([db], { human: [proof(net, db, 'miner-1', 'older', 'newer')] });
    assert.equal(leakReport(db).total, 0, 'waits for the court case');
  });
});

describe('proof of human: score hold and fade', () => {
  it('holds a score 180 days after the switch, then drops it 10 points every 30 days; a completed review starts a fresh hold', () => {
    const net = makeHumanNetwork({ miners: 1 });
    const db = openHumanNode(net);
    const id = net.id('miner-1');
    assert.equal(runScoreFade(db, now(db) + 400 * DAY, getLatestBlock(db)!.number), 0, 'nothing fades before the switch');
    switchToHumanRules([db]);
    const since = humanRulesSince(db)!;
    assert.equal(renewBy(db, id), since + 180 * DAY);
    runScoreFade(db, since + 179 * DAY, getLatestBlock(db)!.number);
    assert.equal(percentHuman(db, id), 100);
    runScoreFade(db, since + 181 * DAY, getLatestBlock(db)!.number);
    assert.equal(percentHuman(db, id), 90);
    runScoreFade(db, since + 200 * DAY, getLatestBlock(db)!.number);
    assert.equal(percentHuman(db, id), 90, 'one step per 30 days');
    assert.equal(nextFadeAt(db, id), since + 210 * DAY);
    runScoreFade(db, since + 211 * DAY, getLatestBlock(db)!.number);
    assert.equal(percentHuman(db, id), 80);
    db.prepare(
      `INSERT INTO verification_panels (id, account_id, status, created_at, completed_at, median_score, target_reviews, deadline, evidence_hashes, evidence_host)
       VALUES (?, ?, 'complete', ?, ?, 95, 3, NULL, NULL, NULL)`,
    ).run('q'.repeat(40), id, since + 212 * DAY, since + 212 * DAY);
    assert.equal(renewBy(db, id), since + 392 * DAY);
    runScoreFade(db, since + 300 * DAY, getLatestBlock(db)!.number);
    assert.equal(percentHuman(db, id), 80, 'held again');
  });
});

describe('proof of human: pay per check', () => {
  it('counts one ticket per check in the window, at most 5 a day, and draws the winner the same way every time', () => {
    const net = makeHumanNetwork({ miners: 2, people: { applicant: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const ts = now(db);
    const h = getLatestBlock(db)!.number;
    // One ticket per seat a miner acted on (a score or a meeting).
    const seat = db.prepare(
      `INSERT INTO review_seats (subject, seat, account_id, miner_id, status, seated_at, deadline, closed_at, done_height)
       VALUES (?, 0, ?, 'miner-miner-1', 'done', 0, 0, ?, ?)`,
    );
    for (let i = 0; i < 7; i++) seat.run(`a${i}`, net.id('miner-1'), ts - 3600 - i, h);
    seat.run('b0', net.id('miner-1'), ts - 2 * DAY, h);
    seat.run('old', net.id('miner-1'), ts - 40 * DAY, h);
    const m1 = { id: 'miner-miner-1', accountId: net.id('miner-1') };
    const m2 = { id: 'miner-miner-2', accountId: net.id('miner-2') };
    assert.equal(lotteryTickets(db, m1.accountId, ts, 1e9), 6, '5 capped on one day, 1 on another, none outside 30 days');
    assert.equal(lotteryTickets(db, m2.accountId, ts, 1e9), 0);
    assert.equal(lotteryWinnerByTickets(db, [m2, m1], 'seed', h + 2)?.id, m1.id, 'only a ticket holder can win');
    assert.equal(lotteryWinnerByTickets(db, [m2], 'seed', h + 2), null, 'no tickets, no winner');
  });

  it('takes the finder share off the top of the block fees and gives what finders leave to the miners', () => {
    const net = makeHumanNetwork({ miners: 1 });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    // The founders' computers make the blocks; here they are miners too, so fees have someone to go to.
    db.exec('UPDATE miners SET is_active = 1');
    db.prepare("INSERT INTO findings (id, kind, finder_id, settled_at, settled_height, cap, paid) VALUES (?, 'flag', ?, ?, 1, ?, '0')").run(
      'f'.repeat(40),
      net.id('miner-1'),
      now(db),
      (50n * PRECISION).toString(),
    );
    const total = () => (db.prepare('SELECT earned_balance FROM accounts').all() as Array<{ earned_balance: string }>).reduce((s, r) => s + BigInt(r.earned_balance), 0n);
    const before = total();
    const finder = balances(db, net.id('miner-1')).earned;
    addToFeePool(db, 1_000n * PRECISION);
    commitHuman([db]);
    assert.equal(balances(db, net.id('miner-1')).earned - finder >= 50n * PRECISION, true, 'the finder got its cap out of the 100-point finder share');
    assert.equal(total() - before, 1_000n * PRECISION, 'every fee point went somewhere, none was made');
  });
});

describe('proof of human: the queue', () => {
  it('admits a signed operation only after the switch, once, and leaves out of a block what cannot apply there', () => {
    const net = makeHumanNetwork({ miners: 2, people: { flagged: {} } });
    const db = openHumanNode(net);
    const flag = (by: string, label: string) => net.sign<FlagOpen>(db, by, { type: 'flag_open', targetId: net.id('flagged'), otherId: null, evidenceHash: evidence(label) });
    assert.equal(admitHumanOperation(db, flag('miner-1', 'a'), now(db) + 10).ok, false);
    switchToHumanRules([db]);
    const first = flag('miner-1', 'a');
    const r = admitHumanOperation(db, first, now(db) + 10);
    assert.deepEqual(r, { ok: true, fresh: true });
    assert.deepEqual(admitHumanOperation(db, first, now(db) + 10), { ok: true, fresh: false });
    assert.equal(admitHumanOperation(db, { ...first, evidenceHash: evidence('z') }, now(db) + 10).ok, false, 'a bad signature is refused');
    // A second flag on the same account fits on its own, but not in the same block as the first.
    const second = flag('miner-2', 'b');
    assert.equal(admitHumanOperation(db, second, now(db) + 10).ok, true);
    assert.equal(pendingHumanOperations(db).length, 2);
    const forBlock = humanOperationsForBlock(db, now(db) + 10, getLatestBlock(db)!.number + 1);
    assert.equal(forBlock.length, 1);
    commitHuman([db], { human: forBlock });
    assert.equal(listFlags(db).length, 1);
  });
});

describe('proof of human: the API', () => {
  it('serves the status, an account and its flags, and takes signed operations; refuses a bad one with the reason', async () => {
    resetRateLimits();
    const net = makeHumanNetwork({ miners: 2, people: { flagged: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const server = createServer(createApp(db));
    const port: number = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
    try {
      const get = async (path: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`);
        return { status: res.status, body: (await res.json()) as { success: boolean; data: Record<string, unknown>; error?: { code: string; message: string } } };
      };
      const post = async (op: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/v1/human/operations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op }) });
        return { status: res.status, body: (await res.json()) as { success: boolean; error?: { code: string; message: string } } };
      };
      const status = await get('/human/status');
      assert.equal(status.body.data.active, true);
      assert.equal((status.body.data.settings as Record<string, unknown>).flagDeposit, (4_320n * PRECISION).toString());

      const ts = Math.floor(Date.now() / 1000);
      const op = net.sign<FlagOpen>(db, 'miner-1', { type: 'flag_open', targetId: net.id('flagged'), otherId: null, evidenceHash: evidence('api'), timestamp: ts });
      assert.equal((await post(op)).status, 202);
      const bad = await post({ ...op, targetId: net.id('miner-1') });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error?.code, 'HUMAN_OPERATION_REFUSED');

      const acct = await get(`/human/accounts/${net.id('flagged')}`);
      assert.equal(acct.status, 200);
      assert.equal(acct.body.data.paused, null, 'nothing is paused until a block carries the flag');
      assert.equal((await get('/human/accounts/' + '0'.repeat(40))).status, 404);
      assert.equal((await get('/human/flags')).status, 200);
      assert.equal((await get('/human/flags/' + '0'.repeat(40))).status, 404);
      assert.equal((await get('/insights/leak')).status, 200);
    } finally {
      server.close();
    }
  });
});

describe('proof of human: late settings and chain restarts', () => {
  it('a new genesis lists none of the new settings, so a running network keeps its starting state; they read as their defaults', () => {
    const params = fullGenesisParams();
    for (const key of Object.keys(params)) assert.equal(paramSince(key), null, key);
    const net = makeHumanNetwork({ miners: 1 });
    const db = openHumanNode(net);
    assert.equal(db.prepare("SELECT 1 FROM protocol_params WHERE key = 'flag.deposit_points'").get(), undefined);
  });

  it('a continuation gives a waiting draw a fresh seed and an open flag a week to answer, moves every height, and drops queued operations', () => {
    const net = makeHumanNetwork({ miners: 3, people: { newcomer: { percentHuman: 0 }, flagged: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'newcomer')], human: [net.sign<FlagOpen>(db, 'miner-1', { type: 'flag_open', targetId: net.id('flagged'), otherId: null, evidenceHash: evidence('c') })] });
    const panelId = panelIdOf(db, net.id('newcomer'));
    advanceHuman([db], 2);
    admitHumanOperation(db, net.sign<FlagOpen>(db, 'miner-2', { type: 'flag_open', targetId: net.id('newcomer'), otherId: null, evidenceHash: evidence('d') }), now(db) + 10);
    const genesisTs = now(db) + 29 * DAY;
    const head = getLatestBlock(db)!.number;
    const poolBefore = getDraw(db, panelId)!.poolHeight;
    db.prepare("INSERT INTO review_seats (subject, seat, account_id, miner_id, status, seated_at, deadline, closed_at, done_height, verdict) VALUES ('t', 0, 'a', 'm', 'done', 0, 0, 0, ?, NULL)").run(head - 1);
    carryHumanIntoContinuation(db, head, genesisTs);
    assert.equal(getDraw(db, panelId)!.seedHeight, JURY_SEED_BLOCKS);
    assert.equal(getDraw(db, panelId)!.poolHeight, poolBefore - head, 'the pool height moves with the others');
    assert.equal(Number((db.prepare("SELECT done_height AS h FROM review_seats WHERE subject = 't'").get() as { h: number }).h), -1, 'so does a done seat (its lottery ticket)');
    assert.ok(listFlags(db)[0].respondBy >= genesisTs + 7 * DAY);
    assert.equal(pendingHumanOperations(db).length, 0);
  });
});
