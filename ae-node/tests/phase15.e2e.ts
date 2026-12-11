// Phase 15: Independent block validation by followers.
//
// A follower must NOT trust whatever bytes the network hands them. This
// suite exercises the validateIncomingBlock function directly and via the
// full P2P path, verifying every rejection branch:
//
//   1. Producer authentication
//      - rejects unknown senderId
//      - rejects mismatched publicKey when authorityPublicKey is bound
//      - accepts the legacy nodeId-only path when authorityPublicKey is unset
//   2. Height contiguity
//      - rejects gaps (skipped blocks)
//      - rejects re-submissions of an existing height
//   3. PrevHash chain
//      - rejects blocks whose previousHash doesn't link to local head
//   4. Hash integrity
//      - rejects tampered timestamp / day / merkleRoot in the block payload
//   5. Merkle integrity
//      - rejects blocks whose claimed txIds don't reproduce the merkleRoot
//      - rejects transactionCount inconsistency
//   6. Live gossip path (wave 4 rules)
//      - nothing on the live path bans: a block is a candidate, applied only
//        with a commit certificate, and passed on only once a proposal names
//        it;
//      - a block from a sender that is not a validator this node knows of is
//        held as a candidate at most: not stored, not relayed, no ban (who is
//        a validator depends on the node's view);
//      - a block whose contents are not what its hash commits to is refused
//        and not relayed; a peer that keeps sending such blocks (invalid on
//        every honest node's view, and never relayed by one) is
//        disconnected, not banned.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { createServer, type Server } from 'http';

import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import {
  createGenesisBlock,
  createBlock,
  computeBlockHash,
  computeMerkleRoot,
  getLatestBlock,
  blockStore,
} from '../src/core/block.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { makeValidator, freshValidatorDb, type TestValidator } from './helpers/bft-chain.js';
import type { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { PeerManager } from '../src/network/peer.js';
import { ChainSync } from '../src/network/sync.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { ManualClock, candidatePayload } from './helpers/consensus-harness.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import {
  computeBlockPayloadHash,
  validateIncomingBlock,
  type IncomingBlockPayload,
} from '../src/network/block-validator.js';
import { proveTestBlock } from './helpers/block-vrf.js';
import { waitForCondition } from './helpers/wait.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

/**
 * Build a block payload chained onto the DB's current latest, WITHOUT
 * persisting it. Lets a test simulate "the authority just produced a block
 * and gossiped it; what does our local validator say?" without polluting
 * the DB so the validator's height check stays correct.
 *
 * Also generates a synthetic `transactions` array matching the txIds so the
 * payload satisfies validateIncomingBlock's wire-completeness check.
 * Tests that want to exercise the missing-transactions branch can `delete`
 * payload.transactions after building.
 */
function buildPayload(
  db: DatabaseSync,
  opts: { number?: number; day?: number; txIds?: string[]; timestamp?: number } = {},
): IncomingBlockPayload {
  const prev = getLatestBlock(db);
  const number = opts.number ?? (prev ? prev.number + 1 : 1);
  const day = opts.day ?? 1;
  const txIds = opts.txIds ?? [];
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const previousHash = prev ? prev.hash : '0'.repeat(64);
  const merkleRoot = computeMerkleRoot(txIds);
  const hash = computeBlockHash(number, previousHash, timestamp, merkleRoot, day);
  const transactions = txIds.map((id) => ({
    id,
    from: 'a',
    to: 'b',
    amount: '0',
    fee: '0',
    netAmount: '0',
    pointType: 'earned' as const,
    isInPerson: false,
    recipientIsHuman: false,
    memo: '',
    signature: '',
    timestamp,
  }));
  const payload: IncomingBlockPayload = {
    number,
    day,
    timestamp,
    previousHash,
    hash,
    merkleRoot,
    transactionCount: txIds.length,
    rebaseEvent: null,
    txIds,
    transactions,
  };
  // Named and VRF-proven by its scheduled proposer, when its parent is here to prove over.
  return blockStore(db).findByNumber(number - 1) ? proveTestBlock(db, payload) : payload;
}

function createWsServer(): Promise<{ server: Server; wss: WebSocketServer; port: number }> {
  return new Promise((resolve) => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, wss, port: addr.port });
    });
  });
}

