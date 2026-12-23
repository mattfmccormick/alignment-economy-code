// Proof of human, part 2: flags, re-checks and pair checks replace the court
// (human/flags.ts, human/meetings.ts, rules 2026-12-23.1).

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
  percentHuman,
  seatedNames,
  switchToHumanRules,
  waitForDraw,
  type HumanNetwork,
} from './helpers/human-chain.js';
import { getFlag, listFlags, pausingFlag, type FlagRow } from '../src/human/flags.js';
import { pairDraws } from '../src/human/seats.js';
import type { FlagOpen, FlagWithdraw, MeetingAttest, RecheckRequest } from '../src/human/operations.js';
import { PRECISION } from '../src/core/constants.js';
import { getLatestBlock } from '../src/core/block.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { signTransactionPayload } from '../src/core/crypto.js';
import { processTransaction } from '../src/core/transaction.js';
import { chainBinding, signCourtOperation, type CourtOperation } from '../src/court/court-operation.js';
import { payFinders } from '../src/human/rewards.js';

const DEPOSIT = 4_320n * PRECISION;
const DAY = 86_400;

function flagOp(net: HumanNetwork, db: DatabaseSync, by: string, target: string, other: string | null = null, label = 'x'): FlagOpen {
  return net.sign<FlagOpen>(db, by, { type: 'flag_open', targetId: net.id(target), otherId: other ? net.id(other) : null, evidenceHash: evidence(label) });
}

function onlyFlag(db: DatabaseSync): FlagRow {
  const all = listFlags(db);
  assert.equal(all.length, 1);
  return all[0];
}

function recheck(net: HumanNetwork, db: DatabaseSync, by: string, flagId: string): RecheckRequest {
  return net.sign<RecheckRequest>(db, by, { type: 'recheck_request', flagId });
}

/** The re-check panel the last request opened, and its seated reviewers once drawn. */
function recheckPanel(db: DatabaseSync, flagId: string): string {
  const r = db.prepare("SELECT subject FROM review_draws WHERE flag_id = ? AND kind = 'recheck' ORDER BY seed_height DESC LIMIT 1").get(flagId) as
    | { subject: string }
    | undefined;
  assert.ok(r, 'a re-check opened');
  return r.subject;
}

function scoreAll(net: HumanNetwork, nodes: DatabaseSync[], panelId: string, score: number): void {
  commitHuman(nodes, { panel: seatedNames(net, nodes[0], panelId).map((m) => net.score(nodes[0], m, panelId, score)) });
}

/** Sign a daily-point payment from `from` and send it through the local API path. */
function sendDaily(net: HumanNetwork, db: DatabaseSync, from: string, to: string, pointType: 'active' | 'earned'): void {
  const ts = getLatestBlock(db)!.timestamp + 5;
  const amount = 1n * PRECISION;
  const payload = { from: net.id(from), to: net.id(to), amount: amount.toString(), pointType, isInPerson: false, recipientIsHuman: true, memo: '' };
  const signature = signTransactionPayload(payload, ts, net.person(from).privateKey, chainDomain(db));
  processTransaction(db, { from: net.id(from), to: net.id(to), amount, pointType, timestamp: ts, signature, isInPerson: false, recipientIsHuman: true, memo: '' } as never);
}

