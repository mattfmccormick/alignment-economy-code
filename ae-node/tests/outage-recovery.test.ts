// A network that lost machines starts again by itself (December 2026).
//
// In a simulated outage a network of four lost two machines for a minute and
// never made another block: not when they came back, not after all four were
// restarted. Two laptops, one of them off for three minutes: the same. The two
// machines left over kept starting new rounds on their own clocks, every
// message for another round was thrown away, and each round waited longer than
// the last, so the four never met in one round again. The chain had to be
// lined up by hand.
//
// What is tested here is the whole repair (top of bft-driver.ts): validators
// wait for each other instead of running rounds alone, join the round the
// others are in, keep early votes, cap their timeouts, send votes again, and
// still have the block they were locked on after a restart, however old it is.
//
// helpers/sim-net.ts runs the real round code on a simulated clock and checks
// on every step that no two machines ever commit different blocks and that no
// machine ever signs two different votes for the same slot.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { SimNet, seededRandom } from './helpers/sim-net.js';
import { ConsensusLog } from '../src/core/consensus/consensus-log.js';
import { selectProposer } from '../src/core/consensus/proposer-selection.js';
import { MAX_PROPOSER_ROUND } from '../src/core/consensus/block-vrf.js';
import { MAX_LONE_JOIN } from '../src/core/consensus/bft-driver.js';
import { quorumOf } from '../src/core/consensus/quorum.js';
import { voteFrom } from './helpers/consensus-harness.js';

/**
 * Seconds a network may take to make a block once enough machines are back: the
 * 3 s start-up delay, a round that fails because one of them came in halfway,
 * and the round after it.
 */
const SOON = 45;

describe('a network that lost its quorum', () => {
  for (const [n, off] of [
    [4, [2, 3]],
    [4, [1, 2, 3]],
    [2, [1]],
    [3, [1, 2]],
    [7, [0, 3, 6]],
  ] as const) {
    for (const seconds of n === 2 || n === 4 ? [20, 180, 3600] : [600]) {
      it(`${off.length} of ${n} machines off for ${seconds} s: stops, then goes on by itself`, () => {
        const net = new SimNet({ validators: n, seed: n * 1000 + seconds });
        net.run(38);
        assert.ok(net.height() >= 3, net.describe());
        for (const i of off) net.stop(i);
        net.run(5);
        const stuckAt = net.height();
        net.run(seconds);
        assert.equal(net.height(), stuckAt, 'no block without a quorum');
        const on = net.nodes.find((x) => x.up)!.driver!;
        assert.equal(on.getQuorumStatus().waiting, true, 'and the machines left know why');
        assert.ok(on.getCurrentRound() < 3, 'they wait where the others will find them');

        // Just enough machines come back.
        const q = quorumOf(n);
        for (const i of off.slice(0, q - (n - off.length))) net.start(i);
        net.secondsToNextBlock(SOON);
        for (const i of off) net.start(i);
        net.run(60);
        assert.ok(net.height() >= stuckAt + 4, `and it keeps going: ${net.describe()}`);
        for (const x of net.nodes) assert.equal(x.driver!.getQuorumStatus().waiting, false);
      });
    }
  }

  // What a network of people's own computers needs most: any one of three may
  // simply vanish (power cut, lid closed), and the others go on without it.
  it('any one of three machines vanishes: the others go on, and it catches up when it is back', () => {
    for (let gone = 0; gone < 3; gone++) {
      const net = new SimNet({ validators: 3, seed: 90 + gone });
      net.run(38);
      const at = net.height();
      net.stop(gone);
      net.run(600);
      assert.ok(net.height() >= at + 30, `without machine ${gone}: ${net.describe()}`);
      net.start(gone);
      net.run(60);
      assert.ok(net.nodes[gone].disk.chain.size >= net.height() - 1, `it is back: ${net.describe()}`);
    }
  });

  it('all machines lose power at once and come back one by one', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const net = new SimNet({ validators: 4, seed });
      net.run(20 + net.random() * 10); // some point within a block
      for (const n of net.nodes) net.stop(n.index);
      net.run(900);
      for (const i of [2, 0, 3]) {
        net.start(i);
        net.run(net.random() * 40);
      }
      net.secondsToNextBlock(SOON);
      net.start(1);
      net.run(30);
    }
  });

  it('a network split in two halves stops, and goes on when the link is back', () => {
    const net = new SimNet({ validators: 4, seed: 5 });
    net.run(31);
    const across = [[0, 2], [0, 3], [1, 2], [1, 3]] as const;
    for (const [a, b] of across) net.disconnect(a, b);
    net.run(600);
    const stuckAt = net.height();
    net.run(600);
    assert.equal(net.height(), stuckAt);
    for (const [a, b] of across) net.connect(a, b);
    net.secondsToNextBlock(SOON);
  });
});

