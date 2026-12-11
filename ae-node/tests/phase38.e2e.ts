// Phase 38: BFT catch-up sync.
//
// In BFT mode, a validator that falls behind (restart, partition, fresh
// install) needs to pull historical blocks from peers to catch up to
// the chain head. Session 27 disabled ChainSync's apply handler entirely
// in BFT mode for safety (live gossip blocks must NOT persist before
// consensus has finalized them — that's BftBlockProducer's job via
// stash + onCommit). But that left no path for catch-up sync.
//
// This session splits the apply handler into:
//   - live (block:received): null in BFT mode (BftBlockProducer handles it)
//   - sync (blocks:received): persists with cert verification — these
//     are already-committed historical blocks, safe to persist
//
// Test strategy: source ChainSync has block 1 in its DB; fresh follower
// ChainSync (configured with bftValidatorSet to exercise the cert-aware
// validation path) connects, observes the source's higher blockHeight,
// fetches block 1 via get_blocks, and persists it via the sync handler.
// Block 1 doesn't need a parent cert (its parent is genesis) so the
// existing validation rules accept it without a CommitCertificate.
//
// Block 2+ requires a parentCertificate. Storing certs alongside blocks
// (so sync replies can ship them) is a separate session — documented as
// a known gap in IncomingBlockPayload.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { createServer, type Server } from 'http';

