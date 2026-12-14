// Every miner's computer keeps the record (core/consensus/seats.ts): who votes,
// who stands by, and how computers come and go without stopping the network.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setParam } from '../src/config/params.js';
import { faultsTolerated, quorumOf } from '../src/core/consensus/quorum.js';
import {
  DUTY_COOLDOWN_BLOCKS,
  ELECTORATE_WINDOW_BLOCKS,
  PRESENT_WINDOW_BLOCKS,
  STANDBY_LAPSE_BLOCKS,
  STAY_PERCENT_HUMAN,
  chooseVoters,
  rulesElectorate,
  silenceLimitBlocks,
  type Seat,
} from '../src/core/consensus/seats.js';
import { SeatNet } from './helpers/seats.js';
import { doubleVote } from './helpers/lane-chain.js';

describe('quorum: how many must sign', () => {
  it('is safe and live for every size', () => {
    for (let n = 1; n <= 400; n++) {
      const f = faultsTolerated(n);
      const q = quorumOf(n);
      assert.ok(2 * q - n > f, `n=${n}: two quorums share more than the cheaters`);
      assert.ok(q <= n - f, `n=${n}: the honest ones are enough`);
      assert.ok(quorumOf(n + 1) - q <= 1 && quorumOf(n + 1) >= q, `n=${n}: grows by at most one`);
    }
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(quorumOf), [1, 2, 2, 3, 4, 4, 5, 6, 6, 7]);
    assert.equal(quorumOf(0), 0);
  });
});