describe('machines in different rounds find each other', () => {
  it('machines far apart, as the old code left them', () => {
    // The signing records of the network that froze: each machine may only
    // sign in rounds after the last one it signed in.
    for (const rounds of [[40, 36, 33, 39], [1, 2, 3, 4], [0, 0, 0, 900]]) {
      const net = new SimNet({ validators: 4, seed: 9, off: true });
      rounds.forEach((round, i) => {
        net.signedUpTo(i, 1, round);
        net.start(i);
      });
      net.secondsToNextBlock(60);
      net.run(40);
      assert.ok(net.height() >= 4, net.describe());
    }
  });

  it('four machines, one off, and one that restarted often is many rounds ahead', () => {
    const net = new SimNet({ validators: 4, seed: 10, off: true });
    net.signedUpTo(2, 1, 60);
    for (const i of [0, 1, 2]) net.start(i);
    net.secondsToNextBlock(90);
  });

  it('one machine rounds ahead does not stop the other from joining it, on a network of two', () => {
    const net = new SimNet({ validators: 2, seed: 3, off: true });
    net.signedUpTo(1, 1, 25);
    net.start(0);
    net.run(45);
    net.start(1);
    net.secondsToNextBlock(SOON);
  });

  it('two machines further apart than one is believed at once, whatever the one ahead voted', () => {
    const votedFor = new Set<string>();
    for (let round = 4 * MAX_LONE_JOIN; round < 4 * MAX_LONE_JOIN + 6; round++) {
      const net = new SimNet({ validators: 2, seed: 3, off: true });
      net.signedUpTo(0, 1, round);
      net.signedUpTo(1, 1, 3);
      net.start(0);
      net.run(60); // alone, it waits with what it voted: for its own block if it was its turn, for nothing if not
      const ahead = net.nodes[0].driver as unknown as { log: ConsensusLog; getCurrentRound(): number };
      const votes = ahead.log.votesBy(1, ahead.getCurrentRound(), net.nodes[0].validator.accountId);
      assert.ok(votes.length > 0);
      votedFor.add(votes.some((v) => v.blockHash !== null) ? 'a block' : 'nothing');
      net.start(1);
      net.secondsToNextBlock(300);
    }
    assert.equal(votedFor.size, 2, 'both kinds were tried');
  });

  it('one faulty machine claiming a far round moves nobody on a network of four', () => {
    const net = new SimNet({ validators: 4, seed: 4 });
    net.run(20);
    net.stop(3);
    const bad = net.nodes[3].validator;
    for (let i = 0; i < 20; i++) {
      const height = net.height() + 1;
      for (const n of [0, 1, 2]) {
        net.deliver(n, { type: 'vote', body: voteFrom(bad, 'prevote', height, 9_000 + i, null) });
      }
      net.run(2);
      for (const n of [0, 1, 2]) assert.ok(net.nodes[n].driver!.getCurrentRound() < 10, net.describe());
    }
    net.secondsToNextBlock(SOON);
  });
});

describe('a block that was almost committed when the power went', () => {
  /**
   * Stop every machine the moment enough of them are locked on a block nobody
   * has committed that no other block can be (one of two, two of four: without
   * them there is no quorum, and they may vote for nothing else).
   */
  function cutPowerOnLock(net: SimNet): string {
    const total = net.nodes.length;
    const enough = total - Math.floor((2 * total) / 3);
    for (let i = 0; i < 20_000; i++) {
      net.run(0.005);
      const locked = net.nodes
        .filter((n) => n.driver!.getCurrentHeight() === net.height() + 1)
        .map((n) => n.driver!.getCurrentLock()?.blockHash)
        .filter((h) => h !== undefined);
      if (locked.length >= enough) {
        for (const n of net.nodes) net.stop(n.index);
        return locked[0]!;
      }
    }
    throw new Error('never saw a lock');
  }

  for (const n of [2, 4]) {
    it(`${n} machines: an hour later it is committed, not stuck on its age or its missing content`, () => {
      const net = new SimNet({ validators: n, seed: 70 + n, delayMs: [20, 60] });
      net.run(20);
      const hash = cutPowerOnLock(net);
      const height = net.height() + 1;
      net.run(3600);
      for (const x of net.nodes) net.start(x.index);
      net.secondsToNextBlock(60);
      net.run(5);
      assert.equal(net.nodes[0].disk.chain.get(height)?.hash, hash, 'the block the locked machines held');
      net.secondsToNextBlock(SOON);
    });
  }

  it('without the kept block, two machines are stuck for good (why it is kept)', () => {
    const net = new SimNet({ validators: 2, seed: 72, delayMs: [20, 60] });
    net.run(20);
    cutPowerOnLock(net);
    const height = net.height();
    for (const n of net.nodes) n.disk.kept = null;
    net.run(3600);
    for (const n of net.nodes) net.start(n.index);
    net.run(600);
    assert.equal(net.height(), height);
  });
});

