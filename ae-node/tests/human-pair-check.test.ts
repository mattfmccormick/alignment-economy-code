// Pair checks (human/pair-check.ts, rules 2026-12-23.1): drawn miners each meet
// both accounts of a same-person flag, then say whether they are one person or
// two. Neither account can spoil the check: staying away only pauses itself.
// The fourth review's tests are at the end.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import {
  advanceHuman,
  balances,
  commitHuman,
  evidence,
  makeHumanNetwork,
  openHumanNode,
  seatedNames,
  switchToHumanRules,
  waitForDraw,
  type HumanNetwork,
} from './helpers/human-chain.js';
import { flagRetryWaitSec, getFlag, listFlags, pausingFlag, runningChecks, type FlagRow } from '../src/human/flags.js';
import { closeForGood, endHumanDuties } from '../src/human/close.js';
import { deactivateAccount } from '../src/core/account.js';
import { getDraw, SEAT_GRACE_SEC } from '../src/human/seats.js';
import {
  canaryCommitHash,
  humanOperationShapeProblem,
  type CanaryCommit,
  type CanaryReveal,
  type FlagOpen,
  type FlagWithdraw,
  type MeetingAttest,
  type PairVerdict,
  type RecheckRequest,
} from '../src/human/operations.js';
import { humanOperationProblem } from '../src/human/apply.js';
import { signPanelWithdraw } from '../src/verification/panel-operation.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { lotteryTickets } from '../src/human/rewards.js';
import { PRECISION } from '../src/core/constants.js';
import { getLatestBlock } from '../src/core/block.js';

const DAY = 86_400;
const DEPOSIT = 4_320n * PRECISION;
const now = (db: DatabaseSync): number => getLatestBlock(db)!.timestamp;
const count = (db: DatabaseSync, sql: string, ...args: Array<string | number>): number => Number((db.prepare(sql).get(...args) as { c: number }).c);

function flagOp(net: HumanNetwork, db: DatabaseSync, by: string, target: string, other: string, label = 'x'): FlagOpen {
  return net.sign<FlagOpen>(db, by, { type: 'flag_open', targetId: net.id(target), otherId: net.id(other), evidenceHash: evidence(label) });
}

function recheck(net: HumanNetwork, db: DatabaseSync, by: string, flagId: string): RecheckRequest {
  return net.sign<RecheckRequest>(db, by, { type: 'recheck_request', flagId });
}

function meet(net: HumanNetwork, db: DatabaseSync, miner: string, subject: string, person: string, timestamp = now(db) + 10): MeetingAttest {
  const op = net.sign<MeetingAttest>(db, miner, { type: 'meeting_attest', subject, personId: net.id(person), personSignature: '', timestamp } as never);
  return { ...op, personSignature: net.cosign(db, person, op) };
}

function answer(net: HumanNetwork, db: DatabaseSync, miner: string, subject: string, verdict: 'one' | 'two', timestamp = now(db) + 10): PairVerdict {
  return net.sign<PairVerdict>(db, miner, { type: 'pair_verdict', subject, verdict, timestamp });
}

/** Seated miners meet both accounts, then answer. */
function meetBothAndAnswer(net: HumanNetwork, nodes: DatabaseSync[], subject: string, miners: string[], verdict: 'one' | 'two'): void {
  for (const m of miners) commitHuman(nodes, { human: [meet(net, nodes[0], m, subject, 'newer'), meet(net, nodes[0], m, subject, 'older')] });
  for (const m of miners) commitHuman(nodes, { human: [answer(net, nodes[0], m, subject, verdict)] });
}

function onlyFlag(db: DatabaseSync): FlagRow {
  const all = listFlags(db);
  assert.equal(all.length, 1);
  return all[0];
}

/** A same-person flag by miner-1 on `older` and the newer `newer`, its pair check asked for by `asker` and drawn. */
function pairSetup(miners = 6, asker = 'newer') {
  const net = makeHumanNetwork({ miners, people: { older: {}, newer: {} } });
  const nodes = [openHumanNode(net), openHumanNode(net)];
  for (const db of nodes) db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
  switchToHumanRules(nodes);
  commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'older', 'newer')] });
  const f = onlyFlag(nodes[0]);
  commitHuman(nodes, { human: [recheck(net, nodes[0], asker, f.id)] });
  waitForDraw(nodes);
  return { net, nodes, f, subject: checkOf(nodes[0], f.id) };
}

/** The newest pair check of a flag. */
function checkOf(db: DatabaseSync, flagId: string): string {
  return (db.prepare("SELECT subject FROM review_draws WHERE flag_id = ? AND kind = 'pair' ORDER BY seed_height DESC, subject LIMIT 1").get(flagId) as { subject: string })
    .subject;
}

const seatStatus = (db: DatabaseSync, subject: string, accountId: string): string =>
  (db.prepare('SELECT status FROM review_seats WHERE subject = ? AND account_id = ?').get(subject, accountId) as { status: string }).status;

/** Past every seat's deadline and its grace. */
function endSeats(nodes: DatabaseSync[]): void {
  advanceHuman(nodes, 1, 72 * 3600 + SEAT_GRACE_SEC + 10);
}

