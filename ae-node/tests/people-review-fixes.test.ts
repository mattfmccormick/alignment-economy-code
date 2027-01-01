// The add chain after its adversarial reviews (docs/add-chain-plan.md,
// "Review fixes"): each finding has a test that failed before its fix.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { balances, commitPeople, DAY, makePeopleNetwork, openPeopleNode, passTime, statusOf, type PeopleNetwork } from './helpers/people-chain.js';
import { PRECISION } from '../src/core/constants.js';
import { getLatestBlock } from '../src/core/block.js';
import { applyReadd, getAdd, readdProblem } from '../src/people/adds.js';
import { applyFlagOpen, listCases, owedOf, type CaseRow } from '../src/people/cases.js';
import { closeAccount } from '../src/people/close.js';
import { getInvite } from '../src/people/invites.js';
import { listBounties, payBounties } from '../src/people/pots.js';
import { createApp } from '../src/api/server.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { humanOperationProblem } from '../src/human/apply.js';
import type { HumanOperation } from '../src/human/operations.js';

const P = PRECISION;

function fund(nodes: DatabaseSync[], accountId: string, points: number): void {
  for (const db of nodes) db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run((BigInt(points) * P).toString(), accountId);
}

const refused = (db: DatabaseSync, op: HumanOperation): string | null => humanOperationProblem(db, op, op.timestamp);
const caseOn = (db: DatabaseSync, targetId: string, flaggerId?: string): CaseRow =>
  listCases(db).find((c) => c.targetId === targetId && (flaggerId === undefined || c.flaggerId === flaggerId))!;

/** root (founder) added alice and carol, alice added bob, bob added dave. */
function tree(founders = ['root']): { net: PeopleNetwork; nodes: DatabaseSync[] } {
  const net = makePeopleNetwork({ founders, protocolParams: { 'people.established_days': 0 } });
  const nodes = [openPeopleNode(net), openPeopleNode(net)];
  net.join(nodes, 'root', 'alice');
  net.join(nodes, 'root', 'carol');
  net.join(nodes, 'alice', 'bob');
  net.join(nodes, 'bob', 'dave');
  return { net, nodes };
}

/** A line of `length` accounts below `topId`, written straight into one node's tables (no keys needed). Returns their ids, top first. */
function line(db: DatabaseSync, topId: string, length: number, prefix: string): string[] {
  const top = getAdd(db, topId)!;
  const now = getLatestBlock(db)!.timestamp;
  const acc = db.prepare("INSERT INTO accounts (id, public_key, type, percent_human, created_at) VALUES (?, ?, 'individual', 100, ?)");
  const add = db.prepare("INSERT INTO adds (account_id, added_by, founder_id, depth, added_at, added_height, status) VALUES (?, ?, ?, ?, ?, 1, 'ok')");
  const ids: string[] = [];
  let prev = topId;
  db.exec('BEGIN');
  for (let i = 0; i < length; i++) {
    const id = `${prefix}${String(i).padStart(40 - prefix.length, '0')}`;
    acc.run(id, `key-${id}`, now);
    add.run(id, prev, top.founderId, top.depth + i + 1, now);
    ids.push(id);
    prev = id;
  }
  db.exec('COMMIT');
  return ids;
}

describe('add chain review: deep chains', () => {
  it('a flag on an account 10,050 steps deep is quick and goes to the founder (it used to take seconds, and past 10,000 steps was void)', () => {
    const net = makePeopleNetwork({ founders: ['root'] });
    const nodes = [openPeopleNode(net)];
    net.join(nodes, 'root', 'alice');
    net.join(nodes, 'root', 'carol');
    const db = nodes[0];
    fund(nodes, net.id('carol'), 10_000);
    const ids = line(db, net.id('alice'), 10_050, 'd');
    const bottom = ids[ids.length - 1];
    assert.equal(getAdd(db, bottom)!.founderId, net.id('root'));
    assert.equal(getAdd(db, bottom)!.depth, 10_051);
    const now = getLatestBlock(db)!.timestamp + 10;
    const t0 = performance.now();
    assert.equal(applyFlagOpen(db, 'c'.repeat(40), net.id('carol'), bottom, 'a'.repeat(64), now, 100), true);
    const ms = performance.now() - t0;
    const c = listCases(db)[0];
    assert.equal(c.status, 'open');
    assert.equal(c.deciderId, net.id('root'), 'nobody in the nearest 64 is established: the founder decides');
    assert.ok(ms < 250, `flag_open took ${ms.toFixed(0)} ms`);
  });

  it('refuses a re-add that would make a loop, however long the branch, and moves a re-added branch to its new founder', () => {
    const { net, nodes } = tree(['root', 'other']);
    net.join(nodes, 'other', 'olga');
    const db = nodes[0];
    const ids = line(db, net.id('dave'), 10_050, 'e');
    // dave is paused; someone 10,050 steps below him may not add him back.
    db.prepare("UPDATE adds SET status = 'waiting', waiting_since = 0, waiting_until = 99999999999 WHERE account_id = ?").run(net.id('dave'));
    const at = getLatestBlock(db)!.timestamp + 10;
    assert.match(readdProblem(db, ids[ids.length - 1], net.id('dave'), at) ?? '', /above you/);
    // olga, under another founder, may; dave's whole branch moves under her founder.
    assert.equal(readdProblem(db, net.id('olga'), net.id('dave'), at), null);
    assert.equal(applyReadd(db, net.id('olga'), net.id('dave'), at, 100), true);
    const d = getAdd(db, net.id('dave'))!;
    const last = getAdd(db, ids[ids.length - 1])!;
    assert.equal(d.founderId, net.id('other'));
    assert.equal(d.depth, 2);
    assert.equal(last.founderId, net.id('other'));
    assert.equal(last.depth, 2 + 10_050);
  });
});

