// Double-sign protection across restarts, buffered proposals, and pacing
// (December 2026, second consensus review).
//
//   9. Nothing remembered what a validator had signed. One that prevoted block
//      X, crashed and restarted mid-round would enter the same round fresh and
//      could prevote block Y: two votes for one slot, slashed at 100% of its
//      stake by default. Now the last message signed (height, round, step,
//      hash) and the lock are written durably before each signature, a
//      conflicting signature is refused, and after a restart the height starts
//      one round past the last one signed, still locked.
//   8. A proposal buffered before its round starts is pinned in the stash (if
//      it verifies and comes from the expected proposer), and nothing more
//      than two heights ahead is buffered at all.
//  11. Moving up exactly one height outside the driver's own commit (a
//      certified block arrived late, or sync applied it) waits the block
//      interval like an ordinary commit does.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { BftDriver, type IBftTransport } from '../src/core/consensus/bft-driver.js';
import {
  SignerGuard,
  MemorySignerStateStore,
  FileSignerStateStore,
  type ISignerStateStore,
  type SignerState,
} from '../src/core/consensus/signer-state.js';
import { RoundController } from '../src/core/consensus/round-controller.js';
import type { ConsensusLog } from '../src/core/consensus/consensus-log.js';
import { selectProposer } from '../src/core/consensus/proposer-selection.js';
import type { Proposal } from '../src/core/consensus/proposal.js';
import type { Vote } from '../src/core/consensus/votes.js';
import { makeValidator, freshValidatorDb, type TestValidator } from './helpers/bft-chain.js';
import { ManualClock, addValidator, proposalFrom, voteFrom } from './helpers/consensus-harness.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempFile(name = 'node-key.json.last-signed'): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-signer-'));
  dirs.push(d);
  return join(d, name);
}

class RecordingTransport implements IBftTransport {
  readonly proposals: Proposal[] = [];
  readonly votes: Vote[] = [];
  private proposalHandler: ((p: Proposal) => void) | null = null;
  private voteHandler: ((v: Vote) => void) | null = null;
  broadcastProposal(p: Proposal): void {
    this.proposals.push(p);
  }
  broadcastVote(v: Vote): void {
    this.votes.push(v);
  }
  onProposal(h: (p: Proposal) => void): void {
    this.proposalHandler = h;
  }
  onVote(h: (v: Vote) => void): void {
    this.voteHandler = h;
  }
  deliverProposal(p: Proposal): void {
    this.proposalHandler?.(p);
  }
  deliverVote(v: Vote): void {
    this.voteHandler?.(v);
  }
}

const asLocal = (v: TestValidator) => ({
  accountId: v.accountId,
  publicKey: v.identity.publicKey,
  secretKey: v.identity.secretKey,
  vrfSecretKey: v.vrfSecretKey,
});

const X = 'aa'.repeat(32);
const Y = 'bb'.repeat(32);
const SEED = 'fixed-seed';

describe('SignerGuard', () => {
  it('allows the same vote again, refuses a different one for the same slot or an earlier slot', () => {
    const g = new SignerGuard(new MemorySignerStateStore());
    assert.equal(g.approve({ height: 5, round: 0, step: 'prevote', blockHash: X }), true);
    assert.equal(g.approve({ height: 5, round: 0, step: 'prevote', blockHash: X }), true, 'a re-sent vote is not a double-sign');
    assert.equal(g.approve({ height: 5, round: 0, step: 'prevote', blockHash: Y }), false);
    assert.equal(g.approve({ height: 5, round: 0, step: 'prevote', blockHash: null }), false, 'NIL is a different vote too');
    assert.equal(g.approve({ height: 5, round: 0, step: 'proposal', blockHash: X }), false, 'proposal comes before prevote');
    assert.equal(g.approve({ height: 4, round: 9, step: 'precommit', blockHash: X }), false);
    assert.equal(g.approve({ height: 5, round: 0, step: 'precommit', blockHash: X }), true);
    assert.equal(g.approve({ height: 5, round: 1, step: 'proposal', blockHash: X }), true);
  });

  it('records the lock on a non-NIL precommit and keeps it through NIL precommits', () => {
    const g = new SignerGuard(new MemorySignerStateStore());
    g.approve({ height: 7, round: 0, step: 'precommit', blockHash: X });
    g.approve({ height: 7, round: 1, step: 'precommit', blockHash: null });
    assert.deepEqual(g.lockFor(7), { blockHash: X, round: 0 });
    assert.equal(g.lockFor(8), undefined);
    assert.equal(g.startRoundFor(7), 2);
    assert.equal(g.startRoundFor(8), 0);
  });

  it('refuses to sign when the record cannot be written', () => {
    const failing: ISignerStateStore = {
      load: () => ({ last: null, lock: null }),
      save: () => {
        throw new Error('disk full');
      },
    };
    const g = new SignerGuard(failing);
    assert.equal(g.approve({ height: 1, round: 0, step: 'prevote', blockHash: X }), false);
    assert.equal(g.startRoundFor(1), 0, 'nothing was recorded, nothing was signed');
  });
});

