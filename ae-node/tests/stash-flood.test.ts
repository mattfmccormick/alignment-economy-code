// The candidate-block stash under a flood (December 2026 consensus review).
//
// The bug: the stash held 64 entries and evicted the oldest, whatever it was,
// and it accepted anything at head+1 or head+2 with a consistent hash. Any peer
// could send 64 junk blocks at head+2 (no parent certificate needed) and flush
// the real proposal. Then every round voted NIL; a node that had precommitted
// could lose the payload before the certificate landed and fail-stop (with a
// halt message saying a restart would not help); and a locked validator's
// re-proposal was dropped by peers that had seen the hash before, so a node
// that lost its locked value could never get it back.
//
// The fix, covered here:
//   - head+2 needs a sealed parent certificate that verifies; head+1 needs to
//     extend our head and (past block 1) carry a verifying parent certificate
//   - anything the round state references (proposal, own votes, lock) is pinned
//   - eviction: head+2 first, then head+1 from non-validators, oldest first,
//     plus a cap per relaying peer
//   - a re-proposal carries its round and peers de-duplicate on (hash, round)
//   - content missing at commit pauses the node until gossip or sync brings it

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { createServer, type Server } from 'http';

import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { blockStore, getLatestBlock } from '../src/core/block.js';
import { payloadToBlock, type IncomingBlockPayload } from '../src/network/block-validator.js';
import { PeerManager, blockDedupKey } from '../src/network/peer.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { runTransaction } from '../src/db/connection.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { makeValidator, freshValidatorDb, type TestValidator } from './helpers/bft-chain.js';
import {
  ManualClock,
  BusPeer,
  addValidator,
  splitProposer,
  candidatePayload,
  proposalFrom,
  voteFrom,
} from './helpers/consensus-harness.js';
import { waitForCondition } from './helpers/wait.js';
import { computeStateRoot } from '../src/core/state-root.js';

const producers: BftBlockProducer[] = [];

afterEach(() => {
  for (const p of producers) p.stop();
  producers.length = 0;
});

/** Two validators; `local` runs the producer (or an observer when asked), `remote` proposes round 0. */
function setup(opts: { observer?: boolean } = {}) {
  const a = makeValidator('validator-1');
  const b = makeValidator('validator-2');
  const { db, set } = freshValidatorDb(a);
  addValidator(db, b);
  const { local, remote } = splitProposer(set, db, a, b);
  const genesis = getLatestBlock(db)!;
  const clock = new ManualClock();
  const peer = new BusPeer();
  const failures: unknown[] = [];
  const producer = new BftBlockProducer({
    db,
    peerManager: peer.asPeerManager(),
    validatorSet: set,
    localValidator: opts.observer
      ? undefined
      : { accountId: local.accountId, publicKey: local.identity.publicKey, secretKey: local.identity.secretKey, vrfSecretKey: local.vrfSecretKey },
    day: 1,
    clock,
    startupDelayMs: 0,
    onApplyFailed: (_h, _hash, err) => failures.push(err),
  });
  producers.push(producer);
  producer.start();
  const real = candidatePayload({ number: 1, previousHash: genesis.hash, day: 1, parentStateRoot: computeStateRoot(db), proveOn: db });
  // Votes and proposals from the remote validator are signed for this chain.
  const dom = chainDomainFor(db);
  return { db, set, local, remote, genesis, clock, peer, producer, failures, real, dom };
}

/** Junk at head+1 (block 1 needs no parent certificate, the cheapest junk there is). */
function floodHeadPlusOne(
  peer: BusPeer,
  previousHash: string,
  count: number,
  relayers: Array<{ id: string; key: string }>,
  dayBase: number,
): void {
  for (let i = 0; i < count; i++) {
    const r = relayers[i % relayers.length];
    peer.deliverBlock(candidatePayload({ number: 1, previousHash, day: dayBase + i }), r.id, r.key);
  }
}

function strangers(n: number): Array<{ id: string; key: string }> {
  return Array.from({ length: n }, (_, i) => ({ id: `stranger-${i}`, key: generateNodeIdentity().publicKey }));
}

const asRelayer = (v: TestValidator) => ({ id: v.accountId, key: v.identity.publicKey });