describe('add chain review: the bounty never pays more than the penalty', () => {
  it('no bounty when the adder closed before the decision: nobody is charged', () => {
    const { net, nodes } = tree();
    fund(nodes, net.id('carol'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    const onDave = caseOn(nodes[0], net.id('dave'));
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob', 'b')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', caseOn(nodes[0], net.id('bob')).id, 'fake')] });
    assert.equal(statusOf(nodes[0], net.id('bob')), 'closed');
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', onDave.id, 'fake')] });
    for (const db of nodes) {
      const c = caseOn(db, net.id('dave'));
      assert.equal(c.status, 'fake');
      assert.equal(c.penalty, 0n);
      assert.equal(c.bounty, 0n);
      assert.equal(listBounties(db).filter((b) => b.caseId === c.id).length, 0);
    }
  });

  it('an adder that closes before paying takes the unpaid part of its bounties with it', () => {
    const { net, nodes } = tree();
    fund(nodes, net.id('carol'), 10_000);
    passTime(nodes, 4 * DAY);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave')).id, 'fake')] });
    assert.ok(owedOf(nodes[0], net.id('bob')) >= 1_440n * P);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob', 'b')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', caseOn(nodes[0], net.id('bob')).id, 'fake')] });
    for (const db of nodes) {
      const daveCase = caseOn(db, net.id('dave')).id;
      const bobCase = caseOn(db, net.id('bob')).id;
      const byCase = Object.fromEntries(listBounties(db).map((b) => [b.caseId, b]));
      assert.equal(byCase[daveCase].status, 'void', 'bob paid nothing before he closed');
      assert.equal(byCase[daveCase].amount, 0n);
      assert.equal(byCase[bobCase].status, 'waiting', "alice still owes for bob, so that one waits for her");
      assert.equal(byCase[bobCase].debtorId, net.id('alice'));
      assert.equal(owedOf(db, net.id('bob')), 0n);
    }
  });
});

describe('add chain review: bounties at scale and on the API', () => {
  it('thousands of bounties waiting on their adders cost little a block', () => {
    const { net, nodes } = tree();
    const db = nodes[0];
    const add = db.prepare("INSERT INTO bounties (case_id, hunter_id, amount, paid, debtor_id, released, created_at, created_height, status) VALUES (?, ?, ?, '0', ?, '0', 1, 1, 'waiting')");
    db.exec('BEGIN');
    for (let i = 0; i < 20_000; i++) add.run(`b${String(i).padStart(39, '0')}`, net.id('carol'), (1_440n * P).toString(), net.id('bob'));
    db.exec('COMMIT');
    db.prepare("INSERT INTO pots (name, balance) VALUES ('finder', ?) ON CONFLICT(name) DO UPDATE SET balance = excluded.balance").run((100_000n * P).toString());
    const t0 = performance.now();
    assert.equal(payBounties(db, getLatestBlock(db)!.timestamp + 10), 0n);
    const ms = performance.now() - t0;
    assert.ok(ms < 30, `payBounties took ${ms.toFixed(0)} ms`);
  });

  it('the bounties list answers once a bounty exists', async () => {
    const { net, nodes } = tree();
    fund(nodes, net.id('carol'), 10_000);
    passTime(nodes, DAY);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave')).id, 'fake')] });
    const app = createApp(nodes[0]);
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const server = http.createServer(app).listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        http
          .get(`http://127.0.0.1:${port}/api/v1/people/bounties`, (r) => {
            let body = '';
            r.on('data', (c) => (body += c));
            r.on('end', () => (server.close(), resolve({ status: r.statusCode!, body })));
          })
          .on('error', (e) => (server.close(), reject(e)));
      });
    });
    assert.equal(res.status, 200, res.body);
    const [b] = JSON.parse(res.body).data.bounties;
    assert.equal(typeof b.released, 'string');
  });
});