import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, getAccount } from '../src/core/account.js';
import {
  createGenesisBlock,
  createBlock,
  blockStore,
  getLatestBlock,
} from '../src/core/block.js';
import { generateKeyPair, deriveAccountId, signTransactionPayload } from '../src/core/crypto.js';
import { processTransaction, replayTransaction, transactionStore } from '../src/core/transaction.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { PeerManager } from '../src/network/peer.js';
import { ChainSync } from '../src/network/sync.js';
import {
  payloadToBlock,
  type IncomingBlockPayload,
} from '../src/network/block-validator.js';
import { PRECISION } from '../src/core/constants.js';
import { signVote } from '../src/core/consensus/votes.js';
import { VoteSet } from '../src/core/consensus/vote-aggregator.js';
import { buildCommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import type { Block } from '../src/core/types.js';
import { chainDomain as chainDomainOf } from '../src/core/chain-domain.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

function pts(n: number): bigint {
  return BigInt(Math.round(n * Number(PRECISION)));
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

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('Phase 38: BFT catch-up sync', () => {
  const cleanup: Array<{ server: Server; wss: WebSocketServer }> = [];
  let pms: PeerManager[] = [];
  let dbs: DatabaseSync[] = [];

  afterEach(() => {
    for (const pm of pms) {
      try { pm.disconnectAll(); } catch {}
    }
    pms = [];
    for (const s of cleanup) {
      try { s.wss.close(); } catch {}
      try { s.server.close(); } catch {}
    }
    cleanup.length = 0;
    for (const db of dbs) {
      try { db.close(); } catch {}
    }
    dbs = [];
  });

  it('a fresh BFT-mode follower syncs block 1 from a peer via the sync-path handler', async () => {
    // ── Validator setup: same single validator registered in both DBs ──
    const validatorIdentity = generateNodeIdentity();
    const validatorAccountId = 'val-bft-sync';
    // Every block after genesis carries its proposer's VRF proof, so keep the
    // secret half to prove block 1 with.
    const vrfKeys = Ed25519VrfProvider.generateKeyPair();
    const vrfPublicKey = vrfKeys.publicKey;

    // The follower starts from the source's genesis block (a genesis made on
    // its own would carry a different timestamp once a second ticks over).
    function setupDb(genesis?: Block): { db: DatabaseSync; set: SqliteValidatorSet } {
      const db = freshDb();
      const acct = createAccount(db, 'individual', 1, 100);
      db.prepare('UPDATE accounts SET id = ? WHERE id = ?').run(
        validatorAccountId,
        acct.account.id,
      );
      db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(
        pts(500).toString(),
        validatorAccountId,
      );
      registerValidator(db, {
        accountId: validatorAccountId,
        nodePublicKey: validatorIdentity.publicKey,
        vrfPublicKey,
        stake: pts(200),
      });
      if (genesis) blockStore(db).insert(genesis, /* isGenesis */ true);
      else createGenesisBlock(db);
      return { db, set: new SqliteValidatorSet(db) };
    }

    // ── Sender + receiver accounts (same id on both DBs) ──────────────
    const senderKeys = generateKeyPair();
    const receiverKeys = generateKeyPair();
    const senderId = deriveAccountId(senderKeys.publicKey);
    const receiverId = deriveAccountId(receiverKeys.publicKey);

    // ── SOURCE: persist block 1 with a real signed transaction ────────
    const source = setupDb();
    dbs.push(source.db);
    createAccount(source.db, 'individual', 1, 100, senderKeys.publicKey);
    createAccount(source.db, 'individual', 1, 100, receiverKeys.publicKey);
    source.db
      .prepare('UPDATE accounts SET active_balance = ? WHERE id = ?')
      .run(pts(1000).toString(), senderId);

    const txAmount = pts(50);
    const txTimestamp = Math.floor(Date.now() / 1000);
    const txInternalPayload = {
      from: senderId,
      to: receiverId,
      amount: txAmount.toString(),
      pointType: 'active' as const,
      isInPerson: false,
      recipientIsHuman: false,
      memo: '',
    };
    const txSig = signTransactionPayload(txInternalPayload, txTimestamp, senderKeys.privateKey, chainDomainOf(source.db));
    const txResult = processTransaction(source.db, {
      from: senderId,
      to: receiverId,
      amount: txAmount,
      pointType: 'active',
      isInPerson: false,
      recipientIsHuman: false,
      memo: '',
      timestamp: txTimestamp,
      signature: txSig,
    });
    const block1 = createBlock(source.db, 1, [txResult.transaction.id], null, null, {
      accountId: validatorAccountId,
      vrfSecretKey: vrfKeys.secretKey,
    });
    assert.equal(block1.number, 1);
    // A syncing node only accepts a block that comes with proof it was
    // finalized: a commit certificate it can check against its own validator
    // set. On a real chain onCommit stores it; here the one validator signs.
    // Votes sign over this chain's domain (network id + genesis hash).
    const chainDomain = chainDomainFor(source.db);
    const precommits = new VoteSet('precommit', 1, 0, source.set, { chainDomain });
    precommits.addVote(
      signVote({
        kind: 'precommit',
        height: 1,
        round: 0,
        blockHash: block1.hash,
        validatorAccountId: validatorAccountId,
        validatorPublicKey: validatorIdentity.publicKey,
        validatorSecretKey: validatorIdentity.secretKey,
        chainDomain,
      }),
    );
    const cert1 = buildCommitCertificate(precommits);
    assert.ok(cert1, 'one validator signing is a full quorum here');
    blockStore(source.db).saveCommitCertificate(1, cert1);

    // ── FOLLOWER: starts at genesis only, has the same accounts ───────
    const follower = setupDb(blockStore(source.db).findByNumber(0)!);
    dbs.push(follower.db);
    createAccount(follower.db, 'individual', 1, 100, senderKeys.publicKey);
    createAccount(follower.db, 'individual', 1, 100, receiverKeys.publicKey);
    follower.db
      .prepare('UPDATE accounts SET active_balance = ? WHERE id = ?')
      .run(pts(1000).toString(), senderId);

    // ── PeerManager + ChainSync wiring ────────────────────────────────
    // The source's gossip-layer identity MUST be the validator's identity
    // (not a fresh one) — otherwise BFTConsensus.validateBlockProducer
    // rejects sync replies because the wire publicKey doesn't match the
    // registered validator's nodePublicKey.
    const sourcePM = new PeerManager(validatorIdentity, validatorAccountId, 'phase38-genesis');
    const followerIdentity = generateNodeIdentity();
    const followerPM = new PeerManager(followerIdentity, 'follower-bft', 'phase38-genesis');
    pms.push(sourcePM, followerPM);

    // Fake the source's reported block height so ChainSync triggers sync
    sourcePM.setBlockHeight(1);

    // Source ChainSync: handles get_blocks responses
    const sourceConsensus = new BFTConsensus({
      validatorSet: source.set,
      localAccountId: validatorAccountId,
      localNodePublicKey: validatorIdentity.publicKey,
      initialHeight: 1,
    });
    const _sourceSync = new ChainSync(source.db, sourcePM, sourceConsensus, source.set);

    // Follower ChainSync: in BFT mode, we set ONLY the sync handler
    const followerConsensus = new BFTConsensus({
      validatorSet: follower.set,
      localAccountId: validatorAccountId,
      localNodePublicKey: followerIdentity.publicKey,
      initialHeight: 0,
    });
    const followerSync = new ChainSync(follower.db, followerPM, followerConsensus, follower.set);

    // The sync-only handler — same logic as the runner installs in BFT mode
    followerSync.setSyncBlockApplyHandler((blockData) => {
      const payload = blockData as unknown as IncomingBlockPayload;
      const block = payloadToBlock(payload);
      const txs = payload.transactions ?? [];
      try {
        for (const wireTx of txs) {
          replayTransaction(
            follower.db,
            {
              id: wireTx.id,
              from: wireTx.from,
              to: wireTx.to,
              amount: BigInt(wireTx.amount),
              fee: BigInt(wireTx.fee),
              netAmount: BigInt(wireTx.netAmount),
              pointType: wireTx.pointType,
              isInPerson: wireTx.isInPerson,
              recipientIsHuman: wireTx.recipientIsHuman ?? false,
              memo: wireTx.memo,
              signature: wireTx.signature,
              receiverSignature: wireTx.receiverSignature ?? null,
              timestamp: wireTx.timestamp,
            },
            block.number,
          );
        }
        blockStore(follower.db).insert(block, /* isGenesis */ false);
        return true;
      } catch {
        return false;
      }
    });

    // ── Connect them ──────────────────────────────────────────────────
    const srv = await createWsServer();
    cleanup.push(srv);
    srv.wss.on('connection', (ws, req) => {
      sourcePM.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });

    const sourceConnected = new Promise<void>((r) =>
      sourcePM.once('peer:connected', () => r()),
    );
    const followerConnected = new Promise<void>((r) =>
      followerPM.once('peer:connected', () => r()),
    );
    followerPM.connectToPeer('127.0.0.1', srv.port);
    await Promise.all([sourceConnected, followerConnected]);
    await wait(50);

    // ── Trigger sync on the follower ──────────────────────────────────
    followerSync.startSync();

    // Poll for completion
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const latest = getLatestBlock(follower.db);
      if (latest && latest.number >= 1) break;
      await wait(50);
    }

    // ── Assert the follower has block 1 with state convergence ────────
    const followerBlock1 = getLatestBlock(follower.db)!;
    assert.equal(followerBlock1.number, 1, 'follower must have block 1 after sync');
    assert.equal(followerBlock1.hash, block1.hash, 'block hash must match source');

    // Tx is in follower's DB linked to block 1
    const followerTx = transactionStore(follower.db).findTransactionById(
      txResult.transaction.id,
    );
    assert.ok(followerTx, 'follower must have the tx after replay');
    assert.equal(followerTx!.blockNumber, 1);

    // State convergence
    const sourceSender = getAccount(source.db, senderId)!;
    const sourceReceiver = getAccount(source.db, receiverId)!;
    const followerSender = getAccount(follower.db, senderId)!;
    const followerReceiver = getAccount(follower.db, receiverId)!;
    assert.equal(followerSender.activeBalance, sourceSender.activeBalance);
    assert.equal(followerReceiver.earnedBalance, sourceReceiver.earnedBalance);
  });
});
