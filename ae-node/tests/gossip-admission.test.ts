// Gossip admission (wave 4, gossip review).
//
//   1. Proposals and votes were passed on straight after de-duplication, and
//      checked by the round state only afterwards. Junk varying by one byte
//      got a fresh digest, crossed the whole network, filled the driver's
//      buffer for coming heights and drained the rate budget of every honest
//      node that relayed it (budgets were keyed on the relaying peer). Next-
//      height candidate blocks carry no producer signature, so anyone could
//      mint admissible ones; honest nodes relayed and stashed them, and they
//      evicted the real block before its proposal pinned it.
//      Now: the consensus gate (core/consensus/gossip-gate.ts) checks height
//      window, signer and signature before anything is relayed or buffered;
//      consensus rate limits follow the signer; a candidate is passed on only
//      once a proposal names it; the stash evicts the flooders' own entries.
//   2. Items were marked seen before any listener accepted them, so one
//      passing refusal dropped every later copy for good. Now an item is
//      marked seen on acceptance; a refusal is remembered for 30 seconds, for
//      the peer that sent it only.
//   3. Sockets that had not completed a handshake were answered (ping,
//      get_peers) without limit. Now they get a few messages, no answers, and
//      are closed past that.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { PeerManager, type GossipRate } from '../src/network/peer.js';
import { ConsensusGossipGate } from '../src/core/consensus/gossip-gate.js';
import { BftDriver, type IBftTransport } from '../src/core/consensus/bft-driver.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { createMessage, parseMessage } from '../src/network/messages.js';
import type { NetworkMessage } from '../src/network/types.js';
import { generateNodeIdentity, type NodeIdentity } from '../src/network/node-identity.js';
import type { Proposal } from '../src/core/consensus/proposal.js';
import type { Vote } from '../src/core/consensus/votes.js';
import { computeBlockHash, computeMerkleRoot, getLatestBlock } from '../src/core/block.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { selectProposer } from '../src/core/consensus/proposer-selection.js';
import { signValidatorChangeRegister, computeValidatorChangesHash } from '../src/core/consensus/validator-change.js';
import { createAccount, updateBalance } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { PRECISION } from '../src/core/constants.js';
import { REGISTRATION_REGOSSIP_EVERY_SEC } from '../src/core/account-registration.js';
import type { IncomingBlockPayload } from '../src/network/block-validator.js';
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

/** A socket stand-in that records what is sent on it. */
class FakeSocket {
  readyState = 1; // WebSocket.OPEN
  sent: NetworkMessage[] = [];
  closed: number[] = [];
  send(raw: string): void {
    const msg = parseMessage(raw);
    if (msg) this.sent.push(msg);
  }
  close(code: number): void {
    this.closed.push(code);
  }
}

interface Joined {
  identity: NodeIdentity;
  id: string;
  ws: FakeSocket;
  /** Hand `pm` a message from this peer, as its socket would. */
  deliver: (type: NetworkMessage['type'], data: unknown) => void;
}

/** A PeerManager with handshaken peers, optionally with the consensus gate installed. */
function net(opts: {
  gate?: ConsensusGossipGate;
  gossipRates?: Partial<Record<NetworkMessage['type'], GossipRate>>;
  signerRates?: Partial<Record<'proposal' | 'prevote' | 'precommit', GossipRate>>;
  now?: () => number;
  peers?: string[];
}) {
  const pm = new PeerManager(generateNodeIdentity(), 'self-node', 'gossip-genesis', 'ae-test', 20, {
    gossipRates: opts.gossipRates,
    signerRates: opts.signerRates,
    now: opts.now,
  });
  if (opts.gate) pm.setConsensusAdmission(opts.gate);
  const peers = (pm as unknown as { peers: Map<string, { info: unknown; ws: FakeSocket }> }).peers;
  const out: Record<string, Joined> = {};
  for (const id of opts.peers ?? ['sender', 'other']) {
    const identity = generateNodeIdentity();
    const ws = new FakeSocket();
    peers.set(identity.publicKey, {
      info: { id, publicKey: identity.publicKey, host: '127.0.0.1', port: 0, lastSeen: 0, status: 'connected', blockHeight: 0, version: '0.1.0' },
      ws,
    });
    out[id] = {
      identity,
      id,
      ws,
      deliver: (type, data) => {
        const msg = parseMessage(createMessage(type, data, id, identity))!;
        (pm as unknown as { handleMessage: (m: NetworkMessage, ws: unknown, h: string, p: number) => void }).handleMessage(
          msg,
          ws,
          '127.0.0.1',
          0,
        );
      },
    };
  }
  const bans: string[] = [];
  pm.on('peer:banned', (e: { publicKey: string }) => bans.push(e.publicKey));
  return { pm, peers: out, bans };
}

