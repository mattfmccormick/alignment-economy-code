// The block a validator is locked on survives a restart (December 2026).
//
// The double-sign guard remembered after a restart that a validator was locked
// on block X, but X itself had been in memory only. Such a validator could vote
// for nothing: not for X, which it did not have, and not for anything else. And
// after an outage longer than the allowed clock drift, X was refused for its
// age even where somebody still had it. Either way a network that needed that
// validator was stopped for good.
//
//   - locked-block-store.ts keeps the block and the votes for it on disk;
//   - BftBlockProducer takes both back at start;
//   - a block 2/3 prevoted when it was new is not refused for being old.
//
// The same thing over a whole network: outage-recovery.test.ts.

import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { FileLockedBlockStore, type ILockedBlockStore, type LockedBlock } from '../src/core/consensus/locked-block-store.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { MemorySignerStateStore, SignerGuard } from '../src/core/consensus/signer-state.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { scheduledProposer } from '../src/core/consensus/proposer-roster.js';
import { blockSeed } from '../src/core/consensus/block-vrf.js';
import { getLatestBlock } from '../src/core/block.js';
import { asLocalValidator, freshValidatorDb, makeValidator } from './helpers/bft-chain.js';
import {
  BusPeer,
  ManualClock,
  addValidator,
  nextBlockOn,
  proposalFrom,
  splitProposer,
  voteFrom,
} from './helpers/consensus-harness.js';

const dirs: string[] = [];
const producers: BftBlockProducer[] = [];
afterEach(() => {
  for (const p of producers.splice(0)) p.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  mock.timers.reset();
});
function tempFile(): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-locked-'));
  dirs.push(d);
  return join(d, 'node-key.json.locked-block');
}

const binding = { chainDomain: 'chain-1', publicKey: 'ab'.repeat(32) };
const locked = (height: number): LockedBlock => ({
  height,
  round: 1,
  blockHash: `${height}`.repeat(64).slice(0, 64),
  block: { number: height, transactions: [] },
  prevotes: [voteFrom(makeValidator(), 'prevote', height, 1, null)],
});

describe('FileLockedBlockStore', () => {
  it('gives back the last block saved, also to a new process', () => {
    const path = tempFile();
    const store = new FileLockedBlockStore(path, binding);
    assert.equal(store.load(), null);
    for (const h of [1, 2, 3]) {
      const l = locked(h);
      store.save(l);
      assert.deepEqual(new FileLockedBlockStore(path, binding).load(), l);
    }
    // A new process goes on from there.
    const later = new FileLockedBlockStore(path, binding);
    later.save(locked(4));
    assert.equal(new FileLockedBlockStore(path, binding).load()?.height, 4);
  });

  it('a copy cut off halfway leaves the one before it', () => {
    const path = tempFile();
    const store = new FileLockedBlockStore(path, binding);
    store.save(locked(1));
    store.save(locked(2));
    // The second save went to the first file.
    const [a, b] = FileLockedBlockStore.filesFor(path);
    writeFileSync(a, readFileSync(a).subarray(0, 120));
    assert.equal(new FileLockedBlockStore(path, binding).load()?.height, 1);
    writeFileSync(b, 'not a record');
    assert.equal(new FileLockedBlockStore(path, binding).load(), null);
    // And it can be written again.
    new FileLockedBlockStore(path, binding).save(locked(7));
    assert.equal(new FileLockedBlockStore(path, binding).load()?.height, 7);
  });

  it('is empty for another chain or another key', () => {
    const path = tempFile();
    new FileLockedBlockStore(path, binding).save(locked(1));
    assert.equal(new FileLockedBlockStore(path, { ...binding, chainDomain: 'chain-2' }).load(), null);
    assert.equal(new FileLockedBlockStore(path, { ...binding, publicKey: 'cd'.repeat(32) }).load(), null);
  });
});

