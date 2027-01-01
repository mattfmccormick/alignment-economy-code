// Block and message size limits (wave 4, gossip review, item 4).
//
// Nothing bounded a block: a proposer drained every pending payment (each
// with a post-quantum signature of several kilobytes), and sync replies
// carried 100 blocks with no byte bound. Inbound sockets dropped anything
// over 8 MiB while outbound ones allowed 100 MiB. So a busy block could pass
// what one direction accepts, a sync reply could pass the limit, catch-up
// wedged, and a new or restarted validator could never join.
//
// Now (core/block-size.ts):
//   - one message limit, MAX_MESSAGE_BYTES (16 MiB), on inbound and outbound
//     sockets, and nothing larger is sent;
//   - a block limit, MAX_BLOCK_BYTES (8 MiB), checked in block validation
//     before anyone votes (a consensus rule: CHAIN_RULES_VERSION 2026-12-09.12);
//   - proposers fill blocks to BLOCK_BUILD_BUDGET_BYTES (6 MiB), lane by
//     lane, and leave the rest queued;
//   - sync replies stop at SYNC_REPLY_MAX_BYTES (always at least one block),
//     and a short reply is followed by a request for the rest.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  BLOCK_BUILD_BUDGET_BYTES,
  BlockByteBudget,
  MAX_BLOCK_BYTES,
  MAX_MESSAGE_BYTES,
  blockContentBytes,
  jsonBytes,
} from '../src/core/block-size.js';
import { checkBlockContentIntegrity, payloadToBlock, type IncomingBlockPayload } from '../src/network/block-validator.js';
import { createMessage } from '../src/network/messages.js';
import { AENode } from '../src/network/node.js';
import { ChainSync, SYNC_REPLY_MAX_BYTES } from '../src/network/sync.js';
import type { PeerManager } from '../src/network/peer.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { blockStore, getBlock, getLatestBlock } from '../src/core/block.js';
import { createAccount, updateBalance } from '../src/core/account.js';
import { generateKeyPair, signTransactionPayload } from '../src/core/crypto.js';
import { processTransaction, transactionStore } from '../src/core/transaction.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { makeValidator, freshValidatorDb, appendCertifiedBlock } from './helpers/bft-chain.js';
import { ManualClock, BusPeer, candidatePayload, voteFrom } from './helpers/consensus-harness.js';
import { PRECISION } from '../src/core/constants.js';
import { MAX_COURT_LANE_BYTES } from '../src/core/consensus/closed-lanes.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

describe('the limits leave room for each other', () => {
  it('a block at the limit, with certificates and a snapshot for 5,000 validators, fits in one message', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const vote = voteFrom(v, 'precommit', 41, 0, 'ab'.repeat(32), chainDomainFor(db));
    const snapshotEntry = set.listAll()[0];
    const n = 5000;
    const certificate = { height: 41, round: 0, blockHash: 'ab'.repeat(32), precommits: Array(n).fill(vote) };
    const block = candidatePayload({ number: 42, previousHash: 'cd'.repeat(32) });
    const base = blockContentBytes(block);
    // Pad the block to exactly the limit.
    const full = { ...block, padding: 'x'.repeat(MAX_BLOCK_BYTES - base - jsonBytes('padding') - jsonBytes('') - 2) };
    assert.equal(blockContentBytes(full), MAX_BLOCK_BYTES);
    // What a sync reply carries per block: both certificates and the snapshot.
    const entry = { ...full, parentCertificate: certificate, commitCertificate: certificate, parentValidatorSnapshot: Array(n).fill(snapshotEntry) };
    const raw = createMessage('blocks', [entry], 'node-1', v.identity);
    assert.ok(Buffer.byteLength(raw) <= MAX_MESSAGE_BYTES, `${Buffer.byteLength(raw)} bytes`);
    assert.ok(BLOCK_BUILD_BUDGET_BYTES < MAX_BLOCK_BYTES && SYNC_REPLY_MAX_BYTES < MAX_MESSAGE_BYTES);
  });

  it('a full court lane fits in the build budget with room for the other lanes', () => {
    // The court lane has its own cap (closed-lanes.ts). The court is closed and
    // no proposer fills it, but validators still accept a block with a full
    // one, which must leave most of the build budget for payments and the
    // other lanes, and stay well under the size limit validators enforce.
    assert.ok(MAX_COURT_LANE_BYTES * 2 < BLOCK_BUILD_BUDGET_BYTES, `court lane ${MAX_COURT_LANE_BYTES} vs budget ${BLOCK_BUILD_BUDGET_BYTES}`);
    assert.ok(BLOCK_BUILD_BUDGET_BYTES <= MAX_BLOCK_BYTES && MAX_BLOCK_BYTES * 2 <= MAX_MESSAGE_BYTES);
  });

  it('a block is measured without the proofs it carries about other blocks', () => {
    const block = candidatePayload({ number: 3, previousHash: 'cd'.repeat(32) });
    const withProofs = { ...block, proposalRound: 2, parentCertificate: { precommits: ['x'.repeat(1000)] }, parentStateTables: { a: 'b' } };
    assert.equal(blockContentBytes(withProofs), blockContentBytes(block));
    assert.equal(blockContentBytes({ ...block, extra: 'yy' }), blockContentBytes(block) + jsonBytes('extra') + jsonBytes('yy') + 2);
  });

  it('a lane takes the longest prefix that fits, leaving the reserve', () => {
    const budget = new BlockByteBudget(100);
    const items = ['a'.repeat(20), 'b'.repeat(20), 'c'.repeat(20), 'd'.repeat(20)]; // 23 bytes each with the separator
    assert.deepEqual(budget.fit(items, { reserve: 40 }), items.slice(0, 2));
    assert.equal(budget.remaining(), 54);
    assert.deepEqual(budget.fit(items), items.slice(0, 2));
    assert.deepEqual(budget.fit(items), []);
  });
});

