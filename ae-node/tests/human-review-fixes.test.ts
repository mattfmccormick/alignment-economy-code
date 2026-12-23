// Proof of human, part 4: what the reviews of rules 2026-12-23.1 found, each
// with a test that the hole is closed and that the honest case still works
// (human/, verification/panel-operation.ts, core/consensus/param-change.ts,
// api/routes/verification.ts, api/routes/network.ts).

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
import { getFlag, listFlags, pausingFlag, type FlagRow } from '../src/human/flags.js';
import { drawSeedKnownBefore, getDraw, pairDraws, type DrawRow } from '../src/human/seats.js';
import {
  canaryCommitHash,
  humanOperationShapeProblem,
  type CanaryCommit,
  type CanaryReveal,
  type FlagOpen,
  type MeetingAttest,
  type RecheckRequest,
  type SameOwnerProof,
} from '../src/human/operations.js';
import { runScoreFade } from '../src/human/fade.js';
import { HUMAN_RULES, humanRulesSince } from '../src/human/rules.js';
import { lotteryTickets } from '../src/human/rewards.js';
import { courtHoldProblem } from '../src/human/close.js';
import { checkBlockContentIntegrity } from '../src/network/block-validator.js';
import { paramChangeProblem, type ParamChange } from '../src/core/consensus/param-change.js';
import { PRECISION } from '../src/core/constants.js';
import { getLatestBlock } from '../src/core/block.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { registerMiner } from '../src/mining/registration.js';
import { signPanelWithdraw } from '../src/verification/panel-operation.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';

const DAY = 86_400;
const DEPOSIT = 4_320n * PRECISION;
const SALT = 'cd'.repeat(32);

const now = (db: DatabaseSync): number => getLatestBlock(db)!.timestamp;
const count = (db: DatabaseSync, sql: string, ...args: Array<string | number>): number => Number((db.prepare(sql).get(...args) as { c: number }).c);

function setParam(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare("INSERT OR REPLACE INTO protocol_params (key, value, updated_at, updated_by, signature) VALUES (?, ?, 0, 'test', NULL)").run(key, JSON.stringify(value));
}

function flagOp(net: HumanNetwork, db: DatabaseSync, by: string, target: string, other: string | null = null, label = 'x'): FlagOpen {
  return net.sign<FlagOpen>(db, by, { type: 'flag_open', targetId: net.id(target), otherId: other ? net.id(other) : null, evidenceHash: evidence(label) });
}

function recheck(net: HumanNetwork, db: DatabaseSync, by: string, flagId: string): RecheckRequest {
  return net.sign<RecheckRequest>(db, by, { type: 'recheck_request', flagId });
}

function meet(net: HumanNetwork, db: DatabaseSync, miner: string, subject: string, person: string, timestamp: number): MeetingAttest {
  const op = net.sign<MeetingAttest>(db, miner, { type: 'meeting_attest', subject, personId: net.id(person), personSignature: '', timestamp } as never);
  return { ...op, personSignature: net.cosign(db, person, op) };
}

function proof(net: HumanNetwork, db: DatabaseSync, by: string, olderName: string, newerName: string): SameOwnerProof {
  const op = net.sign<SameOwnerProof>(db, by, { type: 'same_owner_proof', olderId: net.id(olderName), newerId: net.id(newerName), olderSignature: '', newerSignature: '' } as never);
  return { ...op, olderSignature: net.cosign(db, olderName, op), newerSignature: net.cosign(db, newerName, op) };
}

/** A payment row: `committed` as a block carries it, or one this computer alone still holds. */
function payment(db: DatabaseSync, id: string, from: string, to: string, points: bigint, pointType: 'active' | 'earned', ts: number, committed: boolean): void {
  db.prepare(
    `INSERT INTO transactions (id, "from", "to", amount, fee, net_amount, point_type, is_in_person, memo, signature, timestamp, block_number, applied)
     VALUES (?, ?, ?, ?, '0', ?, ?, 0, '', 'x', ?, ?, ?)`,
  ).run(id, from, to, (points * PRECISION).toString(), (points * PRECISION).toString(), pointType, ts, committed ? 1 : null, committed ? 1 : 0);
}

