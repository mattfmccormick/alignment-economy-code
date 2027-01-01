// The add chain (src/people/, docs/add-chain-plan.md): joining by invite,
// flags that go up the chain, the adder's penalty, the bounty, pauses,
// re-adds and closing. The node bonus, the drawing and the pots are in
// people-pay.test.ts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { balances, commitPeople, DAY, makePeopleNetwork, openPeopleNode, passTime, statusOf, type PeopleNetwork } from './helpers/people-chain.js';
import { PRECISION } from '../src/core/constants.js';
import { getAccount } from '../src/core/account.js';
import { getInvite } from '../src/people/invites.js';
import { addHistory, chainUp, getAdd, readdProblem } from '../src/people/adds.js';
import { caseSteps, listCases, owedOf, type CaseRow } from '../src/people/cases.js';
import { addToPot, listBounties, potBalance } from '../src/people/pots.js';
import { humanOperationProblem } from '../src/human/apply.js';
import { inviteCreateProblem } from '../src/people/invites.js';
import { pausedProblem } from '../src/human/pause.js';
import type { HumanOperation } from '../src/human/operations.js';

const P = PRECISION;

function onlyCase(db: DatabaseSync): CaseRow {
  const all = listCases(db);
  assert.equal(all.length, 1);
  return all[0];
}

/** root (founder) added alice, alice added bob, bob added dave; carol was added by root. */
function familyTree(opts: { protocolParams?: Record<string, unknown> } = {}): { net: PeopleNetwork; nodes: DatabaseSync[] } {
  const net = makePeopleNetwork({ founders: ['root'], protocolParams: { 'people.established_days': 0, ...opts.protocolParams } });
  const nodes = [openPeopleNode(net), openPeopleNode(net)];
  net.join(nodes, 'root', 'alice');
  net.join(nodes, 'root', 'carol');
  net.join(nodes, 'alice', 'bob');
  net.join(nodes, 'bob', 'dave');
  return { net, nodes };
}

/** Give `name` earned points on every node the same way (as if paid), so it can afford a deposit. */
function fund(nodes: DatabaseSync[], accountId: string, points: number): void {
  for (const db of nodes) db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run((BigInt(points) * P).toString(), accountId);
}

function refused(db: DatabaseSync, op: HumanOperation): string | null {
  return humanOperationProblem(db, op, op.timestamp);
}

describe('add chain: joining', () => {
  it('an invite adds a new person: the chain records who added them, and the invite is used up', () => {
    const net = makePeopleNetwork({ founders: ['root'] });
    const nodes = [openPeopleNode(net), openPeopleNode(net)];
    const inv = net.invite(nodes[0], 'root');
    commitPeople(nodes, { human: [inv.op] });
    assert.equal(getInvite(nodes[1], inv.inviteId)?.status, 'open');
    commitPeople(nodes, { registrations: [net.register(nodes[0], 'alice', inv.code)] });
    for (const db of nodes) {
      const add = getAdd(db, net.id('alice'))!;
      assert.equal(add.addedBy, net.id('root'));
      assert.equal(add.status, 'ok');
      assert.equal(getInvite(db, inv.inviteId)?.status, 'used');
      assert.equal(getInvite(db, inv.inviteId)?.usedBy, net.id('alice'));
      assert.deepEqual(chainUp(db, net.id('alice')).map((r) => r.accountId), [net.id('alice'), net.id('root')]);
      assert.equal(getAccount(db, net.id('alice'))!.percentHuman, 100);
    }
    // The same code cannot add a second person.
    commitPeople(nodes, { registrations: [net.register(nodes[0], 'second', inv.code)] });
    assert.equal(getAccount(nodes[0], net.id('second')), null);
  });

  it('no invite, or an invite copied from someone else registration, adds nobody', () => {
    const net = makePeopleNetwork({ founders: ['root'] });
    const nodes = [openPeopleNode(net)];
    commitPeople(nodes, { registrations: [net.register(nodes[0], 'stranger', null)] });
    assert.equal(getAccount(nodes[0], net.id('stranger')), null);

    const inv = net.invite(nodes[0], 'root');
    commitPeople(nodes, { human: [inv.op] });
    const good = net.register(nodes[0], 'alice', inv.code);
    // Someone who saw alice's registration on its way copies her invite fields.
    const copy = { ...net.register(nodes[0], 'copycat', null), inviteId: good.inviteId, inviteSignature: good.inviteSignature };
    commitPeople(nodes, { registrations: [copy] });
    assert.equal(getAccount(nodes[0], net.id('copycat')), null);
    assert.equal(getInvite(nodes[0], inv.inviteId)?.status, 'open', 'the invite is still there for alice');
    commitPeople(nodes, { registrations: [good] });
    assert.equal(getAdd(nodes[0], net.id('alice'))?.addedBy, net.id('root'));
  });

  it('a business can be added but adds nobody; an invite runs out', () => {
    const net = makePeopleNetwork({ founders: ['root'] });
    const nodes = [openPeopleNode(net)];
    net.join(nodes, 'root', 'shop', 'company');
    assert.equal(getAccount(nodes[0], net.id('shop'))!.percentHuman, 0);
    const shopInvite = net.invite(nodes[0], 'shop');
    assert.match(refused(nodes[0], shopInvite.op) ?? '', /person account/);

    const inv = net.invite(nodes[0], 'root');
    commitPeople(nodes, { human: [inv.op] });
    passTime(nodes, 8 * DAY);
    const late = net.register(nodes[0], 'late', inv.code);
    commitPeople(nodes, { registrations: [late] });
    assert.equal(getAccount(nodes[0], net.id('late')), null);
  });
});

