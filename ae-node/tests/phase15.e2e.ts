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
//   6. Live gossip path
//      - bans a peer that ships an invalid block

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
} from '../src/core/block.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { makeValidator, freshValidatorDb, type TestValidator } from './helpers/bft-chain.js';
import type { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { PeerManager } from '../src/network/peer.js';
import { ChainSync } from '../src/network/sync.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import {
  validateIncomingBlock,
  type IncomingBlockPayload,
} from '../src/network/block-validator.js';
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
  return {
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

  afterEach(() => {
    for (const s of cleanup) {
      try { s.wss.close(); } catch {}
      try { s.server.close(); } catch {}
    }
    cleanup.length = 0;
  });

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
    payload.hash = computeBlockHash(payload.number, payload.previousHash, payload.timestamp, payload.merkleRoot, payload.day);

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

  // ── Live gossip path: bad block bans the peer ────────────────────────

  it('bans a peer that gossips a block with an unauthorized producer', async () => {
    // Setup: A is a follower that knows one validator. B connects using
    // that validator's id but its own (different) key. validateIncomingBlock
    // rejects on producer authentication; A must ban B.
    const { db: dbA, set: setA, consensus: consensusA, v } = follower();

    const idA = generateNodeIdentity();
    const idB = generateNodeIdentity();
    const sharedGenesis = 'genesis-test-15';

    const peersA = new PeerManager(idA, 'follower-a', sharedGenesis);
    // ChainSync wires the listeners that perform validateIncomingBlock + ban
    const _syncA = new ChainSync(dbA, peersA, consensusA, setA);

    const peersB = new PeerManager(idB, v.accountId, sharedGenesis);

    const srv = await createWsServer();
    cleanup.push(srv);
    srv.wss.on('connection', (ws, req) => {
      peersA.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });

    const connected = new Promise<void>((resolve) => {
      peersA.once('peer:connected', () => resolve());
    });
    peersB.connectToPeer('127.0.0.1', srv.port);
    await connected;
    // Both sides must have registered the other: B broadcasts only to peers
    // it has finished the handshake with, so racing ahead drops the block.
    await waitForCondition(() => peersA.getPeerCount() >= 1 && peersB.getPeerCount() >= 1);

    assert.equal(peersA.getPeerCount(), 1);
    assert.equal(peersA.isBanned(idB.publicKey), false);

    // B builds a structurally-valid block that points at A's real genesis
    // (so prev-hash check would pass). The producer-auth check is what fails.
    const aGenesis = getLatestBlock(dbA)!;
    const txIds = ['tx-x'];
    const merkleRoot = computeMerkleRoot(txIds);
    const ts = Math.floor(Date.now() / 1000);
    const fakeBlock = {
      number: 1,
      day: 1,
      timestamp: ts,
      previousHash: aGenesis.hash,
      merkleRoot,
      hash: computeBlockHash(1, aGenesis.hash, ts, merkleRoot, 1),
      transactionCount: 1,
      rebaseEvent: null,
      txIds,
    };

    peersB.broadcast('new_block', fakeBlock);
    // 3s cap: a ban that's going to happen fires well within it; capping keeps
    // the rare "ban never propagated" flake from burning the default 10s.
    await waitForCondition(() => peersA.isBanned(idB.publicKey), 3000);

    assert.equal(peersA.isBanned(idB.publicKey), true, 'A must ban B for a block from a non-validator key');
    assert.equal(peersA.getPeerCount(), 0, 'banned peer must be disconnected');

    peersA.disconnectAll();
    peersB.disconnectAll();
  });

  it('bans a peer that gossips a block with a tampered merkleRoot', async () => {
    // Even when B is the real validator (id and key), if the txIds they ship
    // don't reproduce the merkleRoot, A rejects + bans.
    const { db: dbA, set: setA, consensus: consensusA, v } = follower();
    const idAuthority = v.identity;

    const idA = generateNodeIdentity();
    const sharedGenesis = 'genesis-test-15-merkle';

    const peersA = new PeerManager(idA, 'follower-a', sharedGenesis);
    const _syncA = new ChainSync(dbA, peersA, consensusA, setA);

    // B IS the validator by id and key, but ships a tampered block
    const peersB = new PeerManager(idAuthority, v.accountId, sharedGenesis);

    const srv = await createWsServer();
    cleanup.push(srv);
    srv.wss.on('connection', (ws, req) => {
      peersA.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });

    const connected = new Promise<void>((resolve) => {
      peersA.once('peer:connected', () => resolve());
    });
    peersB.connectToPeer('127.0.0.1', srv.port);
    await connected;
    await waitForCondition(() => peersA.getPeerCount() >= 1 && peersB.getPeerCount() >= 1);

    // Build a block whose txIds DON'T match its merkleRoot
    const aGenesis = getLatestBlock(dbA)!;
    const realTxIds = ['tx-real-1', 'tx-real-2'];
    const merkleRoot = computeMerkleRoot(realTxIds);
    const ts = Math.floor(Date.now() / 1000);
    const tamperedBlock = {
      number: 1,
      day: 1,
      timestamp: ts,
      previousHash: aGenesis.hash,
      merkleRoot,
      hash: computeBlockHash(1, aGenesis.hash, ts, merkleRoot, 1),
      transactionCount: 2,
      rebaseEvent: null,
      txIds: ['tx-FAKE-1', 'tx-FAKE-2'], // doesn't reproduce merkleRoot
    };

    peersB.broadcast('new_block', tamperedBlock);
    await waitForCondition(() => peersA.isBanned(idAuthority.publicKey), 3000);

    assert.equal(peersA.isBanned(idAuthority.publicKey), true);

    peersA.disconnectAll();
    peersB.disconnectAll();
  });
});