describe('computers come on duty and go off', () => {
  it('one alone votes; the second stands by; with a third all vote and any one of them may be off', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    net.block();
    assert.deepEqual(net.voters(), ['founder']);
    net.bringOn('bob');
    assert.deepEqual([net.voters(), net.standby()], [['founder'], ['bob']]);
    net.bringOn('carol');
    assert.deepEqual([net.voters(), net.standby()], [['bob', 'carol', 'founder'], []]);
    for (const gone of net.voters()) assert.equal(net.canMakeBlock([gone]), true, `the others carry on without ${gone}`);
  });

  it('two on duty: the one keeping the record is shut down, the other takes over in the same block', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    net.block({ off: ['founder'] });
    assert.deepEqual([net.voters(), net.standby()], [['bob'], []]);
    assert.equal(net.seat('founder').offHeight, net.height);
    // It comes back by itself, and stands by now.
    net.blocks(DUTY_COOLDOWN_BLOCKS);
    net.block({ on: ['founder'] });
    assert.deepEqual([net.voters(), net.standby()], [['bob'], ['founder']]);
  });

  it('the only one on duty keeps its vote when it asks to go, and goes as soon as someone takes over', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ off: ['founder'] });
    assert.deepEqual(net.voters(), ['founder'], 'a network with no voter could never seat anyone again');
    assert.equal(net.seat('founder').leaving, true);
    net.bringOn('bob');
    assert.deepEqual([net.voters(), net.standby()], [['bob'], []]);
  });

  it('the only one on duty, started again before anyone took over, says so and stays', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ off: ['founder'] });
    net.block({ on: ['founder'] });
    assert.equal(net.seat('founder').leaving, false);
    net.bringOn('bob');
    assert.deepEqual([net.voters(), net.standby()], [['founder'], ['bob']]);
  });

  it('going off is not handed to a computer standing by that was not heard from just now', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    net.blocks(PRESENT_WINDOW_BLOCKS + 1);
    net.block({ off: ['founder'] });
    assert.deepEqual([net.voters(), net.standby()], [['founder'], ['bob']], 'bob may have been switched off since');
    net.block({ on: ['bob'] }); // bob checks in
    assert.deepEqual(net.voters(), ['bob']);
  });

  it('all but one shut down, one after the other: the last one keeps the record', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave'] });
    for (const p of ['bob', 'carol', 'dave']) net.bringOn(p);
    assert.equal(net.voters().length, 4);
    net.block({ off: ['founder'] });
    assert.deepEqual(net.voters(), ['bob', 'carol', 'dave']);
    net.block({ off: ['bob'] });
    assert.equal(net.voters().length, 1);
    assert.equal(net.standby().length, 1);
    net.block({ off: net.voters() });
    assert.equal(net.voters().length, 1);
    assert.equal(net.standby().length, 0);
  });

  it('three on, one of them started again a moment ago: two shut down one after the other, and it takes over', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    // Carol's computer was off for a while and is back, but in no certificate yet.
    net.blocks(PRESENT_WINDOW_BLOCKS + 2, { away: ['carol'] });
    net.block({ off: ['founder'], away: ['carol'] });
    assert.deepEqual([net.voters(), net.standby()], [['bob'], ['carol']], 'she stands by, though nobody has heard from her');
    net.block({ off: ['bob'] });
    assert.deepEqual(net.voters(), ['bob'], 'not handed over before she says that she is there');
    net.block({ on: ['carol'] });
    assert.deepEqual([net.voters(), net.standby()], [['carol'], []]);
  });

  it('three on, one of them gone for good: the one standing by that never answers lapses', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    net.blocks(PRESENT_WINDOW_BLOCKS + 2, { away: ['carol'] });
    net.block({ off: ['founder'], away: ['carol'] });
    net.blocks(STANDBY_LAPSE_BLOCKS);
    assert.deepEqual([net.voters(), net.standby()], [['bob'], []]);
  });

  it('is never handed to a computer standing by that has gone, whoever came on since', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    net.bringOn('bob');
    net.blocks(PRESENT_WINDOW_BLOCKS + 2); // bob's lid closes: no more check-ins
    net.bringOn('carol');
    assert.deepEqual(net.voters(), ['bob', 'carol', 'founder']);
    net.block({ off: ['founder'], away: ['bob'] });
    net.block({ away: ['bob'] });
    assert.ok(net.canMakeBlock(['bob', 'founder']), `carol carries on, not bob (${net.voters()} vote)`);
  });

  it('a computer that comes back from standing by after a long silence is not taken for silent at once', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    net.bringOn('bob');
    net.blocks(STANDBY_LAPSE_BLOCKS - 4);
    net.bringOn('carol');
    assert.deepEqual(net.voters(), ['bob', 'carol', 'founder']);
    // Its first signatures come in late; it has been a voter for moments only.
    net.blocks(4, { away: ['bob'] });
    assert.deepEqual(net.voters(), ['bob', 'carol', 'founder']);
  });

  it('all shut down in the same block: one stays responsible', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    net.block({ off: ['founder', 'bob', 'carol'] });
    assert.equal(net.voters().length, 3, 'nobody is left to take over, so they all keep their vote');
    assert.ok(net.voters().every((v) => net.seat(v).leaving));
    // The first one back on is enough to let the others go.
    net.block({ on: ['bob'] });
    assert.deepEqual(net.voters(), ['bob']);
  });
});

describe('computers that vanish without a word', () => {
  it('one of three: the others carry on, take it off after a while, and it comes back by itself', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    net.block();
    const limit = silenceLimitBlocks(3);
    let blocks = 0;
    while (net.voters().includes('carol')) {
      assert.equal(net.canMakeBlock(['carol']), true);
      net.block({ away: ['carol'] });
      blocks++;
      assert.ok(blocks <= limit + 2, 'taken off in time');
    }
    assert.ok(blocks >= limit - PRESENT_WINDOW_BLOCKS, `not before ${limit} blocks (was ${blocks})`);
    assert.equal(net.seat('carol').offHeight, net.height);
    assert.equal(net.voters().length, 1);
    assert.equal(net.standby().length, 1);
    // Nothing was taken from carol, and nothing but "on" is needed.
    net.blocks(DUTY_COOLDOWN_BLOCKS - 1);
    net.block({ on: ['carol', ...net.standby()] });
    assert.equal(net.voters().length, 3);
  });

  it('of five, two vanish one after the other, and the rest carry on throughout', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave', 'erin'] });
    for (const p of ['bob', 'carol', 'dave', 'erin']) net.bringOn(p);
    assert.equal(net.voters().length, 5);
    const away: string[] = [];
    for (const gone of ['erin', 'dave']) {
      away.push(gone);
      while (net.voters().includes(gone)) {
        assert.equal(net.canMakeBlock(away), true, `voters ${net.voters().join()} without ${away.join()}`);
        net.block({ away });
      }
    }
    assert.deepEqual(net.voters(), ['bob', 'carol', 'founder']);
  });

  it('a computer standing by that stops checking in is off after a while', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    net.blocks(STANDBY_LAPSE_BLOCKS - 1);
    assert.deepEqual(net.standby(), ['bob']);
    net.block();
    assert.deepEqual([net.voters(), net.standby()], [['founder'], []]);
  });

  it('checking in keeps it there, however long', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    for (let i = 0; i < 8; i++) {
      net.blocks(STANDBY_LAPSE_BLOCKS / 3 - 1);
      net.block({ on: ['bob'] });
    }
    assert.deepEqual(net.standby(), ['bob']);
  });

  it('a voter whose signature comes late now and then is not mistaken for a missing one', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    for (let i = 0; i < 80; i++) net.block({ away: i % 10 === 0 ? [] : ['carol'] });
    assert.deepEqual(net.voters(), ['bob', 'carol', 'founder']);
  });
});

