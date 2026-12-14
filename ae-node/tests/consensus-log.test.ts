// What a node keeps of what it heard from each validator
// (core/consensus/consensus-log.ts): enough that nothing that may decide the
// height is lost, and no more than a fixed amount per validator.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConsensusLog } from '../src/core/consensus/consensus-log.js';
import type { Vote } from '../src/core/consensus/votes.js';
import { makeValidator } from './helpers/bft-chain.js';
import { proposalFrom, voteFrom } from './helpers/consensus-harness.js';

const a = makeValidator('validator-1');
const b = makeValidator('validator-2');
const anyone = () => true;
const X = 'aa'.repeat(32);
const Y = 'bb'.repeat(32);
/** Cheap stand-in where hundreds are needed: the log never looks at the signature. */
const unsigned = (round: number, blockHash: string | null, kind: Vote['kind'] = 'prevote'): Vote => ({
  ...voteFromA,
  round,
  blockHash,
  kind,
});
const voteFromA = voteFrom(a, 'prevote', 5, 0, X);

describe('ConsensusLog', () => {
  it('keeps one message of each kind per validator and round, once', () => {
    const log = new ConsensusLog();
    const first = voteFrom(a, 'prevote', 5, 0, X);
    assert.equal(log.holds(first), false);
    assert.equal(log.add(first), true);
    assert.equal(log.add(first), false);
    assert.equal(log.holds(first), true);
    assert.equal(log.add(voteFrom(a, 'prevote', 5, 0, null)), false, 'nor an empty vote after it');
    assert.equal(log.add(voteFrom(a, 'precommit', 5, 0, X)), true);
    assert.equal(log.add(voteFrom(b, 'prevote', 5, 0, X)), true);
    assert.equal(log.votesFor('prevote', 5, 0, X, anyone).length, 2);
    assert.deepEqual(log.votesFor('prevote', 5, 0, Y, anyone), []);
    assert.equal(log.messagesFor(5, 0).length, 3);
    assert.deepEqual(log.newestVotes(5, anyone, b.accountId).map((votes) => votes.length), [2]);
  });

  it('of a validator that signs many different votes in one round, keeps the one the others agree with', () => {
    const others = [b, makeValidator('validator-3'), makeValidator('validator-4')];
    const junk = (i: number) => unsigned(0, `${i}`.padStart(64, '0'));
    // Whether its junk comes first, and before or after the votes it agrees with.
    for (const early of [0, 2]) {
      const log = new ConsensusLog();
      log.add(unsigned(0, null));
      for (const v of others.slice(0, early)) log.add(voteFrom(v, 'prevote', 5, 0, X));
      for (let i = 0; i < 50; i++) log.add(junk(i));
      const first = log.add(unsigned(0, X));
      assert.equal(first, early > 0, 'with nobody behind it, it looks like more junk');
      for (const v of others.slice(early, 2)) log.add(voteFrom(v, 'prevote', 5, 0, X));
      if (!first) assert.equal(log.add(unsigned(0, X)), true, 'sent again later it counts');
      for (let i = 50; i < 100; i++) assert.equal(log.add(junk(i)), false);
      assert.equal(log.votesFor('prevote', 5, 0, X, anyone).length, 3);
      assert.ok(log.votesBy(5, 0, a.accountId).length <= ConsensusLog.MAX_VARIANTS);
      // And the same once the round is an old one.
      for (let r = 1; r < 20; r++) log.add(unsigned(r, null));
      assert.equal(log.votesFor('prevote', 5, 0, X, anyone).length, 3);
    }
  });

  it('keeps votes for a block however many rounds go by, and forgets the rest of old rounds', () => {
    const log = new ConsensusLog();
    log.add(proposalFrom(a, 5, 2, X));
    log.add(voteFrom(a, 'prevote', 5, 2, X));
    log.add(voteFrom(a, 'precommit', 5, 2, null));
    for (let r = 3; r < 100; r++) log.add(unsigned(r, null));
    assert.equal(log.votesFor('prevote', 5, 2, X, anyone).length, 1);
    assert.equal(log.messagesFor(5, 2).length, 1, 'not the proposal or the empty vote');
    assert.deepEqual(log.roundsWith('prevote', 5), [2]);
    assert.deepEqual(log.newestRounds(5, anyone), [99]);
  });

  it('takes a vote for a block from an old round when it arrives late, but nothing else from there', () => {
    const log = new ConsensusLog();
    for (let r = 50; r < 60; r++) log.add(unsigned(r, null));
    assert.equal(log.wants(unsigned(5, null)), false);
    assert.equal(log.wants(proposalFrom(a, 5, 5, X)), false);
    assert.equal(log.add(unsigned(5, X)), true);
    assert.equal(log.add(unsigned(5, X)), false, 'once');
    assert.equal(log.add(unsigned(5, X, 'precommit')), true);
    assert.deepEqual(log.blocksWith('prevote', 5, 5), [X]);
    assert.deepEqual(log.newestRounds(5, anyone), [59], 'and it says nothing about where that validator is now');
  });

  it('takes a validator to be where it signed last, not in the furthest round it ever named', () => {
    const log = new ConsensusLog();
    const at = (round: number, timestamp: number) => ({ ...unsigned(round, null), timestamp });
    log.add(at(900_000, 1000));
    assert.deepEqual(log.newestRounds(5, anyone), [900_000]);
    log.add(at(7, 1001));
    assert.deepEqual(log.newestRounds(5, anyone), [7]);
    assert.deepEqual(log.newestVotes(5, anyone).flat().map((v) => v.round), [7]);
    assert.equal(log.add(at(900_000, 1000)), false, 'the old one again');
    assert.deepEqual(log.newestRounds(5, anyone), [7]);
    log.add(at(8, 1001)); // a quick round, within the same second
    log.add(at(9, 400)); // its clock was set back ten minutes
    assert.deepEqual(log.newestRounds(5, anyone), [9]);
    log.add({ ...unsigned(2, X), timestamp: 1300 }); // signed before that, while its clock was ahead, and heard late
    assert.deepEqual(log.newestRounds(5, anyone), [9]);
    assert.equal(log.votesFor('prevote', 5, 2, X, anyone).length, 1, 'the vote itself is kept');
  });

  it('is bounded per validator, whatever one of them signs', () => {
    const log = new ConsensusLog();
    log.add(voteFrom(b, 'prevote', 5, 1, X));
    const most = ConsensusLog.MAX_OLD_ROUNDS + ConsensusLog.MAX_ROUNDS_PER_SIGNER;
    for (let r = 0; r < most + 300; r++) log.add(unsigned(r, r % 2 ? X : Y));
    assert.equal(log.roundsWith('prevote', 5).length, most + 1, "its own newest, and the other validator's");
    assert.equal(log.votesFor('prevote', 5, 1, X, anyone).length, 1);
    assert.equal(log.wants(unsigned(3, X)), false);
  });

  it('drops everything once the height is decided', () => {
    const log = new ConsensusLog();
    log.add(voteFrom(a, 'prevote', 5, 0, X));
    log.add(voteFrom(a, 'prevote', 6, 0, Y));
    log.dropBelow(6);
    assert.deepEqual(log.newestRounds(5, anyone), []);
    assert.deepEqual(log.blocksWith('prevote', 6, 0), [Y]);
  });
});