// wait / waitForCondition come from the shared helper (deterministic polling).
/**
 * A follower that knows one validator, `v`. Blocks from `v` (its id and
 * its registered key) pass producer authentication; anything else fails.
 */
function follower(): { db: DatabaseSync; set: SqliteValidatorSet; consensus: BFTConsensus; v: TestValidator } {
  const v = makeValidator('validator-1');
  const chain = freshValidatorDb(v);
  const consensus = new BFTConsensus({
    validatorSet: chain.set,
    localAccountId: 'follower',
    localNodePublicKey: generateNodeIdentity().publicKey,
  });
  return { db: chain.db, set: chain.set, consensus, v };
}

describe('Phase 15: Independent block validation', () => {
  const cleanup: Array<{ server: Server; wss: WebSocketServer }> = [];
  // Everything a live-path test opens, closed even when an assertion fails:
  // a peer left connected kept the run from exiting.
  const managers: PeerManager[] = [];
  const producers: BftBlockProducer[] = [];

  afterEach(() => {
    for (const p of producers.splice(0)) {
      try { p.stop(); } catch {}
    }
    for (const m of managers.splice(0)) {
      try { m.disconnectAll(); } catch {}
    }
    for (const s of cleanup) {
      for (const client of s.wss.clients) {
        try { client.terminate(); } catch {}
      }
      try { s.wss.close(); } catch {}
      try { s.server.close(); } catch {}
    }
    cleanup.length = 0;
  });

  /**
   * Follower A as every node runs it (catch-up sync plus the block producer,
   * here an observer), sender B dialing A, and watcher C dialing A to see
   * what A passes on. B uses `bIdentity` and calls itself `bNodeId`.
   */
  async function liveNet(bNodeId: string, bIdentity = generateNodeIdentity()) {
    const f = follower();
    const genesis = `genesis-test-15-${Math.random().toString(16).slice(2)}`;
    const peersA = new PeerManager(generateNodeIdentity(), 'follower-a', genesis);
    managers.push(peersA);
    void new ChainSync(f.db, peersA, f.consensus, f.set);
    const producerA = new BftBlockProducer({
      db: f.db,
      peerManager: peersA,
      validatorSet: f.set,
      day: 1,
      clock: new ManualClock(), // no rounds of its own: it only listens
      startupDelayMs: 0,
    });
    producers.push(producerA);
    producerA.start();
    const peersB = new PeerManager(bIdentity, bNodeId, genesis);
    const peersC = new PeerManager(generateNodeIdentity(), 'watcher-c', genesis);
    managers.push(peersB, peersC);

    const srv = await createWsServer();
    cleanup.push(srv);
    srv.wss.on('connection', (ws, req) => {
      peersA.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });
    peersB.connectToPeer('127.0.0.1', srv.port);
    peersC.connectToPeer('127.0.0.1', srv.port);
    // Both sides of both links registered: B broadcasts only to peers it has
    // finished the handshake with.
    await waitForCondition(
      () => peersA.getPeerCount() >= 2 && peersB.getPeerCount() >= 1 && peersC.getPeerCount() >= 1,
    );
    const relayedToC: unknown[] = [];
    peersC.on('block:received', (d: unknown) => relayedToC.push(d));
    return { ...f, peersA, peersB, peersC, producerA, bIdentity, relayedToC };
  }

  // ── Producer authentication ──────────────────────────────────────────

  it('rejects a block claiming a validator id but signed with another key', () => {
    const { db, set, consensus, v } = follower();
    const payload = buildPayload(db);
    const rogueKey = generateNodeIdentity();
    const result = validateIncomingBlock(db, consensus, payload, v.accountId, rogueKey.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /not an accepted block producer/);
  });

  it('rejects a block from a sender that is not a validator', () => {
    const { db, set, consensus } = follower();
    const payload = buildPayload(db);
    const result = validateIncomingBlock(db, consensus, payload, 'rogue-node', generateNodeIdentity().publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /not an accepted block producer/);
  });

  it('accepts a block from a validator whose registered key matches', () => {
    const { db, set, consensus, v } = follower();
    const payload = buildPayload(db);
    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, true, result.error);
  });

  it('catch-up sync skips the sender check: certificates prove a block, not who relays it', () => {
    const { db, set, consensus } = follower();
    const payload = buildPayload(db);
    const result = validateIncomingBlock(db, consensus, payload, 'any-peer', generateNodeIdentity().publicKey, {
      bftValidatorSet: set,
      skipProducerCheck: true,
    });
    assert.equal(result.valid, true, result.error);
  });

  // ── Height contiguity ────────────────────────────────────────────────

  it('rejects a block with a height gap', () => {
    const { db, set, consensus, v } = follower();

    // Build a payload claiming to be block 5 when local head is genesis (0)
    const payload = buildPayload(db, { number: 5 });

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /Height gap/);
  });

  it('rejects a block whose number duplicates an existing height', () => {
    const { db, set, consensus, v } = follower();

    // Persist block 1, then try to validate another block claiming to be 1
    createBlock(db, 1, ['tx-1']);
    // Now local head is block 1, so payload number=1 is a duplicate (gap)
    const payload = buildPayload(db, { number: 1, txIds: ['tx-1'] });
    // Override previousHash to point at genesis (which #1 should chain to)
    const genesis = getLatestBlock(db); // block 1 is now latest
    void genesis;

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /Height gap/);
  });

  // ── PrevHash chain ───────────────────────────────────────────────────

  it('rejects a block whose previousHash does not link to local head', () => {
    const { db, set, consensus, v } = follower();

    const payload = buildPayload(db);
    // Tamper previousHash to fork; rebuild hash so the hash check would still pass
    payload.previousHash = 'f'.repeat(64);
    payload.hash = computeBlockPayloadHash(payload);

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /Previous hash mismatch/);
  });

  // ── Hash integrity ───────────────────────────────────────────────────

  it('rejects a block whose hash field is wrong for the claimed contents', () => {
    const { db, set, consensus, v } = follower();

    const payload = buildPayload(db);
    payload.hash = '0'.repeat(64); // tamper

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /Block hash mismatch/);
  });

  it('rejects a block whose timestamp was tampered (changes hash)', () => {
    const { db, set, consensus, v } = follower();

    const payload = buildPayload(db);
    payload.timestamp = payload.timestamp + 1; // hash field still says the OLD value

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /Block hash mismatch/);
  });

  // ── Merkle integrity ─────────────────────────────────────────────────

  it('rejects a block whose txIds do not reproduce the merkleRoot', () => {
    const { db, set, consensus, v } = follower();

    const payload = buildPayload(db, { txIds: ['tx-1', 'tx-2'] });
    // Swap txIds — same length, different content; merkleRoot field unchanged
    payload.txIds = ['tx-EVIL', 'tx-9'];

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /Merkle root mismatch/);
  });

  it('rejects a block whose transactionCount disagrees with txIds.length', () => {
    const { db, set, consensus, v } = follower();

    const payload = buildPayload(db, { txIds: ['tx-1', 'tx-2'] });
    payload.transactionCount = 99; // claimed in block, doesn't match txIds.length

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /Transaction count mismatch/);
  });

  it('rejects a block missing txIds when allowMissingTxIds is false', () => {
    const { db, set, consensus, v } = follower();

    const payload = buildPayload(db);
    delete (payload as Partial<IncomingBlockPayload>).txIds;

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /missing txIds/);
  });

  it('accepts a block missing txIds when allowMissingTxIds is true (sync path)', () => {
    const { db, set, consensus, v } = follower();

    const payload = buildPayload(db);
    delete (payload as Partial<IncomingBlockPayload>).txIds;

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
      allowMissingTxIds: true,
    });
    assert.equal(result.valid, true);
  });

  // ── Sanity: a HAPPY PATH block validates end-to-end ──────────────────

  it('accepts a well-formed block with all checks enabled', () => {
    const { db, set, consensus, v } = follower();

    const txIds = ['tx-a', 'tx-b', 'tx-c'];
    const payload = buildPayload(db, { txIds });
    // Sanity check our test setup
    assert.equal(computeMerkleRoot(txIds), payload.merkleRoot);

    const result = validateIncomingBlock(db, consensus, payload, v.accountId, v.identity.publicKey, {
      bftValidatorSet: set,
    });
    assert.equal(result.valid, true, result.error);
  });

  // ── Live gossip path: refused, not stored, not relayed; no bans ──────

  it('holds a block from a sender that is not a validator it knows of as a candidate only: not stored, not relayed, no ban', async () => {
    // B uses the validator's id with its own key. Blocks carry no producer
    // signature, and who is a validator depends on this node's view, so the
    // live path neither trusts nor punishes the sender: the block waits as a
    // candidate that no proposal names.
    const net = await liveNet('validator-1');
    const block = candidatePayload({
      number: 1,
      previousHash: getLatestBlock(net.db)!.hash,
      parentStateRoot: computeStateRoot(net.db),
    });
    net.peersB.broadcast('new_block', block);
    await waitForCondition(() => net.producerA.hasStashed(block.hash), 3000);

    assert.equal(getLatestBlock(net.db)!.number, 0, 'not stored: a block applies only with a commit certificate');
    await new Promise((r) => setTimeout(r, 200)); // let any relay land
    assert.deepEqual(net.relayedToC, [], 'not passed on: no proposal names it');
    assert.equal(net.peersA.isBanned(net.bIdentity.publicKey), false, 'never banned');
    assert.equal(net.peersA.getPeerCount(), 2, 'still connected');
  });

  it('refuses a block whose contents do not match its hash, and disconnects (never bans) a peer that keeps sending them', async () => {
    // Even from the real validator's key: txIds that do not reproduce the
    // merkleRoot can never be valid on any honest node.
    const { v } = follower();
    const net = await liveNet(v.accountId, v.identity);
    const dropped: Array<{ publicKey: string }> = [];
    net.peersA.on('peer:dropped', (e: { publicKey: string }) => dropped.push(e));

    const tampered = (day: number) => {
      const p = buildPayload(net.db, { txIds: ['tx-real-1', 'tx-real-2'], day });
      p.txIds = ['tx-FAKE-1', 'tx-FAKE-2']; // does not reproduce merkleRoot
      p.transactions = p.transactions!.map((t, i) => ({ ...t, id: p.txIds![i] }));
      return p;
    };
    net.peersB.broadcast('new_block', tampered(1));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(net.producerA.hasStashed(tampered(1).hash), false, 'refused');
    assert.equal(getLatestBlock(net.db)!.number, 0, 'not stored');
    assert.deepEqual(net.relayedToC, [], 'not relayed');
    assert.equal(net.peersA.getPeerCount(), 2, 'one bad block is not enough to disconnect');

    for (let day = 2; day <= PeerManager.DEFAULT_INVALID_MESSAGE_LIMIT; day++) net.peersB.broadcast('new_block', tampered(day));
    await waitForCondition(() => dropped.length === 1, 3000);
    assert.equal(dropped[0].publicKey, v.identity.publicKey);
    await waitForCondition(() => net.peersA.getPeerCount() === 1, 3000);
    assert.equal(net.peersA.isBanned(v.identity.publicKey), false, 'disconnected, not banned: it may reconnect');
    assert.deepEqual(net.relayedToC, [], 'none of them passed on');
    assert.equal(getLatestBlock(net.db)!.number, 0);
  });
});