describe('who may be on duty', () => {
  it('not a person who is not a miner, not one who is not verified, and not a closed account', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave'] });
    const set = (sql: string, name: string) => {
      for (const db of net.dbs) db.prepare(sql).run(net.person(name).accountId);
    };
    set('UPDATE miners SET is_active = 0 WHERE account_id = ?', 'bob');
    set('UPDATE accounts SET percent_human = 89 WHERE id = ?', 'carol');
    net.block({ changes: [net.enroll('bob')] });
    assert.equal(net.seat('bob'), null, 'only a miner can sign a computer up');
    set('UPDATE miners SET is_active = 1 WHERE account_id = ?', 'bob');
    net.block({ changes: [net.enroll('bob')] });
    set('UPDATE miners SET is_active = 0 WHERE account_id = ?', 'bob');
    net.block({ on: ['bob'] });
    for (const p of ['carol', 'dave']) net.bringOn(p);
    assert.deepEqual([net.voters(), net.standby()], [['founder'], ['dave']]);
    // Enrolled once, they come on by themselves as soon as they may.
    set('UPDATE miners SET is_active = 1 WHERE account_id = ?', 'bob');
    set('UPDATE accounts SET percent_human = 90 WHERE id = ?', 'carol');
    net.block({ on: ['bob', 'carol'] });
    assert.deepEqual(net.voters(), ['bob', 'carol', 'dave', 'founder']);
    // And go off when they no longer may.
    set(`UPDATE accounts SET percent_human = ${STAY_PERCENT_HUMAN} WHERE id = ?`, 'carol');
    net.block();
    assert.ok(net.voters().includes('carol'), 'losing part of the score is no reason to go');
    set(`UPDATE accounts SET percent_human = ${STAY_PERCENT_HUMAN - 1} WHERE id = ?`, 'carol');
    set('UPDATE accounts SET is_active = 0 WHERE id = ?', 'dave');
    net.block();
    assert.equal(net.voters().length + net.standby().length, 2);
    assert.ok(!net.voters().includes('carol') && !net.voters().includes('dave'));
  });

  it('someone who vouched for everybody and takes it all back does not end up as the only voter', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave', 'mallory'] });
    for (const p of ['bob', 'carol', 'dave', 'mallory']) net.bringOn(p);
    for (const db of net.dbs) {
      for (const p of ['bob', 'carol', 'dave']) db.prepare('UPDATE accounts SET percent_human = 89 WHERE id = ?').run(net.person(p).accountId);
    }
    net.blocks(3);
    assert.equal(net.voters().length, 5);
    assert.equal(rulesElectorate(net.db, net.height + 1).length, 5);
    // Shut down for a while, and back, at the lower score.
    net.block({ off: ['bob'] });
    net.blocks(DUTY_COOLDOWN_BLOCKS + 1);
    net.block({ on: ['bob'] });
    assert.ok(net.voters().includes('bob'));
  });

  it('points do not matter: an account with none can be on duty', () => {
    const net = new SeatNet({ people: ['bob'] });
    for (const db of net.dbs) db.prepare("UPDATE accounts SET earned_balance = '0' WHERE id = ?").run(net.person('bob').accountId);
    net.bringOn('bob');
    net.block({ off: ['founder'] });
    assert.deepEqual(net.voters(), ['bob']);
    const a = net.db.prepare('SELECT earned_balance, locked_balance FROM accounts WHERE id = ?').get(net.person('bob').accountId) as { locked_balance: string };
    assert.equal(a.locked_balance, '0', 'nothing is locked');
  });

  it('the last voter stays even when it no longer may, until another can take over', () => {
    const net = new SeatNet({ people: ['bob'] });
    for (const db of net.dbs) db.prepare('UPDATE accounts SET percent_human = 10 WHERE id = ?').run(net.person('founder').accountId);
    net.blocks(3);
    assert.deepEqual(net.voters(), ['founder']);
    net.bringOn('bob');
    assert.deepEqual(net.voters(), ['bob']);
  });

  it('signing two different blocks bars the owner for a while; the others carry on', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave'], protocolParams: { 'consensus.jail_blocks': 40 } });
    for (const p of ['bob', 'carol', 'dave']) net.bringOn(p);
    const bob = net.person('bob');
    const proof = doubleVote(
      { accountId: bob.accountId, ...bob.computer, account: bob.account, name: 'bob', chainDomain: net.domain } as never,
      net.height,
    );
    net.block({ evidence: [proof] });
    const at = net.height;
    assert.deepEqual(net.voters(), ['carol', 'dave', 'founder']);
    net.blocks(DUTY_COOLDOWN_BLOCKS + 1);
    net.block({ on: ['bob'] });
    assert.ok(!net.voters().includes('bob'), 'barred');
    net.blocks(40 - (net.height - at));
    net.block({ on: ['bob'] });
    assert.ok(net.voters().includes('bob'), 'the bar ends by itself');
  });

  it('no more than the limit vote; the next one waits for a free place', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave', 'erin'], protocolParams: { 'consensus.max_active_validators': 4 } });
    for (const p of ['bob', 'carol', 'dave', 'erin']) net.bringOn(p);
    assert.deepEqual(net.voters(), ['bob', 'carol', 'dave', 'founder']);
    net.block({ off: ['bob'] });
    net.block({ on: ['erin'] });
    assert.deepEqual(net.voters(), ['carol', 'dave', 'erin', 'founder']);
  });
});