describe('add chain review: invites', () => {
  it('someone who copies an invite key from the network cannot claim the invite', () => {
    const { net, nodes } = tree();
    const inv = net.invite(nodes[0], 'alice');
    const { inviteKey, inviteProof } = inv.op as unknown as { inviteKey: string; inviteProof: string };
    // carol signs the same key and proof as her own, a minute earlier.
    const squat = net.sign(nodes[0], 'carol', { type: 'invite_create', inviteKey, inviteProof, timestamp: inv.op.timestamp - 60 } as never);
    assert.match(refused(nodes[0], squat) ?? '', /invite proof/);
    commitPeople(nodes, { human: [inv.op] });
    commitPeople(nodes, { registrations: [net.register(nodes[0], 'newbie', inv.code)] });
    for (const db of nodes) {
      assert.equal(getInvite(db, inv.inviteId)!.inviterId, net.id('alice'));
      assert.equal(getAdd(db, net.id('newbie'))!.addedBy, net.id('alice'));
    }
  });

  it('an invite without a proof is refused', () => {
    const { net, nodes } = tree();
    const inv = net.invite(nodes[0], 'alice');
    const bare = { ...(inv.op as unknown as Record<string, unknown>) };
    delete bare.inviteProof;
    assert.ok(refused(nodes[0], bare as unknown as HumanOperation));
  });
});

describe('add chain review: pauses and re-adds', () => {
  it('a closing account pauses every account it added, even more than 1,000', () => {
    const { net, nodes } = tree();
    const db = nodes[0];
    line(db, net.id('carol'), 1, 'k'); // one real child, to check the rest are siblings
    const add = db.prepare("INSERT INTO adds (account_id, added_by, founder_id, depth, added_at, added_height, status) VALUES (?, ?, ?, 2, 1, 1, 'ok')");
    for (let i = 0; i < 1_005; i++) add.run(`s${String(i).padStart(39, '0')}`, net.id('carol'), net.id('root'));
    assert.equal(closeAccount(db, net.id('carol'), 'test', 'ref', getLatestBlock(db)!.timestamp + 10, 999), true);
    const counts = db.prepare('SELECT status, COUNT(*) AS c FROM adds WHERE added_by = ? GROUP BY status').all(net.id('carol')) as Array<{ status: string; c: number }>;
    assert.deepEqual(counts.map((r) => [r.status, Number(r.c)]), [['waiting', 1_006]]);
  });

  it('an account with an open flag can be added back; a flag its new adder was deciding goes up the new chain', () => {
    const { net, nodes } = tree();
    fund(nodes, net.id('carol'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    const onDave = caseOn(nodes[0], net.id('dave'));
    assert.equal(onDave.deciderId, net.id('alice'));
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob', 'b')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', caseOn(nodes[0], net.id('bob')).id, 'fake')] });
    assert.equal(statusOf(nodes[0], net.id('dave')), 'waiting');
    assert.match(refused(nodes[0], net.readd(nodes[0], 'carol', 'dave')) ?? '', /you flagged that account/);
    commitPeople(nodes, { human: [net.readd(nodes[0], 'alice', 'dave')] });
    for (const db of nodes) {
      assert.equal(statusOf(db, net.id('dave')), 'ok');
      assert.equal(getAdd(db, net.id('dave'))!.addedBy, net.id('alice'));
      const c = caseOn(db, net.id('dave'));
      assert.equal(c.status, 'open');
      assert.equal(c.adderId, net.id('alice'), 'alice is now the one asked');
      assert.equal(c.deciderId, net.id('root'), 'and the one above her decides');
    }
    assert.equal(refused(nodes[0], net.answer(nodes[0], 'root', onDave.id, 'fake')), null, 'root may decide it');
  });

  it('a re-add cannot take a flag away from the one deciding it', () => {
    const { net, nodes } = tree();
    net.join(nodes, 'root', 'frank');
    fund(nodes, net.id('carol'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob', 'b')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', caseOn(nodes[0], net.id('bob')).id, 'fake')] });
    const before = caseOn(nodes[0], net.id('dave'));
    assert.equal(before.deciderId, net.id('alice'));
    commitPeople(nodes, { human: [net.readd(nodes[0], 'frank', 'dave')] });
    for (const db of nodes) {
      const c = caseOn(db, net.id('dave'));
      assert.equal(c.adderId, net.id('frank'), 'frank is asked now');
      assert.equal(c.deciderId, net.id('alice'), 'alice still decides');
      assert.equal(c.stepDeadline, before.stepDeadline);
    }
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', before.id, 'fake')] });
    assert.equal(caseOn(nodes[0], net.id('dave')).status, 'fake');
    assert.equal(caseOn(nodes[0], net.id('dave')).penalty! > 0n, true, 'frank pays: he vouched for dave');
  });

  it('a paused account cannot be added back once its time has run out, even before the sweep closes it', () => {
    const { net, nodes } = tree();
    fund(nodes, net.id('carol'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', caseOn(nodes[0], net.id('bob')).id, 'fake')] });
    const until = getAdd(nodes[0], net.id('dave'))!.waitingUntil!;
    assert.equal(readdProblem(nodes[0], net.id('alice'), net.id('dave'), until), null);
    assert.match(readdProblem(nodes[0], net.id('alice'), net.id('dave'), until + 1) ?? '', /run out/);
  });
});