describe('votes that decide a block, arriving late or at the wrong place', () => {
  /** Let time pass in small steps until `done`. */
  const runUntil = (net: SimNet, done: () => boolean, limit = 60): void => {
    for (let t = 0; t < limit; t += 0.1) {
      if (done()) return;
      net.run(0.1);
    }
    assert.fail(`not within ${limit} s: ${net.describe()}`);
  };

  it('a block 2/3 voted to commit is committed, though the node has moved on to a later round', () => {
    const net = new SimNet({ validators: 4, seed: 5 });
    runUntil(net, () => net.height() === 1);
    // At height 2 nobody gets anybody else's round 0 precommit in time.
    const late = new Map<string, Parameters<NonNullable<SimNet['drop']>>[2]>();
    net.drop = (_from, _to, m) => {
      if (m.type !== 'vote' || m.body.kind !== 'precommit' || m.body.height !== 2 || m.body.round !== 0) return false;
      late.set(m.body.signature, m);
      return true;
    };
    runUntil(net, () => net.nodes[0].driver!.getCurrentRound() > 0);
    const target = net.nodes[0].driver!;
    assert.equal(target.getCurrentHeight(), 2);
    assert.equal(late.size, 4);
    for (const m of late.values()) net.deliver(0, m);
    assert.equal(net.nodes[0].disk.chain.size, 2, 'committed at once');
    net.drop = null;
    net.run(60);
    assert.ok(net.height() >= 5, net.describe());
  });

  it('a node that has the votes but not the block hands them to those who have the block', () => {
    const net = new SimNet({ validators: 4, seed: 6 });
    // At a height machine 3 does not propose first, only it hears the
    // precommits, and it never gets the block.
    let h = 2;
    while (selectProposer(net.validators(), h, `seed-${h}`, 0)!.accountId === net.nodes[3].validator.accountId) h++;
    runUntil(net, () => net.height() === h - 1, 120);
    net.drop = (_from, to, m) =>
      (m.type === 'block' && m.body.height === h && to === 3) ||
      (m.type === 'vote' && m.body.kind === 'precommit' && m.body.height === h && to !== 3);
    runUntil(net, () => net.nodes[3].awaited !== null);
    // Machine 2 goes. 0 and 1 have the block and their own votes, one short of
    // three; its vote exists only on machine 3 now.
    net.stop(2);
    net.drop = null;
    assert.equal(net.height(), h - 1);
    net.secondsToNextBlock(SOON);
    net.run(90);
    assert.ok(net.height() >= h + 2, net.describe());
    assert.equal(net.nodes[3].disk.chain.size, net.height());
  });

  it('the votes that bind one machine to a block reach the others many rounds later', () => {
    // Three of four machines, so each one is needed. Machine 2 alone learns
    // that all three prevoted the block, and is bound to it from then on.
    const net = new SimNet({ validators: 4, seed: 7 });
    net.stop(3);
    runUntil(net, () => net.height() === 1);
    let bound: { hash: string; round: number } | null = null;
    net.drop = (from, to, m) => {
      if (m.body.height !== 2) return false;
      const lock = net.nodes[2].driver!.getCurrentLock();
      if (lock && !bound) bound = { hash: lock.blockHash, round: lock.round };
      if (m.type === 'vote' && m.body.kind === 'prevote' && to !== 2) return !bound || m.body.round === bound.round;
      // Nor does it get to propose that block again while the rounds go by.
      return from === 2 && m.type !== 'vote';
    };
    // Long enough that the block is too old to vote for on its own (300 s).
    const ageOf = (hash: string) => net.nowSec - net.nodes[2].blocks.get(hash)!.timestamp;
    runUntil(
      net,
      () => net.nodes[0].driver!.getCurrentRound() > 2 * ConsensusLog.MAX_ROUNDS_PER_SIGNER && ageOf(bound!.hash) > 300,
      1200,
    );
    assert.equal(net.height(), 1);
    assert.equal(net.nodes[2].driver!.getCurrentLock()?.blockHash, bound!.hash);
    for (const i of [0, 1]) assert.equal(net.nodes[i].driver!.wasAgreedOn(bound!.hash), false);
    net.drop = null;
    net.secondsToNextBlock(400);
    net.run(5);
    assert.equal(net.nodes[2].disk.chain.get(2)?.hash, bound!.hash);
  });

  it('one machine that knows why it is bound to a block tells the others, though it is hardly ever drawn to propose', () => {
    // Machine 0 alone hears three votes for the block of round 0; then one of the three voters is gone.
    const net = new SimNet({ validators: 4, seed: 3, proposerWeights: [1, 1000, 1000, 1000] });
    runUntil(net, () => net.height() === 1);
    net.drop = (_from, to, m) => m.type === 'vote' && m.body.height === 2 && m.body.round === 0 && m.body.kind === 'prevote' && to !== 0;
    runUntil(net, () => net.nodes[0].driver!.getCurrentLock() !== null);
    net.stop(3);
    runUntil(net, () => net.nodes[1].driver!.getCurrentRound() > 0);
    net.drop = null;
    net.secondsToNextBlock(SOON);
  });

  it('a node whose own vote completes 2/3 commits, also when a double vote hides that from the round', () => {
    const net = new SimNet({ validators: 4, seed: 5 });
    const proposer = (h: number) => selectProposer(net.validators(), h, `seed-${h}`, 0)!.accountId;
    let h = 2;
    while ([0, 3].some((i) => proposer(h) === net.nodes[i].validator.accountId)) h++;
    runUntil(net, () => net.nodes.every((n) => n.disk.chain.size === h - 1), 200);
    net.stop(3);
    const me = net.nodes[0];
    const blockHere = () => [...me.blocks.values()].find((b) => b.height === h)?.hash;
    // Node 0 gets the block, but the prevotes only at the end, and no real precommit.
    const prevotes = new Map<string, Parameters<NonNullable<SimNet['drop']>>[2]>();
    net.drop = (_from, to, m) => {
      if (m.type !== 'vote' || m.body.height !== h) return false;
      if (to === 0 && m.body.kind === 'prevote' && m.body.validatorAccountId !== me.validator.accountId) prevotes.set(m.body.signature, m);
      return to === 0 || m.body.kind === 'precommit';
    };
    runUntil(net, () => blockHere() !== undefined && me.driver!.getCurrentPhase() === 'prevote' && prevotes.size === 2);
    const block = blockHere()!;
    // Machine 3 voted twice: first for nothing, which is the vote the round counts.
    for (const [i, hash] of [[3, null], [3, block], [1, block]] as const) net.deliver(0, net.voteBy(i, 'precommit', h, 0, hash));
    assert.equal(me.disk.chain.has(h), false);
    for (const m of prevotes.values()) net.deliver(0, m);
    assert.equal(me.disk.chain.get(h)?.hash, block);
  });

  it('a height that was decided before a node got to it is committed right away', () => {
    const net = new SimNet({ validators: 4, seed: 9 });
    runUntil(net, () => net.height() === 1 && net.nodes.every((n) => n.disk.chain.size === 1));
    // Node 0 misses how height 2 ended, and hears all of height 3 meanwhile.
    const decided: Parameters<NonNullable<SimNet['drop']>>[2][] = [];
    net.drop = (_from, to, m) => {
      if (to !== 0 || m.type !== 'vote' || m.body.height !== 2 || m.body.kind !== 'precommit') return false;
      decided.push(m);
      return true;
    };
    const me = net.nodes[0];
    for (let t = 0; t < 60 && net.nodes[1].disk.chain.size < 3; t += 0.1) net.run(0.1);
    net.run(0.2);
    assert.equal(me.disk.chain.size, 1);
    net.drop = null;
    for (const m of decided) net.deliver(0, m);
    net.run(0.1);
    assert.ok(me.disk.chain.has(2) && me.disk.chain.has(3), net.describe());
  });

  it('news of another round that comes while a node is busy with its own is acted on right after', () => {
    const net = new SimNet({ validators: 4, seed: 8 });
    runUntil(net, () => net.height() === 1);
    const me = net.nodes[0].driver!;
    // In the middle of sending its first vote of height 2, node 0 hears that two others are in round 5.
    let told = false;
    net.drop = (from, _to, m) => {
      if (!told && from === 0 && m.type === 'vote' && m.body.height === 2 && m.body.validatorAccountId === net.nodes[0].validator.accountId) {
        told = true;
        for (const i of [1, 2]) net.deliver(0, net.voteBy(i, 'prevote', 2, 5, null));
      }
      return false;
    };
    runUntil(net, () => told);
    assert.equal(me.getCurrentHeight(), 2);
    assert.equal(me.getCurrentRound(), 5);
  });
});