describe('a validator restarted while locked on a block', () => {
  /** Two validators at height 1; `local` (the node under test) is not the proposer of round 0. */
  function network() {
    const a = makeValidator('validator-1');
    const b = makeValidator('validator-2');
    const { db, set } = freshValidatorDb(a);
    addValidator(db, b);
    const { local, remote } = splitProposer(set, db, a, b);
    const signerStore = new MemorySignerStateStore();
    const path = tempFile();
    const domain = chainDomainFor(db);
    const start = (keepBlock = true, store?: ILockedBlockStore) => {
      const peer = new BusPeer();
      const clock = new ManualClock();
      const producer = new BftBlockProducer({
        db,
        peerManager: peer.asPeerManager(),
        validatorSet: set,
        localValidator: asLocalValidator(local),
        day: 1,
        clock,
        startupDelayMs: 0,
        signerGuard: new SignerGuard(signerStore),
        lockedBlockStore: keepBlock
          ? (store ?? new FileLockedBlockStore(path, { chainDomain: domain, publicKey: local.identity.publicKey }))
          : undefined,
      });
      producers.push(producer);
      producer.start();
      clock.advance(0);
      return { peer, clock, producer };
    };
    /** Round 0: both prevote block X, this node precommits it, the other's precommit never comes. */
    const lockOnX = (node: ReturnType<typeof start>) => {
      const x = nextBlockOn(db);
      node.peer.deliverBlock(x, remote.accountId, remote.identity.publicKey);
      node.peer.deliverProposal(proposalFrom(remote, 1, 0, x.hash, domain));
      node.peer.deliverVote(voteFrom(remote, 'prevote', 1, 0, x.hash, domain));
      assert.equal(node.peer.votesBroadcast('precommit').at(-1)?.blockHash, x.hash, 'locked on X');
      node.producer.stop();
      return x;
    };
    return { db, remote, domain, start, lockOnX };
  }

  it('an hour later still has the block and votes for it again, old as it is', () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const net = network();
    const x = net.lockOnX(net.start());

    mock.timers.tick(3_600_000);
    const { peer, clock, producer } = net.start();
    // The other validator is back too, in the same round.
    const round = producer['runtime'].getCurrentRound();
    assert.equal(round, 2, 'one past the round it signed in, and one more for the restart (signer-state.ts)');
    clock.advance(0);
    const proposed = peer.sent.find((m) => m.type === 'proposal');
    if (proposed) {
      assert.equal(proposed.data.blockHash, x.hash, 'as the proposer it puts up the same block again');
      assert.ok(peer.blocksBroadcast().some((b) => b.hash === x.hash), 'and sends it along');
      const firstVote = peer.sent.findIndex((m) => m.type === 'prevote' && m.data.round === 0);
      const block = peer.sent.findIndex((m) => m.type === 'new_block');
      assert.ok(firstVote >= 0 && firstVote < block, 'behind the votes that show it was agreed on when it was new');
    } else {
      peer.deliverProposal(proposalFrom(net.remote, 1, round, x.hash, net.domain));
    }
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, x.hash);
    peer.deliverVote(voteFrom(net.remote, 'prevote', 1, round, x.hash, net.domain));
    peer.deliverVote(voteFrom(net.remote, 'precommit', 1, round, x.hash, net.domain));
    assert.equal(producer.getConsensusHeight(), 2, 'block 1 is committed');
  });

  it('without the kept block it can vote for nothing', () => {
    const net = network();
    const x = net.lockOnX(net.start(false));
    const { peer, producer } = net.start(false);
    const round = producer['runtime'].getCurrentRound();
    if (!peer.sent.some((m) => m.type === 'proposal')) {
      peer.deliverProposal(proposalFrom(net.remote, 1, round, x.hash, net.domain));
    }
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash ?? null, null);
  });

  it('if the block cannot be kept, does not vote to commit it, and tries again in a later round', () => {
    const net = network();
    let full = true;
    const saved: LockedBlock[] = [];
    const { peer, clock, producer } = net.start(true, {
      load: () => null,
      save: (l) => {
        if (full) throw new Error('no space left');
        saved.push(l);
      },
    });
    const x = nextBlockOn(net.db);
    peer.deliverBlock(x, net.remote.accountId, net.remote.identity.publicKey);
    peer.deliverProposal(proposalFrom(net.remote, 1, 0, x.hash, net.domain));
    peer.deliverVote(voteFrom(net.remote, 'prevote', 1, 0, x.hash, net.domain));
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, x.hash);
    assert.equal(peer.votesBroadcast('precommit').some((v) => v.blockHash === x.hash), false);
    assert.equal(producer['runtime']['driver'].getCurrentLock(), null);

    full = false;
    peer.deliverVote(voteFrom(net.remote, 'precommit', 1, 0, null, net.domain));
    for (let i = 0; i < 100 && producer['runtime'].getCurrentRound() === 0; i++) clock.advance(100);
    assert.equal(producer['runtime'].getCurrentRound(), 1);
    if (!peer.sent.some((m) => m.type === 'proposal')) {
      peer.deliverProposal(proposalFrom(net.remote, 1, 1, x.hash, net.domain));
    }
    peer.deliverVote(voteFrom(net.remote, 'prevote', 1, 1, x.hash, net.domain));
    assert.equal(saved[0]?.blockHash, x.hash);
    assert.equal(peer.votesBroadcast('precommit').at(-1)?.blockHash, x.hash);
  });

  it('a block as old that nobody agreed on is still refused, and so is one from the future', () => {
    for (const shift of [-3_600, 3_600]) {
      const net = network();
      const { peer } = net.start();
      mock.timers.enable({ apis: ['Date'], now: Date.now() + shift * 1000 });
      const x = nextBlockOn(net.db);
      mock.timers.reset();
      peer.deliverBlock(x, net.remote.accountId, net.remote.identity.publicKey);
      peer.deliverProposal(proposalFrom(net.remote, 1, 0, x.hash, net.domain));
      assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, null);
    }
  });
});

