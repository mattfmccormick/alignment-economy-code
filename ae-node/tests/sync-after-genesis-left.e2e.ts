// Item 5 (December 2026): a new computer can join after every original
// validator has left.
//
// The bug: catch-up sync checked who SENT each historical block against the
// validator set the new node had replayed so far, which for early blocks is
// the genesis set. Once the genesis validators had all left, every peer that
// could answer was a later validator, so the new node rejected block 1 from
// each of them and banned them. It could never join.
//
// The fix: on the sync path the sender is not checked at all. Whether a
// historical block is real is proven by certificates: its own commit
// certificate (or the next block's sealed parent certificate), checked
// against the validators of THAT height, which the node replays as it goes.
//
// The chain here:
//   blocks 1-2   certified by validator-genesis
//   after 2      validator-next joins, validator-genesis leaves
//   blocks 3-5   certified by validator-next
// The only peer online is validator-next. The validator change is applied
// to both databases by the test at the same height, the way the chain
// applies a validator change carried in block 2 (phase57 covers carrying it
// on chain); what is under test here is the sync path's trust decisions.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { createServer, type Server } from 'http';

import { createAccount } from '../src/core/account.js';
import { blockStore, createBlock, getLatestBlock } from '../src/core/block.js';
import { computeCertHash } from '../src/core/consensus/commit-certificate.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { registerValidator, deregisterValidator } from '../src/core/consensus/registration.js';
import { PeerManager } from '../src/network/peer.js';
import { ChainSync } from '../src/network/sync.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { payloadToBlock, type IncomingBlockPayload } from '../src/network/block-validator.js';
import { runTransaction } from '../src/db/connection.js';
import { PRECISION } from '../src/core/constants.js';
import {
  makeValidator,
  freshValidatorDb,
  appendCertifiedBlock,
  certificateFor,
  type TestValidator,
  type ValidatorDb,
} from './helpers/bft-chain.js';
import { waitForCondition } from './helpers/wait.js';

const pts = (n: number): bigint => BigInt(n) * PRECISION;
const CHANGE_HEIGHT = 2;

/** Give `v` a funded account (not yet a validator) in this database. */
function addFundedAccount(db: DatabaseSync, v: TestValidator): void {
  const acct = createAccount(db, 'individual', 1, 100);
  db.prepare('UPDATE accounts SET id = ? WHERE id = ?').run(v.accountId, acct.account.id);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(pts(500).toString(), v.accountId);
}

/** validator-next joins and validator-genesis leaves. */
function handOver(db: DatabaseSync, next: TestValidator, genesis: TestValidator): void {
  registerValidator(db, {
    accountId: next.accountId,
    nodePublicKey: next.identity.publicKey,
    vrfPublicKey: next.vrfPublicKey,
    stake: pts(200),
    now: 1_000,
  });
  deregisterValidator(db, { accountId: genesis.accountId, now: 1_000 });
}

/**
 * The source chain: 2 blocks from genesis, the hand-over, then 3 blocks from
 * `next`. With `forgeBlock4`, block 4's certificate is signed by a stranger
 * instead (a key that was never a validator).
 */
function buildSourceChain(genesis: TestValidator, next: TestValidator, forgeBlock4 = false): ValidatorDb {
  const source = freshValidatorDb(genesis);
  addFundedAccount(source.db, next);
  appendCertifiedBlock(source, genesis);
  appendCertifiedBlock(source, genesis);
  handOver(source.db, next, genesis);
  appendCertifiedBlock(source, next);
  if (forgeBlock4) {
    const stranger = makeValidator('stranger');
    const store = blockStore(source.db);
    const parentCert = store.findCommitCertificate(3)!;
    const block = createBlock(source.db, 1, [], null, computeCertHash(parentCert));
    store.saveValidatorSnapshot(block.number, source.set.listAll());
    // certificateFor needs the signer in the set it aggregates against, so
    // build the forged certificate against a set that contains the stranger.
    const strangerSet = freshValidatorDb(stranger).set;
    store.saveCommitCertificate(block.number, certificateFor(strangerSet, stranger, block.number, block.hash));
  } else {
    appendCertifiedBlock(source, next);
  }
  appendCertifiedBlock(source, next);
  return source;
}