describe('rule changes are decided by everyone who takes part, not only by who is on right now', () => {
  it('counts computers on duty before this block, and off for less than 30 days', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    net.block({ off: ['bob'] });
    const names = (h: number) => rulesElectorate(net.db, h).map((s) => net.nameOf(s.accountId)).sort();
    const next = net.height + 1;
    assert.deepEqual(names(next), ['bob', 'carol', 'founder']);
    assert.deepEqual(names(net.seat('bob').offHeight + ELECTORATE_WINDOW_BLOCKS + 1), ['carol', 'founder']);
    net.block({ changes: [net.enroll('dave')] });
    assert.deepEqual(names(net.height + 1), ['bob', 'carol', 'founder'], 'enrolling alone gives no say');
    net.block({ on: ['dave'] });
    assert.ok(!names(net.height).includes('dave'), 'nor does coming on in the very block of the decision');
    assert.ok(names(net.height + 1).includes('dave'));
    const score = (n: number) => net.db.prepare('UPDATE accounts SET percent_human = ? WHERE id = ?').run(n, net.person('bob').accountId);
    score(STAY_PERCENT_HUMAN);
    assert.ok(names(net.height + 1).includes('bob'), 'losing some of the score does not take the say away');
    score(STAY_PERCENT_HUMAN - 1);
    assert.ok(!names(net.height + 1).includes('bob'));
  });

  it('a limit above everyone\'s score can be taken back', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    for (const db of net.dbs) {
      db.exec('UPDATE accounts SET percent_human = 95');
      setParam(db, 'consensus.validator_min_percent_human', 96);
    }
    net.block();
    assert.deepEqual(net.voters(), ['bob', 'carol', 'founder']);
    assert.equal(rulesElectorate(net.db, net.height + 1).length, 3, 'they can still vote it down');
    // And going off for a night does not shut anyone out.
    net.block({ off: ['bob'] });
    net.blocks(DUTY_COOLDOWN_BLOCKS + 1);
    net.block({ on: ['bob'] });
    assert.equal(net.voters().length, 3);
  });
});

