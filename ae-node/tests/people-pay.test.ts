// The add chain's pay (docs/add-chain-plan.md): the node bonus for computers
// on duty 99% of the day, the daily drawing from the miner pot, fees split
// into the finder and miner pots, and daily points held back from an adder who
// let a fake in.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { balances, commitPeople, DAY, makePeopleNetwork, openPeopleNode, passTime, type PeopleNetwork } from './helpers/people-chain.js';
import { PRECISION } from '../src/core/constants.js';
import { owedOf, setOwed } from '../src/people/cases.js';
import { recordSigners, runDrawing, runNodeBonus, ticketsOn } from '../src/people/node-bonus.js';
import { addToPot, fillPots, potBalance } from '../src/people/pots.js';
import { getCycleState } from '../src/core/day-cycle.js';

const P = PRECISION;

function network(): { net: PeopleNetwork; nodes: DatabaseSync[] } {
  const net = makePeopleNetwork({ founders: ['root'] });
  const nodes = [openPeopleNode(net), openPeopleNode(net)];
  net.join(nodes, 'root', 'alice');
  net.join(nodes, 'root', 'shop', 'company');
  net.join(nodes, 'root', 'bob');
  net.join(nodes, 'root', 'carol');
  return { net, nodes };
}

/** 100 blocks on `day`: each name signed the given number of them. */
function signDay(db: DatabaseSync, net: PeopleNetwork, day: number, signed: Record<string, number>): void {
  for (let i = 0; i < 100; i++) recordSigners(db, day, Object.entries(signed).filter(([, n]) => i < n).map(([name]) => net.id(name)));
}

describe('add chain: the node bonus', () => {
  it('pays 144 to each person whose computer signed 99% of the day, once; not to a business, a paused account, or one under 99%', () => {
    const { net, nodes } = network();
    const db = nodes[0];
    db.prepare("UPDATE adds SET status = 'waiting', waiting_since = 0, waiting_until = 99999999999 WHERE account_id = ?").run(net.id('bob'));
    signDay(db, net, 5, { root: 100, alice: 99, shop: 100, bob: 100, carol: 98 });
    const before = Object.fromEntries(['root', 'alice', 'shop', 'bob', 'carol'].map((n) => [n, balances(db, net.id(n)).earned]));
    const earned = runNodeBonus(db, 5, 1);
    assert.deepEqual(earned, [net.id('root'), net.id('alice')].sort());
    assert.equal(balances(db, net.id('root')).earned, before.root + 144n * P);
    assert.equal(balances(db, net.id('alice')).earned, before.alice + 144n * P);
    for (const n of ['shop', 'bob', 'carol']) assert.equal(balances(db, net.id(n)).earned, before[n], `${n} gets nothing`);
    assert.deepEqual(runNodeBonus(db, 5, 2), [], 'a day pays once');
    assert.equal(balances(db, net.id('root')).earned, before.root + 144n * P);
  });

  it('one ticket per bonus day in the last 30 days', () => {
    const { net, nodes } = network();
    const db = nodes[0];
    for (let day = 1; day <= 40; day++) db.prepare('INSERT INTO bonus_days (day, account_id) VALUES (?, ?)').run(day, net.id('alice'));
    for (const day of [39, 40]) db.prepare('INSERT INTO bonus_days (day, account_id) VALUES (?, ?)').run(day, net.id('carol'));
    assert.deepEqual(
      ticketsOn(db, 40).map((t) => [t.accountId, t.tickets]).sort(),
      [
        [net.id('alice'), 30],
        [net.id('carol'), 2],
      ].sort(),
    );
  });
});

describe('add chain: fees and the daily drawing', () => {
  it('fees go 20% to the finder pot and 80% to the miner pot', () => {
    const { nodes } = network();
    assert.deepEqual(fillPots(nodes[0], 100n * P), { finder: 20n * P, miner: 80n * P });
    assert.equal(potBalance(nodes[0], 'finder'), 20n * P);
    assert.equal(potBalance(nodes[0], 'miner'), 80n * P);
  });

  it('60% of the miner pot goes to one winner drawn by tickets, 40% is split among the day bonus earners; every node draws the same', () => {
    const { net, nodes } = network();
    const results = nodes.map((db) => {
      addToPot(db, 'miner', 1_000n * P);
      signDay(db, net, 7, { root: 100, alice: 100 });
      const earners = runNodeBonus(db, 7, 1);
      const before = { root: balances(db, net.id('root')).earned, alice: balances(db, net.id('alice')).earned };
      const r = runDrawing(db, 7, earners, 1, 50)!;
      assert.ok(r);
      assert.equal(r.prize, 600n * P);
      assert.equal(r.evenEach, 200n * P);
      assert.equal(r.tickets, 2);
      const winner = r.winnerId === net.id('root') ? 'root' : 'alice';
      const loser = winner === 'root' ? 'alice' : 'root';
      assert.equal(balances(db, net.id(winner)).earned, before[winner] + 800n * P);
      assert.equal(balances(db, net.id(loser)).earned, before[loser] + 200n * P);
      assert.equal(potBalance(db, 'miner'), 0n);
      assert.equal(runDrawing(db, 7, earners, 1, 50), null, 'one drawing a day');
      return r.winnerId;
    });
    assert.equal(results[0], results[1]);
  });

  it('a day nobody earned the bonus: the pot waits for the next day', () => {
    const { nodes } = network();
    const db = nodes[0];
    addToPot(db, 'miner', 500n * P);
    assert.equal(runDrawing(db, 3, [], 1, 50), null);
    assert.equal(potBalance(db, 'miner'), 500n * P);
  });

  it('on the chain: fees fill the pots each block and the day end pays the bonus and the drawing', () => {
    const { net, nodes } = network();
    const day = getCycleState(nodes[0]).currentDay;
    for (const db of nodes) {
      addToPot(db, 'miner', 100n * P);
      signDay(db, net, day, { root: 100, carol: 100 });
    }
    const before = balances(nodes[0], net.id('carol')).earned;
    passTime(nodes, DAY + 3600);
    for (const db of nodes) {
      const row = db.prepare('SELECT winner_id, even_count FROM drawings WHERE day = ?').get(day) as { winner_id: string; even_count: number } | undefined;
      assert.ok(row, 'the day ended with a drawing');
      assert.equal(Number(row.even_count), 2);
      assert.ok([net.id('root'), net.id('carol')].includes(row.winner_id));
      assert.equal(potBalance(db, 'miner'), 0n);
    }
    assert.ok(balances(nodes[0], net.id('carol')).earned > before, 'carol got the bonus and her share');
    assert.equal(balances(nodes[0], net.id('carol')).earned, balances(nodes[1], net.id('carol')).earned);
  });
});

describe('add chain: daily points held back', () => {
  it('an adder who owes gets that much less of the 1,440 until it is paid', () => {
    const { net, nodes } = network();
    for (const db of nodes) setOwed(db, net.id('alice'), 2_000n * P);
    passTime(nodes, DAY + 3600);
    for (const db of nodes) {
      assert.equal(balances(db, net.id('alice')).active, 0n, 'the first day pays nothing');
      assert.equal(owedOf(db, net.id('alice')), 560n * P);
      assert.equal(balances(db, net.id('bob')).active, 1_440n * P);
    }
    passTime(nodes, DAY);
    for (const db of nodes) {
      assert.equal(balances(db, net.id('alice')).active, 880n * P, '1,440 less the last 560');
      assert.equal(owedOf(db, net.id('alice')), 0n);
    }
  });
});