const sentOf = (ws: FakeSocket, type: string) => ws.sent.filter((m) => m.type === type);

/** Two validators and a gate deciding height 5 (the seed is known, so the proposer is too). */
function gated(height = 5) {
  const a = makeValidator('validator-1');
  const b = makeValidator('validator-2');
  const { db, set } = freshValidatorDb(a);
  addValidator(db, b);
  const seed = 'cd'.repeat(32);
  const gate = new ConsensusGossipGate({
    validatorSet: set,
    currentHeight: () => height,
    proposerSeedFor: (h) => (h === height ? seed : ''),
  });
  const proposerAt = (round: number) =>
    selectProposer(set.listActive(), height, seed, round)!.accountId === a.accountId ? a : b;
  return { a, b, db, set, gate, proposerAt };
}

describe('proposals and votes are checked before they are passed on', () => {
  it('junk is neither handed on nor passed on', () => {
    const { a, b, gate, proposerAt } = gated();
    const { pm, peers } = net({ gate });
    const got: unknown[] = [];
    for (const e of ['proposal:received', 'prevote:received', 'precommit:received']) pm.on(e, (d: unknown) => got.push(d));
    const stranger = makeValidator('stranger');
    const real = voteFrom(a, 'prevote', 5, 0, null);
    const notProposer = proposerAt(0) === a ? b : a;

    peers.sender.deliver('prevote', { ...real, signature: '00'.repeat(64) }); // bad signature
    peers.sender.deliver('prevote', { ...real, round: 1 }); // a field changed under the signature
    peers.sender.deliver('prevote', voteFrom(stranger, 'prevote', 5, 0, null)); // not a validator
    peers.sender.deliver('prevote', voteFrom(a, 'prevote', 9, 0, null)); // too far ahead
    peers.sender.deliver('precommit', voteFrom(a, 'prevote', 5, 0, null)); // a prevote sent as a precommit
    peers.sender.deliver('proposal', proposalFrom(notProposer, 5, 0, 'ab'.repeat(32))); // not this round's proposer
    peers.sender.deliver('proposal', { garbage: true });

    assert.deepEqual(got, []);
    assert.equal(peers.other.ws.sent.length, 0, 'nothing passed on');
  });

  it('votes for the next two heights and late precommits for the last one are passed on (a node a block behind relays)', () => {
    const { a, gate, proposerAt } = gated();
    const { pm, peers } = net({ gate });
    let got = 0;
    for (const e of ['proposal:received', 'prevote:received', 'precommit:received']) pm.on(e, () => got++);

    peers.sender.deliver('precommit', voteFrom(a, 'precommit', 4, 0, 'aa'.repeat(32))); // one behind
    peers.sender.deliver('prevote', voteFrom(a, 'prevote', 5, 0, 'aa'.repeat(32)));
    peers.sender.deliver('prevote', voteFrom(a, 'prevote', 6, 0, 'bb'.repeat(32))); // the height a lagging node catches up to
    peers.sender.deliver('precommit', voteFrom(a, 'precommit', 7, 0, null));
    peers.sender.deliver('proposal', proposalFrom(a, 6, 0, 'bb'.repeat(32))); // next height: any validator
    const p = proposerAt(3);
    peers.sender.deliver('proposal', proposalFrom(proposerAt(0), 5, 0, 'cc'.repeat(32)));
    peers.sender.deliver('proposal', proposalFrom(p, 5, 3, 'cc'.repeat(32))); // a locked re-proposal of the same block

    assert.equal(got, 7);
    assert.equal(sentOf(peers.other.ws, 'precommit').length, 2);
    assert.equal(sentOf(peers.other.ws, 'prevote').length, 2);
    assert.equal(sentOf(peers.other.ws, 'proposal').length, 3);
  });

  it('a vote that comes again is shown to consensus again, but passed on once', () => {
    const { a, gate, proposerAt } = gated();
    let now = 1_000_000;
    const { pm, peers } = net({ gate, now: () => now });
    const got: string[] = [];
    for (const e of ['proposal', 'prevote', 'precommit']) pm.on(`${e}:received`, () => got.push(e));
    const vote = voteFrom(a, 'prevote', 5, 0, 'aa'.repeat(32));
    const empty = voteFrom(a, 'precommit', 5, 0, null);
    const proposal = proposalFrom(proposerAt(0), 5, 0, 'aa'.repeat(32));
    for (let i = 0; i < 3; i++) {
      peers.sender.deliver('prevote', vote);
      peers.sender.deliver('precommit', empty);
      peers.sender.deliver('proposal', proposal);
    }
    assert.deepEqual(got, ['prevote', 'precommit', 'proposal', 'prevote', 'precommit', 'prevote', 'precommit']);
    assert.equal(peers.other.ws.sent.length, 3);

    // A vote for no block only says that its signer is still there, so a few copies are enough.
    const copies = (n: number) => {
      got.length = 0;
      for (let i = 0; i < n; i++) peers.sender.deliver('precommit', empty);
      return got.length;
    };
    assert.ok(copies(500) <= 5);
    now += 10_000;
    assert.ok(copies(1) === 1, 'and later again');
    assert.equal(peers.other.ws.sent.length, 3);
  });

  it("consensus rate limits follow the signer: an honest relay carrying a busy round is not throttled", () => {
    const { a, gate } = gated();
    // The relaying peer may send 5 prevotes; validator-1 may sign 100.
    const { pm, peers } = net({ gate, gossipRates: { prevote: { burst: 5, perSec: 0 } } });
    let got = 0;
    pm.on('prevote:received', () => got++);
    for (let round = 0; round < 12; round++) peers.sender.deliver('prevote', voteFrom(a, 'prevote', 5, round, null));
    assert.equal(got, 12, 'twelve real votes, all through one relay');
    assert.equal(sentOf(peers.other.ws, 'prevote').length, 12);
  });

  it("a validator flooding past its own budget is cut off, and other validators' votes still pass the same relay", () => {
    const { a, b, gate } = gated();
    const { pm, peers } = net({
      gate,
      gossipRates: { prevote: { burst: 50, perSec: 0 } },
      signerRates: { prevote: { burst: 3, perSec: 0 } },
    });
    const from: string[] = [];
    pm.on('prevote:received', (v: Vote) => from.push(v.validatorAccountId));
    for (let round = 0; round < 10; round++) peers.sender.deliver('prevote', voteFrom(a, 'prevote', 5, round, null));
    peers.sender.deliver('prevote', voteFrom(b, 'prevote', 5, 0, null));
    assert.deepEqual(from, [a.accountId, a.accountId, a.accountId, b.accountId]);
  });

  it('a peer sending many provably invalid consensus messages is disconnected, never banned', () => {
    const { a, gate } = gated();
    const { pm, peers, bans } = net({ gate, gossipRates: { prevote: { burst: 1000, perSec: 0 } } });
    const dropped: unknown[] = [];
    pm.on('peer:dropped', (e: unknown) => dropped.push(e));
    // Refusals that could be fine on another node's view never count.
    for (let round = 0; round < 40; round++) peers.sender.deliver('prevote', voteFrom(a, 'prevote', 9, round, null));
    assert.deepEqual(peers.sender.ws.closed, [], 'votes for other heights are not misbehaviour');
    const real = voteFrom(a, 'prevote', 5, 0, null);
    for (let i = 0; i < PeerManager.DEFAULT_INVALID_MESSAGE_LIMIT; i++) {
      peers.sender.deliver('prevote', { ...real, signature: randomBytes(64).toString('hex') });
    }
    assert.deepEqual(peers.sender.ws.closed, [4008]);
    assert.equal(dropped.length, 1);
    assert.deepEqual(bans, [], 'no ban: it may reconnect');
    assert.equal(pm.isBanned(peers.sender.identity.publicKey), false);
  });
});