describe('Candidate-block stash under a flood', () => {
  it('refuses junk at head+2 and keeps the real proposal through a head+1 flood, then votes for it', () => {
    const { peer, producer, remote, genesis, real, dom } = setup();
    peer.deliverBlock(real, remote.accountId, remote.identity.publicKey);
    assert.ok(producer.hasStashed(real.hash));

    // The reviewer's repro: 64+ junk blocks at head+2 with no parent certificate.
    for (let i = 1; i <= 100; i++) {
      peer.deliverBlock(
        candidatePayload({ number: 2, previousHash: 'f'.repeat(64), day: 1000 + i }),
        'stranger',
        'aa'.repeat(32),
      );
    }
    assert.equal(producer.stashSize(), 1, 'head+2 junk without a sealed certificate never takes a slot');

    // Junk at head+1 from many non-validator peers: the validator-relayed real block outranks it.
    floodHeadPlusOne(peer, genesis.hash, 300, strangers(40), 2000);
    assert.ok(producer.hasStashed(real.hash), 'the real proposal survives');
    assert.ok(producer.stashSize() <= BftBlockProducer.MAX_STASH);

    peer.deliverProposal(proposalFrom(remote, 1, 0, real.hash, dom));
    const prevote = peer.votesBroadcast('prevote').at(-1);
    assert.equal(prevote?.blockHash, real.hash, 'the node votes for the real proposal, not NIL');
  });

  it('pins a proposed block even when it came through a non-validator relay', () => {
    const { peer, producer, remote, genesis, real, dom } = setup();
    // Observer topology: the block reaches us relayed by a non-validator, the
    // weakest provenance there is.
    peer.deliverBlock(real, 'observer-relay', generateNodeIdentity().publicKey);
    peer.deliverProposal(proposalFrom(remote, 1, 0, real.hash, dom));
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, real.hash);

    // Flood from strangers AND from the remote validator's own key (a faulty
    // validator): the proposed block is pinned, so neither can evict it.
    floodHeadPlusOne(peer, genesis.hash, 300, strangers(40), 3000);
    floodHeadPlusOne(peer, genesis.hash, 50, [asRelayer(remote)], 4000);
    assert.ok(producer.hasStashed(real.hash), 'the proposed block is never evicted');
    assert.ok(producer.stashSize() <= BftBlockProducer.MAX_STASH);
  });

  it('keeps a locked block through a flood and applies it when the certificate lands', () => {
    const { db, peer, producer, remote, genesis, real, failures, dom } = setup();
    peer.deliverBlock(real, remote.accountId, remote.identity.publicKey);
    peer.deliverProposal(proposalFrom(remote, 1, 0, real.hash, dom));
    peer.deliverVote(voteFrom(remote, 'prevote', 1, 0, real.hash, dom)); // polka: we precommit and lock
    assert.equal(peer.votesBroadcast('precommit').at(-1)?.blockHash, real.hash, 'precommitted (locked)');

    floodHeadPlusOne(peer, genesis.hash, 300, strangers(40), 5000);
    floodHeadPlusOne(peer, genesis.hash, 50, [asRelayer(remote)], 6000);
    assert.ok(producer.hasStashed(real.hash), 'the locked block is never evicted');

    // The certificate lands after the flood. This used to throw "no local
    // content" and fail-stop the node.
    peer.deliverVote(voteFrom(remote, 'precommit', 1, 0, real.hash, dom));
    assert.deepEqual(failures, []);
    assert.equal(getLatestBlock(db)!.number, 1);
    assert.equal(getLatestBlock(db)!.hash, real.hash);
    assert.equal(producer.getConsensusHeight(), 2);
  });

  it('tags a locked re-proposal with its round, so peers that saw the block before take it again', () => {
    const { peer, remote, producer, real, dom } = setup();
    peer.deliverBlock(real, remote.accountId, remote.identity.publicKey);
    const internals = producer as unknown as {
      provideBlock: (height: number, round: number, lockedHash?: string) => string;
    };
    assert.equal(internals.provideBlock(1, 3, real.hash), real.hash, 're-proposes the locked hash');
    const copy = peer.blocksBroadcast().at(-1)!;
    assert.equal(copy.hash, real.hash);
    assert.equal(copy.proposalRound, 3);

    // The de-duplication key separates rounds but still collapses repeats.
    assert.notEqual(blockDedupKey({ ...real, proposalRound: 0 }), blockDedupKey(copy));
    assert.equal(blockDedupKey({ ...copy }), blockDedupKey(copy));
    assert.equal(blockDedupKey({ hash: real.hash, proposalRound: -1 }), real.hash, 'junk rounds fall back to the hash');
    assert.equal(blockDedupKey({ number: 1 }), undefined, 'no hash, no key');
  });

  it('pauses on a certified block whose content is missing, and resumes when it arrives late', () => {
    const { db, peer, producer, local, remote, real, failures, dom } = setup({ observer: true });
    // Certificate forms without this observer ever seeing the content.
    peer.deliverProposal(proposalFrom(remote, 1, 0, real.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'prevote', 1, 0, real.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'precommit', 1, 0, real.hash, dom));

    assert.deepEqual(failures, [], 'missing content is not a halt');
    assert.equal(producer.isAwaitingContent(), true);
    assert.equal(getLatestBlock(db)!.number, 0, 'nothing applied without the content');

    // The content turns up, relayed by anyone: the certificate is the proof.
    peer.deliverBlock(real, 'late-relay', generateNodeIdentity().publicKey);
    assert.equal(getLatestBlock(db)!.hash, real.hash);
    assert.equal(producer.isAwaitingContent(), false);
    assert.equal(producer.getConsensusHeight(), 2);
    assert.deepEqual(failures, []);
  });

  it('pauses on missing content and resumes when catch-up sync applies the block', () => {
    const { db, set, peer, producer, local, remote, real, failures, dom } = setup({ observer: true });
    peer.deliverProposal(proposalFrom(remote, 1, 0, real.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'prevote', 1, 0, real.hash, dom));
    for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'precommit', 1, 0, real.hash, dom));
    assert.equal(producer.isAwaitingContent(), true);

    // What the runner's sync handler does with a certified historical block.
    runTransaction(db, () => {
      const store = blockStore(db);
      store.insert(payloadToBlock(real as IncomingBlockPayload), false);
      store.saveValidatorSnapshot(1, set.listAll());
    });
    producer.syncToChainHead();

    assert.equal(producer.isAwaitingContent(), false);
    assert.equal(producer.getConsensusHeight(), 2);
    assert.deepEqual(failures, []);
    // The same block arriving by gossip afterwards is simply too old to matter.
    peer.deliverBlock(real, remote.accountId, remote.identity.publicKey);
    assert.equal(getLatestBlock(db)!.number, 1);
  });
});

