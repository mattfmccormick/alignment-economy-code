// Proof of human, part 4: what the reviews of rules 2026-12-23.1 found (and,
// under "second review", what the reviews of those fixes found), each with a
// test that the hole is closed and that the honest case still works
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
import { flagOpenProblem, flagRetryWaitSec, getFlag, listFlags, nextReviewAt, pausingFlag, type FlagRow } from '../src/human/flags.js';
import { assertHumanTables } from '../src/human/tables.js';
import { drawSeedKnownBefore, getDraw, liveSeat, pairDraws, type DrawRow } from '../src/human/seats.js';
import {
  canaryCommitHash,
  humanOperationShapeProblem,
  type CanaryCommit,
  type CanaryReveal,
  type FlagOpen,
  type FlagWithdraw,
  type MeetingAttest,
  type RecheckRequest,
  type SameOwnerProof,
} from '../src/human/operations.js';
import { runScoreFade } from '../src/human/fade.js';
import { HUMAN_RULES, humanRulesSince } from '../src/human/rules.js';
import { lotteryTickets, lotteryWinnerByTickets } from '../src/human/rewards.js';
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
  it('a computer that kept the record in the last 30 days holds its owner at 50, on duty at the fade or not; a miner with no working computer keeps fading', () => {
    const net = makeHumanNetwork({ miners: 1, people: { person: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const [onDuty, offLately, neverOn] = (db.prepare('SELECT account_id FROM validators ORDER BY account_id').all() as Array<{ account_id: string }>).map(
      (r) => r.account_id,
    );
    db.prepare("UPDATE accounts SET percent_human = 100, type = 'individual' WHERE id IN (?, ?, ?)").run(onDuty, offLately, neverOn);
    const h = getLatestBlock(db)!.number;
    db.prepare('UPDATE validators SET present_since = 1 WHERE account_id = ?').run(onDuty);
    // Off at every fade (restarted, updated, asleep), but on duty lately.
    db.prepare('UPDATE validators SET present_since = NULL, off_height = ? WHERE account_id = ?').run(h, offLately);
    db.prepare('UPDATE validators SET present_since = NULL, off_height = 0 WHERE account_id = ?').run(neverOn);
    const since = humanRulesSince(db)!;
    for (let d = 181; d <= 421; d += 30) runScoreFade(db, since + d * DAY, h + 10);
    assert.equal(percentHuman(db, net.id('person')), 10, 'nine fades of 10 points');
    assert.equal(percentHuman(db, onDuty), 50, 'stops at the score that keeps a computer on duty');
    assert.equal(percentHuman(db, offLately), 50, 'off duty at the fade, on duty lately: still held');
    assert.equal(percentHuman(db, neverOn), 10, 'a computer that never kept the record holds nothing');
    assert.equal(percentHuman(db, net.id('miner-1')), 10, 'signing up as a miner is free, so it holds nothing');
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

  it('a meeting that reaches the chain more than 10 minutes after it was signed is refused; one in a block stamped 5 minutes ahead counts', () => {
    const { net, nodes, draws } = pairSetup();
    const [miner] = seatedNames(net, nodes[0], draws[0].subject);
    const t = now(nodes[0]) + 10;
    commitHuman(nodes, { human: [meet(net, nodes[0], miner, draws[0].subject, 'second', t - 700)] });
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM meetings'), 0);
    const t2 = now(nodes[0]) + 300;
    commitHuman(nodes, { human: [meet(net, nodes[0], miner, draws[0].subject, 'second', t2 - 290)], advance: 300 });
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM meetings'), 1, 'signed just before a block made 5 minutes early');
  });

  it('the newer account came and the older did not: the older is paused once the check ends, no finder share; it frees itself alone; meeting together clears both', () => {
    const { net, nodes, f, draws } = pairSetup();
    const [newerMiner] = seatedNames(net, nodes[0], draws[0].subject);
    commitHuman(nodes, { human: [meet(net, nodes[0], newerMiner, draws[0].subject, 'second', now(nodes[0]) + 10)] });
    assert.ok(pausingFlag(nodes[0], net.id('second')), 'the older side still has a day to come');
    advanceHuman(nodes, 1, 25 * 3600);
    for (const db of nodes) {
      assert.equal(pausingFlag(db, net.id('second')), null, 'the newer came: free');
      assert.equal(pausingFlag(db, net.id('first'))?.id, f.id, 'the older did not: paused');
      assert.equal(getFlag(db, f.id)!.targetId, net.id('second'), 'the flag still names the newer as its target');
    }
    advanceHuman(nodes, 1, 30 * DAY);
    const after = getFlag(nodes[1], f.id)!;
    assert.equal(after.status, 'failed');
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n);
    assert.equal(balances(nodes[0], net.id('miner-1')).earned, 10_000n * PRECISION, 'the deposit went back');
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM findings'), 0, 'the older may only have been away: no finder share');

    // After the retry wait, the older asks, comes alone, and the newer stays away: the older is free, the newer paused.
    advanceHuman(nodes, 1, 15 * DAY);
    for (const db of nodes) db.prepare('UPDATE miners SET registered_at = ?').run(now(db));
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'first', f.id)] });
    waitForDraw(nodes);
    const alone = pairOf(nodes[0], f.id);
    const [olderMiner] = seatedNames(net, nodes[0], alone[1].subject);
    commitHuman(nodes, { human: [meet(net, nodes[0], olderMiner, alone[1].subject, 'first', now(nodes[0]) + 10)] });
    advanceHuman(nodes, 1, 25 * 3600);
    assert.equal(pausingFlag(nodes[0], net.id('first')), null, 'a way out it finished alone');
    assert.equal(pausingFlag(nodes[0], net.id('second'))?.id, f.id);

    // Then both come at the same moment: two people, both free.
    advanceHuman(nodes, 1, 15 * DAY);
    for (const db of nodes) db.prepare('UPDATE miners SET registered_at = ?').run(now(db));
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'second', f.id)] });
    waitForDraw(nodes);
    const again = pairOf(nodes[0], f.id);
    const [a] = seatedNames(net, nodes[0], again[0].subject);
    const [b] = seatedNames(net, nodes[0], again[1].subject);
    const t = now(nodes[0]) + 10;
    commitHuman(nodes, { human: [meet(net, nodes[0], a, again[0].subject, 'second', t), meet(net, nodes[0], b, again[1].subject, 'first', t + 5)] });
    assert.equal(getFlag(nodes[0], f.id)!.status, 'cleared');
    assert.equal(pausingFlag(nodes[0], net.id('first')), null);
    assert.equal(pausingFlag(nodes[0], net.id('second')), null);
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
  it('a block draws from tickets two blocks back: what the block before it carried, or how it was stamped, cannot change the winner', () => {
    const net = makeHumanNetwork({ miners: 2 });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const h = getLatestBlock(db)!.number;
    const at = (n: number) => (db.prepare('SELECT timestamp FROM blocks WHERE number = ?').get(n) as { timestamp: number }).timestamp;
    const seat = db.prepare(
      `INSERT INTO review_seats (subject, seat, account_id, miner_id, status, seated_at, deadline, closed_at, done_height)
       VALUES (?, 0, ?, ?, 'done', 0, 0, ?, ?)`,
    );
    const m1 = { id: 'miner-miner-1', accountId: net.id('miner-1') };
    const m2 = { id: 'miner-miner-2', accountId: net.id('miner-2') };
    // miner-1 acted in block h-1; miner-2 in block h, stamped (as its maker may) no later than its parent.
    seat.run('s1', m1.accountId, m1.id, at(h - 1), h - 1);
    seat.run('s2', m2.accountId, m2.id, at(h - 1) - 5, h);
    assert.equal(lotteryTickets(db, m2.accountId, at(h - 1), h - 1), 0, 'block h+1 does not count block h');
    for (const seed of ['a', 'b', 'c', 'd']) assert.equal(lotteryWinnerByTickets(db, [m1, m2], seed, h + 1)?.id, m1.id);
    assert.equal(lotteryTickets(db, m2.accountId, at(h), h), 1, 'block h+2 does');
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

/** Ends the open pair check: the seats of both sides run out. */
function endPairCheck(nodes: DatabaseSync[]): void {
  advanceHuman(nodes, 1, 25 * 3600);
}

const drawCount = (db: DatabaseSync, flagId: string): number => count(db, 'SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ?', flagId);

describe('second review: pair checks end, and who came decides the pause', () => {
  it('both came but not at the same moment: the check ends at once and pauses both; the deposit is not stuck; at the deadline the flag fails with a finder share', () => {
    const { net, nodes, f, draws } = pairSetup();
    const [newerMiner] = seatedNames(net, nodes[0], draws[0].subject);
    const [olderMiner] = seatedNames(net, nodes[0], draws[1].subject);
    commitHuman(nodes, { human: [meet(net, nodes[0], newerMiner, draws[0].subject, 'second', now(nodes[0]) + 10)] });
    advanceHuman(nodes, 1, 120);
    commitHuman(nodes, { human: [meet(net, nodes[0], olderMiner, draws[1].subject, 'first', now(nodes[0]) + 10)] });
    for (const db of nodes) {
      assert.equal(pausingFlag(db, net.id('second'))?.id, f.id);
      assert.equal(pausingFlag(db, net.id('first'))?.id, f.id, 'both came, two minutes apart: both paused');
      for (const d of draws) assert.equal(getDraw(db, d.subject)!.status, 'closed', 'the check is over');
    }
    // The next check can be asked for after the wait, not "already under way" for ever.
    advanceHuman(nodes, 1, 8 * DAY);
    for (const db of nodes) db.prepare('UPDATE miners SET registered_at = ?').run(now(db));
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'second', f.id)] });
    assert.equal(drawCount(nodes[0], f.id), 4);
    waitForDraw(nodes);
    endPairCheck(nodes);
    advanceHuman(nodes, 1, 25 * DAY);
    const after = getFlag(nodes[1], f.id)!;
    assert.equal(after.status, 'failed');
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n, 'the deposit went back');
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', f.id), 1, 'they looked like one person: a finder share');
    assert.ok(pausingFlag(nodes[0], net.id('first')) && pausingFlag(nodes[0], net.id('second')));
  });

  it('neither came: nothing moves; the newer stays paused and the older free', () => {
    const { net, nodes, f } = pairSetup();
    endPairCheck(nodes);
    assert.equal(pausingFlag(nodes[0], net.id('second'))?.id, f.id);
    assert.equal(pausingFlag(nodes[0], net.id('first')), null);
  });

  it('a same-person flag names two accounts with a passing score: a fresh account at 0% cannot be used to pause anyone', () => {
    const net = makeHumanNetwork({ miners: 3, people: { fresh: { percentHuman: 0 }, older: {}, newer: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id IN (?, ?)').run(net.id('fresh'), net.id('newer'));
    switchToHumanRules([db]);
    assert.match(flagOpenProblem(db, flagOp(net, db, 'miner-1', 'fresh', 'older'), now(db) + 10) ?? '', /below the pass mark/);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'fresh', 'older')] });
    assert.equal(listFlags(db).length, 0);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'newer', 'older')] });
    assert.equal(onlyFlag(db).targetId, net.id('newer'));
  });

  it('each check of one flag waits twice as long as the one before: 7 days, then 14', () => {
    const { net, nodes, f } = pairSetup();
    endPairCheck(nodes);
    advanceHuman(nodes, 1, 7 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'first', f.id)] });
    waitForDraw(nodes);
    assert.equal(drawCount(nodes[0], f.id), 4, 'the second check');
    endPairCheck(nodes);
    advanceHuman(nodes, 1, 8 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'first', f.id)] });
    assert.equal(drawCount(nodes[0], f.id), 4, 'refused: the third waits 14 days after the second was drawn');
    advanceHuman(nodes, 1, 6 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'first', f.id)] });
    assert.equal(drawCount(nodes[0], f.id), 6);
  });
});