describe('proof of human: a flag on one account', () => {
  it('locks the deposit and pauses daily points, earned points still move; a passing re-check pays the deposit to the account and lifts the pause', () => {
    const net = makeHumanNetwork({ miners: 6, people: { flagged: {} } });
    const nodes = [openHumanNode(net), openHumanNode(net)];
    // A third node follows to the flag, then tries payments and drops out.
    const scratch = openHumanNode(net);
    switchToHumanRules([...nodes, scratch]);
    const start = balances(nodes[0], net.id('flagged')).earned;
    commitHuman([...nodes, scratch], { human: [flagOp(net, nodes[0], 'miner-1', 'flagged')] });
    const f = onlyFlag(nodes[1]);
    assert.equal(f.status, 'open');
    assert.equal(f.deposit, DEPOSIT);
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, DEPOSIT);
    assert.ok(pausingFlag(nodes[0], net.id('flagged')));

    scratch.prepare('UPDATE accounts SET active_balance = ? WHERE id = ?').run((100n * PRECISION).toString(), net.id('flagged'));
    assert.throws(() => sendDaily(net, scratch, 'flagged', 'miner-2', 'active'), /paused/);
    assert.doesNotThrow(() => sendDaily(net, scratch, 'flagged', 'miner-2', 'earned'));

    commitHuman(nodes, { human: [recheck(net, nodes[0], 'flagged', f.id)] });
    const panelId = recheckPanel(nodes[0], f.id);
    waitForDraw(nodes);
    const seated = seatedNames(net, nodes[0], panelId);
    assert.ok(!seated.includes('miner-1'), 'the flagger never sits on the re-check');
    scoreAll(net, nodes, panelId, 80);

    const after = getFlag(nodes[1], f.id)!;
    assert.equal(after.status, 'passed');
    assert.equal(pausingFlag(nodes[0], net.id('flagged')), null);
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n);
    assert.equal(balances(nodes[0], net.id('flagged')).earned, start + DEPOSIT, 'the deposit went to the flagged account');
    assert.equal(percentHuman(nodes[0], net.id('flagged')), 80);
  });

  it('a failing re-check returns the deposit and records a finder share; the account stays paused, waits to ask again, and a later pass clears it', () => {
    const net = makeHumanNetwork({ miners: 6, people: { flagged: {} } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'flagged')] });
    const f = onlyFlag(nodes[0]);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'flagged', f.id)] });
    const first = recheckPanel(nodes[0], f.id);
    waitForDraw(nodes);
    scoreAll(net, nodes, first, 20);
    assert.equal(getFlag(nodes[0], f.id)!.status, 'failed');
    assert.equal(balances(nodes[0], net.id('miner-1')).locked, 0n);
    assert.equal(balances(nodes[0], net.id('miner-1')).earned, 10_000n * PRECISION, 'the deposit came back');
    const finding = nodes[0].prepare('SELECT finder_id, cap, paid FROM findings WHERE id = ?').get(f.id) as { finder_id: string; cap: string; paid: string };
    assert.equal(finding.finder_id, net.id('miner-1'));
    assert.equal(BigInt(finding.cap), DEPOSIT);
    assert.ok(pausingFlag(nodes[0], net.id('flagged')), 'still paused');

    // Too soon: the request is skipped.
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'flagged', f.id)] });
    assert.equal(recheckPanel(nodes[0], f.id), first);
    advanceHuman(nodes, 1, 14 * DAY);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'flagged', f.id)] });
    const second = recheckPanel(nodes[0], f.id);
    assert.notEqual(second, first);
    waitForDraw(nodes);
    scoreAll(net, nodes, second, 90);
    assert.equal(getFlag(nodes[0], f.id)!.status, 'cleared');
    assert.equal(pausingFlag(nodes[0], net.id('flagged')), null);
    const stopped = nodes[0].prepare('SELECT cap, paid FROM findings WHERE id = ?').get(f.id) as { cap: string; paid: string };
    assert.equal(stopped.cap, stopped.paid, 'the finding was wrong after all: it stops paying');
  });

  it('nobody answers: the flag fails at its time, and flagging an account that was quiet anyway earns nothing', () => {
    const net = makeHumanNetwork({ miners: 3, people: { quiet: {}, busy: {} } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    // The busy account spent daily points lately; the quiet one did not.
    nodes[0]
      .prepare(
        `INSERT INTO transactions (id, "from", "to", amount, fee, net_amount, point_type, is_in_person, memo, signature, timestamp, block_number)
         VALUES ('t-busy', ?, ?, '100000000', '0', '100000000', 'active', 0, '', 'x', ?, 1)`,
      )
      .run(net.id('busy'), net.id('miner-1'), getLatestBlock(nodes[0])!.timestamp);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'quiet', null, 'q'), flagOp(net, nodes[0], 'miner-2', 'busy', null, 'b')] });
    advanceHuman(nodes, 1, 31 * DAY);
    const flags = listFlags(nodes[0]);
    assert.deepEqual(flags.map((f) => f.status), ['failed', 'failed']);
    const quiet = flags.find((f) => f.targetId === net.id('quiet'))!;
    const busy = flags.find((f) => f.targetId === net.id('busy'))!;
    assert.equal(quiet.quiet, true);
    assert.equal(nodes[0].prepare('SELECT 1 FROM findings WHERE id = ?').get(quiet.id), undefined);
    assert.ok(nodes[0].prepare('SELECT 1 FROM findings WHERE id = ?').get(busy.id));
  });

  it('the flagger takes it back: the deposit goes to the account, and the same flagger waits 30 days to flag it again; another may flag it now', () => {
    const net = makeHumanNetwork({ miners: 3, people: { flagged: {} } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'flagged')] });
    const f = onlyFlag(nodes[0]);
    commitHuman(nodes, { human: [net.sign<FlagWithdraw>(nodes[0], 'miner-1', { type: 'flag_withdraw', flagId: f.id })] });
    assert.equal(getFlag(nodes[0], f.id)!.status, 'withdrawn');
    assert.equal(balances(nodes[0], net.id('flagged')).earned, 10_000n * PRECISION + DEPOSIT);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'flagged', null, 'again')] });
    assert.equal(listFlags(nodes[0]).length, 1, 'the same flagger is refused');
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-2', 'flagged', null, 'other')] });
    assert.equal(listFlags(nodes[0]).length, 2);
  });

  it('refuses a flag without the deposit, a second flag on a flagged account, and an account that just passed a re-check', () => {
    const net = makeHumanNetwork({ miners: 6, people: { flagged: {}, poor: { earned: 10 } } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'poor', 'flagged')] });
    assert.equal(listFlags(nodes[0]).length, 0, 'no deposit, no flag');
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'flagged')] });
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-2', 'flagged', null, 'second')] });
    assert.equal(listFlags(nodes[0]).length, 1, 'one flag at a time');
    const f = onlyFlag(nodes[0]);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'flagged', f.id)] });
    const panelId = recheckPanel(nodes[0], f.id);
    waitForDraw(nodes);
    scoreAll(net, nodes, panelId, 85);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-2', 'flagged', null, 'third')] });
    assert.equal(listFlags(nodes[0]).length, 1, 'protected after passing');
    advanceHuman(nodes, 1, 31 * DAY);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-2', 'flagged', null, 'fourth')] });
    assert.equal(listFlags(nodes[0]).length, 2, 'another flagger may flag after 30 days');
  });

  it('the court takes no new cases after the switch', () => {
    const net = makeHumanNetwork({ miners: 3, people: { defendant: {} } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    const p = net.person('miner-1');
    const file = signCourtOperation(
      {
        type: 'court_file',
        accountId: p.accountId,
        timestamp: getLatestBlock(nodes[0])!.timestamp + 10,
        defendantId: net.id('defendant'),
        caseType: 'not_human',
        counterpartId: '',
        stakePercent: 10,
        text: 'not a person',
        attachments: [],
      } as never,
      p.privateKey,
      chainBinding(nodes[0]),
    ) as CourtOperation;
    commitHuman(nodes, { court: [file] });
    assert.equal((nodes[0].prepare('SELECT COUNT(*) AS c FROM court_cases').get() as { c: number }).c, 0);
  });
});