describe('add chain: a flag goes up the chain', () => {
  it('found fake: the fake closes and its points burn, the adder owes daily points for the days it was active, the flagger gets the deposit back and a bounty', () => {
    const { net, nodes } = familyTree();
    fund(nodes, net.id('carol'), 5_000);
    fund(nodes, net.id('bob'), 700);
    passTime(nodes, 2 * DAY + 3600);
    // Each day's rebase moves every balance: measure after.
    const carolBefore = balances(nodes[0], net.id('carol')).earned;
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob')] });
    const c = onlyCase(nodes[1]);
    assert.equal(c.adderId, net.id('alice'));
    assert.equal(c.deciderId, net.id('root'), 'alice is asked, but only someone above her decides; here that is the founder');
    assert.equal(balances(nodes[0], net.id('carol')).locked, 1_440n * P);
    assert.deepEqual(caseSteps(nodes[0], c.id).map((s) => s.accountId), [net.id('alice'), net.id('root')]);

    // alice answers; her answer is recorded but decides nothing.
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', c.id, 'real')] });
    assert.equal(onlyCase(nodes[0]).status, 'open');
    assert.equal(onlyCase(nodes[0]).adderAnswer, 'real');

    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', c.id, 'fake')] });
    for (const db of nodes) {
      const done = onlyCase(db);
      assert.equal(done.status, 'fake');
      assert.equal(done.fakeDays, 3, 'bob was active a little over two days after alice added him: 3 days');
      assert.equal(done.penalty, 3n * 360n * P);
      assert.equal(done.bounty, 3n * 360n * P, 'the bounty is at most the penalty');
      assert.equal(owedOf(db, net.id('alice')), 3n * 360n * P);
      assert.equal(getAccount(db, net.id('bob'))!.isActive, false);
      assert.equal(statusOf(db, net.id('bob')), 'closed');
      assert.equal(balances(db, net.id('bob')).earned, 0n, "bob's points burned");
      assert.equal(balances(db, net.id('carol')).locked, 0n);
      assert.equal(balances(db, net.id('carol')).earned, carolBefore, 'the deposit came back');
      // dave (added by bob) is paused until someone adds him again.
      assert.equal(statusOf(db, net.id('dave')), 'waiting');
      assert.ok(pausedProblem(db, net.id('dave')));
      assert.deepEqual(
        listBounties(db).map((b) => [b.hunterId, b.status]),
        [[net.id('carol'), 'waiting']],
        'the finder pot is empty, so the bounty waits',
      );
    }
    // Fees reach the finder pot, but the bounty waits for alice to pay her
    // penalty: the pot never pays more than the fake cost its adder.
    for (const db of nodes) addToPot(db, 'finder', 2_000n * P);
    commitPeople(nodes);
    for (const db of nodes) assert.equal(listBounties(db)[0].status, 'waiting');
    // The next mint keeps 1,080 of alice's daily points: that releases the bounty.
    passTime(nodes, DAY);
    for (const db of nodes) {
      assert.equal(owedOf(db, net.id('alice')), 0n);
      assert.equal(listBounties(db)[0].status, 'paid');
      // The day's rebase rescales carol's savings, so check what the bounty paid.
      assert.equal(listBounties(db)[0].paid, 3n * 360n * P);
      assert.equal(potBalance(db, 'finder'), 2_000n * P - 3n * 360n * P);
    }
  });

  it('flagging your own add: half the penalty, no bounty', () => {
    const { net, nodes } = familyTree();
    fund(nodes, net.id('alice'), 5_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'alice', 'bob')] });
    const c = onlyCase(nodes[0]);
    assert.equal(c.selfReport, true);
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', c.id, 'fake')] });
    const done = onlyCase(nodes[0]);
    assert.equal(done.penalty, 180n * P, '1 day x 360, half off');
    assert.equal(done.bounty, 0n);
    assert.equal(listBounties(nodes[0]).length, 0);
  });

  it('found real: the flagged account keeps everything and gets the deposit for the trouble', () => {
    const { net, nodes } = familyTree();
    fund(nodes, net.id('carol'), 5_000);
    const bobBefore = balances(nodes[0], net.id('bob')).earned;
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob')] });
    const c = onlyCase(nodes[0]);
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', c.id, 'real')] });
    for (const db of nodes) {
      assert.equal(onlyCase(db).status, 'real');
      assert.equal(balances(db, net.id('bob')).earned, bobBefore + 1_440n * P);
      assert.equal(balances(db, net.id('carol')).earned, 5_000n * P - 1_440n * P);
      assert.equal(statusOf(db, net.id('bob')), 'ok');
      assert.equal(owedOf(db, net.id('alice')), 0n);
    }
  });

  it('a flag taken back pays the deposit to the flagged account', () => {
    const { net, nodes } = familyTree();
    fund(nodes, net.id('carol'), 5_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob')] });
    const c = onlyCase(nodes[0]);
    commitPeople(nodes, { human: [net.sign(nodes[0], 'carol', { type: 'flag_withdraw', caseId: c.id })] });
    assert.equal(onlyCase(nodes[0]).status, 'withdrawn');
    assert.equal(balances(nodes[0], net.id('bob')).earned, 1_440n * P);
  });

  it('refuses a flag without the deposit in savings, a flag on a founder, a second flag by the same flagger, and a decision by the adder', () => {
    const { net, nodes } = familyTree();
    const poor = net.flag(nodes[0], 'carol', 'bob');
    assert.match(refused(nodes[0], poor) ?? '', /deposit/);
    fund(nodes, net.id('carol'), 5_000);
    fund(nodes, net.id('alice'), 5_000);
    assert.match(refused(nodes[0], net.flag(nodes[0], 'carol', 'root')) ?? '', /founder/);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob')] });
    assert.match(refused(nodes[0], net.flag(nodes[0], 'carol', 'bob', 'again')) ?? '', /already flagged/);
    // Someone else may flag it too: one open flag per flagger, not per account.
    assert.equal(refused(nodes[0], net.flag(nodes[0], 'alice', 'bob', 'again')), null);
    const c = onlyCase(nodes[0]);
    // alice may answer once; she never decides.
    commitPeople(nodes, { human: [net.answer(nodes[0], 'alice', c.id, 'fake')] });
    assert.equal(onlyCase(nodes[0]).status, 'open');
    assert.match(refused(nodes[0], net.answer(nodes[0], 'alice', c.id, 'fake')) ?? '', /already answered/);
    assert.match(refused(nodes[0], net.answer(nodes[0], 'carol', c.id, 'fake')) ?? '', /not yours/);
  });

  it('a decider who does not answer in time passes the case up a step', () => {
    // established_days 0 makes alice established, so a flag on dave goes past bob to alice first.
    const { net, nodes } = familyTree({ protocolParams: { 'people.step_days': 1 } });
    fund(nodes, net.id('carol'), 5_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'dave')] });
    const c = onlyCase(nodes[0]);
    assert.equal(c.adderId, net.id('bob'));
    assert.equal(c.deciderId, net.id('alice'));
    passTime(nodes, DAY + 600);
    const moved = onlyCase(nodes[1]);
    assert.equal(moved.deciderId, net.id('root'));
    assert.deepEqual(
      caseSteps(nodes[0], c.id).map((s) => [s.accountId, s.outcome]),
      [
        [net.id('bob'), 'asked'],
        [net.id('alice'), 'passed'],
        [net.id('root'), 'asked'],
      ],
    );
  });
});