function onlyFlag(db: DatabaseSync): FlagRow {
  const all = listFlags(db);
  assert.equal(all.length, 1);
  return all[0];
}

/** A same-person flag on `first` and the newer `second`, its pair check asked for by `first` and drawn. */
function pairSetup(miners = 6) {
  const net = makeHumanNetwork({ miners, people: { first: {}, second: {} } });
  const nodes = [openHumanNode(net), openHumanNode(net)];
  for (const db of nodes) db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('second'));
  switchToHumanRules(nodes);
  commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'first', 'second')] });
  const f = onlyFlag(nodes[0]);
  commitHuman(nodes, { human: [recheck(net, nodes[0], 'first', f.id)] });
  waitForDraw(nodes);
  return { net, nodes, f, draws: pairOf(nodes[0], f.id) };
}

/** The newest pair check of a flag: [newer account's side, older account's side]. */
function pairOf(db: DatabaseSync, flagId: string): DrawRow[] {
  const r = db.prepare("SELECT subject FROM review_draws WHERE flag_id = ? AND kind = 'pair' ORDER BY seed_height DESC, subject LIMIT 1").get(flagId) as { subject: string };
  const f = getFlag(db, flagId)!;
  const draws = pairDraws(db, r.subject.split(':')[1]);
  return [...draws].sort((a, b) => (a.accountId === f.targetId ? -1 : b.accountId === f.targetId ? 1 : 0));
}