describe('pair checks: the draw', () => {
  it('draws three miners and two alternates for both accounts, never the flagger or the two accounts', () => {
    const { net, nodes, f, subject } = pairSetup();
    assert.equal(f.targetId, net.id('newer'));
    assert.equal(f.otherId, net.id('older'));
    assert.ok(pausingFlag(nodes[0], net.id('newer')), 'the newer is paused to start with');
    assert.equal(pausingFlag(nodes[0], net.id('older')), null);
    assert.equal(count(nodes[0], "SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ? AND kind = 'pair'", f.id), 1, 'one draw for both accounts');
    assert.equal(getDraw(nodes[0], subject)!.size, 3);
    const seats = nodes[0].prepare('SELECT account_id, status FROM review_seats WHERE subject = ? ORDER BY seat').all(subject) as Array<{ account_id: string; status: string }>;
    assert.deepEqual(seats.map((s) => s.status), ['seated', 'seated', 'seated', 'waiting', 'waiting']);
    assert.ok(!seats.some((s) => [net.id('miner-1'), net.id('older'), net.id('newer')].includes(s.account_id)));
  });
});

describe('pair checks: the answer', () => {
  it('two of three saying two people clears the pair at once: the pause lifts, half the deposit goes to the paused account, and the pair cannot be flagged as one again', () => {
    const { net, nodes, f, subject } = pairSetup();
    const seated = seatedNames(net, nodes[0], subject);
    meetBothAndAnswer(net, nodes, subject, seated.slice(0, 2), 'two');
    for (const db of nodes) {
      const after = getFlag(db, f.id)!;
      assert.equal(after.status, 'passed');
      assert.match(after.outcome ?? '', /two people, said 2 of 3/);
      assert.equal(pausingFlag(db, net.id('newer')), null);
      assert.equal(getDraw(db, subject)!.status, 'closed');
      assert.equal(seatStatus(db, subject, net.id(seated[2])), 'released', 'the third was not needed');
    }
    assert.equal(balances(nodes[0], net.id('newer')).earned, 10_000n * PRECISION + DEPOSIT / 2n, 'half to the paused account');
    assert.equal(balances(nodes[0], net.id('older')).earned, 10_000n * PRECISION);
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n, 'the other half burned');
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM pair_clearances'), 1);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-2', 'older', 'newer', 'again')] });
    assert.equal(listFlags(nodes[0]).length, 1, 'a cleared pair cannot be flagged as one again for now');
    assert.equal(lotteryTickets(nodes[0], net.id(seated[0]), now(nodes[0]), 1e9), 1, 'an answer is a lottery ticket');
  });

  it('two of three saying one person fails the flag at once: the newer stays paused, the older is free, and the flagger gets the deposit back with a finder share', () => {
    const { net, nodes, f, subject } = pairSetup();
    meetBothAndAnswer(net, nodes, subject, seatedNames(net, nodes[0], subject).slice(0, 2), 'one');
    for (const db of nodes) {
      const after = getFlag(db, f.id)!;
      assert.equal(after.status, 'failed');
      assert.match(after.outcome ?? '', /one person, said 2 of 3/);
      assert.equal(pausingFlag(db, net.id('newer'))?.id, f.id);
      assert.equal(pausingFlag(db, net.id('older')), null);
    }
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n);
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', f.id), 1);
  });

  it('one answer each way waits for the third; the third decides', () => {
    const { net, nodes, f, subject } = pairSetup();
    const [a, b, c] = seatedNames(net, nodes[0], subject);
    meetBothAndAnswer(net, nodes, subject, [a], 'one');
    meetBothAndAnswer(net, nodes, subject, [b], 'two');
    assert.equal(getFlag(nodes[0], f.id)!.status, 'open');
    meetBothAndAnswer(net, nodes, subject, [c], 'two');
    assert.equal(getFlag(nodes[0], f.id)!.status, 'passed');
  });

  it('a miner answers only after meeting both accounts, once; a miner with no seat cannot meet or answer', () => {
    const { net, nodes, subject } = pairSetup(8);
    const [a] = seatedNames(net, nodes[0], subject);
    commitHuman(nodes, { human: [meet(net, nodes[0], a, subject, 'newer')] });
    assert.match(humanOperationProblem(nodes[0], answer(net, nodes[0], a, subject, 'two'), now(nodes[0]) + 10) ?? '', /meet both accounts/);
    commitHuman(nodes, { human: [answer(net, nodes[0], a, subject, 'two')] });
    assert.equal(seatStatus(nodes[0], subject, net.id(a)), 'seated', 'refused');
    assert.match(humanOperationProblem(nodes[0], meet(net, nodes[0], a, subject, 'newer'), now(nodes[0]) + 10) ?? '', /already recorded a meeting with this person/);
    commitHuman(nodes, { human: [meet(net, nodes[0], a, subject, 'older')] });
    commitHuman(nodes, { human: [answer(net, nodes[0], a, subject, 'two')] });
    assert.equal(seatStatus(nodes[0], subject, net.id(a)), 'done');
    assert.match(humanOperationProblem(nodes[0], answer(net, nodes[0], a, subject, 'one'), now(nodes[0]) + 10) ?? '', /do not hold a seat/);
    const outsider = net.miners.find((m) => m !== 'miner-1' && count(nodes[0], 'SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND account_id = ?', subject, net.id(m)) === 0)!;
    assert.match(humanOperationProblem(nodes[0], meet(net, nodes[0], outsider, subject, 'newer'), now(nodes[0]) + 10) ?? '', /do not hold a seat/);
    assert.match(humanOperationProblem(nodes[0], meet(net, nodes[0], a, subject, 'miner-2'), now(nodes[0]) + 10) ?? '', /not one this check is for/);
  });

  it('refuses a meeting the person did not countersign, and an answer that is not one or two', () => {
    const { net, nodes, subject } = pairSetup();
    const [a] = seatedNames(net, nodes[0], subject);
    const unsigned = net.sign<MeetingAttest>(nodes[0], a, { type: 'meeting_attest', subject, personId: net.id('newer'), personSignature: 'ab', timestamp: now(nodes[0]) + 10 } as never);
    assert.throws(() => commitHuman(nodes, { human: [unsigned] }), /signature/i);
    assert.equal(humanOperationShapeProblem({ ...answer(net, nodes[0], a, subject, 'two'), verdict: 'maybe' }), 'verdict must be one or two');
    assert.equal(humanOperationShapeProblem({ ...answer(net, nodes[0], a, subject, 'two'), subject: `pair:${subject}:${net.id('newer')}` }), 'subject must name a pair check');
  });

  it('an answer signed before the deadline counts in a block stamped up to 10 minutes after it; one signed after does not', () => {
    const { net, nodes, subject } = pairSetup();
    const [a, b] = seatedNames(net, nodes[0], subject);
    for (const m of [a, b]) commitHuman(nodes, { human: [meet(net, nodes[0], m, subject, 'newer'), meet(net, nodes[0], m, subject, 'older')] });
    const deadline = (nodes[0].prepare('SELECT deadline FROM review_seats WHERE subject = ? AND account_id = ?').get(subject, net.id(a)) as { deadline: number }).deadline;
    advanceHuman(nodes, 1, deadline - now(nodes[0]) - 5);
    // The next block is stamped 5 minutes after the deadline.
    const late = deadline + 300;
    const inTime = answer(net, nodes[0], a, subject, 'two', deadline - 2);
    const tooLate = answer(net, nodes[0], b, subject, 'two', deadline + 1);
    commitHuman(nodes, { human: [inTime, tooLate], advance: late - now(nodes[0]) });
    assert.equal(seatStatus(nodes[0], subject, net.id(a)), 'done');
    assert.equal(seatStatus(nodes[0], subject, net.id(b)), 'seated', 'signed after its deadline');
  });
});