describe('block validation refuses a block over the size limit', () => {
  it('an oversized block fails the content check validators run before voting; catch-up sync may skip it', () => {
    const block = candidatePayload({ number: 1, previousHash: '00'.repeat(32) });
    assert.equal(checkBlockContentIntegrity(block).valid, true);
    const big = { ...block, padding: 'x'.repeat(MAX_BLOCK_BYTES) } as IncomingBlockPayload;
    const r = checkBlockContentIntegrity(big);
    assert.equal(r.valid, false);
    assert.match(r.error ?? '', /more than the limit/);
    // A final block replayed by catch-up sync is applied whatever its size.
    assert.equal(checkBlockContentIntegrity(big, { skipSizeLimit: true }).valid, true);
  });

  it('a validator neither holds nor votes for an oversized candidate', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const peer = new BusPeer();
    const producer = new BftBlockProducer({
      db,
      peerManager: peer.asPeerManager(),
      validatorSet: set,
      day: 1,
      clock: new ManualClock(),
      startupDelayMs: 60_000, // no round of its own
    });
    cleanups.push(() => producer.stop());
    producer.start();
    const block = candidatePayload({ number: 1, previousHash: getLatestBlock(db)!.hash, parentStateRoot: computeStateRoot(db) });
    peer.deliverBlock({ ...block, padding: 'x'.repeat(MAX_BLOCK_BYTES) } as IncomingBlockPayload, 'relay', 'aa'.repeat(32));
    assert.equal(producer.hasStashed(block.hash), false);
    peer.deliverBlock(block, 'relay', 'aa'.repeat(32));
    assert.equal(producer.hasStashed(block.hash), true, 'the same block without the padding is fine');
  });
});