describe('review fixes: every computer agrees', () => {
  it('a payment one computer holds but no block carries changes neither a flag nor a two-key take-back; the next block applies on both', () => {
    const net = makeHumanNetwork({ miners: 3, people: { target: {}, older: {}, newer: {} } });
    const nodes = [openHumanNode(net), openHumanNode(net)];
    for (const db of nodes) db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    switchToHumanRules(nodes);
    // Only the second computer has seen these two payments; no block carries them.
    payment(nodes[1], 'wait-1', net.id('target'), net.id('miner-3'), 1n, 'active', now(nodes[1]), false);
    payment(nodes[1], 'wait-2', net.id('newer'), net.id('older'), 500n, 'earned', now(nodes[1]), false);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'target'), proof(net, nodes[0], 'miner-2', 'older', 'newer')] });
    assert.equal(getFlag(nodes[0], onlyFlag(nodes[0]).id)!.quiet, getFlag(nodes[1], onlyFlag(nodes[1]).id)!.quiet);
    assert.equal(onlyFlag(nodes[1]).quiet, true, 'a payment no block carries is not spending');
    const clawback = (db: DatabaseSync) => (db.prepare('SELECT clawback FROM same_owner_proofs').get() as { clawback: string }).clawback;
    assert.equal(clawback(nodes[0]), clawback(nodes[1]));
    assert.equal(clawback(nodes[1]), '0');
    assert.doesNotThrow(() => commitHuman(nodes), 'both computers reach the same state');
  });

  it('daily points paid by a standing order, or by a payment a block carried, count as spending', () => {
    const net = makeHumanNetwork({ miners: 3, people: { byOrder: {}, byPayment: {}, idle: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    db.prepare(
      `INSERT INTO standing_payments (id, order_id, day, from_id, to_id, amount, fee, net_amount, point_type, block_number, timestamp)
       VALUES ('s-1', 'o-1', 1, ?, ?, '100000000', '0', '100000000', 'active', 1, ?)`,
    ).run(net.id('byOrder'), net.id('miner-1'), now(db));
    payment(db, 'paid-1', net.id('byPayment'), net.id('miner-1'), 1n, 'active', now(db), true);
    commitHuman([db], {
      human: [flagOp(net, db, 'miner-1', 'byOrder', null, 'a'), flagOp(net, db, 'miner-2', 'byPayment', null, 'b'), flagOp(net, db, 'miner-3', 'idle', null, 'c')],
    });
    const quiet = new Map(listFlags(db).map((f) => [f.targetId, f.quiet]));
    assert.equal(quiet.get(net.id('byOrder')), false);
    assert.equal(quiet.get(net.id('byPayment')), false);
    assert.equal(quiet.get(net.id('idle')), true);
  });
});

describe('review fixes: the fade never stops the chain', () => {
  it('a computer on duty holds at 50 however long it goes without renewing; an account without one keeps fading', () => {
    const net = makeHumanNetwork({ miners: 1 });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const onDuty = (db.prepare('SELECT account_id FROM validators ORDER BY account_id LIMIT 1').get() as { account_id: string }).account_id;
    db.prepare('UPDATE validators SET present_since = 1 WHERE account_id = ?').run(onDuty);
    db.prepare("UPDATE accounts SET percent_human = 100, type = 'individual' WHERE id IN (?, ?)").run(onDuty, net.id('miner-1'));
    const since = humanRulesSince(db)!;
    for (let d = 181; d <= 421; d += 30) runScoreFade(db, since + d * DAY);
    assert.equal(percentHuman(db, net.id('miner-1')), 10, 'nine fades of 10 points');
    assert.equal(percentHuman(db, onDuty), 50, 'stops at the score that keeps it on duty');
  });
});

describe('review fixes: odd operations', () => {
  it('an operation named after a built-in object property is refused with a reason, never thrown', () => {
    for (const type of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      assert.match(humanOperationShapeProblem({ type }) ?? '', /unknown proof-of-human operation/);
    }
    const net = makeHumanNetwork({ miners: 1 });
    const db = openHumanNode(net);
    const payload = { ...buildHumanPayload(db), humanOperations: [{ type: 'toString' }] };
    let result: { valid: boolean } | undefined;
    assert.doesNotThrow(() => {
      result = checkBlockContentIntegrity(payload as never);
    });
    assert.equal(result!.valid, false);
    assert.equal(humanOperationShapeProblem({ type: 'flag_withdraw' })?.startsWith('missing field'), true, 'a real type still gets its fields checked');
  });
});

describe('review fixes: who is drawn', () => {
  it('on a small network a re-check still draws: the reviewers of the last review sit when nobody else is left', () => {
    const net = makeHumanNetwork({ miners: 4, people: { flagged: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'flagged')] });
    const first = panelIdOf(db, net.id('flagged'));
    waitForDraw([db]);
    const reviewers = seatedNames(net, db, first);
    commitHuman([db], { panel: reviewers.map((m) => net.score(db, m, first, 80)) });
    assert.equal(percentHuman(db, net.id('flagged')), 80);
    const flagger = net.miners.find((m) => !reviewers.includes(m))!;
    commitHuman([db], { human: [flagOp(net, db, flagger, 'flagged')] });
    const f = onlyFlag(db);
    advanceHuman([db], 1, 7 * DAY);
    commitHuman([db], { human: [recheck(net, db, 'flagged', f.id)] });
    waitForDraw([db]);
    const r = db.prepare("SELECT subject FROM review_draws WHERE flag_id = ? AND kind = 'recheck'").get(f.id) as { subject: string };
    assert.equal(getDraw(db, r.subject)!.size, 3, 'everyone left sits');
    assert.deepEqual([...seatedNames(net, db, r.subject)].sort(), [...reviewers].sort());
    assert.ok(!seatedNames(net, db, r.subject).includes(flagger), 'never the flagger');
  });

  it('miners who vouch for the person sit only when nobody else can; vouches the person made strike nobody', () => {
    const net = makeHumanNetwork({ miners: 6, people: { applicant: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    const vouch = db.prepare("INSERT INTO vouches (id, voucher_id, vouched_id, stake_amount, staked_percentage, is_active, created_at) VALUES (?, ?, ?, '0', 0, 1, 0)");
    for (const m of ['miner-2', 'miner-3', 'miner-4', 'miner-5']) vouch.run(`v-${m}`, net.id(m), net.id('applicant'));
    // The applicant vouches for miner-1 itself: that must not keep miner-1 away.
    vouch.run('v-own', net.id('applicant'), net.id('miner-1'));
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    const panelId = panelIdOf(db, net.id('applicant'));
    waitForDraw([db]);
    const seated = seatedNames(net, db, panelId);
    assert.equal(seated.length, 3);
    assert.ok(seated.includes('miner-1') && seated.includes('miner-6'), `the two who do not vouch sit first: ${seated.join(', ')}`);
  });

  it('a miner who joins after a check was asked for is not drawn for it', () => {
    const net = makeHumanNetwork({ miners: 2, people: { applicant: { percentHuman: 0 }, late: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    const panelId = panelIdOf(db, net.id('applicant'));
    registerMiner(db, net.id('late'), { id: 'miner-late', now: now(db) + 5 });
    waitForDraw([db]);
    const all = (db.prepare('SELECT account_id FROM review_seats WHERE subject = ?').all(panelId) as Array<{ account_id: string }>).map((r) => r.account_id);
    assert.equal(all.length, 2, 'the two miners who were there');
    assert.ok(!all.includes(net.id('late')));
  });
});

describe('review fixes: pair checks', () => {
  it('one miner per side and no alternates; a meeting closes the seat and a second one is refused', () => {
    const { net, nodes, draws } = pairSetup();
    for (const d of draws) assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM review_seats WHERE subject = ?', d.subject), 1);
    const [miner] = seatedNames(net, nodes[0], draws[0].subject);
    const t = now(nodes[0]) + 10;
    commitHuman(nodes, { human: [meet(net, nodes[0], miner, draws[0].subject, 'second', t)] });
    assert.equal((nodes[0].prepare('SELECT status FROM review_seats WHERE subject = ?').get(draws[0].subject) as { status: string }).status, 'done');
    commitHuman(nodes, { human: [meet(net, nodes[0], miner, draws[0].subject, 'second', t + 10)] });
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM meetings'), 1, 'one meeting per seat, so one ticket');
  });

  it('a seat nobody met is released, not missed: the miner is not set aside for a week', () => {
    const { nodes, draws } = pairSetup();
    advanceHuman(nodes, 1, 25 * 3600);
    for (const d of draws) {
      assert.equal((nodes[0].prepare('SELECT status FROM review_seats WHERE subject = ?').get(d.subject) as { status: string }).status, 'released');
    }
    assert.equal(count(nodes[0], "SELECT COUNT(*) AS c FROM review_seats WHERE status = 'missed'"), 0);
  });

  it('a meeting that reaches the chain more than 3 minutes after it was signed is refused; a fresh one counts', () => {
    const { net, nodes, draws } = pairSetup();
    const [miner] = seatedNames(net, nodes[0], draws[0].subject);
    const t = now(nodes[0]) + 10;
    commitHuman(nodes, { human: [meet(net, nodes[0], miner, draws[0].subject, 'second', t - 200)] });
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM meetings'), 0);
    commitHuman(nodes, { human: [meet(net, nodes[0], miner, draws[0].subject, 'second', t)] });
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM meetings'), 1);
  });

  it('the newer account came and the older never did: the older is paused instead with no finder share, and meeting together later clears both', () => {
    const { net, nodes, f, draws } = pairSetup();
    const [newerMiner] = seatedNames(net, nodes[0], draws[0].subject);
    commitHuman(nodes, { human: [meet(net, nodes[0], newerMiner, draws[0].subject, 'second', now(nodes[0]) + 10)] });
    advanceHuman(nodes, 1, 31 * DAY);
    const after = getFlag(nodes[1], f.id)!;
    assert.equal(after.status, 'failed');
    assert.equal(after.targetId, net.id('first'), 'the older account is the one paused now');
    assert.equal(pausingFlag(nodes[0], net.id('second')), null);
    assert.ok(pausingFlag(nodes[0], net.id('first')));
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n);
    assert.equal(balances(nodes[0], net.id('miner-1')).earned, 10_000n * PRECISION, 'the deposit went back');
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM findings'), 0);

    advanceHuman(nodes, 1, 15 * DAY);
    // The miners took part lately (only those who did are drawn).
    for (const db of nodes) db.prepare('UPDATE miners SET registered_at = ?').run(now(db));
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'second', f.id)] });
    waitForDraw(nodes);
    const again = pairOf(nodes[0], f.id);
    const [a] = seatedNames(net, nodes[0], again[0].subject);
    const [b] = seatedNames(net, nodes[0], again[1].subject);
    const t = now(nodes[0]) + 10;
    commitHuman(nodes, { human: [meet(net, nodes[0], a, again[0].subject, 'first', t), meet(net, nodes[0], b, again[1].subject, 'second', t + 5)] });
    assert.equal(getFlag(nodes[0], f.id)!.status, 'cleared');
    assert.equal(pausingFlag(nodes[0], net.id('first')), null);
  });
});

describe('review fixes: no re-rolling reviewers', () => {
  it('a flagged account that just finished a review waits a week before its re-check', () => {
    const net = makeHumanNetwork({ miners: 6, people: { flagged: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'flagged')] });
    const first = panelIdOf(db, net.id('flagged'));
    waitForDraw([db]);
    commitHuman([db], { panel: seatedNames(net, db, first).map((m) => net.score(db, m, first, 30)) });
    commitHuman([db], { human: [flagOp(net, db, 'miner-6', 'flagged')] });
    const f = onlyFlag(db);
    commitHuman([db], { human: [recheck(net, db, 'flagged', f.id)] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ?', f.id), 0, 'too soon after the review');
    advanceHuman([db], 1, 7 * DAY);
    commitHuman([db], { human: [recheck(net, db, 'flagged', f.id)] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ?', f.id), 1);
  });

  it('a new pair check of the same flag waits a week after the last one was drawn', () => {
    const { net, nodes, f } = pairSetup();
    advanceHuman(nodes, 1, 25 * 3600);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'first', f.id)] });
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ?', f.id), 2, 'refused: drawn a day ago');
    advanceHuman(nodes, 1, 6 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'first', f.id)] });
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ?', f.id), 4);
  });

  it('a review cannot be taken back in the block where its seed becomes known: the draw comes first', () => {
    const net = makeHumanNetwork({ miners: 6, people: { applicant: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    const panelId = panelIdOf(db, net.id('applicant'));
    for (let i = 0; i < 40 && !drawSeedKnownBefore(db, getDraw(db, panelId)!, getLatestBlock(db)!.number + 1); i++) advanceHuman([db], 1);
    assert.equal(getDraw(db, panelId)!.status, 'drawing', 'the seed is known, the draw not yet made');
    const withdraw = signPanelWithdraw({
      accountId: net.id('applicant'),
      panelId,
      timestamp: now(db) + 10,
      accountPrivateKey: net.person('applicant').privateKey,
      domain: chainDomain(db),
    });
    commitHuman([db], { panel: [withdraw] });
    assert.equal(getDraw(db, panelId)!.status, 'open');
    assert.equal((db.prepare('SELECT status FROM verification_panels WHERE id = ?').get(panelId) as { status: string }).status, 'pending');
  });
});

describe('review fixes: the lottery', () => {
  it("counts tickets from earlier blocks only, and one per pair-check seat however many meetings it holds", () => {
    const net = makeHumanNetwork({ miners: 1, people: { applicant: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const ts = now(db) + 10;
    const height = getLatestBlock(db)!.number + 1;
    db.prepare(
      `INSERT INTO verification_panels (id, account_id, status, created_at, completed_at, median_score, target_reviews, deadline, evidence_hashes, evidence_host)
       VALUES ('r', ?, 'complete', ?, ?, 60, 3, NULL, NULL, NULL)`,
    ).run(net.id('applicant'), ts, ts);
    const review = db.prepare("INSERT INTO panel_reviews (id, panel_id, miner_id, score, evidence_hash_of_review, submitted_at) VALUES (?, 'r', 'miner-miner-1', 60, 'e', ?)");
    review.run('earlier', ts - 100);
    review.run('this-block', ts);
    db.prepare(
      `INSERT INTO review_draws (subject, kind, account_id, flag_id, seed_height, opened_at, seat_hours, size, drawn_at, drawn_height, status)
       VALUES ('pair:c:a', 'pair', ?, 'f', 1, 0, 24, 1, 0, 1, 'open'), ('pair:d:a', 'pair', ?, 'f', 1, 0, 24, 1, 0, 1, 'open')`,
    ).run(net.id('applicant'), net.id('applicant'));
    const meeting = db.prepare('INSERT INTO meetings (id, subject, miner_account_id, person_id, met_at, height) VALUES (?, ?, ?, ?, ?, ?)');
    meeting.run('m1', 'pair:c:a', net.id('miner-1'), net.id('applicant'), ts - 50, height - 1);
    meeting.run('m2', 'pair:c:a', net.id('miner-1'), net.id('applicant'), ts - 40, height - 1);
    meeting.run('m3', 'pair:d:a', net.id('miner-1'), net.id('applicant'), ts - 5, height);
    const m = { id: 'miner-miner-1', accountId: net.id('miner-1') };
    assert.equal(lotteryTickets(db, m, ts, height), 2, 'the earlier score and one seat; not this block\'s score or meeting');
    assert.equal(lotteryTickets(db, m, ts + 10, height + 1), 4, 'the next block counts them');
  });
});

describe('review fixes: finder shares and who may flag', () => {
  it('a failed flag on an account with no passing score earns no finder share; on one with a passing score it does', () => {
    const net = makeHumanNetwork({ miners: 3, people: { low: { percentHuman: 30 }, high: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    payment(db, 'p-low', net.id('low'), net.id('miner-1'), 1n, 'active', now(db), true);
    payment(db, 'p-high', net.id('high'), net.id('miner-1'), 1n, 'active', now(db), true);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'low', null, 'l'), flagOp(net, db, 'miner-2', 'high', null, 'h')] });
    advanceHuman([db], 1, 31 * DAY);
    const byTarget = new Map(listFlags(db).map((f) => [f.targetId, f]));
    assert.equal(byTarget.get(net.id('low'))!.status, 'failed');
    assert.equal(byTarget.get(net.id('low'))!.targetScore, 30);
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', byTarget.get(net.id('low'))!.id), 0);
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', byTarget.get(net.id('high'))!.id), 1);
  });

  it('refuses a flag by an account a court case froze, and a flag on yourself; another may flag', () => {
    const net = makeHumanNetwork({ miners: 3, people: { target: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    db.prepare(
      `INSERT INTO court_cases (id, type, challenger_id, defendant_id, challenger_stake, challenger_stake_percent, status, filed_at, filed_height, arbitration_deadline)
       VALUES ('c1', 'not_human', ?, ?, '0', 10, 'voting', 0, 0, 0)`,
    ).run(net.id('miner-3'), net.id('miner-1'));
    assert.match(humanPayloadProblem(db, buildHumanPayload(db, { human: [flagOp(net, db, 'miner-2', 'miner-2', null, 'self')] })) ?? '', /cannot flag itself/);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'target', null, 'frozen')] });
    assert.equal(listFlags(db).length, 0);
    assert.equal(balances(db, net.id('miner-1')).locked, 0n, 'the frozen savings stayed put');
    commitHuman([db], { human: [flagOp(net, db, 'miner-2', 'target', null, 'ok')] });
    assert.equal(listFlags(db).length, 1);
  });
});

describe('review fixes: closing accounts', () => {
  it('a proven second account burns the deposits of flags it filed; a same-person flag naming it as the other account ends with the deposit back', () => {
    const net = makeHumanNetwork({ miners: 3, people: { older: {}, newer: {}, target: {}, newest: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    db.prepare('UPDATE accounts SET created_at = created_at + 200 WHERE id = ?').run(net.id('newest'));
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'newer', 'target', null, 'by-newer')] });
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'newest', 'newer', 'pair')] });
    const pair = listFlags(db).find((f) => f.kind === 'pair')!;
    assert.equal(pair.otherId, net.id('newer'));
    const targetBefore = balances(db, net.id('target')).earned;
    commitHuman([db], { human: [proof(net, db, 'miner-2', 'older', 'newer')] });
    const byNewer = listFlags(db).find((f) => f.flaggerId === net.id('newer'))!;
    assert.equal(byNewer.status, 'withdrawn');
    assert.equal(balances(db, net.id('target')).earned, targetBefore, 'not paid to the account it flagged');
    assert.equal(balances(db, net.id('newer')).locked, 0n, 'burned');
    assert.equal(getFlag(db, pair.id)!.status, 'withdrawn');
    assert.equal(balances(db, net.id('miner-1')).earned, 10_000n * PRECISION);
    assert.equal(balances(db, net.id('miner-1')).locked, 0n);
    assert.equal(pausingFlag(db, net.id('newest')), null);
  });

  it('an account in an old case\'s jury pool, or holding a juror escrow, cannot be closed yet; others can', () => {
    const net = makeHumanNetwork({ miners: 4 });
    const db = openHumanNode(net);
    db.prepare(
      `INSERT INTO court_cases (id, type, challenger_id, defendant_id, challenger_stake, challenger_stake_percent, status, filed_at, filed_height, arbitration_deadline)
       VALUES ('c1', 'not_human', ?, ?, '0', 10, 'jury_pending', 0, 0, 0)`,
    ).run(net.id('miner-1'), net.id('miner-2'));
    db.prepare("INSERT INTO court_jury_pool (case_id, round, juror_account_id, miner_id) VALUES ('c1', 0, ?, 'miner-miner-3')").run(net.id('miner-3'));
    db.prepare("INSERT INTO court_juror_escrow (account_id, stake, amount) VALUES (?, 's', '5')").run(net.id('miner-4'));
    assert.match(courtHoldProblem(db, net.id('miner-3')) ?? '', /court case/);
    assert.match(courtHoldProblem(db, net.id('miner-4')) ?? '', /court case/);
    db.prepare("UPDATE court_juror_escrow SET amount = '0'").run();
    assert.equal(courtHoldProblem(db, net.id('miner-4')), null);
  });
});