describe('FileSignerStateStore', () => {
  const binding = { chainDomain: `ae-test/${'11'.repeat(32)}`, publicKey: 'ab'.repeat(32) };

  it('survives a restart', () => {
    const path = tempFile();
    const g1 = new SignerGuard(new FileSignerStateStore(path, binding));
    g1.approve({ height: 3, round: 2, step: 'precommit', blockHash: X });
    assert.equal(existsSync(`${path}.tmp`), false, 'no temp file: each copy is overwritten in place');
    const g2 = new SignerGuard(new FileSignerStateStore(path, binding));
    // Every start moves one round past the last save (a copy may have gone back one save unseen).
    assert.equal(g2.startRoundFor(3), 4);
    assert.deepEqual(g2.lockFor(3), { blockHash: X, round: 2 });
    assert.equal(g2.approve({ height: 3, round: 2, step: 'precommit', blockHash: Y }), false);
  });

  it('a record for another chain or another key reads as empty', () => {
    const path = tempFile();
    new SignerGuard(new FileSignerStateStore(path, binding)).approve({ height: 3, round: 0, step: 'prevote', blockHash: X });
    const otherChain = new FileSignerStateStore(path, { ...binding, chainDomain: `ae-test/${'22'.repeat(32)}` });
    assert.deepEqual(otherChain.load(), { last: null, lock: null } satisfies SignerState);
    const otherKey = new FileSignerStateStore(path, { ...binding, publicKey: 'cd'.repeat(32) });
    assert.deepEqual(otherKey.load(), { last: null, lock: null });
  });

  it('a damaged record stops the node instead of letting it sign blind', () => {
    const path = tempFile();
    writeFileSync(path, '{"version":1,"last":');
    assert.throws(() => new SignerGuard(new FileSignerStateStore(path, binding)), /signing record .* cannot be read/);
  });
});

/** Two validators at height 1 with a fixed seed; `local` does not propose round 0. */
function pair() {
  const a = makeValidator('validator-1');
  const b = makeValidator('validator-2');
  const { db, set } = freshValidatorDb(a);
  addValidator(db, b);
  const proposer0 = selectProposer(set.listActive(), 1, SEED, 0)!;
  const remote = proposer0.accountId === a.accountId ? a : b;
  const local = remote === a ? b : a;
  return { db, set, local, remote };
}

function driverFor(
  env: ReturnType<typeof pair>,
  opts: { store?: ISignerStateStore; startupDelayMs?: number; blockIntervalMs?: number; initialHeight?: number } = {},
) {
  const transport = new RecordingTransport();
  const clock = new ManualClock();
  const driver = new BftDriver({
    transport,
    clock,
    validatorSet: env.set,
    initialHeight: opts.initialHeight ?? 1,
    proposerSeedFor: () => SEED,
    localValidator: asLocal(env.local),
    blockProviderFor: () => X,
    onCommit: () => {},
    signerGuard: opts.store ? new SignerGuard(opts.store) : undefined,
    startupDelayMs: opts.startupDelayMs,
    blockIntervalMs: opts.blockIntervalMs,
  });
  return { driver, transport, clock };
}