describe('proposers fill blocks to the build budget', () => {
  it('payments past the budget wait for the next block', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const kp = generateKeyPair();
    const alice = createAccount(db, 'individual', 1, 100, kp.publicKey).account.id;
    const bob = createAccount(db, 'individual', 1, 100).account.id;
    updateBalance(db, alice, 'earned_balance', 1000n * PRECISION);
    const ts = Math.floor(Date.now() / 1000);
    const total = 30;
    for (let i = 0; i < total; i++) {
      const body = { from: alice, to: bob, amount: PRECISION.toString(), pointType: 'earned' as const, isInPerson: false, recipientIsHuman: false, memo: `payment ${i}` };
      processTransaction(
        db,
        { ...body, amount: PRECISION, timestamp: ts, signature: signTransactionPayload(body, ts, kp.privateKey, chainDomain(db)) },
        { defer: true },
      );
    }
    assert.equal(transactionStore(db).findUnblockedTransactions().length, total);

    const budgetBytes = 300 * 1024;
    const clock = new ManualClock();
    const peer = new BusPeer();
    const producer = new BftBlockProducer({
      db,
      peerManager: peer.asPeerManager(),
      validatorSet: set,
      localValidator: { accountId: v.accountId, publicKey: v.identity.publicKey, secretKey: v.identity.secretKey, vrfSecretKey: v.vrfSecretKey },
      day: 1,
      clock,
      startupDelayMs: 0,
      blockIntervalMs: 1000, // one block per clock step
      blockBuildBudgetBytes: budgetBytes,
    });
    cleanups.push(() => producer.stop());
    producer.start();
    for (let i = 0; i < 10 && transactionStore(db).findUnblockedTransactions().length > 0; i++) clock.advance(1000);
    producer.stop();

    const head = getLatestBlock(db)!.number;
    assert.ok(head >= 2, `the payments took ${head} block(s)`);
    const first = getBlock(db, 1)!;
    assert.ok(first.transactionCount > 0 && first.transactionCount < total, `block 1 carried ${first.transactionCount}`);
    for (const b of peer.blocksBroadcast()) assert.ok(blockContentBytes(b) <= budgetBytes, `${blockContentBytes(b)} bytes`);
    assert.equal(transactionStore(db).findUnblockedTransactions().length, 0, 'every payment made it into a later block');
  });

  it('a block first proposed after failed rounds is smaller, so it can cross a slow connection', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const peer = new BusPeer();
    const entries = Array.from({ length: 2000 }, (_, i) => ({ type: 'filler', i, text: 'x'.repeat(1000) }));
    const producer = new BftBlockProducer({
      db,
      peerManager: peer.asPeerManager(),
      validatorSet: set,
      localValidator: { accountId: v.accountId, publicKey: v.identity.publicKey, secretKey: v.identity.secretKey, vrfSecretKey: v.vrfSecretKey },
      day: 1,
      clock: new ManualClock(),
      startupDelayMs: 60_000,
      blockBuildBudgetBytes: 1024 * 1024,
      pendingMinerOperations: () => entries as unknown as never[],
    });
    cleanups.push(() => producer.stop());
    const bytes = [0, 1, 2, 3, 40, 1_000_000].map((round) => {
      producer['buildCandidateBlock'](1, round);
      return blockContentBytes(peer.blocksBroadcast().at(-1)!);
    });
    assert.ok(bytes[0] > 900 * 1024 && bytes[0] <= 1024 * 1024, `${bytes}`);
    for (let i = 1; i < 4; i++) assert.ok(bytes[i] < bytes[i - 1] * 0.6, `${bytes}`);
    assert.ok(bytes[4] < 64 * 1024 && bytes[5] < 64 * 1024, `${bytes}`);
  });
});

/** Just enough of PeerManager for two ChainSyncs to talk: each side delivers to the other on the next tick. */
class BridgePeerManager extends EventEmitter {
  other!: BridgePeerManager;
  readonly id: string;
  readonly publicKey: string;
  blockHeight = 0;
  replies: Array<{ count: number; bytes: number }> = [];
  bans: string[] = [];
  constructor(id: string) {
    super();
    this.id = id;
    this.publicKey = id.padEnd(64, '0');
  }
  getConnectedPeers() {
    const o = this.other;
    return [{ id: o.id, publicKey: o.publicKey, blockHeight: o.blockHeight, status: 'connected' as const }];
  }
  sendTo(_peerId: string, type: string, data: unknown): void {
    if (type === 'get_blocks') setImmediate(() => this.other.emit('blocks:requested', data, this));
  }
  sendToWs(_ws: unknown, type: string, data: unknown): void {
    if (type !== 'blocks') return;
    const blocks = data as unknown[];
    this.replies.push({ count: blocks.length, bytes: jsonBytes(blocks) });
    setImmediate(() => this.other.emit('blocks:received', JSON.parse(JSON.stringify(blocks)), this.id, this.publicKey));
  }
  setBlockHeight(): void {}
  banPeer(publicKey: string): void {
    this.bans.push(publicKey);
  }
  recordPeerHeight(): void {}
  resetPeerHeight(_key: string, height: number): void {
    this.other.blockHeight = Math.min(this.other.blockHeight, height);
  }
}