describe('gossip is marked seen only once accepted', () => {
  it('an item a listener refused is considered again from another peer, and from the same peer after a while', () => {
    let t = 1_000_000;
    const { pm, peers } = net({ now: () => t, peers: ['sender', 'second', 'other'] });
    let accept = false;
    let offered = 0;
    pm.on('transaction:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      offered++;
      if (accept) relay();
    });
    const tx = { id: 'tx-1', from: 'alice', to: 'bob', signature: 'ab'.repeat(32) };

    peers.sender.deliver('new_transaction', tx); // refused (say, the sender's account is not here yet)
    peers.sender.deliver('new_transaction', tx); // the same peer again at once: skipped
    assert.equal(offered, 1);
    accept = true;
    peers.second.deliver('new_transaction', tx); // another peer: considered afresh, accepted
    assert.equal(offered, 2);
    assert.equal(sentOf(peers.other.ws, 'new_transaction').length, 1, 'passed on once accepted');
    peers.sender.deliver('new_transaction', tx); // accepted now: a repeat from anyone is dropped
    assert.equal(offered, 2);

    // A refusal expires.
    accept = false;
    const tx2 = { ...tx, id: 'tx-2' };
    peers.sender.deliver('new_transaction', tx2);
    t += PeerManager.REFUSED_TTL_MS + 1;
    accept = true;
    peers.sender.deliver('new_transaction', tx2);
    assert.equal(offered, 4);
    assert.equal(sentOf(peers.other.ws, 'new_transaction').length, 2);
  });

  it('a registration a peer refused gets through when it is re-sent a minute later', () => {
    // Every node re-sends the registrations still in its queue once a minute
    // (maintainAccountRegistrationQueue). A refusal must have expired by then,
    // or a passing refusal (a busy hour's proof-of-work difficulty, a node
    // still syncing) would keep that registration from ever reaching this node
    // through that peer.
    assert.ok(PeerManager.REFUSED_TTL_MS < REGISTRATION_REGOSSIP_EVERY_SEC * 1000);
    let t = 5_000_000;
    const { pm, peers } = net({ now: () => t });
    let accept = false;
    let offered = 0;
    pm.on('account:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      offered++;
      if (accept) relay();
    });
    const reg = { accountId: 'alice', publicKey: 'ab'.repeat(32), signature: 'cd'.repeat(32) };
    peers.sender.deliver('new_account', reg);
    accept = true;
    t += REGISTRATION_REGOSSIP_EVERY_SEC * 1000;
    peers.sender.deliver('new_account', reg); // the re-send
    assert.equal(offered, 2);
    assert.equal(sentOf(peers.other.ws, 'new_account').length, 1, 'accepted and passed on');
  });

  it('a candidate block nobody accepted is offered again when it comes back', () => {
    const { pm, peers } = net({ peers: ['sender', 'second', 'other'] });
    let offered = 0;
    let accept = false;
    pm.on('block:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      offered++;
      if (accept) relay();
    });
    const block = candidatePayload({ number: 1, previousHash: '00'.repeat(32) });
    peers.sender.deliver('new_block', block);
    accept = true;
    peers.second.deliver('new_block', block);
    peers.sender.deliver('new_block', block);
    assert.equal(offered, 2);
    assert.equal(sentOf(peers.other.ws, 'new_block').length, 1);
  });
});