describe('pair checks: nobody can spoil one', () => {
  it('an account that stays away from every miner pauses itself and frees the other; no alternate sits for it; the flag then fails with no finder share', () => {
    const { net, nodes, f, subject } = pairSetup();
    for (const m of seatedNames(net, nodes[0], subject)) commitHuman(nodes, { human: [meet(net, nodes[0], m, subject, 'newer')] });
    endSeats(nodes);
    for (const db of nodes) {
      assert.equal(pausingFlag(db, net.id('newer')), null, 'came to every miner: free');
      assert.equal(pausingFlag(db, net.id('older'))?.id, f.id, 'stayed away: paused');
      assert.equal(getDraw(db, subject)!.status, 'closed');
      assert.equal(count(db, "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND seated_at IS NOT NULL", subject), 3, 'no alternate sat');
      assert.equal(count(db, "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND status = 'missed'", subject), 0, 'no miner is blamed');
    }
    advanceHuman(nodes, 1, 30 * DAY);
    assert.equal(getFlag(nodes[1], f.id)!.status, 'failed');
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n, 'the deposit went back');
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM findings'), 0, 'the older only stayed away: no finder share');
    assert.equal(pausingFlag(nodes[0], net.id('older'))?.id, f.id);
  });

  it('an account that meets one miner only cannot stop the others from counting against it', () => {
    const { net, nodes, f, subject } = pairSetup();
    const [a, b, c] = seatedNames(net, nodes[0], subject);
    meetBothAndAnswer(net, nodes, subject, [a], 'two');
    for (const m of [b, c]) commitHuman(nodes, { human: [meet(net, nodes[0], m, subject, 'newer')] });
    endSeats(nodes);
    assert.equal(getFlag(nodes[0], f.id)!.status, 'open', 'one answer is no majority');
    assert.equal(pausingFlag(nodes[0], net.id('newer')), null);
    assert.equal(pausingFlag(nodes[0], net.id('older'))?.id, f.id);
  });

  it('a paused account frees itself alone the same way, and an answer still beats who came', () => {
    const { net, nodes, f, subject } = pairSetup();
    for (const m of seatedNames(net, nodes[0], subject)) commitHuman(nodes, { human: [meet(net, nodes[0], m, subject, 'newer')] });
    endSeats(nodes);
    assert.equal(pausingFlag(nodes[0], net.id('older'))?.id, f.id, 'the older stayed away');
    // The older asks after the wait and comes to every miner; now the newer stays away.
    advanceHuman(nodes, 1, 8 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'older', f.id)] });
    waitForDraw(nodes);
    const second = checkOf(nodes[0], f.id);
    for (const m of seatedNames(net, nodes[0], second)) commitHuman(nodes, { human: [meet(net, nodes[0], m, second, 'older')] });
    endSeats(nodes);
    assert.equal(pausingFlag(nodes[0], net.id('older')), null, 'a way out it finished alone');
    assert.equal(pausingFlag(nodes[0], net.id('newer'))?.id, f.id);
    // The third check: both come, and two say one person.
    advanceHuman(nodes, 1, 12 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'newer', f.id)] });
    waitForDraw(nodes);
    const third = checkOf(nodes[0], f.id);
    meetBothAndAnswer(net, nodes, third, seatedNames(net, nodes[0], third).slice(0, 2), 'one');
    assert.equal(getFlag(nodes[0], f.id)!.status, 'failed');
    assert.equal(pausingFlag(nodes[0], net.id('newer'))?.id, f.id);
    assert.equal(pausingFlag(nodes[0], net.id('older')), null);
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', f.id), 1, 'found to be one person: a finder share');
  });

  it('nobody came: nothing moves; the newer stays paused and the older free, no miner is blamed, and no alternate sits', () => {
    const { net, nodes, f, subject } = pairSetup();
    endSeats(nodes);
    assert.equal(pausingFlag(nodes[0], net.id('newer'))?.id, f.id);
    assert.equal(pausingFlag(nodes[0], net.id('older')), null);
    assert.equal(count(nodes[0], "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND status = 'missed'", subject), 0);
    assert.equal(count(nodes[0], "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND seated_at IS NOT NULL", subject), 3, 'an account cannot skip the drawn miners to reach the alternates');
    assert.equal(getDraw(nodes[0], subject)!.status, 'closed');
  });
});

