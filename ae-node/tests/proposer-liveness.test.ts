// A height always gets a proposer that can propose, and rounds with nobody
// scheduled cost no waiting (third consensus review, December 2026).
//
// R1. Proposers come from a roster fixed epochs in advance
// (core/consensus/proposer-roster.ts). A chain that starts with one validator
// and gains three in its first blocks has that one validator as its whole
// roster until block 33. If its machine dies it is still active (offline
// removal needs blocks), so before the fix every round of every height had it
// as the proposer and the chain stopped for good. From round
// PROPOSER_LIVE_ROUND on, the draw is from the live active set.
//
// R2. A drawn roster entry that has left the set gives a round with no
// proposer. Every node knows that at once, but each waited out the full
// propose timeout (3 s + 1 s per round) before voting NIL: about 18 s a block
// with 3 of 4 validators gone, and about a day with weights 100, 100, 100, 1
// and the three 100s gone. Now such a round prevotes NIL immediately.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createBlock, getBlock, getLatestBlock } from '../src/core/block.js';
import { blockSeed } from '../src/core/consensus/block-vrf.js';
import { BftDriver, type IBftTransport } from '../src/core/consensus/bft-driver.js';
import type { Proposal } from '../src/core/consensus/proposal.js';
import type { Vote } from '../src/core/consensus/votes.js';
import type { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { PROPOSER_LIVE_ROUND, scheduledProposer } from '../src/core/consensus/proposer-roster.js';
import { makeValidator, freshValidatorDb, type TestValidator } from './helpers/bft-chain.js';
import { ManualClock, addValidator } from './helpers/consensus-harness.js';
import { scheduledProposer as scheduledId, vrfKeyOf } from './helpers/block-vrf.js';

/** In-memory network: what one node broadcasts reaches every other node, queued and delivered by flush(). */
class Bus {
  private readonly queue: Array<() => void> = [];
  private readonly nodes: Array<{ onProposal?: (p: Proposal) => void; onVote?: (v: Vote) => void }> = [];

  transport(): IBftTransport {
    const self: { onProposal?: (p: Proposal) => void; onVote?: (v: Vote) => void } = {};
    this.nodes.push(self);
    const others = () => this.nodes.filter((n) => n !== self);
    return {
      broadcastProposal: (p) => this.queue.push(() => others().forEach((n) => n.onProposal?.(p))),
      broadcastVote: (v) => this.queue.push(() => others().forEach((n) => n.onVote?.(v))),
      onProposal: (h) => (self.onProposal = h),
      onVote: (h) => (self.onVote = h),
    };
  }

  flush(): void {
    while (this.queue.length > 0) this.queue.shift()!();
  }
}

interface Commit {
  node: string;
  height: number;
  round: number;
  hash: string;
}

/**
 * Run one height with a driver for each of `live` (the rest of the set is
 * dead: it sends nothing), proposers chosen by the chain rule over `seed`.
 * Returns the commits and how long the clock ran, stopping once every live
 * node committed or `maxMs` passed.
 */
function runHeight(opts: {
  db: DatabaseSync;
  set: SqliteValidatorSet;
  height: number;
  seed: string;
  live: TestValidator[];
  maxMs: number;
}): { commits: Commit[]; elapsedMs: number; proposers: string[] } {
  const bus = new Bus();
  const clock = new ManualClock();
  const commits: Commit[] = [];
  const proposers: string[] = [];
  const drivers = opts.live.map((v) => {
    const transport = bus.transport();
    const driver: BftDriver = new BftDriver({
      transport,
      clock,
      validatorSet: opts.set,
      initialHeight: opts.height,
      proposerSeedFor: () => opts.seed,
      proposerFor: (h, r) => scheduledProposer(opts.db, opts.set, h, opts.seed, r),
      localValidator: { accountId: v.accountId, publicKey: v.identity.publicKey, secretKey: v.identity.secretKey },
      blockProviderFor: (h, r) => {
        proposers.push(v.accountId);
        return createHash('sha256').update(`block-${h}-${r}-${v.accountId}`).digest('hex');
      },
      startupDelayMs: 0,
      onCommit: (h, hash) => {
        commits.push({ node: v.accountId, height: h, round: driver.getCurrentRound(), hash });
        // One height is the test. (A lone validator would otherwise go on
        // committing heights inside a single clock step.)
        if (h === opts.height) driver.stop();
      },
    });
    return driver;
  });
  for (const d of drivers) d.start();
  bus.flush();
  clock.advance(0); // what is due now (a round started on the next tick)
  bus.flush();
  let elapsedMs = 0;
  const done = () => new Set(commits.filter((c) => c.height === opts.height).map((c) => c.node)).size === opts.live.length;
  while (!done() && elapsedMs < opts.maxMs) {
    clock.advance(100);
    elapsedMs += 100;
    bus.flush();
  }
  for (const d of drivers) d.stop();
  return { commits: commits.filter((c) => c.height === opts.height), elapsedMs, proposers };
}

/** Append one block proven by `proposer` (round 0's scheduled proposer when omitted). */
function grow(db: DatabaseSync, n = 1): void {
  for (let i = 0; i < n; i++) {
    const height = getLatestBlock(db)!.number + 1;
    const id = scheduledId(db, height);
    createBlock(db, 1, [], null, null, { accountId: id, vrfSecretKey: vrfKeyOf(id)! });
  }
}

describe('R1: a roster validator whose machine is gone cannot stop the chain', () => {
  it('a chain that starts with one validator and gains three keeps committing after the first one dies', () => {
    const vs = ['validator-1', 'validator-2', 'validator-3', 'validator-4'].map((id) => makeValidator(id));
    const { db, set } = freshValidatorDb(vs[0]);
    grow(db, 3);
    for (const v of vs.slice(1)) addValidator(db, v);
    grow(db, 6);
    assert.equal(set.quorumCount(), 3, 'quorum is 3 of 4, so the three live validators can commit without validator-1');

    const height = getLatestBlock(db)!.number + 1;
    const seed = blockSeed(getBlock(db, height - 1)!);
    // The roster of this height is validator-1 alone (the set after block 0).
    assert.equal(scheduledProposer(db, set, height, seed, 0)?.accountId, 'validator-1', 'round 0 draws from the roster');
    // validator-1 is still active, so round 0 is not skipped: the others wait it out.
    assert.equal(set.findByAccountId('validator-1')?.isActive, true);

    const { commits, proposers, elapsedMs } = runHeight({ db, set, height, seed, live: vs.slice(1), maxMs: 600_000 });
    assert.equal(commits.length, 3, 'every live validator commits the height');
    assert.equal(new Set(commits.map((c) => c.hash)).size, 1, 'all on the same block');
    assert.ok(commits[0].round >= PROPOSER_LIVE_ROUND, `committed in round ${commits[0].round}, a live-set round`);
    assert.ok(!proposers.includes('validator-1'));
    // Two or three rounds at most (a later one may draw it again), not a wait for a whole list of them.
    assert.ok(elapsedMs < 30_000, `${elapsedMs} ms`);
  });

  it('from round PROPOSER_LIVE_ROUND on, every round has an active proposer, including validators the roster does not hold', () => {
    const vs = ['validator-1', 'validator-2', 'validator-3', 'validator-4'].map((id) => makeValidator(id));
    const { db, set } = freshValidatorDb(vs[0]);
    grow(db, 3);
    for (const v of vs.slice(1)) addValidator(db, v);
    const seed = blockSeed(getLatestBlock(db)!);
    const drawn = new Set<string>();
    for (let r = PROPOSER_LIVE_ROUND; r < PROPOSER_LIVE_ROUND + 64; r++) {
      const p = scheduledProposer(db, set, 4, seed, r);
      assert.ok(p && p.isActive);
      drawn.add(p.accountId);
    }
    assert.deepEqual([...drawn].sort(), ['validator-1', 'validator-2', 'validator-3', 'validator-4']);
  });
});

/**
 * A database whose stored roster holds `weights.length` validators with those
 * proposer weights, all but the last of which have since left the set.
 */
function departedRoster(weights: number[]): { db: DatabaseSync; set: SqliteValidatorSet; stayer: TestValidator; gone: string[] } {
  const vs = weights.map((_, i) => makeValidator(`validator-${i + 1}`));
  const { db, set } = freshValidatorDb(vs[0]);
  for (const v of vs.slice(1)) addValidator(db, v);
  const roster = vs.map((v, i) => [v.accountId, String(weights[i])]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  db.prepare('DELETE FROM proposer_rosters').run();
  db.prepare('INSERT INTO proposer_rosters (height, roster) VALUES (0, ?)').run(JSON.stringify(roster));
  const gone = vs.slice(0, -1).map((v) => v.accountId);
  for (const id of gone) set.markInactive(id, 1);
  return { db, set, stayer: vs[vs.length - 1], gone };
}

/** A seed for height 1 whose first `n` rounds all draw a departed validator. */
function seedWithEmptyRounds(db: DatabaseSync, set: SqliteValidatorSet, n: number): string {
  for (let i = 0; ; i++) {
    const seed = createHash('sha256').update(`seed-${i}`).digest('hex');
    let empty = 0;
    while (empty < n && scheduledProposer(db, set, 1, seed, empty) === null) empty++;
    if (empty === n) return seed;
  }
}

describe('R2: a round with nobody scheduled costs no waiting', () => {
  it('4 validators with 3 gone: the height commits without waiting out any propose timeout', () => {
    const { db, set, stayer } = departedRoster([100, 100, 100, 100]);
    const seed = seedWithEmptyRounds(db, set, 1);
    const { commits, elapsedMs } = runHeight({ db, set, height: 1, seed, live: [stayer], maxMs: 600_000 });
    assert.equal(commits.length, 1);
    assert.equal(commits[0].round, 1, 'round 0 had nobody scheduled');
    assert.equal(elapsedMs, 0, 'no round waited for a proposal that could not come');
  });

  it('weights 100, 100, 100, 1 with the three 100s gone: committed by round PROPOSER_LIVE_ROUND, with no waiting', () => {
    const { db, set, stayer } = departedRoster([100, 100, 100, 1]);
    const seed = seedWithEmptyRounds(db, set, PROPOSER_LIVE_ROUND);
    const { commits, elapsedMs, proposers } = runHeight({ db, set, height: 1, seed, live: [stayer], maxMs: 600_000 });
    assert.equal(commits.length, 1);
    assert.equal(commits[0].round, PROPOSER_LIVE_ROUND, 'round 0 was empty; the first live-set round proposes');
    assert.deepEqual(proposers, [stayer.accountId]);
    assert.equal(elapsedMs, 0);
  });
});

describe('R4: no shortcut to the live set in round 0, before PROPOSER_LIVE_ROUND', () => {
  it('a roster whose validators have all left has no proposer in rounds before PROPOSER_LIVE_ROUND, then the live set proposes at once', () => {
    // Before, a roster with no active validator switched round 0 to the live
    // set, so block h-1 could take height h to the live set (and its weights)
    // by deactivating the last roster validator.
    const vs = ['validator-1', 'validator-2', 'validator-3', 'validator-4'].map((id) => makeValidator(id));
    const { db, set } = freshValidatorDb(vs[0]);
    for (const v of vs.slice(1, 3)) addValidator(db, v);
    db.prepare('DELETE FROM proposer_rosters').run();
    db.prepare('INSERT INTO proposer_rosters (height, roster) VALUES (0, ?)').run(
      JSON.stringify(vs.slice(0, 3).map((v) => [v.accountId, '100'])),
    );
    addValidator(db, vs[3]);
    for (const v of vs.slice(0, 3)) set.markInactive(v.accountId, 1);
    const seed = createHash('sha256').update('seed').digest('hex');
    for (let r = 0; r < PROPOSER_LIVE_ROUND; r++) assert.equal(scheduledProposer(db, set, 1, seed, r), null, `round ${r}`);
    assert.equal(scheduledProposer(db, set, 1, seed, PROPOSER_LIVE_ROUND)?.accountId, 'validator-4');

    const { commits, elapsedMs } = runHeight({ db, set, height: 1, seed, live: [vs[3]], maxMs: 600_000 });
    assert.equal(commits.length, 1);
    assert.equal(commits[0].round, PROPOSER_LIVE_ROUND);
    assert.equal(elapsedMs, 0);
  });
});