describe('one faulty machine of four', () => {
  const until = (net: SimNet, what: string, done: () => boolean, step = 0.01, limit = 120): void => {
    for (let t = 0; t < limit; t += step) {
      if (done()) return;
      net.run(step);
    }
    assert.fail(`never: ${what}: ${net.describe()}`);
  };

  /**
   * Machine 3 signs two different votes in two rounds, so that each of the
   * others ends up sure of one of two blocks, and then goes away for good. The
   * three honest machines are all on and can all hear each other.
   */
  it('cannot leave the others stuck on two different blocks by signing two different votes', () => {
    const net = new SimNet({ validators: 4, seed: 100 });
    const D = 3;
    const proposer = (h: number, r: number) =>
      net.nodes.findIndex((n) => n.validator.accountId === selectProposer(net.validators(), h, `seed-${h}`, r)!.accountId);
    let h = 2;
    while (proposer(h, 0) === D || proposer(h, 1) === D || proposer(h, 0) === proposer(h, 1)) h++;
    const [B, A] = [proposer(h, 0), proposer(h, 1)];
    const C = [0, 1, 2].find((i) => i !== A && i !== B)!;
    const bad = net.nodes[D].validator;
    const tell = (i: number, round: number, hash: string | null) =>
      net.deliver(i, net.voteBy(D, 'prevote', h, round, hash));
    const blockOf = (i: number, not?: string) =>
      [...net.nodes[i].blocks.values()].find((b) => b.height === h && b.hash !== not)?.hash;
    const lockOf = (i: number) => net.nodes[i].driver!.getCurrentLock()?.blockHash;

    until(net, `everyone at height ${h}`, () => net.nodes.every((n) => n.disk.chain.size === h - 1), 0.1, 600);
    net.stop(D);
    // Round 0: C does not get B's block, and only B hears machine 3 vote for it.
    let y: string | undefined;
    net.drop = (from, to, m) => {
      if (m.type === 'block' && m.body.height === h) {
        y ??= m.body.hash;
        return m.body.hash === y && to === C;
      }
      return m.type === 'vote' && m.body.validatorAccountId === bad.accountId;
    };
    until(net, 'B proposes', () => blockOf(B) !== undefined, 0.001);
    tell(B, 0, blockOf(B)!);
    for (const i of [A, C]) tell(i, 0, null);
    until(net, 'B is bound to its block', () => lockOf(B) === y);
    until(net, 'round 1', () => net.nodes[A].driver!.getCurrentRound() === 1);
    // Round 1: A and C hear it vote for A's block, B hears something else.
    until(net, 'A proposes', () => blockOf(A, y) !== undefined, 0.001);
    const x = blockOf(A, y)!;
    tell(B, 1, null);
    for (const i of [A, C]) tell(i, 1, x);
    until(net, 'A and C are bound to the other block', () => lockOf(A) === x && lockOf(C) === x);
    assert.equal(lockOf(B), y);

    net.drop = null; // nothing is lost from here on
    net.secondsToNextBlock(90);
    net.run(5);
    for (const i of [A, B, C]) assert.equal(net.nodes[i].disk.chain.get(h)?.hash, x);
  });

  it('cannot send the others so far ahead that a machine that comes back never finds them', () => {
    const net = new SimNet({ validators: 4, seed: 100 });
    net.run(40);
    until(net, 'between two blocks', () => net.nodes[2].driver!.getCurrentPhase() === null);
    net.stop(2);
    net.stop(3);
    net.run(40);
    const height = net.height() + 1;
    net.deliver(0, net.voteBy(3, 'prevote', height, 900_000, null));
    net.run(120);
    for (const i of [0, 1]) assert.ok(net.nodes[i].driver!.getCurrentRound() < 1000, net.describe());
    net.start(2);
    net.secondsToNextBlock(60);
  });

  it('cannot end the chain for good with one vote for the last round there is', () => {
    // With fewer than four machines one of them has to be believed; with four,
    // one honest machine away is enough to need the faulty one.
    for (const validators of [2, 3, 4]) {
      const net = new SimNet({ validators, seed: 7 });
      net.run(40);
      const bad = validators - 1;
      until(net, 'between two blocks', () => net.nodes.every((n) => n.driver!.getCurrentPhase() === null), 0.1);
      for (let i = validators === 4 ? 2 : bad; i < validators; i++) net.stop(i);
      net.run(1);
      const height = net.height() + 1;
      for (let i = 0; i < Math.min(2, bad); i++) net.deliver(i, net.voteBy(bad, 'prevote', height, MAX_PROPOSER_ROUND, null));
      net.run(1800);
      // Half an hour without it. At this pace the others would need more than a year to get to that round.
      const halfHoursInAYear = 365 * 48;
      assert.ok(net.nodes[0].driver!.getCurrentRound() * halfHoursInAYear < MAX_PROPOSER_ROUND, net.describe());
      net.start(validators === 4 ? 2 : bad); // it behaves from now on
      net.secondsToNextBlock(300);
      for (const n of net.nodes) net.stop(n.index);
      for (const n of net.nodes) net.start(n.index);
      net.secondsToNextBlock(60);
    }
  });

  it('cannot lead the others on to the last round with one vote after another, each a little further', () => {
    for (const validators of [2, 3]) {
      const net = new SimNet({ validators, seed: 7 });
      net.run(40);
      const bad = validators - 1;
      for (let i = 1; i < validators; i++) net.stop(i);
      net.run(30);
      const height = net.height() + 1;
      const round = () => net.nodes[0].driver!.getCurrentRound();
      for (let i = 0; i < 100; i++) net.deliver(0, net.voteBy(bad, 'prevote', height, round() + MAX_LONE_JOIN - 1, null));
      net.run(60);
      assert.ok(round() < 2 * MAX_LONE_JOIN, net.describe());
      for (let i = 1; i < validators; i++) net.start(i); // it behaves from now on
      net.secondsToNextBlock(120);
    }
  });

  it('cannot be kept far away by anyone who sends its one false vote again and again', () => {
    for (const validators of [2, 3]) {
      const net = new SimNet({ validators, seed: 2, delayMs: [5, 300] });
      net.run(50);
      const height = net.height() + 1;
      const bad = validators - 1;
      net.stop(bad);
      net.run(5);
      const lie = net.voteBy(bad, 'prevote', height, 3_000_000_000, 'ab'.repeat(32));
      const replay = () => {
        for (const n of net.nodes) if (n.index !== bad && n.driver!.getCurrentHeight() === height) net.deliver(n.index, lie);
      };
      replay();
      net.run(60);
      net.start(bad); // it behaves from now on
      let seconds = 0;
      for (; net.height() < height && seconds < 300; seconds++) {
        net.run(1);
        replay();
      }
      assert.ok(seconds < 300, net.describe());
    }
  });

  it('is waited for in the round it votes in, not chased to one it named before', () => {
    // Three of four are on, so it is needed, and it proposes nearly every block.
    for (const validators of [2, 4]) {
      const bad = validators - 1;
      const net = new SimNet({ validators, seed: 1, proposerWeights: Array.from({ length: validators }, (_, i) => (i === bad ? 100 : 1)) });
      net.run(40);
      const height = net.height() + 1;
      net.stop(bad);
      if (validators === 4) net.stop(2);
      net.run(5);
      for (const n of net.nodes) if (n.up) net.deliver(n.index, net.voteBy(bad, 'prevote', height, 3_000_000_000, null));
      net.run(60);
      net.start(bad); // it behaves from now on
      net.secondsToNextBlock(120);
    }
  });

  it('costs the others nothing by having a vote sent again that is one too many to keep', () => {
    const net = new SimNet({ validators: 4, seed: 100 });
    net.run(40);
    net.stop(2);
    net.stop(3);
    net.run(40);
    const me = net.nodes[0].driver!;
    const height = net.height() + 1;
    assert.equal(me.getQuorumStatus().waiting, true);
    const hashOf = (i: number) => createHash('sha256').update(`block ${i}`).digest('hex');
    const votes = [0, 1, 2, 3].map((i) => net.voteBy(3, 'prevote', height, 0, hashOf(i)));
    let evidence = 0;
    (me as unknown as { config: { onEquivocation: () => void } }).config.onEquivocation = () => evidence++;
    for (const v of votes) net.deliver(0, v);
    assert.ok(evidence >= 1, 'the double vote is noted');
    const noted = evidence;
    for (let i = 0; i < 50; i++) net.deliver(0, votes[3]);
    assert.equal(evidence, noted, 'and not again for every copy');
  });

  it('cannot fill the memory of the others with blocks for rounds far ahead', () => {
    const net = new SimNet({ validators: 4, seed: 100 });
    net.run(20);
    net.stop(3);
    const bad = net.nodes[3].validator;
    const height = net.height() + 1;
    until(net, 'the round starts', () => net.nodes[0].driver!.getCurrentPhase() !== null);
    let sent = 0;
    for (let round = 0; round < 400; round++) {
      if (selectProposer(net.validators(), height, `seed-${height}`, round)!.accountId !== bad.accountId) continue;
      sent++;
      net.deliver(0, net.proposalBy(3, height, round, createHash('sha256').update(`${round}`).digest('hex')));
    }
    assert.ok(sent > 50);
    const pinned = net.nodes[0].driver!.getPinnedHashes().size;
    assert.ok(pinned >= 1 && pinned <= 10, `${pinned} blocks kept safe`);
  });
});