describe('pair checks: seats', () => {
  it('a miner who met both and did not answer missed its seat: an alternate sits and the miner sits out a week', () => {
    const { net, nodes, subject } = pairSetup();
    const [a] = seatedNames(net, nodes[0], subject);
    commitHuman(nodes, { human: [meet(net, nodes[0], a, subject, 'newer'), meet(net, nodes[0], a, subject, 'older')] });
    endSeats(nodes);
    assert.equal(seatStatus(nodes[0], subject, net.id(a)), 'missed');
    assert.ok(count(nodes[0], "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND seat >= 3 AND status = 'seated'", subject) >= 1);
  });
});

describe('pair checks: waits', () => {
  it('each check of one flag waits twice as long as the one before: 7 days, then 14', () => {
    const { net, nodes, f } = pairSetup();
    const draws = () => count(nodes[0], 'SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ?', f.id);
    endSeats(nodes);
    endSeats(nodes);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'newer', f.id)] });
    assert.equal(draws(), 1, 'refused: the second waits 7 days');
    advanceHuman(nodes, 1, 2 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'newer', f.id)] });
    waitForDraw(nodes);
    assert.equal(draws(), 2, 'the second check');
    endSeats(nodes);
    endSeats(nodes);
    advanceHuman(nodes, 1, 6 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'newer', f.id)] });
    assert.equal(draws(), 2, 'refused: the third waits 14 days after the second was asked for');
    advanceHuman(nodes, 1, 3 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'newer', f.id)] });
    assert.equal(draws(), 3);
  });
});

describe('pair checks: test cases', () => {
  it('a maker\'s two accounts are one person: miners who answer one pass the test, one who answers two fails it', () => {
    const net = makeHumanNetwork({ miners: 6, people: { maker: {}, twin: {} } });
    const nodes = [openHumanNode(net)];
    const db = nodes[0];
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('twin'));
    switchToHumanRules(nodes);
    db.prepare("INSERT OR REPLACE INTO protocol_params (key, value, updated_at, updated_by, signature) VALUES ('canary.makers', ?, 0, 'test', NULL)").run(
      JSON.stringify([net.id('maker')]),
    );
    const salt = 'ab'.repeat(32);
    commitHuman(nodes, { human: [net.sign<CanaryCommit>(db, 'maker', { type: 'canary_commit', commitHash: canaryCommitHash('pair', net.id('maker'), net.id('twin'), salt) })] });
    const canaryId = (db.prepare("SELECT id FROM canaries WHERE status = 'committed'").get() as { id: string }).id;
    commitHuman(nodes, { human: [net.sign<FlagOpen>(db, 'miner-1', { type: 'flag_open', targetId: net.id('maker'), otherId: net.id('twin'), evidenceHash: evidence('t') })] });
    const f = onlyFlag(db);
    commitHuman(nodes, { human: [recheck(net, db, 'twin', f.id)] });
    waitForDraw(nodes);
    const subject = checkOf(db, f.id);
    const [a, b, c] = seatedNames(net, db, subject);
    const both = (m: string) => commitHuman(nodes, { human: [meet(net, db, m, subject, 'twin'), meet(net, db, m, subject, 'maker')] });
    for (const m of [a, b, c]) both(m);
    commitHuman(nodes, { human: [answer(net, db, a, subject, 'two'), answer(net, db, b, subject, 'one')] });
    commitHuman(nodes, { human: [answer(net, db, c, subject, 'one')] });
    const op = net.sign<CanaryReveal>(db, 'maker', {
      type: 'canary_reveal', canaryId, kind: 'pair', subjectId: net.id('maker'), otherId: net.id('twin'), salt, subjectSignature: '', otherSignature: '',
    } as never);
    commitHuman(nodes, { human: [{ ...op, subjectSignature: net.cosign(db, 'maker', op), otherSignature: net.cosign(db, 'twin', op) }] });
    const grades = db.prepare('SELECT miner_account_id AS m, passed FROM canary_grades WHERE canary_id = ? ORDER BY m').all(canaryId) as Array<{ m: string; passed: number }>;
    const byMiner = new Map(grades.map((g) => [g.m, Number(g.passed)]));
    assert.equal(grades.length, 3);
    assert.equal(byMiner.get(net.id(a)), 0);
    assert.equal(byMiner.get(net.id(b)), 1);
    assert.equal(byMiner.get(net.id(c)), 1);
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings WHERE id = ? AND cap = paid', f.id), 1, 'flagging a test pair stops paying once it is revealed');
  });
});