describe('a validator restarted mid-round does not sign a second vote for a slot', () => {
  it('starts one round past the last it signed in, still locked on what it precommitted', () => {
    const env = pair();
    const path = tempFile();
    const binding = { chainDomain: 'ae-unbound', publicKey: env.local.identity.publicKey };

    // Before the crash: prevote and precommit X in round 0.
    const first = driverFor(env, { store: new FileSignerStateStore(path, binding) });
    first.driver.start();
    first.transport.deliverProposal(proposalFrom(env.remote, 1, 0, X));
    first.transport.deliverVote(voteFrom(env.remote, 'prevote', 1, 0, X));
    assert.deepEqual(
      first.transport.votes.map((v) => [v.kind, v.round, v.blockHash]),
      [
        ['prevote', 0, X],
        ['precommit', 0, X],
      ],
    );
    first.driver.stop(); // the crash: the remote's precommit never arrived

    // After the restart, reading the record from disk.
    const second = driverFor(env, { store: new FileSignerStateStore(path, binding) });
    // Round 0 is behind it, and every start moves one more round past the
    // last save (in case a copy silently went back one save).
    assert.equal(second.driver.getCurrentRound(), 2, 'rounds 0 and 1 are behind it');
    assert.equal(second.driver.getCurrentLock()?.blockHash, X, 'the lock survived');
    assert.ok(second.driver.getPinnedHashes().has(X), 'and the locked block stays pinned');
    second.driver.start();

    // A round-0 proposal for another block (say, a re-proposal after the
    // proposer restarted too) gets no vote at all.
    second.transport.deliverProposal(proposalFrom(env.remote, 1, 0, Y));
    second.transport.deliverProposal(proposalFrom(env.remote, 1, 1, Y));
    assert.equal(second.transport.votes.filter((v) => v.round < 2).length, 0);

    // In round 2 the lock holds: a proposal for Y gets NIL, never a vote for Y.
    const proposer2 = selectProposer(env.set.listActive(), 1, SEED, 2)!;
    if (proposer2.accountId === env.remote.accountId) {
      second.transport.deliverProposal(proposalFrom(env.remote, 1, 2, Y));
      const prevote2 = second.transport.votes.find((v) => v.kind === 'prevote' && v.round === 2);
      assert.equal(prevote2?.blockHash, null);
    } else {
      assert.equal(second.transport.proposals[0]?.blockHash, X, 're-proposes the locked block');
    }
    assert.equal(second.transport.votes.some((v) => v.blockHash === Y), false);
  });

  it('the round state refuses to sign what the guard refuses', () => {
    const env = pair();
    const ctrl = new RoundController({
      height: 1,
      round: 0,
      validatorSet: env.set,
      proposerSeed: SEED,
      localValidator: asLocal(env.local),
      blockProvider: () => X,
      beforeSign: () => false,
    });
    ctrl.handle({ type: 'start' });
    const actions = ctrl.handle({ type: 'received-proposal', proposal: proposalFrom(env.remote, 1, 0, X) });
    assert.equal(actions.some((a) => a.type === 'broadcast-vote'), false, 'no prevote');
    assert.equal(ctrl.getPhase(), 'prevote', 'but the round still moves on (timeouts run as usual)');

    // As the proposer, it does not propose either.
    const solo = makeValidator('validator-solo');
    const soloEnv = freshValidatorDb(solo);
    const proposer = new RoundController({
      height: 1,
      round: 0,
      validatorSet: soloEnv.set,
      proposerSeed: SEED,
      localValidator: asLocal(solo),
      blockProvider: () => X,
      beforeSign: () => false,
    });
    const started = proposer.handle({ type: 'start' });
    assert.deepEqual(started.map((a) => a.type), ['set-timeout']);
  });
});