describe('a block refused for its age, and voted for once 2/3 turn out to have agreed on it', () => {
  it('stays the copy this node holds, whatever another peer sends under its hash', () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const all = [1, 2, 3, 4].map((i) => makeValidator(`validator-${i}`));
    const { db, set } = freshValidatorDb(all[0]);
    for (const v of all.slice(1)) addValidator(db, v);
    const proposer = scheduledProposer(db, set, 1, blockSeed(getLatestBlock(db)!), 0)!.accountId;
    const me = all.find((v) => v.accountId !== proposer)!;
    const others = all.filter((v) => v !== me);
    const domain = chainDomainFor(db);
    const peer = new BusPeer();
    const clock = new ManualClock();
    const producer = new BftBlockProducer({
      db, peerManager: peer.asPeerManager(), validatorSet: set, localValidator: asLocalValidator(me), day: 1, clock, startupDelayMs: 0,
    });
    producers.push(producer);
    producer.start();
    clock.advance(0);
    const x = nextBlockOn(db);
    const held = () => producer['stash'].get(x.hash)!.payload;
    const another = (note: string) => ({ ...x, transactions: [], parentStateTables: undefined, note }) as unknown as typeof x;

    peer.deliverBlock(x, others[0].accountId, others[0].identity.publicKey);
    mock.timers.tick(400_000);
    peer.deliverProposal(proposalFrom(all.find((v) => v.accountId === proposer)!, 1, 0, x.hash, domain));
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, null, 'too old on its own');
    for (const v of others) peer.deliverVote(voteFrom(v, 'prevote', 1, 0, x.hash, domain));
    assert.equal(peer.votesBroadcast('precommit').at(-1)?.blockHash, x.hash);

    const mine = held();
    assert.equal(producer['addToStash'](another('z'), 'stranger', false, 'another digest'), false);
    assert.equal(held(), mine);
    for (const v of others.slice(0, 2)) peer.deliverVote(voteFrom(v, 'precommit', 1, 0, x.hash, domain));
    assert.equal(producer.getConsensusHeight(), 2, 'and block 1 is committed');
  });
});