describe('sockets that have not completed a handshake', () => {
  it('get no peer list and no pong, and are closed past a few messages', () => {
    const { pm } = net({});
    const ws = new FakeSocket();
    const stranger = generateNodeIdentity();
    const raw = (type: NetworkMessage['type'], data: unknown) =>
      (pm as unknown as { onRawMessage: (ws: unknown, d: Buffer, h: string, p: number) => void }).onRawMessage(
        ws,
        Buffer.from(createMessage(type, data, 'stranger', stranger)),
        '127.0.0.1',
        0,
      );
    raw('get_peers', null);
    raw('ping', null);
    assert.deepEqual(ws.sent, [], 'no answers before a handshake');
    for (let i = 0; i < 10; i++) raw('ping', null);
    assert.ok(ws.closed.includes(4009), 'closed for talking too much before a handshake');
  });

  it('handshaken peers still get both', () => {
    const { peers } = net({});
    peers.sender.deliver('get_peers', null);
    peers.sender.deliver('ping', null);
    assert.equal(sentOf(peers.sender.ws, 'peers').length, 1);
    assert.equal(sentOf(peers.sender.ws, 'pong').length, 1);
  });
});

class RecordingTransport implements IBftTransport {
  readonly votes: Vote[] = [];
  private proposalHandler: ((p: Proposal) => void) | null = null;
  private voteHandler: ((v: Vote) => void) | null = null;
  broadcastProposal(): void {}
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

describe('the round driver keeps only messages a coming round can use', () => {
  it('junk for the next height cannot crowd out its real proposal, nor move this node off its round', () => {
    const all = ['validator-1', 'validator-2', 'validator-3', 'validator-4'].map((n) => makeValidator(n));
    const { db, set } = freshValidatorDb(all[0]);
    for (const v of all.slice(1)) addValidator(db, v);
    const seed = 'ef'.repeat(32);
    // The local validator is not the proposer at height 2, round 0, and
    // neither is the faulty one.
    const p2 = selectProposer(set.listActive(), 2, seed, 0)!;
    const remote = all.find((v) => v.accountId === p2.accountId)!;
    const [local, faulty] = all.filter((v) => v !== remote);
    const transport = new RecordingTransport();
    const clock = new ManualClock();
    let driver: BftDriver | null = null;
    const gate = new ConsensusGossipGate({
      validatorSet: set,
      currentHeight: () => driver!.getCurrentHeight(),
    });
    driver = new BftDriver({
      transport,
      clock,
      validatorSet: set,
      initialHeight: 1,
      proposerSeedFor: () => seed,
      localValidator: { accountId: local.accountId, publicKey: local.identity.publicKey, secretKey: local.identity.secretKey, vrfSecretKey: local.vrfSecretKey },
      blockProviderFor: (h) => h.toString(16).padStart(64, '0'),
      onCommit: () => {},
      admitBuffered: (type, m) => gate.check(type, m).ok,
    });
    driver.start();

    // While height 1 runs: a flood for height 2 of every kind the old buffer took.
    const real = voteFrom(remote, 'prevote', 2, 0, null);
    const hash2 = '22'.repeat(32);
    const realProposal = proposalFrom(remote, 2, 0, hash2);
    for (let i = 0; i < 300; i++) {
      transport.deliverVote({ ...real, signature: randomBytes(64).toString('hex') }); // forged
      transport.deliverProposal({ ...realProposal, blockHash: randomBytes(32).toString('hex') }); // forged
      // Really signed by one faulty validator, for rounds nobody is in.
      transport.deliverVote(voteFrom(faulty, 'prevote', 2, 1 + (i % 50), null));
      transport.deliverProposal(proposalFrom(faulty, 2, 1 + (i % 50), hash2));
    }
    transport.deliverProposal(realProposal);

    driver.advanceToHeight(2);
    clock.advance(0);
    assert.equal(driver.getCurrentRound(), 0, 'one faulty validator in round 50 moves nobody');
    const mine = transport.votes.filter((v) => v.height === 2 && v.round === 0 && v.validatorAccountId === local.accountId);
    assert.equal(mine.at(-1)?.blockHash, hash2, 'the kept real proposal reached the round, which prevoted it');
    driver.stop();
  });
});

const producers: BftBlockProducer[] = [];
afterEach(() => {
  for (const p of producers) p.stop();
  producers.length = 0;
});

/** A validator node at genesis whose peer `remote` proposes height 1 round 0. */
function producerNode() {
  const a = makeValidator('validator-1');
  const b = makeValidator('validator-2');
  const { db, set } = freshValidatorDb(a);
  addValidator(db, b);
  const { local, remote } = splitProposer(set, db, a, b);
  const peer = new BusPeer();
  const producer = new BftBlockProducer({
    db,
    peerManager: peer.asPeerManager(),
    validatorSet: set,
    localValidator: { accountId: local.accountId, publicKey: local.identity.publicKey, secretKey: local.identity.secretKey, vrfSecretKey: local.vrfSecretKey },
    day: 1,
    clock: new ManualClock(),
    startupDelayMs: 0,
  });
  producers.push(producer);
  const dom = chainDomainFor(db);
  const genesis = getLatestBlock(db)!;
  const block = (day: number): IncomingBlockPayload =>
    candidatePayload({ number: 1, previousHash: genesis.hash, day, parentStateRoot: computeStateRoot(db), proveOn: db });
  return { db, set, a, b, local, remote, peer, producer, dom, genesis, block };
}

describe('candidate blocks are passed on only once proposed, and a flood evicts only itself', () => {
  it('a candidate is held until a proposal names it, then passed on once', () => {
    const { peer, producer, remote, dom, block } = producerNode();
    producer.start();
    const junk = block(7);
    const real = block(1);
    assert.equal(peer.deliverBlock(junk, 'anyone', generateNodeIdentity().publicKey), false, 'junk is not passed on');
    assert.equal(peer.deliverBlock(real, 'relay', generateNodeIdentity().publicKey), false, 'nor, yet, the real block');
    assert.equal(peer.relayed, 0);
    peer.deliverProposal(proposalFrom(remote, 1, 0, real.hash, dom));
    assert.equal(peer.relayed, 1, 'the named block is passed on, ahead of its proposal');
    assert.equal(producer.hasStashed(junk.hash), true, 'held, in case a proposal names it later');
  });

  it('a flood of next-height blocks from many peers does not evict the block an honest peer delivered', () => {
    const { peer, producer, remote, dom, block } = producerNode();
    producer.start();
    const real = block(1);
    peer.deliverBlock(real, 'honest-relay', generateNodeIdentity().publicKey);
    // Ten flooders, each up to the per-peer cap: more than the stash holds.
    let day = 100;
    for (let f = 0; f < 10; f++) {
      const key = generateNodeIdentity().publicKey;
      for (let i = 0; i < BftBlockProducer.MAX_STASH_PER_RELAYER; i++) peer.deliverBlock(block(day++), `flooder-${f}`, key);
    }
    assert.ok(producer.stashSize() <= BftBlockProducer.MAX_STASH);
    assert.equal(producer.hasStashed(real.hash), true, 'the real block survived');
    peer.deliverProposal(proposalFrom(remote, 1, 0, real.hash, dom));
    assert.equal(peer.votesBroadcast('prevote').at(-1)?.blockHash, real.hash, 'and this node votes for it');
  });

  it('a node passes on the votes of a validator the next block registers', () => {
    const { db, peer, producer, remote, dom, genesis } = producerNode();
    // A candidate for height 1 registering validator-3, named by height 1's proposer.
    const kp = generateKeyPair();
    const newcomer = createAccount(db, 'individual', 1, 100, kp.publicKey).account.id;
    updateBalance(db, newcomer, 'earned_balance', 500n * PRECISION);
    const v3: TestValidator = { ...makeValidator(newcomer) };
    const ts = Math.floor(Date.now() / 1000);
    const change = signValidatorChangeRegister({
      accountId: newcomer,
      nodePublicKey: v3.identity.publicKey,
      vrfPublicKey: v3.vrfPublicKey,
      stake: (200n * PRECISION).toString(),
      timestamp: ts,
      accountPrivateKey: kp.privateKey,
    });
    const merkleRoot = computeMerkleRoot([]);
    const parentStateRoot = computeStateRoot(db);
    const validatorChanges = [change];
    const hash = computeBlockHash(
      1, genesis.hash, ts, merkleRoot, 1, null, computeValidatorChangesHash(validatorChanges),
      null, null, null, null, null, null, null, parentStateRoot,
    );
    const payload = {
      number: 1, day: 1, timestamp: ts, previousHash: genesis.hash, hash, merkleRoot, parentStateRoot,
      transactionCount: 0, rebaseEvent: null, txIds: [], transactions: [], prevCommitCertHash: null, validatorChanges,
    } as IncomingBlockPayload;
    producer.start();
    const voteAt2 = voteFrom(v3, 'prevote', 2, 0, null, dom);
    const runtime = (producer as unknown as { runtime: { admit: (t: string, d: unknown) => { ok: boolean } } }).runtime;
    assert.equal(runtime.admit('prevote', voteAt2).ok, false, 'not a validator anyone knows of yet');

    peer.deliverBlock(payload, 'relay', generateNodeIdentity().publicKey);
    assert.equal(producer.hasStashed(hash), true);
    peer.deliverProposal(proposalFrom(remote, 1, 0, hash, dom));
    assert.equal(runtime.admit('prevote', voteAt2).ok, true, 'a validator of height 2 if this block commits');
  });
});