describe('machines that hear each other only through another one', () => {
  // As behind two home routers, with a node in between that has no vote.
  for (const validators of [2, 4]) {
    it(`${validators} machines that each lost the connection for a while, one half after the other`, () => {
      const net = new SimNet({ validators, observers: 1, seed: 11, off: true });
      const hub = validators;
      for (let a = 0; a < validators; a++) for (let b = 0; b < a; b++) net.disconnect(a, b);
      for (const n of net.nodes) net.start(n.index);
      net.run(38);
      while (!net.nodes.every((n) => n.driver!.getCurrentPhase() === null)) net.run(0.1); // between two blocks
      const first = Array.from({ length: validators / 2 }, (_, i) => i);
      const second = first.map((i) => i + validators / 2);
      for (const i of first) net.disconnect(i, hub);
      net.run(20);
      for (const i of second) net.disconnect(i, hub);
      net.run(1);
      for (const i of first) net.connect(i, hub);
      net.run(20);
      const stuckAt = net.height();
      for (const i of second) net.connect(i, hub);
      net.secondsToNextBlock(SOON);
      net.run(60);
      assert.ok(net.height() >= stuckAt + 4, net.describe());
    });
  }

  it('one bound to another block learns through it what the others agreed on', () => {
    // Machine C is bound to the block of round 0 and restarts. A, B and D agree
    // on another one in round 1, and D goes. C counts as back the moment it
    // votes, so the one in between stops waiting, and with that stopped passing
    // on the old votes C needs. How it went depended on when C came back.
    for (const gap of [31, 41, 51, 61]) {
      const net = new SimNet({ validators: 4, observers: 1, seed: 1, off: true });
      const hub = 4;
      for (let a = 0; a < 4; a++) for (let b = 0; b < a; b++) net.disconnect(a, b);
      for (const n of net.nodes) net.start(n.index);
      const until = (what: string, done: () => boolean) => {
        for (let t = 0; t < 300; t += 0.01) {
          if (done()) return;
          net.run(0.01);
        }
        assert.fail(`never: ${what}: ${net.describe()}`);
      };
      const proposer = (h: number, r: number) =>
        net.nodes.findIndex((n) => n.validator.accountId === selectProposer(net.validators(), h, `seed-${h}`, r)!.accountId);
      let h = 2;
      while (proposer(h, 0) === proposer(h, 1)) h++;
      until('the height', () => net.nodes.every((n) => n.disk.chain.size === h - 1));
      const B = proposer(h, 1);
      const C = [0, 1, 2, 3].find((i) => i !== B)!;
      const [A, D] = [0, 1, 2, 3].filter((i) => i !== B && i !== C);
      const lock = (i: number) => net.nodes[i].driver?.getCurrentLock() ?? null;
      net.drop = (_from, to, m) =>
        m.type === 'vote' &&
        m.body.height === h &&
        ((m.body.kind === 'prevote' && m.body.round === 0 && to !== C && to !== hub) ||
          (m.body.kind === 'precommit' && m.body.blockHash !== null));
      until('C is bound', () => lock(C) !== null);
      net.stop(C);
      until('A and B are bound to the next one', () => (lock(A)?.round ?? 0) >= 1 && (lock(B)?.round ?? 0) >= 1);
      const agreed = lock(A)!.blockHash;
      net.stop(D);
      net.run(gap);
      net.drop = null;
      net.start(C);
      for (let t = 0; t < 2 * SOON && net.height() < h; t++) {
        // The real node passes the block itself on again in every round it is
        // proposed in (network/peer.ts); the simulation sends it once.
        if (net.nodes[C].driver!.getCurrentHeight() === h) net.nodes[C].blocks.set(agreed, net.nodes[A].blocks.get(agreed)!);
        net.run(1);
      }
      assert.ok(net.height() >= h, `back after ${gap} s: ${net.describe()}`);
    }
  });

  it('the one in between does not call the network paused right after a block', () => {
    const net = new SimNet({ validators: 4, observers: 1, seed: 12 });
    net.run(20);
    const hub = net.nodes[4];
    const idle = () => net.nodes.every((n) => n.driver!.getCurrentPhase() === null && n.disk.chain.size === net.height());
    while (!idle()) net.run(0.1);
    // Cut off, it hears nothing of the next block, until all at once.
    const was = hub.disk.chain.size;
    const height = was + 1;
    for (let i = 0; i < 4; i++) net.disconnect(i, 4);
    for (let t = 0; t < 60 && !hub.driver!.getQuorumStatus().waiting; t++) net.run(1);
    assert.equal(hub.driver!.getQuorumStatus().waiting, true, net.describe());
    assert.equal(hub.driver!.getCurrentRound(), 0);
    const [block] = [...net.nodes[0].disk.chain.values()].filter((b) => b.height === height);
    net.deliver(4, { type: 'block', body: block });
    for (const v of net.nodes.slice(0, 4)) {
      net.deliver(4, net.voteBy(v.index, 'precommit', height, 0, block.hash));
    }
    assert.equal(hub.disk.chain.size, was + 1);
    assert.equal(hub.driver!.getQuorumStatus().waiting, false);
  });
});