describe('add chain: paused accounts', () => {
  function withFakeBob(opts: { protocolParams?: Record<string, unknown> } = {}) {
    const { net, nodes } = familyTree(opts);
    fund(nodes, net.id('carol'), 5_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', onlyCase(nodes[0]).id, 'fake')] });
    assert.equal(statusOf(nodes[0], net.id('dave')), 'waiting');
    return { net, nodes };
  }

  it('a paused account gets no daily points and cannot add people; an established account adds it back and is responsible from then on', () => {
    const { net, nodes } = withFakeBob();
    const invite = net.invite(nodes[0], 'dave');
    assert.match(inviteCreateProblem(nodes[0], net.id('dave'), (invite.op as { inviteKey: string }).inviteKey, (invite.op as { inviteProof: string }).inviteProof, invite.op.timestamp) ?? '', /paused/);
    passTime(nodes, DAY + 3600);
    assert.equal(balances(nodes[0], net.id('dave')).active, 0n, 'no daily points while paused');
    assert.ok(balances(nodes[0], net.id('carol')).active > 0n, 'others got theirs');

    commitPeople(nodes, { human: [net.readd(nodes[0], 'carol', 'dave')] });
    for (const db of nodes) {
      assert.equal(statusOf(db, net.id('dave')), 'ok');
      assert.equal(getAdd(db, net.id('dave'))!.addedBy, net.id('carol'));
      assert.deepEqual(addHistory(db, net.id('dave')).map((h) => [h.kind, h.addedBy]), [
        ['join', net.id('bob')],
        ['readd', net.id('carol')],
      ]);
    }
  });

  it('someone below a paused account cannot add it back (the chain would go in a circle); what it added keeps going', () => {
    const { net, nodes } = familyTree();
    net.join(nodes, 'dave', 'fred');
    fund(nodes, net.id('carol'), 5_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'carol', 'bob')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', onlyCase(nodes[0]).id, 'fake')] });
    assert.equal(statusOf(nodes[0], net.id('dave')), 'waiting');
    assert.equal(statusOf(nodes[0], net.id('fred')), 'ok', 'what dave added keeps going');
    const at = nodes[0].prepare('SELECT MAX(timestamp) AS t FROM blocks').get() as { t: number };
    assert.match(readdProblem(nodes[0], net.id('fred'), net.id('dave'), Number(at.t)) ?? '', /above you/);
    assert.equal(readdProblem(nodes[0], net.id('dave'), net.id('dave'), Number(at.t)), 'an account cannot add itself back');
  });

  it('nobody adds it back in time: it closes, its points burn, and the people it added are paused in turn', () => {
    const { net, nodes } = withFakeBob({ protocolParams: { 'people.readd_window_days': 1 } });
    passTime(nodes, DAY + 3600);
    for (const db of nodes) {
      assert.equal(statusOf(db, net.id('dave')), 'closed');
      assert.equal(getAccount(db, net.id('dave'))!.isActive, false);
      assert.match(getAdd(db, net.id('dave'))!.closeReason ?? '', /nobody added it back/);
    }
  });

  it('the pause cascades: a closed account pauses each account it added, each with its own window', () => {
    const net = makePeopleNetwork({ founders: ['root'], protocolParams: { 'people.established_days': 0, 'people.readd_window_days': 1 } });
    const nodes = [openPeopleNode(net)];
    // rita's adder is pat, so root (above pat) decides her flag.
    net.join(nodes, 'root', 'pat');
    net.join(nodes, 'pat', 'rita');
    net.join(nodes, 'rita', 'sam');
    net.join(nodes, 'sam', 'tess');
    net.join(nodes, 'root', 'uma');
    fund(nodes, net.id('uma'), 5_000);
    commitPeople(nodes, { human: [net.flag(nodes[0], 'uma', 'rita')] });
    commitPeople(nodes, { human: [net.answer(nodes[0], 'root', onlyCase(nodes[0]).id, 'fake')] });
    assert.equal(statusOf(nodes[0], net.id('sam')), 'waiting');
    assert.equal(statusOf(nodes[0], net.id('tess')), 'ok');
    passTime(nodes, DAY + 3600);
    assert.equal(statusOf(nodes[0], net.id('sam')), 'closed');
    assert.equal(statusOf(nodes[0], net.id('tess')), 'waiting', 'tess now waits, with her own window');
    commitPeople(nodes, { human: [net.readd(nodes[0], 'uma', 'tess')] });
    assert.equal(statusOf(nodes[0], net.id('tess')), 'ok');
  });
});