describe('review fixes: test cases', () => {
  it('a maker seals one test at a time, must open it within 60 days, and an account is graded by one test only', () => {
    const net = makeHumanNetwork({ miners: 2, people: { maker: {}, fake: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    setParam(db, 'canary.makers', [net.id('maker')]);
    const commit = (kind: 'fake' | 'real', salt: string) =>
      net.sign<CanaryCommit>(db, 'maker', { type: 'canary_commit', commitHash: canaryCommitHash(kind, net.id('fake'), null, salt) });
    const reveal = (canaryId: string, kind: 'fake' | 'real', salt: string): CanaryReveal => {
      const op = net.sign<CanaryReveal>(db, 'maker', {
        type: 'canary_reveal', canaryId, kind, subjectId: net.id('fake'), otherId: null, salt, subjectSignature: '', otherSignature: null,
      } as never);
      return { ...op, subjectSignature: net.cosign(db, 'fake', op) };
    };
    commitHuman([db], { human: [commit('fake', SALT)] });
    commitHuman([db], { human: [commit('real', 'ef'.repeat(32))] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM canaries'), 1, 'a second seal waits for the first');
    const first = (db.prepare('SELECT id FROM canaries').get() as { id: string }).id;
    advanceHuman([db], 1, 61 * DAY);
    commitHuman([db], { human: [reveal(first, 'fake', SALT)] });
    assert.equal((db.prepare('SELECT status FROM canaries WHERE id = ?').get(first) as { status: string }).status, 'expired');
    commitHuman([db], { human: [commit('fake', 'ef'.repeat(32))] });
    const second = (db.prepare("SELECT id FROM canaries WHERE status = 'committed'").get() as { id: string }).id;
    commitHuman([db], { human: [reveal(second, 'fake', 'ef'.repeat(32))] });
    assert.equal((db.prepare('SELECT status FROM canaries WHERE id = ?').get(second) as { status: string }).status, 'revealed');
    commitHuman([db], { human: [commit('real', '12'.repeat(32))] });
    const third = (db.prepare("SELECT id FROM canaries WHERE status = 'committed'").get() as { id: string }).id;
    commitHuman([db], { human: [reveal(third, 'real', '12'.repeat(32))] });
    assert.equal((db.prepare('SELECT status FROM canaries WHERE id = ?').get(third) as { status: string }).status, 'committed', 'the account is closed: no second grading');
  });
});

describe('review fixes: the switch block', () => {
  it('a new setting cannot change in the switch block itself, only from the block after', () => {
    const net = makeHumanNetwork({ miners: 1 });
    const db = openHumanNode(net);
    commitHuman([db], { rulesUpgrade: HUMAN_RULES });
    const switchHeight = getLatestBlock(db)!.number;
    const change: ParamChange = {
      proposalId: 'a'.repeat(32),
      key: 'flag.pass_mark',
      value: 60,
      previousValue: 50,
      expiresAtHeight: switchHeight + 10,
      approvals: [{ validatorAccountId: 'b'.repeat(40), signature: 'ab' }],
    };
    assert.match(paramChangeProblem(db, change, { blockHeight: switchHeight }) ?? '', /has not switched to yet/);
    assert.doesNotMatch(paramChangeProblem(db, change, { blockHeight: switchHeight + 1 }) ?? '', /has not switched to yet/);
  });
});

describe('review fixes: the apps', () => {
  it('a miner sees only the reviews it was drawn for, with its seat deadline; a block view lists proof-of-human operations', async () => {
    resetRateLimits();
    const net = makeHumanNetwork({ miners: 6, people: { applicant: { percentHuman: 0 }, target: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    const panelId = panelIdOf(db, net.id('applicant'));
    waitForDraw([db]);
    const seated = seatedNames(net, db, panelId);
    const unseated = net.miners.find((m) => (db.prepare('SELECT 1 FROM review_seats WHERE subject = ? AND account_id = ?').get(panelId, net.id(m)) === undefined))!;
    const flagBlock = commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'target')] });
    const server = createServer(createApp(db));
    const port: number = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
    try {
      const get = async (path: string) => ((await (await fetch(`http://127.0.0.1:${port}/api/v1${path}`)).json()) as { data: Record<string, unknown> }).data;
      const mine = (await get(`/verification/miners/${net.id(seated[0])}/assignments`)).assignments as Array<{ panelId: string; deadline: number }>;
      assert.equal(mine.length, 1);
      assert.equal(mine[0].panelId, panelId);
      const seat = db.prepare('SELECT deadline FROM review_seats WHERE subject = ? AND account_id = ?').get(panelId, net.id(seated[0])) as { deadline: number };
      assert.equal(mine[0].deadline, seat.deadline);
      assert.equal(((await get(`/verification/miners/${net.id(unseated)}/assignments`)).assignments as unknown[]).length, 0);
      const contents = await get(`/network/blocks/${flagBlock.number}/contents`);
      const ops = contents.operations as Array<{ kind: string; type: string }>;
      assert.ok(ops.some((o) => o.kind === 'human' && o.type === 'flag_open'));
    } finally {
      server.close();
    }
  });
});