describe('add chain review: who decides', () => {
  it('two people may flag the same account; one decision settles both, both deposits go back, one bounty', () => {
    const { net, nodes } = tree();
    net.join(nodes, 'root', 'erin');
    fund(nodes, net.id('carol'), 10_000);
    fund(nodes, net.id('erin'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave'), net.flag(nodes[0], 'erin', 'dave', 'e')] });
    assert.equal(listCases(nodes[0], { status: 'open' }).length, 2);
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave'), net.id('carol')).id, 'fake')] });
    for (const db of nodes) {
      const both = [caseOn(db, net.id('dave'), net.id('carol')), caseOn(db, net.id('dave'), net.id('erin'))];
      assert.deepEqual(both.map((c) => c.status), ['fake', 'fake']);
      assert.equal(both.filter((c) => (c.bounty ?? 0n) > 0n).length, 1);
      assert.equal(listBounties(db).length, 1);
      for (const who of ['carol', 'erin']) {
        assert.equal(balances(db, net.id(who)).locked, 0n);
        assert.equal(balances(db, net.id(who)).earned, 10_000n * P, `${who}'s deposit came back`);
      }
    }
  });

  it('a decider cannot give the bounty to a later flag: the first flagger that is neither adder nor decider gets it', () => {
    const { net, nodes } = tree();
    net.join(nodes, 'alice', 'sock');
    fund(nodes, net.id('carol'), 10_000);
    fund(nodes, net.id('sock'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    commitPeople(nodes, { human: [net.flag(nodes[0], 'sock', 'dave', 's')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave'), net.id('sock')).id, 'fake')] });
    for (const db of nodes) {
      const [b] = listBounties(db);
      assert.equal(b.hunterId, net.id('carol'));
      assert.equal(caseOn(db, net.id('dave'), net.id('carol')).status, 'fake');
    }
  });

  it('an adder that flags its own add after someone else did pays the full penalty, and the first flagger gets the bounty', () => {
    const { net, nodes } = tree();
    fund(nodes, net.id('carol'), 10_000);
    fund(nodes, net.id('bob'), 10_000);
    passTime(nodes, 3 * DAY);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    commitPeople(nodes, { human: [net.flag(nodes[0], 'bob', 'dave', 'me')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave'), net.id('bob')).id, 'fake')] });
    for (const db of nodes) {
      const c = caseOn(db, net.id('dave'), net.id('carol'));
      assert.equal(c.penalty, BigInt(c.fakeDays!) * 360n * P, 'no discount: carol flagged first');
      assert.equal(listBounties(db)[0].hunterId, net.id('carol'));
    }
  });

  it('a flagger whose flag was decided real gets the deposit back when the account is later found fake', () => {
    const { net, nodes } = tree();
    net.join(nodes, 'root', 'erin');
    fund(nodes, net.id('carol'), 10_000);
    fund(nodes, net.id('erin'), 10_000);
    fund(nodes, net.id('dave'), 5_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave')).id, 'real')] });
    assert.equal(balances(nodes[0], net.id('carol')).earned, (10_000n - 1_440n) * P);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'erin', 'dave', 'e')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave'), net.id('erin')).id, 'fake')] });
    for (const db of nodes) {
      assert.equal(caseOn(db, net.id('dave'), net.id('carol')).status, 'fake');
      assert.equal(balances(db, net.id('carol')).earned, 10_000n * P, "carol's deposit came back out of dave's savings");
      assert.equal(listBounties(db)[0].hunterId, net.id('erin'), 'a flag decided real holds no place in line for the bounty');
    }
  });

  it("an adder's own flag decided real earlier gives no discount later", () => {
    const { net, nodes } = tree();
    fund(nodes, net.id('carol'), 10_000);
    fund(nodes, net.id('bob'), 10_000);
    passTime(nodes, 3 * DAY);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'bob', 'dave', 'me')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave')).id, 'real')] });
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', caseOn(nodes[0], net.id('dave'), net.id('carol')).id, 'fake')] });
    for (const db of nodes) {
      const c = caseOn(db, net.id('dave'), net.id('carol'));
      assert.equal(c.penalty, BigInt(c.fakeDays!) * 360n * P);
      assert.equal(listBounties(db)[0].hunterId, net.id('carol'));
    }
  });

  it('"real" settles only the flags this decider holds; one that already went up stays open', () => {
    const { net, nodes } = tree();
    net.join(nodes, 'root', 'erin');
    fund(nodes, net.id('carol'), 10_000);
    fund(nodes, net.id('erin'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    passTime(nodes, 8 * DAY);
    assert.equal(caseOn(nodes[0], net.id('dave'), net.id('carol')).deciderId, net.id('root'), 'alice let her time run out');
    commitPeople(nodes, { human: [net.flag(nodes[0], 'erin', 'dave', 'e')] });
    const erins = caseOn(nodes[0], net.id('dave'), net.id('erin'));
    assert.equal(erins.deciderId, net.id('alice'));
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', erins.id, 'real')] });
    for (const db of nodes) {
      assert.equal(caseOn(db, net.id('dave'), net.id('erin')).status, 'real');
      assert.equal(caseOn(db, net.id('dave'), net.id('carol')).status, 'open');
    }
  });

  it('with two founders, a founder who flags the other founder\'s add decides it, not the adder', () => {
    const net = makePeopleNetwork({ founders: ['root', 'rex'], protocolParams: { 'people.established_days': 0 } });
    const nodes = [openPeopleNode(net)];
    net.join(nodes, 'rex', 'tina');
    nodes[0].prepare('UPDATE adds SET status = ? WHERE added_by IS NULL AND account_id NOT IN (?, ?)').run('waiting', net.id('root'), net.id('rex'));
    fund(nodes, net.id('root'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'root', 'tina')] });
    assert.equal(caseOn(nodes[0], net.id('tina')).deciderId, net.id('root'));
  });

  it("a founder's own add goes to another founder to decide; the founder is only asked", () => {
    const { net, nodes } = tree();
    fund(nodes, net.id('carol'), 10_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'alice')] });
    const c = caseOn(nodes[0], net.id('alice'));
    assert.equal(c.adderId, net.id('root'));
    assert.ok(c.deciderId && c.deciderId !== net.id('root'));
    assert.equal(getAdd(nodes[0], c.deciderId)!.addedBy, null, 'another founder decides');
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', c.id, 'real')] });
    assert.equal(caseOn(nodes[0], net.id('alice')).status, 'open', "root's answer is recorded, not a decision");
    assert.equal(caseOn(nodes[0], net.id('alice')).adderAnswer, 'real');
  });

  it('a founder who decides a flag it made itself gets no bounty', () => {
    const net = makePeopleNetwork({ founders: ['root'], protocolParams: { 'people.established_days': 0 } });
    const nodes = [openPeopleNode(net)];
    net.join(nodes, 'root', 'alice');
    net.join(nodes, 'alice', 'bob');
    // Leave root as the only founder who can decide (the test network's validators are founders too).
    nodes[0].prepare("UPDATE adds SET status = 'waiting' WHERE added_by IS NULL AND account_id != ?").run(net.id('root'));
    commitPeople(nodes, { human: [net.flag(nodes[0], 'root', 'bob')] });
    const c = caseOn(nodes[0], net.id('bob'));
    assert.equal(c.deciderId, net.id('root'));
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', c.id, 'fake')] });
    const done = caseOn(nodes[0], net.id('bob'));
    assert.equal(done.status, 'fake');
    assert.ok((done.penalty ?? 0n) > 0n, 'alice still pays for adding a fake');
    assert.equal(done.bounty, 0n);
    assert.equal(listBounties(nodes[0]).length, 0);
  });
});