// ─── chooseVoters on random sets ──────────────────────────────────────────

/** A small repeatable random source. */
function randomSource(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('chooseVoters', () => {
  it('never picks a set that could not make the next block, never two, never more than the limit', () => {
    const rnd = randomSource(7);
    for (let run = 0; run < 20_000; run++) {
      const height = 1000;
      const n = Math.floor(rnd() * 12);
      const cap = 1 + Math.floor(rnd() * 8);
      const seats: Seat[] = Array.from({ length: n }, (_, i) => {
        const voting = rnd() < 0.6;
        const seen = height - 1 - Math.floor(rnd() * 8);
        return {
          accountId: `p${String(Math.floor(rnd() * 1e9))}-${i}`,
          nodePublicKey: '',
          vrfPublicKey: '',
          voting,
          enrolledAt: 0,
          seatedHeight: 0,
          lastSignedHeight: voting ? seen : 0,
          dutySeq: 0,
          readyHeight: voting ? null : seen,
          presentSince: Math.floor(rnd() * 900),
          leaving: false,
          offHeight: 0,
        };
      });
      const there = (s: Seat) => (s.voting ? s.lastSignedHeight : s.readyHeight!) >= height - PRESENT_WINDOW_BLOCKS;
      const next = chooseVoters(seats, height, cap);
      if (next === null) {
        assert.equal(seats.filter(there).length, 0, 'gives up only when nobody is there');
        continue;
      }
      assert.ok(next.length >= 1 && next.length !== 2 && next.length <= Math.max(1, cap));
      assert.ok(next.filter(there).length >= quorumOf(next.length), 'the ones there are enough for the next block');
      assert.ok(next.every((s) => seats.includes(s)));
      const shuffled = [...seats].sort(() => rnd() - 0.5);
      assert.deepEqual(chooseVoters(shuffled, height, cap)!.map((s) => s.accountId), next.map((s) => s.accountId), 'the order they are stored in does not matter');
    }
  });
});

// ─── A long random life ───────────────────────────────────────────────────

describe('a long random life of six computers', () => {
  for (const seed of [1, 2, 3, 4]) {
    it(`shut down and started at random, the network never stops (seed ${seed})`, () => {
      const rnd = randomSource(seed);
      const names = ['founder', 'bob', 'carol', 'dave', 'erin', 'frank'];
      const net = new SeatNet({ people: names.slice(1), nodes: 1 });
      net.block({ changes: names.slice(1).map((n) => net.enroll(n)) });
      // What each computer does: running (and saying so when it may), shutting
      // down (until the chain lets it go), or switched off.
      const state = new Map<string, 'running' | 'stopping' | 'off'>(names.map((n) => [n, n === 'founder' ? 'running' : 'off']));
      for (let i = 0; i < 400; i++) {
        const on: string[] = [];
        const off: string[] = [];
        for (const name of names) {
          const seat = net.seat(name);
          const onDuty = seat.voting || seat.readyHeight !== null;
          const now = state.get(name)!;
          if (now === 'running') {
            if (rnd() < 0.03) {
              state.set(name, 'stopping');
            } else if (!seat.voting && (seat.readyHeight === null || net.height - seat.readyHeight >= 2)) {
              on.push(name);
            }
          } else if (now === 'off' && rnd() < 0.05) {
            state.set(name, 'running');
          }
          if (state.get(name) === 'stopping') {
            const lonely = net.voters().length === 1 && net.standby().length === 0;
            if (!onDuty) state.set(name, 'off');
            else if (!seat.leaving) {
              if (lonely && seat.voting) state.set(name, 'running'); // its owner is told, and leaves it on
              else off.push(name);
            }
          }
        }
        const away = net.voters().filter((v) => state.get(v) === 'off');
        assert.equal(net.canMakeBlock(away), true, `block ${net.height + 1}: ${net.voters().join()} without ${away.join()}`);
        net.block({ on, off });
      }
    });
  }
});