describe('buffered proposals', () => {
  it('a verified proposal from the expected proposer is pinned while it waits for its round', () => {
    const env = pair();
    const { driver } = driverFor(env, { startupDelayMs: 1000 });
    driver.start();
    // Signed by the wrong validator for (1, 0): buffered, not pinned.
    driver['routeProposal'](proposalFrom(env.local, 1, 0, Y));
    assert.equal(driver.getPinnedHashes().has(Y), false);
    driver['routeProposal'](proposalFrom(env.remote, 1, 0, X));
    assert.equal(driver.getPinnedHashes().has(X), true);
  });

  it("the next height's messages that arrive during a round here are kept for that height", () => {
    // A node a block behind (an observer that learns each block by sync,
    // just after the validators moved on) gets the next height's proposal and
    // votes while its stale round is still running. Dropping them kept it a
    // block behind for good; kept, it commits the next height as soon as it
    // gets there.
    const env = pair();
    const transport = new RecordingTransport();
    const clock = new ManualClock();
    const commits: number[] = [];
    const observer = new BftDriver({
      transport,
      clock,
      validatorSet: env.set,
      initialHeight: 1,
      proposerSeedFor: () => SEED,
      blockProviderFor: () => X,
      onCommit: (h) => commits.push(h),
    });
    observer.start();
    const proposer2 = selectProposer(env.set.listActive(), 2, SEED, 0)!;
    const p2 = proposer2.accountId === env.local.accountId ? env.local : env.remote;
    transport.deliverProposal(proposalFrom(p2, 2, 0, Y));
    assert.equal(observer.getPinnedHashes().has(Y), true, 'its block is pinned meanwhile');
    for (const v of [env.local, env.remote]) transport.deliverVote(voteFrom(v, 'prevote', 2, 0, Y));
    for (const v of [env.local, env.remote]) transport.deliverVote(voteFrom(v, 'precommit', 2, 0, Y));
    assert.deepEqual(commits, []);
    // Rounds at height 1 fail and new ones start meanwhile (both validators
    // take part and agree on nothing): the kept messages survive that.
    for (let r = 0; r < 3; r++) {
      transport.deliverVote(voteFrom(env.local, 'prevote', 1, r, X));
      transport.deliverVote(voteFrom(env.remote, 'prevote', 1, r, Y));
      clock.advance(12_000);
    }
    assert.ok(observer.getCurrentRound() >= 1);

    observer.advanceToHeight(2); // sync applied block 1
    clock.advance(0);
    assert.deepEqual(commits, [2], 'committed from the kept messages');
    observer.stop();
  });

  it('nothing more than two heights ahead is buffered', () => {
    const env = pair();
    const { driver } = driverFor(env, { startupDelayMs: 1000 });
    driver.start();
    const log = (driver as unknown as { log: ConsensusLog }).log;
    driver['routeProposal'](proposalFrom(env.remote, 3, 0, X));
    const heard = (height: number) => log.newestRounds(height, () => true).length;
    assert.equal(heard(3), 1);
    driver['routeProposal'](proposalFrom(env.remote, 4, 0, X));
    driver['routeProposal'](proposalFrom(env.remote, 1_000_000, 0, X));
    assert.equal(heard(4), 0);
    assert.equal(heard(1_000_000), 0);
  });
});

describe('pacing when the chain moves without this driver', () => {
  it('one height up waits the block interval; a bigger jump starts at once', () => {
    const env = pair();
    const { driver, clock } = driverFor(env, { blockIntervalMs: 500 });
    driver.start();
    const roundRunning = () => (driver as unknown as { controller: unknown }).controller !== null;
    assert.equal(roundRunning(), true);

    driver.advanceToHeight(2);
    assert.equal(roundRunning(), false);
    clock.advance(499);
    assert.equal(roundRunning(), false, 'peers that committed it are still in their pause');
    clock.advance(1);
    assert.equal(roundRunning(), true);
    assert.equal(driver.getCurrentHeight(), 2);

    driver.advanceToHeight(9);
    clock.advance(0);
    assert.equal(roundRunning(), true, 'a catch-up jump starts the round straight away');
    assert.equal(driver.getCurrentHeight(), 9);

    // The caller says how much of the pause is left: only that is waited.
    driver.advanceToHeight(10, 120);
    clock.advance(119);
    assert.equal(roundRunning(), false);
    clock.advance(1);
    assert.equal(roundRunning(), true);
    driver.advanceToHeight(11, 60_000);
    clock.advance(500);
    assert.equal(roundRunning(), true, 'never more than the interval');
    driver.stop();
  });
});