describe('second review: who may be drawn is fixed when the check is asked for', () => {
  it('a vouch made, or an account closed, after the request does not change who is drawn; a drawn miner who closed since cannot act', () => {
    const net = makeHumanNetwork({ miners: 6, people: { applicant: { percentHuman: 0 }, second: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant'), net.requestReview(db, 'second')] });
    const panelId = panelIdOf(db, net.id('applicant'));
    const poolHeight = getDraw(db, panelId)!.poolHeight;
    assert.equal(getDraw(db, panelIdOf(db, net.id('second')))!.poolHeight, poolHeight, 'one pool for the block');
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM draw_pool WHERE pool_height = ?', poolHeight), 6, 'one row per miner, not per check');
    db.prepare("INSERT INTO vouches (id, voucher_id, vouched_id, stake_amount, staked_percentage, is_active, created_at) VALUES ('v-late', ?, ?, '0', 0, 1, 0)").run(
      net.id('miner-1'),
      net.id('applicant'),
    );
    db.prepare('UPDATE accounts SET is_active = 0 WHERE id = ?').run(net.id('miner-2'));
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM draw_strikes WHERE subject = ?', panelId), 0, 'nothing struck after the request');
    waitForDraw([db]);
    const seats = db.prepare('SELECT account_id, status FROM review_seats WHERE subject = ?').all(panelId) as Array<{ account_id: string; status: string }>;
    assert.equal(seats.length, 5, 'three seats and two alternates from the six fixed at the request');
    const closed = seats.find((x) => x.account_id === net.id('miner-2'));
    if (closed?.status === 'seated') assert.equal(liveSeat(db, panelId, net.id('miner-2'), now(db)), null, 'its seat runs out');
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM draw_pool'), 0, 'the pool goes once its checks are drawn');
  });

  it('a miner a failed flag paused when the check was asked for stays out, even if the flag is lifted before the draw', () => {
    const net = makeHumanNetwork({ miners: 6, people: { applicant: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    db.prepare(
      `INSERT INTO flags (id, kind, flagger_id, target_id, other_id, target_paused, other_paused, paid_to_target, evidence_hash, deposit, quiet,
                          target_score, status, opened_at, opened_height, respond_by, settled_at, settled_height, cleared_at, outcome)
       VALUES ('f-old', 'single', ?, ?, NULL, 1, 0, '0', 'e', '0', 0, 100, 'failed', 0, 0, 0, 0, 0, NULL, 'x')`,
    ).run(net.id('miner-5'), net.id('miner-6'));
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    const panelId = panelIdOf(db, net.id('applicant'));
    db.prepare("UPDATE flags SET status = 'withdrawn' WHERE id = 'f-old'").run();
    waitForDraw([db]);
    const drawn = (db.prepare('SELECT account_id FROM review_seats WHERE subject = ?').all(panelId) as Array<{ account_id: string }>).map((r) => r.account_id);
    assert.equal(drawn.length, 5);
    assert.ok(!drawn.includes(net.id('miner-6')));
  });

  it("the flagger's vouchers are not pushed back (a friendly flagger cannot move honest miners out of the way); the account's own vouchers are", () => {
    const net = makeHumanNetwork({ miners: 6, people: { flagger: {}, flagged: {} } });
    const db = openHumanNode(net);
    const vouch = db.prepare("INSERT INTO vouches (id, voucher_id, vouched_id, stake_amount, staked_percentage, is_active, created_at) VALUES (?, ?, ?, '0', 0, 1, 0)");
    for (const m of ['miner-1', 'miner-2']) vouch.run(`v-${m}`, net.id(m), net.id('flagger'));
    vouch.run('v-miner-3', net.id('miner-3'), net.id('flagged'));
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'flagger', 'flagged')] });
    const f = onlyFlag(db);
    commitHuman([db], { human: [recheck(net, db, 'flagged', f.id)] });
    const soft = (db.prepare('SELECT account_id FROM draw_strikes WHERE soft = 1').all() as Array<{ account_id: string }>).map((r) => r.account_id);
    assert.deepEqual(soft, [net.id('miner-3')]);
  });

  it('reviewers need 50, not the pass mark: a vote raising it to 70 still leaves a miner at 55 in the draw, and one at 45 out', () => {
    const net = makeHumanNetwork({ miners: 4, people: { applicant: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    setParam(db, 'flag.pass_mark', 70);
    db.prepare('UPDATE accounts SET percent_human = 55 WHERE id = ?').run(net.id('miner-3'));
    db.prepare('UPDATE accounts SET percent_human = 45 WHERE id = ?').run(net.id('miner-4'));
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    const pool = (db.prepare('SELECT account_id FROM draw_pool').all() as Array<{ account_id: string }>).map((r) => r.account_id);
    assert.ok(pool.includes(net.id('miner-3')));
    assert.ok(!pool.includes(net.id('miner-4')));
  });
});

describe('second review: taking a review back', () => {
  it('is refused in the block that may complete the seed (its maker knows it), and works before it', () => {
    const net = makeHumanNetwork({ miners: 6, people: { early: { percentHuman: 0 }, late: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const withdraw = (name: string, panelId: string) =>
      signPanelWithdraw({ accountId: net.id(name), panelId, timestamp: now(db) + 10, accountPrivateKey: net.person(name).privateKey, domain: chainDomain(db) });
    commitHuman([db], { panel: [net.requestReview(db, 'early'), net.requestReview(db, 'late')] });
    const early = panelIdOf(db, net.id('early'));
    const late = panelIdOf(db, net.id('late'));
    commitHuman([db], { panel: [withdraw('early', early)] });
    assert.equal((db.prepare('SELECT status FROM verification_panels WHERE id = ?').get(early) as { status: string }).status, 'withdrawn');
    const seedHeight = getDraw(db, late)!.seedHeight;
    while (getLatestBlock(db)!.number + 1 < seedHeight) advanceHuman([db], 1);
    assert.equal(drawSeedKnownBefore(db, getDraw(db, late)!, seedHeight), false, 'the seed is not known to everyone yet');
    commitHuman([db], { panel: [withdraw('late', late)] });
    assert.equal((db.prepare('SELECT status FROM verification_panels WHERE id = ?').get(late) as { status: string }).status, 'pending');
  });
});

describe('second review: one bad draw', () => {
  it('a draw that throws closes as though nobody could be drawn (no wait for the person); the other draws in the block go ahead', () => {
    const net = makeHumanNetwork({ miners: 6, people: { one: { percentHuman: 0 }, two: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'one'), net.requestReview(db, 'two')] });
    const one = panelIdOf(db, net.id('one'));
    const two = panelIdOf(db, net.id('two'));
    // A seat already in the way: drawing `one` fails on it.
    db.prepare("INSERT INTO review_seats (subject, seat, account_id, miner_id, status, seated_at, deadline, closed_at) VALUES (?, 0, 'x', 'x', 'released', NULL, NULL, 0)").run(one);
    waitForDraw([db]);
    assert.equal(getDraw(db, one)!.status, 'closed', 'closed, not tried again every block');
    assert.equal(getDraw(db, one)!.size, 0);
    assert.equal((db.prepare('SELECT status FROM verification_panels WHERE id = ?').get(one) as { status: string }).status, 'expired');
    assert.equal(getDraw(db, two)!.status, 'open');
    assert.equal(count(db, "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND status = 'seated'", two), 3);
    commitHuman([db], { panel: [net.requestReview(db, 'one')] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM verification_panels WHERE account_id = ?', net.id('one')), 2, 'nobody was drawn: no week-long wait');
  });
});

describe('second review: the two-key take-back', () => {
  it('counts a flag deposit the newer account paid the older (by taking back a flag on it) like a payment', () => {
    const net = makeHumanNetwork({ miners: 3, people: { older: {}, newer: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    switchToHumanRules([db]);
    payment(db, 'p1', net.id('newer'), net.id('older'), 10_000n, 'earned', now(db), true);
    payment(db, 'p2', net.id('older'), net.id('newer'), 4_320n, 'earned', now(db), true);
    commitHuman([db], { human: [flagOp(net, db, 'newer', 'older')] });
    const f = onlyFlag(db);
    commitHuman([db], { human: [net.sign<FlagWithdraw>(db, 'newer', { type: 'flag_withdraw', flagId: f.id })] });
    assert.equal(getFlag(db, f.id)!.paidToTarget, DEPOSIT);
    commitHuman([db], { human: [proof(net, db, 'miner-2', 'older', 'newer')] });
    const row = db.prepare('SELECT clawback FROM same_owner_proofs').get() as { clawback: string };
    assert.equal(BigInt(row.clawback), 10_000n * PRECISION, '10,000 + 4,320 from the newer, less the 4,320 back');
  });
});

describe('second review: closing a flagger', () => {
  it('leaves a flag it filed that already failed as it is: the account that failed stays paused', () => {
    const net = makeHumanNetwork({ miners: 3, people: { older: {}, flagger: {}, flagged: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('flagger'));
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'flagger', 'flagged')] });
    const f = onlyFlag(db);
    advanceHuman([db], 1, 31 * DAY);
    assert.equal(getFlag(db, f.id)!.status, 'failed');
    commitHuman([db], { human: [proof(net, db, 'miner-2', 'older', 'flagger')] });
    assert.equal(getFlag(db, f.id)!.status, 'failed');
    assert.equal(pausingFlag(db, net.id('flagged'))?.id, f.id);
  });
});

describe('second review: test cases', () => {
  it('grade only checks asked for after the test was sealed: a maker cannot see who sits first', () => {
    const net = makeHumanNetwork({ miners: 2, people: { maker: {}, fake: { percentHuman: 0 }, fake2: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    setParam(db, 'canary.makers', [net.id('maker')]);
    const reviewed = (name: string) => {
      commitHuman([db], { panel: [net.requestReview(db, name)] });
      const panelId = panelIdOf(db, net.id(name));
      waitForDraw([db]);
      commitHuman([db], { panel: seatedNames(net, db, panelId).map((m) => net.score(db, m, panelId, 80)) });
    };
    const seal = (name: string, salt: string) => {
      commitHuman([db], { human: [net.sign<CanaryCommit>(db, 'maker', { type: 'canary_commit', commitHash: canaryCommitHash('fake', net.id(name), null, salt) })] });
      return (db.prepare("SELECT id FROM canaries WHERE status = 'committed'").get() as { id: string }).id;
    };
    const open = (canaryId: string, name: string, salt: string) => {
      const op = net.sign<CanaryReveal>(db, 'maker', {
        type: 'canary_reveal', canaryId, kind: 'fake', subjectId: net.id(name), otherId: null, salt, subjectSignature: '', otherSignature: null,
      } as never);
      commitHuman([db], { human: [{ ...op, subjectSignature: net.cosign(db, name, op) }] });
    };
    reviewed('fake');
    const first = seal('fake', SALT);
    open(first, 'fake', SALT);
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM canary_grades WHERE canary_id = ?', first), 0, 'the review was asked for before the seal');
    const second = seal('fake2', 'ef'.repeat(32));
    advanceHuman([db], 1, 8 * DAY);
    reviewed('fake2');
    open(second, 'fake2', 'ef'.repeat(32));
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM canary_grades WHERE canary_id = ? AND passed = 0', second), 2, 'both scored a test fake 80: both fail it');
  });
});

describe('second review: letting a review run out', () => {
  it('starts the same week-long wait as finishing one', () => {
    const net = makeHumanNetwork({ miners: 6, people: { applicant: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    const panelId = panelIdOf(db, net.id('applicant'));
    waitForDraw([db]);
    const status = () => (db.prepare('SELECT status FROM verification_panels WHERE id = ?').get(panelId) as { status: string }).status;
    for (let i = 0; i < 20 && status() !== 'expired'; i++) advanceHuman([db], 1, 12 * 3600);
    assert.equal(status(), 'expired', 'every drawn miner missed');
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM verification_panels WHERE account_id = ?', net.id('applicant')), 1, 'too soon');
    advanceHuman([db], 1, 7 * DAY);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM verification_panels WHERE account_id = ?', net.id('applicant')), 2);
  });
});

describe('third review: who answers to a flag', () => {
  it('an account an open same-person flag names, even its free side, cannot be flagged again; once that flag failed and left it free, it can', () => {
    const net = makeHumanNetwork({ miners: 3, people: { older: {}, newer: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'newer', 'older')] });
    const f = onlyFlag(db);
    assert.equal(pausingFlag(db, net.id('older')), null, 'the older side is free');
    assert.match(flagOpenProblem(db, flagOp(net, db, 'miner-2', 'older', null, 'again'), now(db) + 10) ?? '', /already flagged/);
    db.prepare("UPDATE flags SET status = 'failed' WHERE id = ?").run(f.id);
    assert.equal(flagOpenProblem(db, flagOp(net, db, 'miner-2', 'older', null, 'again'), now(db) + 10), null);
    assert.match(flagOpenProblem(db, flagOp(net, db, 'miner-2', 'newer', null, 'again'), now(db) + 10) ?? '', /already flagged/, 'the failed flag still pauses the newer');
  });
});

describe('third review: no re-roll by taking a check back', () => {
  it('a review taken back before its draw starts the same week-long wait as one that ran', () => {
    const net = makeHumanNetwork({ miners: 6, people: { applicant: { percentHuman: 0 } } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    const panelId = panelIdOf(db, net.id('applicant'));
    const withdraw = signPanelWithdraw({
      accountId: net.id('applicant'), panelId, timestamp: now(db) + 10, accountPrivateKey: net.person('applicant').privateKey, domain: chainDomain(db),
    });
    commitHuman([db], { panel: [withdraw] });
    assert.equal((db.prepare('SELECT status FROM verification_panels WHERE id = ?').get(panelId) as { status: string }).status, 'withdrawn');
    assert.equal(nextReviewAt(db, net.id('applicant')), now(db) + 7 * DAY);
    advanceHuman([db], 1, 2 * 3600);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM verification_panels WHERE account_id = ?', net.id('applicant')), 1, 'not after the hour, as before');
    advanceHuman([db], 1, 7 * DAY);
    commitHuman([db], { panel: [net.requestReview(db, 'applicant')] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM verification_panels WHERE account_id = ?', net.id('applicant')), 2);
  });

  it('a re-check taken back before its draw still counts toward the flag\'s wait', () => {
    const net = makeHumanNetwork({ miners: 6, people: { flagged: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'miner-6', 'flagged')] });
    const f = onlyFlag(db);
    commitHuman([db], { human: [recheck(net, db, 'flagged', f.id)] });
    const panelId = panelIdOf(db, net.id('flagged'));
    const withdraw = signPanelWithdraw({
      accountId: net.id('flagged'), panelId, timestamp: now(db) + 10, accountPrivateKey: net.person('flagged').privateKey, domain: chainDomain(db),
    });
    commitHuman([db], { panel: [withdraw] });
    assert.equal(getDraw(db, panelId)!.status, 'closed');
    advanceHuman([db], 1, 2 * 3600);
    commitHuman([db], { human: [recheck(net, db, 'flagged', f.id)] });
    assert.equal(drawCount(db, f.id), 1, 'refused: the taken-back check counts');
    advanceHuman([db], 1, 7 * DAY);
    commitHuman([db], { human: [recheck(net, db, 'flagged', f.id)] });
    assert.equal(drawCount(db, f.id), 2);
  });
});

describe('third review: checks nobody could be drawn for', () => {
  it('do not lengthen the wait: with too few miners, the next pair check can be asked for at once', () => {
    const net = makeHumanNetwork({ miners: 2, people: { first: {}, second: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('second'));
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'second', 'first')] });
    const f = onlyFlag(db);
    commitHuman([db], { human: [recheck(net, db, 'first', f.id)] });
    waitForDraw([db]);
    const sizes = (db.prepare('SELECT size, status FROM review_draws WHERE flag_id = ?').all(f.id) as Array<{ size: number; status: string }>);
    assert.deepEqual(sizes.map((x) => [x.size, x.status]), [[0, 'closed'], [0, 'closed']], 'the flagger may not sit, so one miner is left for two sides');
    assert.equal(flagRetryWaitSec(db, getFlag(db, f.id)!), 7 * DAY, 'no check counted');
    commitHuman([db], { human: [recheck(net, db, 'first', f.id)] });
    assert.equal(drawCount(db, f.id), 4, 'asked again at once');
  });
});

describe('third review: one bad flag deadline', () => {
  it('a flag whose deadline throws is put off a day, behind the others; the rest settle', () => {
    const net = makeHumanNetwork({ miners: 3, people: { a: {}, b: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'a', null, 'fa'), flagOp(net, db, 'miner-2', 'b', null, 'fb')] });
    const bad = listFlags(db).find((x) => x.targetId === net.id('a'))!;
    const good = listFlags(db).find((x) => x.targetId === net.id('b'))!;
    db.exec(`CREATE TRIGGER zz_bad BEFORE UPDATE OF status ON flags WHEN NEW.id = '${bad.id}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    advanceHuman([db], 1, 31 * DAY);
    assert.equal(getFlag(db, good.id)!.status, 'failed');
    const after = getFlag(db, bad.id)!;
    assert.equal(after.status, 'open');
    assert.equal(after.respondBy, now(db) + DAY, 'tried again tomorrow');
    db.exec('DROP TRIGGER zz_bad');
    advanceHuman([db], 1, DAY + 10);
    assert.equal(getFlag(db, bad.id)!.status, 'failed');
  });
});

describe('third review: pair checks push nobody back', () => {
  it("the vouchers of either account may sit; only the flagger and the two accounts are left out", () => {
    const net = makeHumanNetwork({ miners: 6, people: { first: {}, second: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('second'));
    const vouch = db.prepare("INSERT INTO vouches (id, voucher_id, vouched_id, stake_amount, staked_percentage, is_active, created_at) VALUES (?, ?, ?, '0', 0, 1, 0)");
    for (const m of ['miner-2', 'miner-3', 'miner-4', 'miner-5']) vouch.run(`v-${m}`, net.id(m), net.id('first'));
    vouch.run('v-second', net.id('miner-6'), net.id('second'));
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'second', 'first')] });
    const f = onlyFlag(db);
    commitHuman([db], { human: [recheck(net, db, 'second', f.id)] });
    const strikes = db.prepare("SELECT account_id, soft FROM draw_strikes WHERE subject LIKE 'pair:%'").all() as Array<{ account_id: string; soft: number }>;
    assert.ok(strikes.every((x) => Number(x.soft) === 0), 'nobody sits last');
    assert.deepEqual([...new Set(strikes.map((x) => x.account_id))], [net.id('miner-1')], 'the flagger, the only miner of the three');
  });
});

describe('third review: an earlier test build', () => {
  it('a database whose proof-of-human tables are an earlier shape is refused at start; a current one is not', () => {
    const net = makeHumanNetwork({ miners: 1 });
    const db = openHumanNode(net);
    assert.doesNotThrow(() => assertHumanTables(db));
    db.exec('ALTER TABLE review_seats DROP COLUMN done_height');
    assert.throws(() => assertHumanTables(db), /earlier test build \(no done_height\)/);
  });
});