describe('random outages', () => {
  // Machines and links go down and come back at random, messages get lost,
  // some outages last longer than a block stays valid. Once everything needed
  // is back, blocks must follow soon; nothing may ever be decided twice.
  function recoversFrom(validators: number, seed: number, clocks: boolean): void {
    const rnd = seededRandom(validators * 7919 + seed);
    const net = new SimNet({ validators, seed, delayMs: [5, 150], blockIntervalMs: 4000 });
    const pick = (): number => Math.floor(rnd() * validators);
    for (let trouble = 0; trouble < 12; trouble++) {
      const loss = rnd() < 0.3 ? rnd() * 0.5 : 0;
      net.drop = loss > 0 ? () => rnd() < loss : null;
      for (let i = 0; i < 1 + rnd() * validators; i++) {
        const a = pick();
        const b = pick();
        const what = rnd();
        if (what < 0.45) net.stop(a);
        else if (what < 0.75) net.start(a);
        else if (what < 0.9 && a !== b) net.disconnect(a, b);
        else if (a !== b) net.connect(a, b);
        net.run(rnd() * 8);
      }
      if (clocks) for (const n of net.nodes) if (rnd() < 0.4) n.clockOffSec = [0, -5, -60, -250, 250, 60][Math.floor(rnd() * 6)];
      net.run(rnd() < 0.15 ? 400 + rnd() * 600 : rnd() * 60);
    }
    net.drop = null;
    for (let a = 0; a < validators; a++) for (let b = a + 1; b < validators; b++) net.connect(a, b);
    for (const n of net.nodes) net.start(n.index);
    // Each clock is set right at some moment while they are finding each other again.
    if (clocks) for (const n of net.nodes) net.clock.setTimeout(() => { n.clockOffSec = 0; }, rnd() * 40_000);
    try {
      // Usually seconds. The worst of thousands of runs took under three
      // minutes: many failed rounds first, and then the one machine bound
      // to a block has to be drawn to propose it.
      net.secondsToNextBlock(240);
      net.secondsToNextBlock(240);
    } catch (err) {
      throw new Error(`seed ${seed}: ${(err as Error).message}`);
    }
  }

  const runs = Number(process.env.AE_OUTAGE_RUNS ?? 2);
  for (const validators of [2, 3, 4, 5, 7]) {
    it(`${validators} machines, random trouble, always recovers`, () => {
      // From 2: seed 1 is mostly a long healthy stretch, slow to simulate.
      for (let seed = 2; seed < 2 + runs; seed++) recoversFrom(validators, seed, false);
    });
  }

  it('a vote from before its clock was set right, heard late, does not hide where a machine is', () => {
    // Machine 1's clock is five minutes ahead. Its link fails just before it
    // prevotes: it locks on a block and nobody knows. It starts again with the
    // right time, and the link returns. The others hear its newest votes first
    // and the old prevote, dated later than those, a moment after.
    for (const wait of [16, 17, 17.5]) {
      const net = new SimNet({ validators: 4, seed: 1, blockIntervalMs: 2000, delayMs: [5, 100] });
      const it1 = net.nodes[1];
      it1.clockOffSec = 300;
      net.run(20);
      net.stop(3);
      net.run(40);
      const betweenBlocks = (): boolean => {
        const h = it1.driver!.getCurrentHeight();
        const proposer = selectProposer(net.validators(), h, `seed-${h}`, 0)!.accountId;
        return it1.driver!.getCurrentPhase() === null && ![1, 3].some((i) => net.nodes[i].validator.accountId === proposer);
      };
      while (!betweenBlocks()) net.run(0.1);
      net.drop = (from) => from === 1;
      for (let t = 0; it1.driver!.getCurrentLock() === null && t < 120; t += 0.05) net.run(0.05);
      assert.ok(it1.driver!.getCurrentLock() !== null, net.describe());
      net.run(25);
      net.stop(1);
      net.run(5);
      it1.clockOffSec = 0;
      net.start(1);
      net.run(wait);
      net.drop = null;
      assert.ok(net.secondsToNextBlock(240) <= SOON, `link back after ${wait} s: ${net.describe()}`);
    }
  });

  it('also when clocks are wrong and are set right in the middle of it', () => {
    // These froze for good when a validator was taken to be where it signed
    // last by its own clock: one whose clock went back was never seen in the
    // round it had moved on to.
    for (const [validators, seed] of [[2, 68], [3, 21], [3, 23], [3, 69]]) recoversFrom(validators, seed, true);
    for (const validators of [2, 3, 4]) for (let seed = 2; seed < 2 + runs; seed++) recoversFrom(validators, seed, true);
  });
});