function syncPair(blocks: number, maxReplyBytes: number) {
  const v = makeValidator('validator-1');
  const source = freshValidatorDb(v);
  for (let i = 0; i < blocks; i++) appendCertifiedBlock(source, v, [], 1);
  const follower = freshValidatorDb(v, source.db);
  const srcPm = new BridgePeerManager('source');
  const folPm = new BridgePeerManager('follower');
  srcPm.other = folPm;
  folPm.other = srcPm;
  srcPm.blockHeight = blocks;
  void new ChainSync(source.db, srcPm as unknown as PeerManager, new BFTConsensus({ validatorSet: source.set, localNodePublicKey: '11'.repeat(32) }), source.set, { maxReplyBytes });
  const sync = new ChainSync(
    follower.db,
    folPm as unknown as PeerManager,
    new BFTConsensus({ validatorSet: follower.set, localNodePublicKey: '22'.repeat(32) }),
    follower.set,
    { batchTimeoutMs: 5000 },
  );
  sync.setSyncBlockApplyHandler((b) => {
    const store = blockStore(follower.db);
    store.insert(payloadToBlock(b as unknown as IncomingBlockPayload), false);
    store.saveValidatorSnapshot(b.number as number, follower.set.listAll());
    store.saveCommitCertificate(b.number as number, b.commitCertificate as never);
    return true;
  });
  return { follower, sync, srcPm, folPm };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('sync replies are capped by bytes', () => {
  it('a reply stops at the byte budget, and the follower asks for the rest until it has the chain', async () => {
    const { follower, sync, srcPm, folPm } = syncPair(12, 6000);
    sync.startSync();
    await until(() => !sync.getState().isSyncing);
    assert.equal(getLatestBlock(follower.db)!.number, 12, 'caught up');
    assert.ok(srcPm.replies.length > 1, `${srcPm.replies.length} replies`);
    for (const r of srcPm.replies) assert.ok(r.count === 1 || r.bytes <= 6000, JSON.stringify(r));
    assert.ok(srcPm.replies.every((r) => r.count < 12));
    assert.deepEqual(folPm.bans, []);
  });

  it('always carries at least one block, however small the budget', async () => {
    const { follower, sync, srcPm } = syncPair(4, 1);
    sync.startSync();
    await until(() => !sync.getState().isSyncing);
    assert.equal(getLatestBlock(follower.db)!.number, 4);
    assert.deepEqual(srcPm.replies.map((r) => r.count), [1, 1, 1, 1]);
  });
});

describe('one message limit on every socket', () => {
  async function pair() {
    const v = makeValidator('validator-1');
    const mk = (name: string) => {
      const chain = freshValidatorDb(v);
      const node = new AENode(chain.db, {
        nodeId: name,
        genesisHash: 'size-genesis',
        networkId: 'ae-test',
        p2pPort: 0,
        p2pHost: '127.0.0.1',
        identity: makeValidator(name).identity,
        validatorSet: chain.set,
      });
      node.start();
      cleanups.push(() => node.stop());
      return node;
    };
    const server = mk('server-node');
    const client = mk('client-node');
    await server.waitForP2PListening();
    client.peerManager.connectToPeer('127.0.0.1', server.getP2PPort());
    await until(() => server.peerManager.getPeerCount() >= 1 && client.peerManager.getPeerCount() >= 1);
    return { server, client };
  }

  // A block at the size limit plus its certificates is larger than the old
  // 8 MiB inbound cap.
  const large = () => ({ ...candidatePayload({ number: 1, previousHash: '00'.repeat(32) }), padding: 'x'.repeat(MAX_BLOCK_BYTES + 512 * 1024) });

  it('a message the size of the largest block crosses both ways', async () => {
    const { server, client } = await pair();
    const atServer: unknown[] = [];
    const atClient: unknown[] = [];
    server.peerManager.on('block:received', (d: unknown) => atServer.push(d));
    client.peerManager.on('block:received', (d: unknown) => atClient.push(d));
    client.peerManager.broadcast('new_block', large()); // dialer -> listener
    server.peerManager.broadcast('new_block', { ...large(), day: 2 }); // listener -> dialer
    await until(() => atServer.length === 1 && atClient.length === 1, 20_000);
    assert.equal(server.peerManager.getPeerCount(), 1, 'still connected');
  });

  it('the socket a node dials refuses a message over the limit, as the one it listens on does', async () => {
    type Ws = import('ws').WebSocket;
    const socketOf = (n: AENode): Ws =>
      [...(n.peerManager as unknown as { peers: Map<string, { ws: Ws }> }).peers.values()][0].ws;
    // Straight onto the socket, past the sender's own guard. The receiving
    // end closes with 1009 (message too big), which the sender sees.
    const overLimit = async (from: AENode): Promise<number> => {
      const ws = socketOf(from);
      const closed = new Promise<number>((resolve, reject) => {
        ws.on('close', (code) => resolve(code));
        setTimeout(() => reject(new Error('the oversized message was accepted: no close')), 10_000).unref();
      });
      ws.send('x'.repeat(MAX_MESSAGE_BYTES + 1));
      return closed;
    };
    const first = await pair();
    assert.equal(await overLimit(first.server), 1009, 'the dialing node refused it');
    const second = await pair();
    assert.equal(await overLimit(second.client), 1009, 'the listening node refused it');
  });

  it('a node does not send a message over the limit at all', async () => {
    const { server, client } = await pair();
    let got = 0;
    server.peerManager.on('block:received', () => got++);
    client.peerManager.broadcast('new_block', { ...large(), padding: 'x'.repeat(MAX_MESSAGE_BYTES) });
    client.peerManager.broadcast('new_block', { ...candidatePayload({ number: 1, previousHash: '00'.repeat(32) }), day: 3 });
    await until(() => got === 1);
    assert.equal(server.peerManager.getPeerCount(), 1, 'the connection survives');
  });
});