describe('proof of human: a same-person flag and its pair check', () => {
  function pairSetup() {
    const net = makeHumanNetwork({ miners: 6, people: { first: {}, second: {} } });
    const nodes = [openHumanNode(net), openHumanNode(net)];
    // The second account is the newer one.
    for (const db of nodes) db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('second'));
    switchToHumanRules(nodes);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-1', 'first', 'second')] });
    const f = onlyFlag(nodes[0]);
    commitHuman(nodes, { human: [recheck(net, nodes[0], 'first', f.id)] });
    waitForDraw(nodes);
    const draws = pairDraws(nodes[0], nodes[0].prepare("SELECT substr(subject, 6, 40) AS c FROM review_draws WHERE kind = 'pair' LIMIT 1").get()!.c as string);
    return { net, nodes, f, draws };
  }

  function meet(net: HumanNetwork, db: DatabaseSync, miner: string, subject: string, person: string, timestamp: number): MeetingAttest {
    const op = net.sign<MeetingAttest>(db, miner, { type: 'meeting_attest', subject, personId: net.id(person), personSignature: '', timestamp } as never);
    return { ...op, personSignature: net.cosign(db, person, op) };
  }

  it('pauses only the newer account; each account meets a different drawn miner; meetings signed a minute apart clear the pair as two people', () => {
    const { net, nodes, f, draws } = pairSetup();
    assert.equal(f.targetId, net.id('second'));
    assert.equal(f.otherId, net.id('first'));
    assert.ok(pausingFlag(nodes[0], net.id('second')));
    assert.equal(pausingFlag(nodes[0], net.id('first')), null);
    assert.equal(draws.length, 2);
    const [a, b] = draws.map((d) => seatedNames(net, nodes[0], d.subject));
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.notEqual(a[0], b[0], 'no miner sits on both sides');

    const t = getLatestBlock(nodes[0])!.timestamp + 10;
    commitHuman(nodes, { human: [meet(net, nodes[0], a[0], draws[0].subject, 'second', t - 30)] });
    commitHuman(nodes, { human: [meet(net, nodes[0], b[0], draws[1].subject, 'first', t + 20)] });
    assert.equal(getFlag(nodes[1], f.id)!.status, 'passed');
    assert.equal(pausingFlag(nodes[0], net.id('second')), null);
    const cleared = nodes[0].prepare('SELECT COUNT(*) AS c FROM pair_clearances').get() as { c: number };
    assert.equal(cleared.c, 1);
    commitHuman(nodes, { human: [flagOp(net, nodes[0], 'miner-2', 'first', 'second', 'again')] });
    assert.equal(listFlags(nodes[0]).length, 1, 'a cleared pair cannot be flagged as one again for now');
  });

  it('meetings signed two minutes apart do not clear the pair, even when they land in the same block', () => {
    const { net, nodes, f, draws } = pairSetup();
    const [a, b] = draws.map((d) => seatedNames(net, nodes[0], d.subject));
    const t = getLatestBlock(nodes[0])!.timestamp + 10;
    commitHuman(nodes, { human: [meet(net, nodes[0], a[0], draws[0].subject, 'second', t - 120), meet(net, nodes[0], b[0], draws[1].subject, 'first', t)] });
    assert.equal((nodes[0].prepare('SELECT COUNT(*) AS c FROM meetings').get() as { c: number }).c, 2, 'both meetings landed');
    assert.equal(getFlag(nodes[0], f.id)!.status, 'open');
    assert.ok(pausingFlag(nodes[0], net.id('second')));
  });

  it('refuses a meeting the person did not countersign, and one by a miner who holds no seat', () => {
    const { net, nodes, draws } = pairSetup();
    const [a] = draws.map((d) => seatedNames(net, nodes[0], d.subject));
    const t = getLatestBlock(nodes[0])!.timestamp + 10;
    const unsigned = net.sign<MeetingAttest>(nodes[0], a[0], { type: 'meeting_attest', subject: draws[0].subject, personId: net.id('second'), personSignature: 'ab', timestamp: t } as never);
    assert.throws(() => commitHuman(nodes, { human: [unsigned] }), /signature/i);
    const outsider = net.miners.find((m) => !seatedNames(net, nodes[0], draws[0].subject).includes(m) && !seatedNames(net, nodes[0], draws[1].subject).includes(m) && m !== 'miner-1')!;
    commitHuman(nodes, { human: [meet(net, nodes[0], outsider, draws[0].subject, 'second', t)] });
    assert.equal((nodes[0].prepare('SELECT COUNT(*) AS c FROM meetings').get() as { c: number }).c, 0);
  });
});

describe('proof of human: finder shares', () => {
  it('splits the finder pool evenly among recent findings, up to each cap, and leaves the rest', () => {
    const net = makeHumanNetwork({ miners: 2 });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const ts = getLatestBlock(db)!.timestamp;
    const add = db.prepare("INSERT INTO findings (id, kind, finder_id, settled_at, settled_height, cap, paid) VALUES (?, 'flag', ?, ?, 1, ?, '0')");
    add.run('a'.repeat(40), net.id('miner-1'), ts, (5n * PRECISION).toString());
    add.run('b'.repeat(40), net.id('miner-2'), ts, (100n * PRECISION).toString());
    add.run('c'.repeat(40), net.id('miner-2'), ts - 31 * DAY, (100n * PRECISION).toString());
    const paid = payFinders(db, 20n * PRECISION, ts, 5);
    assert.equal(paid, 15n * PRECISION, 'one finding took its 5 cap, the other its 10 share; the old one nothing');
    assert.equal(balances(db, net.id('miner-1')).earned, 10_005n * PRECISION);
    assert.equal(balances(db, net.id('miner-2')).earned, 10_010n * PRECISION);
    assert.equal(payFinders(db, 0n, ts, 6), 0n);
  });
});