describe('fourth review: pair checks', () => {
  it('only the paused account can ask for a pair check: the free one cannot pick the times the other must come', () => {
    const net = makeHumanNetwork({ miners: 6, people: { older: {}, newer: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    switchToHumanRules([db]);
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'older', 'newer')] });
    const f = onlyFlag(db);
    assert.match(humanOperationProblem(db, recheck(net, db, 'older', f.id), now(db) + 10) ?? '', /only the account this flag pauses/);
    commitHuman([db], { human: [recheck(net, db, 'older', f.id)] });
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ?', f.id), 0);
    advanceHuman([db], 1, 31 * DAY);
    assert.equal(getFlag(db, f.id)!.status, 'failed');
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings'), 0, 'no finder share at the deadline of a same-person flag');
  });

  it('once a check is asked for, a flag cannot be taken back, so nobody starts over after seeing who was drawn', () => {
    const { net, nodes, f, subject } = pairSetup();
    const back = () => net.sign<FlagWithdraw>(nodes[0], 'miner-1', { type: 'flag_withdraw', flagId: f.id });
    assert.match(humanOperationProblem(nodes[0], back(), now(nodes[0]) + 10) ?? '', /can no longer be taken back/);
    endSeats(nodes);
    assert.equal(getDraw(nodes[0], subject)!.status, 'closed');
    assert.match(humanOperationProblem(nodes[0], back(), now(nodes[0]) + 10) ?? '', /can no longer be taken back/, 'not after it ends either');
    commitHuman(nodes, { human: [back()] });
    assert.equal(getFlag(nodes[0], f.id)!.status, 'open');
  });

  it('each account waits only after the checks it asked for: one caught out once asks at once, one fishing waits longer each time', () => {
    // The newer asks and comes; the older misses it and is paused.
    const { net, nodes, f, subject } = pairSetup();
    for (const m of seatedNames(net, nodes[0], subject)) commitHuman(nodes, { human: [meet(net, nodes[0], m, subject, 'newer')] });
    endSeats(nodes);
    assert.equal(pausingFlag(nodes[0], net.id('older'))?.id, f.id);
    // The older has asked for nothing yet: it asks at once, comes, and the newer stays away.
    assert.equal(humanOperationProblem(nodes[0], recheck(net, nodes[0], 'older', f.id), now(nodes[0]) + 10), null);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'older', f.id)] });
    waitForDraw(nodes);
    const second = checkOf(nodes[0], f.id);
    for (const m of seatedNames(net, nodes[0], second)) commitHuman(nodes, { human: [meet(net, nodes[0], m, second, 'older')] });
    endSeats(nodes);
    assert.equal(pausingFlag(nodes[0], net.id('older')), null, 'it came to its own check: free again');
    // The newer asked once already: it waits 7 days from that, then 14 after its next.
    const g = getFlag(nodes[0], f.id)!;
    assert.match(humanOperationProblem(nodes[0], recheck(net, nodes[0], 'newer', f.id), now(nodes[0]) + 10) ?? '', /less than 7 days/);
    advanceHuman(nodes, 1, 2 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'newer', f.id)] });
    waitForDraw(nodes);
    assert.equal(flagRetryWaitSec(nodes[0], getFlag(nodes[0], g.id)!), 14 * DAY);
  });

  it('one miner who claims an account never came cannot move the pause alone', () => {
    // The older came to every miner; one drawn miner met only the newer, one met both and said two, one did nothing.
    const { net, nodes, f, subject } = pairSetup();
    const [a, b] = seatedNames(net, nodes[0], subject);
    meetBothAndAnswer(net, nodes, subject, [b], 'two');
    commitHuman(nodes, { human: [meet(net, nodes[0], a, subject, 'newer')] });
    endSeats(nodes);
    assert.equal(getDraw(nodes[0], subject)!.status, 'closed');
    assert.equal(pausingFlag(nodes[0], net.id('older')), null, 'the older is not paused on one miner\'s word');
    assert.equal(pausingFlag(nodes[0], net.id('newer'))?.id, f.id);
  });

  it('when the miners split, the pause stays where it is and the deadline pays no finder share', () => {
    const { net, nodes, f, subject } = pairSetup();
    const [a, b, c] = seatedNames(net, nodes[0], subject);
    meetBothAndAnswer(net, nodes, subject, [a], 'two');
    commitHuman(nodes, { human: [meet(net, nodes[0], b, subject, 'newer'), meet(net, nodes[0], c, subject, 'older')] });
    endSeats(nodes);
    assert.equal(pausingFlag(nodes[0], net.id('newer'))?.id, f.id);
    assert.equal(pausingFlag(nodes[0], net.id('older')), null);
    advanceHuman(nodes, 1, 30 * DAY);
    assert.equal(getFlag(nodes[0], f.id)!.status, 'failed');
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n, 'the deposit went back');
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM findings'), 0);
  });

  it('a closed miner\'s seat passes to an alternate in the same block, whatever it had met', () => {
    const { net, nodes, subject } = pairSetup();
    const [a] = seatedNames(net, nodes[0], subject);
    commitHuman(nodes, { human: [meet(net, nodes[0], a, subject, 'newer')] });
    for (const db of nodes) closeForGood(db, net.id(a), 'test', 'test:close', now(db), getLatestBlock(db)!.number);
    commitHuman(nodes, {});
    assert.equal(seatStatus(nodes[0], subject, net.id(a)), 'released');
    assert.equal(count(nodes[0], "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND status = 'seated'", subject), 3, 'an alternate sat');
  });

  it('an account closed another way (a court\'s guilty verdict) ends a same-person flag naming it, so the other is not stuck', () => {
    const { net, nodes, f, subject } = pairSetup();
    for (const db of nodes) {
      deactivateAccount(db, net.id('older'));
      endHumanDuties(db, net.id('older'), 'found not human by a court', now(db), getLatestBlock(db)!.number);
    }
    assert.equal(getFlag(nodes[0], f.id)!.status, 'withdrawn');
    assert.equal(pausingFlag(nodes[0], net.id('newer')), null, 'the newer is free');
    assert.equal(getDraw(nodes[0], subject)!.status, 'closed');
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n, 'the deposit went back');
  });

  it('checks of a pair with some other account do not lengthen an account\'s waits', () => {
    const net = makeHumanNetwork({ miners: 6, people: { a: {}, y: {}, b: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id IN (?, ?)').run(net.id('y'), net.id('b'));
    switchToHumanRules([db]);
    // A griefer's own account y, paired with a, asks for checks nobody comes to.
    commitHuman([db], { human: [flagOp(net, db, 'miner-1', 'a', 'y')] });
    const ay = onlyFlag(db);
    for (let i = 0; i < 2; i++) {
      advanceHuman([db], 1, (i === 0 ? 0 : 7) * DAY + 60);
      commitHuman([db], { human: [recheck(net, db, 'y', ay.id)] });
      waitForDraw([db]);
      endSeats([db]);
    }
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM review_draws WHERE flag_id = ?', ay.id), 2);
    advanceHuman([db], 1, 30 * DAY);
    assert.equal(getFlag(db, ay.id)!.status, 'failed');
    commitHuman([db], { human: [flagOp(net, db, 'miner-2', 'a', 'b')] });
    const ab = listFlags(db).find((x) => x.id !== ay.id)!;
    assert.equal(humanOperationProblem(db, recheck(net, db, 'b', ab.id), now(db) + 10), null, 'b asks at once');
    assert.equal(flagRetryWaitSec(db, ab), 7 * DAY);
  });

  it('a check upheld a flag, so the flagger cannot take it back and free the pair after collecting the finder share', () => {
    const { net, nodes, f, subject } = pairSetup();
    meetBothAndAnswer(net, nodes, subject, seatedNames(net, nodes[0], subject).slice(0, 2), 'one');
    assert.equal(getFlag(nodes[0], f.id)!.status, 'failed');
    const back = net.sign<FlagWithdraw>(nodes[0], 'miner-1', { type: 'flag_withdraw', flagId: f.id });
    assert.match(humanOperationProblem(nodes[0], back, now(nodes[0]) + 10) ?? '', /cannot be taken back/);
    commitHuman(nodes, { human: [back] });
    assert.equal(getFlag(nodes[0], f.id)!.status, 'failed');
    assert.equal(pausingFlag(nodes[0], net.id('newer'))?.id, f.id);
  });

  it('when a court closes the older of a pair found to be one person, the newer goes free and the finder share keeps paying', () => {
    const { net, nodes, f, subject } = pairSetup();
    meetBothAndAnswer(net, nodes, subject, seatedNames(net, nodes[0], subject).slice(0, 2), 'one');
    for (const db of nodes) {
      deactivateAccount(db, net.id('older'));
      endHumanDuties(db, net.id('older'), 'found not human by a court', now(db), getLatestBlock(db)!.number);
    }
    assert.equal(getFlag(nodes[0], f.id)!.status, 'withdrawn');
    assert.equal(pausingFlag(nodes[0], net.id('newer')), null, 'one account left: nothing to pause');
    assert.equal(count(nodes[0], 'SELECT COUNT(*) AS c FROM findings WHERE id = ? AND cap <> paid', f.id), 1);
  });
});

describe('sixth review: who pays and who is protected', () => {
  const single = (net: HumanNetwork, db: DatabaseSync, by: string, target: string): FlagOpen =>
    net.sign<FlagOpen>(db, by, { type: 'flag_open', targetId: net.id(target), otherId: null, evidenceHash: evidence(`${by}-${target}`) });

  it('a passed pair pays half the deposit to the paused account and burns half, and its flagger waits before naming either again', () => {
    const { net, nodes, f, subject } = pairSetup();
    meetBothAndAnswer(net, nodes, subject, seatedNames(net, nodes[0], subject).slice(0, 2), 'two');
    const g = getFlag(nodes[0], f.id)!;
    assert.equal(g.status, 'passed');
    assert.equal(g.paidToTarget, g.deposit - g.deposit / 2n);
    assert.equal(g.paidToOther, 0n);
    const at = now(nodes[0]) + 10;
    assert.match(humanOperationProblem(nodes[0], single(net, nodes[0], 'miner-1', 'older'), at) ?? '', /cleared this account of your earlier flag/);
    assert.equal(humanOperationProblem(nodes[0], single(net, nodes[0], 'miner-2', 'older'), at), null, "a staged check cannot shield one person's other account");
    assert.equal(humanOperationProblem(nodes[0], single(net, nodes[0], 'miner-2', 'newer'), at), null, 'a pair check is not a person check');
  });

  it('a passed re-check protects its account from new single flags, but not from a same-person flag', () => {
    const net = makeHumanNetwork({ miners: 3, people: { older: {}, newer: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    switchToHumanRules([db]);
    db.prepare(
      `INSERT INTO flags (id, kind, flagger_id, target_id, other_id, target_paused, other_paused, paid_to_target, paid_to_other, evidence_hash, deposit,
                          quiet, target_score, status, opened_at, opened_height, respond_by, settled_at, settled_height, cleared_at, outcome)
       VALUES ('f-staged', 'single', ?, ?, NULL, 1, 0, '0', '0', 'e', '0', 0, 100, 'passed', ?, 0, 0, ?, 0, NULL, 'x')`,
    ).run(net.id('miner-3'), net.id('newer'), now(db), now(db));
    const at = now(db) + 10;
    assert.match(humanOperationProblem(db, single(net, db, 'miner-2', 'newer'), at) ?? '', /protected from new flags/);
    assert.equal(humanOperationProblem(db, flagOp(net, db, 'miner-2', 'older', 'newer'), at), null, 'a person check says nothing about a second account');
    assert.match(humanOperationProblem(db, flagOp(net, db, 'miner-3', 'older', 'newer'), at) ?? '', /cleared this account of your earlier flag/);
  });

  it('a court closing a flagged account pays its flagger no finder share: the flag was opened during the case', () => {
    const net = makeHumanNetwork({ miners: 3, people: { a: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { human: [single(net, db, 'miner-1', 'a')] });
    const f = onlyFlag(db);
    deactivateAccount(db, net.id('a'));
    endHumanDuties(db, net.id('a'), 'found not human by a court', now(db), getLatestBlock(db)!.number);
    assert.equal(getFlag(db, f.id)!.status, 'failed');
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', f.id), 0);
    assert.equal(balances(db, net.id('miner-1')).locked, 0n, 'the deposit came back');
  });

  it("an overdue seat that cannot be closed releases its check's alternates, so the check still ends", () => {
    const net = makeHumanNetwork({ miners: 6, people: { a: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { human: [single(net, db, 'miner-1', 'a')] });
    const f = onlyFlag(db);
    commitHuman([db], { human: [recheck(net, db, 'a', f.id)] });
    waitForDraw([db]);
    const subject = (db.prepare('SELECT subject FROM review_draws WHERE flag_id = ?').get(f.id) as { subject: string }).subject;
    assert.equal(count(db, "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND status = 'waiting'", subject), 2);
    db.exec("CREATE TEMP TRIGGER boom BEFORE UPDATE OF status ON review_seats WHEN NEW.status = 'missed' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    endSeats([db]);
    assert.equal(count(db, "SELECT COUNT(*) AS c FROM review_seats WHERE subject = ? AND status IN ('seated', 'waiting')", subject), 0);
    assert.equal(getDraw(db, subject)!.status, 'closed');
    assert.equal(runningChecks(db, f.id), 0, 'the flag can reach its deadline or be asked again');
  });
});

describe('ninth review: waits and deadlines', () => {
  it('waits on a same-person flag stop growing at 28 days', () => {
    const { net, nodes, f } = pairSetup();
    const db = nodes[0];
    const add = db.prepare(
      `INSERT INTO review_draws (subject, kind, account_id, flag_id, seed_height, pool_height, opened_at, seat_hours, asked_by, size, drawn_at, drawn_height, status)
       VALUES (?, 'pair', ?, ?, 0, 0, ?, 72, ?, 3, 0, 0, 'closed')`,
    );
    for (let i = 0; i < 4; i++) add.run(`extra-${i}`, net.id('newer'), f.id, now(db), net.id('newer'));
    assert.equal(flagRetryWaitSec(db, getFlag(db, f.id)!), 28 * DAY, '5 checks would wait 112 days on a single flag');
    add.run('by-the-older', net.id('newer'), f.id, now(db), net.id('older'));
    assert.equal(flagRetryWaitSec(db, getFlag(db, f.id)!), 28 * DAY, "the other account's asks do not count");
  });

  it('a single flag whose re-check gave no score earns no finder share at its deadline', () => {
    const net = makeHumanNetwork({ miners: 6, people: { a: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    commitHuman([db], { human: [net.sign<FlagOpen>(db, 'miner-1', { type: 'flag_open', targetId: net.id('a'), otherId: null, evidenceHash: evidence('a') })] });
    const f = onlyFlag(db);
    commitHuman([db], { human: [recheck(net, db, 'a', f.id)] });
    waitForDraw([db]);
    endSeats([db]);
    endSeats([db]);
    assert.equal(runningChecks(db, f.id), 0, 'every drawn miner missed');
    advanceHuman([db], 1, 30 * DAY);
    assert.equal(getFlag(db, f.id)!.status, 'failed');
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', f.id), 0);
    assert.equal(balances(db, net.id('miner-1')).locked, 0n, 'the deposit came back');
  });

  const singleFlag = (net: HumanNetwork, db: DatabaseSync): FlagRow => {
    commitHuman([db], { human: [net.sign<FlagOpen>(db, 'miner-1', { type: 'flag_open', targetId: net.id('a'), otherId: null, evidenceHash: evidence('a') })] });
    return onlyFlag(db);
  };
  const recheckPanel = (db: DatabaseSync, flagId: string): string => (db.prepare('SELECT subject FROM review_draws WHERE flag_id = ?').get(flagId) as { subject: string }).subject;

  it('asking for a re-check and taking it back before the draw is the same as never answering', () => {
    // A busy account (it spent daily points lately) still earns its flagger a share; a quiet one still earns nothing.
    const net = makeHumanNetwork({ miners: 6, people: { a: {}, b: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    db.prepare(
      `INSERT INTO transactions (id, "from", "to", amount, fee, net_amount, point_type, is_in_person, memo, signature, timestamp, block_number)
       VALUES ('t-busy', ?, ?, '100000000', '0', '100000000', 'active', 0, '', 'x', ?, 1)`,
    ).run(net.id('a'), net.id('miner-3'), now(db));
    commitHuman([db], {
      human: ['a', 'b'].map((t, i) => net.sign<FlagOpen>(db, `miner-${i + 1}`, { type: 'flag_open', targetId: net.id(t), otherId: null, evidenceHash: evidence(t) })),
    });
    const flagOf = (t: string) => listFlags(db).find((x) => x.targetId === net.id(t))!;
    assert.equal(flagOf('a').quiet, false);
    assert.equal(flagOf('b').quiet, true);
    commitHuman([db], { human: [recheck(net, db, 'a', flagOf('a').id), recheck(net, db, 'b', flagOf('b').id)] });
    const backs = ['a', 'b'].map((t) =>
      signPanelWithdraw({ accountId: net.id(t), panelId: recheckPanel(db, flagOf(t).id), timestamp: now(db) + 10, accountPrivateKey: net.person(t).privateKey, domain: chainDomain(db) }),
    );
    commitHuman([db], { panel: backs });
    for (const t of ['a', 'b']) assert.equal(getDraw(db, recheckPanel(db, flagOf(t).id))!.size, null, 'taken back before its draw');
    advanceHuman([db], 1, 30 * DAY);
    assert.equal(flagOf('a').status, 'failed');
    assert.equal(flagOf('b').status, 'failed');
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', flagOf('a').id), 1, 'busy: the share stands');
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', flagOf('b').id), 0, 'quiet: taking a check back does not make it an answer');
  });

  it('a drawn re-check whose scores so far are mostly below the pass mark earns the finder share at the deadline', () => {
    const net = makeHumanNetwork({ miners: 6, people: { a: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const f = singleFlag(net, db);
    commitHuman([db], { human: [recheck(net, db, 'a', f.id)] });
    waitForDraw([db]);
    const panelId = recheckPanel(db, f.id);
    commitHuman([db], { panel: seatedNames(net, db, panelId).slice(0, 2).map((m) => net.score(db, m, panelId, 0)) });
    for (let i = 0; i < 3; i++) endSeats([db]); // the third seat, then each alternate in turn
    assert.equal(runningChecks(db, f.id), 0, 'the third seat and the alternates missed');
    advanceHuman([db], 1, 30 * DAY);
    assert.equal(getFlag(db, f.id)!.status, 'failed');
    assert.equal(count(db, 'SELECT COUNT(*) AS c FROM findings WHERE id = ?', f.id), 1, 'two of three scored it 0');
  });
});
