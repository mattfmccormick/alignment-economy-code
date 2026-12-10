import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer, type Server } from 'http';
import { blockStore, getLatestBlock } from '../src/core/block.js';
import { PeerManager } from '../src/network/peer.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import { payloadToBlock, type IncomingBlockPayload } from '../src/network/block-validator.js';
import { makeValidator, freshValidatorDb, appendCertifiedBlock } from './helpers/bft-chain.js';
import { ChainSync } from '../src/network/sync.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { wait, waitForCondition } from './helpers/wait.js';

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

/** Connect two PeerManagers: creates server for nodeA, nodeB connects to it */
async function connectPair(
  nodeA: PeerManager,
  nodeB: PeerManager,
  cleanup: Array<{ server: Server; wss: WebSocketServer }>,
): Promise<{ port: number }> {
  const srv = await createWsServer();
  cleanup.push(srv);
  srv.wss.on('connection', (ws, req) => {
    nodeA.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
  });

  const connected = new Promise<void>((resolve) => {
    nodeA.once('peer:connected', () => resolve());
  });

  nodeB.connectToPeer('127.0.0.1', srv.port);
  await connected;
  // Give B time to process handshake_ack
  await wait(50);
  return { port: srv.port };
}

describe('Phase 10: P2P Networking', () => {
  const cleanup: Array<{ server: Server; wss: WebSocketServer }> = [];
  // Peer managers a test made, disconnected after it even when it fails, so a
  // failed assertion never leaves sockets open and the run hanging.
  const managers: PeerManager[] = [];

  afterEach(() => {
    for (const m of managers) {
      try { m.disconnectAll(); } catch {}
    }
    managers.length = 0;
    for (const s of cleanup) {
      try { s.wss.close(); } catch {}
      try { s.server.close(); } catch {}
    }
    cleanup.length = 0;
  });

  // Test 1: Peer discovery - two nodes connect via WebSocket and complete handshake
  it('discovers peers via handshake exchange', async () => {
    const nodeA = new PeerManager(generateNodeIdentity(), 'node-a', 'genesis-1');
    const nodeB = new PeerManager(generateNodeIdentity(), 'node-b', 'genesis-1');
    managers.push(nodeA, nodeB);

    await connectPair(nodeA, nodeB, cleanup);

    assert.equal(nodeA.getPeerCount(), 1);
    assert.equal(nodeB.getPeerCount(), 1);
    assert.equal(nodeA.getConnectedPeers()[0].id, 'node-b');
    assert.equal(nodeB.getConnectedPeers()[0].id, 'node-a');

    nodeA.disconnectAll();
    nodeB.disconnectAll();
  });

  // Test 2: Transaction propagation - send tx from B, A receives it
  it('propagates transactions across peers', async () => {
    const nodeA = new PeerManager(generateNodeIdentity(), 'node-a', 'genesis-2');
    const nodeB = new PeerManager(generateNodeIdentity(), 'node-b', 'genesis-2');
    managers.push(nodeA, nodeB);

    await connectPair(nodeA, nodeB, cleanup);

    const txReceived = new Promise<any>((resolve) => {
      nodeA.on('transaction:received', (data) => resolve(data));
    });

    // B broadcasts; B has A as a peer after handshake_ack
    nodeB.broadcast('new_transaction', { id: 'tx-001', from: 'alice', to: 'bob', amount: '100' });

    const receivedTx = await txReceived;
    assert.equal(receivedTx.id, 'tx-001');
    assert.equal(receivedTx.from, 'alice');

    nodeA.disconnectAll();
    nodeB.disconnectAll();
  });

  // Test 3: Chain sync after restart - node catches up on missed blocks
  it('syncs chain from peer after restart', async () => {
    // A validator's node has 3 certified blocks; a node with only the shared
    // genesis block catches up from it. Every block is checked on the way in
    // (hash, link, sealed parent certificate, its own certificate).
    const v = makeValidator('validator-1');
    const source = freshValidatorDb(v);
    appendCertifiedBlock(source, v);
    appendCertifiedBlock(source, v);
    appendCertifiedBlock(source, v);
    assert.equal(getLatestBlock(source.db)!.number, 3);

    const authPeers = new PeerManager(v.identity, v.accountId, 'sync-gen');
    authPeers.setBlockHeight(3);
    managers.push(authPeers);
    const authConsensus = new BFTConsensus({
      validatorSet: source.set,
      localAccountId: v.accountId,
      localNodePublicKey: v.identity.publicKey,
    });

    const srv = await createWsServer();
    cleanup.push(srv);
    srv.wss.on('connection', (ws, req) => {
      authPeers.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });

    // ChainSync on the validator's node answers block requests
    const _authSync = new ChainSync(source.db, authPeers, authConsensus, source.set);

    // New node with only the shared genesis block
    const follower = freshValidatorDb(v, source.db);
    const newPeers = new PeerManager(generateNodeIdentity(), 'new-node', 'sync-gen');
    newPeers.setBlockHeight(0);
    managers.push(newPeers);
    const newConsensus = new BFTConsensus({
      validatorSet: follower.set,
      localNodePublicKey: generateNodeIdentity().publicKey,
    });
    const newSync = new ChainSync(follower.db, newPeers, newConsensus, follower.set);

    const appliedBlocks: number[] = [];
    newSync.setSyncBlockApplyHandler((blockData) => {
      const payload = blockData as unknown as IncomingBlockPayload;
      const block = payloadToBlock(payload);
      blockStore(follower.db).insert(block, false);
      if (payload.parentCertificate) {
        blockStore(follower.db).saveCommitCertificate(block.number - 1, payload.parentCertificate);
      }
      blockStore(follower.db).saveValidatorSnapshot(block.number, follower.set.listAll());
      appliedBlocks.push(block.number);
      return true;
    });

    // Connect and wait for both sides to finish the handshake
    newPeers.connectToPeer('127.0.0.1', srv.port);
    await waitForCondition(() => newPeers.getPeerCount() >= 1 && authPeers.getPeerCount() >= 1);

    // Trigger sync
    newSync.startSync();
    await waitForCondition(() => appliedBlocks.length >= 3);

    assert.deepEqual(appliedBlocks, [1, 2, 3]);
    assert.equal(getLatestBlock(follower.db)!.hash, getLatestBlock(source.db)!.hash);

    authPeers.disconnectAll();
    newPeers.disconnectAll();
  });

  // Test 4: Transaction deduplication - same tx received twice only processes once.
  // A transaction counts as seen once the node accepts it (the listener calls
  // relay, as the node's mempool handler does); a copy nobody accepted can be
  // offered again by another peer.
  it('deduplicates transactions seen multiple times', async () => {
    const nodeA = new PeerManager(generateNodeIdentity(), 'node-a', 'dedup-gen');
    const nodeB = new PeerManager(generateNodeIdentity(), 'node-b', 'dedup-gen');
    const nodeC = new PeerManager(generateNodeIdentity(), 'node-c', 'dedup-gen');
    managers.push(nodeA, nodeB, nodeC);

    // A is the server; B and C connect
    const srv = await createWsServer();
    cleanup.push(srv);
    srv.wss.on('connection', (ws, req) => {
      nodeA.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });

    let connCount = 0;
    const allConnected = new Promise<void>((resolve) => {
      nodeA.on('peer:connected', () => { connCount++; if (connCount >= 2) resolve(); });
    });

    nodeB.connectToPeer('127.0.0.1', srv.port);
    nodeC.connectToPeer('127.0.0.1', srv.port);
    await allConnected;
    // Wait for B and C to process their handshake_ack so they have A as a peer
    await waitForCondition(() => nodeB.getPeerCount() >= 1 && nodeC.getPeerCount() >= 1);

    assert.ok(nodeB.getPeerCount() >= 1, 'B should have A as peer');
    assert.ok(nodeC.getPeerCount() >= 1, 'C should have A as peer');

    let txCount = 0;
    nodeA.on('transaction:received', (_data: unknown, _from: string, _key: string, relay: () => void) => {
      txCount++;
      relay();
    });

    const tx = { id: 'dup-tx-001', from: 'alice', to: 'bob', amount: '50' };
    nodeB.broadcast('new_transaction', tx);
    // Small delay so both messages arrive separately
    await wait(50);
    nodeC.broadcast('new_transaction', tx);

    await wait(200);
    assert.equal(txCount, 1, 'duplicate tx should be filtered');

    nodeA.disconnectAll();
    nodeB.disconnectAll();
    nodeC.disconnectAll();
  });

  // Test 7: Genesis hash mismatch rejection
  it('rejects peers with mismatched genesis hash', async () => {
    const nodeA = new PeerManager(generateNodeIdentity(), 'node-a', 'genesis-ALPHA');
    const nodeB = new PeerManager(generateNodeIdentity(), 'node-b', 'genesis-BETA');
    managers.push(nodeA, nodeB);

    const srv = await createWsServer();
    cleanup.push(srv);
    srv.wss.on('connection', (ws, req) => {
      nodeA.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });

    let peerConnected = false;
    nodeA.on('peer:connected', () => { peerConnected = true; });

    nodeB.connectToPeer('127.0.0.1', srv.port);
    await wait(300);

    assert.equal(peerConnected, false);
    assert.equal(nodeA.getPeerCount(), 0);

    nodeA.disconnectAll();
    nodeB.disconnectAll();
  });
});