describe('Gossip de-duplication of re-proposed blocks over real sockets', () => {
  const servers: Array<{ server: Server; wss: WebSocketServer }> = [];
  const managers: PeerManager[] = [];

  afterEach(() => {
    for (const m of managers) m.disconnectAll();
    managers.length = 0;
    for (const s of servers) {
      try { s.wss.close(); } catch {}
      try { s.server.close(); } catch {}
    }
    servers.length = 0;
  });

  it('delivers a re-proposal of a block the peer already saw, once per round', async () => {
    const sender = new PeerManager(generateNodeIdentity(), 'node-a', 'dedupe-genesis');
    const receiver = new PeerManager(generateNodeIdentity(), 'node-b', 'dedupe-genesis');
    managers.push(sender, receiver);
    const srv = await new Promise<{ server: Server; wss: WebSocketServer; port: number }>((resolve) => {
      const server = createServer();
      const wss = new WebSocketServer({ server });
      server.listen(0, '127.0.0.1', () => resolve({ server, wss, port: (server.address() as { port: number }).port }));
    });
    servers.push(srv);
    srv.wss.on('connection', (ws, req) => receiver.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1'));
    sender.connectToPeer('127.0.0.1', srv.port);
    await waitForCondition(() => sender.getPeerCount() >= 1 && receiver.getPeerCount() >= 1);

    const received: Array<{ hash: string; round: unknown }> = [];
    // The listener accepts every copy (as the producer does a candidate it
    // holds): only an accepted copy is remembered, so only then is a repeat dropped.
    receiver.on(
      'block:received',
      (data: { hash: string; proposalRound?: unknown }, _s: string, _k: string, relay: () => void) => {
        received.push({ hash: data.hash, round: data.proposalRound });
        relay();
      },
    );
    const block = { ...candidatePayload({ number: 1, previousHash: '0'.repeat(64) }) };
    sender.broadcast('new_block', { ...block, proposalRound: 0 });
    sender.broadcast('new_block', { ...block, proposalRound: 0 }); // a repeat: dropped
    sender.broadcast('new_block', { ...block, proposalRound: 3 }); // the locked re-proposal: delivered
    sender.broadcast('new_block', { ...block, proposalRound: 3 }); // its repeat: dropped
    await waitForCondition(() => received.length >= 2);
    await new Promise((r) => setTimeout(r, 100)); // let any extra copy land
    assert.deepEqual(received, [
      { hash: block.hash, round: 0 },
      { hash: block.hash, round: 3 },
    ]);
  });
});