/** A follower's sync apply handler, shaped like the runner's. */
function installApply(sync: ChainSync, follower: ValidatorDb, next: TestValidator, genesis: TestValidator): void {
  sync.setSyncBlockApplyHandler((blockData) => {
    const payload = blockData as unknown as IncomingBlockPayload;
    const block = payloadToBlock(payload);
    try {
      runTransaction(follower.db, () => {
        const store = blockStore(follower.db);
        store.insert(block, false);
        if (payload.parentCertificate) store.saveCommitCertificate(block.number - 1, payload.parentCertificate);
        // The snapshot for this height is the set that signed it (pre-change).
        store.saveValidatorSnapshot(block.number, follower.set.listAll());
        if (block.number === CHANGE_HEIGHT) handOver(follower.db, next, genesis);
      });
      return true;
    } catch {
      return false;
    }
  });
}

function createWsServer(): Promise<{ server: Server; wss: WebSocketServer; port: number }> {
  return new Promise((resolve) => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, wss, port: (server.address() as { port: number }).port });
    });
  });
}

describe('Item 5: a new node syncs after every genesis validator has left', () => {
  const cleanup: Array<{ server: Server; wss: WebSocketServer }> = [];
  const peerSets: PeerManager[] = [];

  afterEach(() => {
    for (const p of peerSets) p.disconnectAll();
    peerSets.length = 0;
    for (const s of cleanup) {
      try { s.wss.close(); } catch {}
      try { s.server.close(); } catch {}
    }
    cleanup.length = 0;
  });

  /** Run a sync from a node held by `next` (the only validator left). */
  async function syncFrom(source: ValidatorDb, genesis: TestValidator, next: TestValidator) {
    const sourceHead = getLatestBlock(source.db)!.number;
    const sourcePeers = new PeerManager(next.identity, next.accountId, 'item5-gen');
    sourcePeers.setBlockHeight(sourceHead);
    peerSets.push(sourcePeers);
    const sourceConsensus = new BFTConsensus({
      validatorSet: source.set,
      localAccountId: next.accountId,
      localNodePublicKey: next.identity.publicKey,
    });
    void new ChainSync(source.db, sourcePeers, sourceConsensus, source.set);

    const srv = await createWsServer();
    cleanup.push(srv);
    srv.wss.on('connection', (ws, req) => {
      sourcePeers.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });

    // The new node: same genesis block, knows only the genesis validator.
    const follower = freshValidatorDb(genesis, source.db);
    addFundedAccount(follower.db, next);
    const followerPeers = new PeerManager(generateNodeIdentity(), 'new-node', 'item5-gen');
    followerPeers.setBlockHeight(0);
    peerSets.push(followerPeers);
    const followerConsensus = new BFTConsensus({
      validatorSet: follower.set,
      localNodePublicKey: generateNodeIdentity().publicKey,
    });
    const sync = new ChainSync(follower.db, followerPeers, followerConsensus, follower.set);
    installApply(sync, follower, next, genesis);

    followerPeers.connectToPeer('127.0.0.1', srv.port);
    await waitForCondition(() => followerPeers.getPeerCount() >= 1 && sourcePeers.getPeerCount() >= 1);
    sync.startSync();
    return { follower, followerPeers, sourceHead };
  }

  it('catches up to the head from a validator who joined after genesis', async () => {
    const genesis = makeValidator('validator-genesis');
    const next = makeValidator('validator-next');
    const source = buildSourceChain(genesis, next);

    const { follower, followerPeers, sourceHead } = await syncFrom(source, genesis, next);
    await waitForCondition(() => (getLatestBlock(follower.db)?.number ?? 0) >= sourceHead, 5000);

    assert.equal(getLatestBlock(follower.db)!.number, 5);
    assert.equal(getLatestBlock(follower.db)!.hash, getLatestBlock(source.db)!.hash, 'same head as the source');
    assert.equal(followerPeers.isBanned(next.identity.publicKey), false, 'the honest relayer must not be banned');
    assert.equal(follower.set.findByAccountId(next.accountId)?.isActive, true);
    assert.equal(follower.set.findByAccountId(genesis.accountId)?.isActive, false);
  });

  it('still refuses a relayed block whose certificate a non-validator signed', async () => {
    const genesis = makeValidator('validator-genesis');
    const next = makeValidator('validator-next');
    const source = buildSourceChain(genesis, next, /* forgeBlock4 */ true);

    const { follower, followerPeers } = await syncFrom(source, genesis, next);
    await waitForCondition(() => followerPeers.isBanned(next.identity.publicKey), 5000);

    assert.equal(followerPeers.isBanned(next.identity.publicKey), true, 'a forged certificate is a ban');
    assert.ok(getLatestBlock(follower.db)!.number <= 3, 'nothing at or past the forged block is applied');
  });
});
