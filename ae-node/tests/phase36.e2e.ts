// Phase 36: Gossip relay (PeerManager re-broadcasts incoming gossip).
//
// Without relay, PeerManager.broadcast only reaches direct peers — votes
// and txs from validator A never reach validator C if C connects only to
// validator B. With relay, B forwards what it receives (excluding the
// immediate sender) so messages traverse the graph.
//
// Relay rules (December 2026 hardening, wave 4): B passes an item on only
// once it accepted it. Payments, blocks and operations: B's handler calls the
// relay callback peer.ts hands it (the block producer does so for a block
// once a proposal names it). Proposals and votes: B's consensus gate
// (core/consensus/gossip-gate.ts) admits them first; without a gate they are
// handed to listeners but never passed on. An item B refuses is not relayed.
//
// Topology used: star (A↔B and B↔C, NO direct A↔C connection).
//   A — B — C
//
// Verified:
//   1. A broadcasts a tx → B receives it → B relays to C → C receives.
//      C never has a direct connection to A.
//   2. Same for new_block.
//   3. Same for proposals + prevotes + precommits.
//   4. Dedup: when A sends the same tx twice, C only fires its handler
//      once (B remembers what it accepted).
//   5. Echo cancel: A's and C's relays do not bounce back to B (excluded by
//      the relay's excludeId=msg.senderId).
//   6. What B refuses (a payment its handler turns down, a forged vote) does
//      not reach C.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { createServer, type Server } from 'http';

import { PeerManager } from '../src/network/peer.js';
import { ConsensusGossipGate } from '../src/core/consensus/gossip-gate.js';
import type { NetworkMessage } from '../src/network/types.js';
import { makeValidator, freshValidatorDb } from './helpers/bft-chain.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { signProposal, type Proposal } from '../src/core/consensus/proposal.js';
import { signVote, type Vote } from '../src/core/consensus/votes.js';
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

// wait / waitForCondition live in the shared helper so every e2e file polls
// the same deterministic way instead of sleeping a fixed guess.

const HASH_X = 'aa'.repeat(32);

describe('Phase 36: Gossip relay', () => {
  const cleanup: Array<{ server: Server; wss: WebSocketServer }> = [];
  let pms: PeerManager[] = [];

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
  });

  /**
   * Set up a 3-node star: A↔B, B↔C, no direct A↔C. A is the validator
   * 'node-a' (signing with aId); B and C run the consensus gate for height 5.
   */
  async function buildStar(): Promise<{
    a: PeerManager;
    b: PeerManager;
    c: PeerManager;
    aId: ReturnType<typeof generateNodeIdentity>;
    bId: ReturnType<typeof generateNodeIdentity>;
    cId: ReturnType<typeof generateNodeIdentity>;
  }> {
    const validatorA = makeValidator('node-a');
    const { set } = freshValidatorDb(validatorA);
    const aId = validatorA.identity;
    const bId = generateNodeIdentity();
    const cId = generateNodeIdentity();

    // B is the hub; opens a server. A and C connect to B.
    const a = new PeerManager(aId, 'node-a', 'star-gen');
    const b = new PeerManager(bId, 'node-b', 'star-gen');
    const c = new PeerManager(cId, 'node-c', 'star-gen');
    pms.push(a, b, c);
    for (const pm of [b, c]) {
      pm.setConsensusAdmission(new ConsensusGossipGate({ validatorSet: set, currentHeight: () => 5, currentRound: () => 0 }));
    }

    const srvB = await createWsServer();
    cleanup.push(srvB);
    srvB.wss.on('connection', (ws, req) => {
      b.handleIncomingConnection(ws, req.socket.remoteAddress ?? '127.0.0.1');
    });

    // A and C connect to B. Wait for handshakes to land in both directions.
    let bConnections = 0;
    const allBConnected = new Promise<void>((resolve) => {
      const onConn = () => {
        bConnections++;
        if (bConnections >= 2) resolve();
      };
      b.on('peer:connected', onConn);
    });
    a.connectToPeer('127.0.0.1', srvB.port);
    c.connectToPeer('127.0.0.1', srvB.port);
    await Promise.race([allBConnected, wait(2000)]);
    await waitForCondition(() => a.getPeerCount() >= 1 && c.getPeerCount() >= 1 && b.getPeerCount() >= 2);

    return { a, b, c, aId, bId, cId };
  }

  // ── Transactions relay through the hub ────────────────────────────────

  it('A broadcasts a tx → B relays → C receives (star topology)', async () => {
    const { a, b, c } = await buildStar();
    assert.equal(a.getPeerCount(), 1, 'A should see only B');
    assert.equal(b.getPeerCount(), 2, 'B should see A and C');
    assert.equal(c.getPeerCount(), 1, 'C should see only B');

    // B's handler accepts payments named star-* (as a node does once it has
    // queued one) and refuses the rest.
    b.on('transaction:received', (data: { id: string }, _s: string, _k: string, relay: () => void) => {
      if (data.id.startsWith('star-')) relay();
    });
    const txReceivedAtC: unknown[] = [];
    c.on('transaction:received', (data) => txReceivedAtC.push(data));

    a.broadcast('new_transaction', { id: 'refused-tx', from: 'foo', to: 'bar', amount: '10' });
    a.broadcast('new_transaction', { id: 'star-tx-1', from: 'foo', to: 'bar', amount: '10' });
    await waitForCondition(() => txReceivedAtC.length >= 1);
    await wait(100); // the refused one would have landed by now

    assert.equal(txReceivedAtC.length, 1, 'C must receive the tx via B relay');
    assert.deepEqual(txReceivedAtC[0], {
      id: 'star-tx-1',
      from: 'foo',
      to: 'bar',
      amount: '10',
    });
  });

  // ── Block relay ──────────────────────────────────────────────────────

  it('A broadcasts a new_block → B relays → C receives', async () => {
    const { a, b, c } = await buildStar();
    // B accepts the block (as its producer does once a proposal names it).
    b.on('block:received', (_d: unknown, _s: string, _k: string, relay: () => void) => relay());
    const blocksAtC: unknown[] = [];
    c.on('block:received', (data) => blocksAtC.push(data));

    a.broadcast('new_block', {
      number: 1,
      hash: 'cafebabe'.repeat(8),
      previousHash: '0'.repeat(64),
      day: 1,
      timestamp: Math.floor(Date.now() / 1000),
      merkleRoot: 'd'.repeat(64),
      transactionCount: 0,
      rebaseEvent: null,
      txIds: [],
      transactions: [],
    });
    await waitForCondition(() => blocksAtC.length >= 1);

    assert.equal(blocksAtC.length, 1);
  });

  // ── Proposal relay ───────────────────────────────────────────────────

  it('A broadcasts a proposal → B relays → C receives', async () => {
    const { a, c, aId } = await buildStar();
    const propsAtC: Proposal[] = [];
    c.on('proposal:received', (data) => propsAtC.push(data as Proposal));

    const proposal = signProposal({
      height: 5,
      round: 0,
      blockHash: HASH_X,
      proposerAccountId: 'node-a',
      proposerPublicKey: aId.publicKey,
      proposerSecretKey: aId.secretKey,
    });
    a.broadcast('proposal', proposal as unknown as Record<string, unknown>);
    await waitForCondition(() => propsAtC.length >= 1);

    assert.equal(propsAtC.length, 1);
    assert.equal(propsAtC[0].blockHash, HASH_X);
    // Inner signature still verifies after relay (B re-wraps the envelope
    // but doesn't touch the inner Proposal payload)
    assert.equal(propsAtC[0].proposerPublicKey, aId.publicKey);
  });

  it('A broadcasts a prevote and a precommit → both reach C via B', async () => {
    const { a, c, aId } = await buildStar();
    const prevotes: Vote[] = [];
    const precommits: Vote[] = [];
    c.on('prevote:received', (data) => prevotes.push(data as Vote));
    c.on('precommit:received', (data) => precommits.push(data as Vote));

    const baseInputs = {
      height: 5,
      round: 0,
      blockHash: HASH_X,
      validatorAccountId: 'node-a',
      validatorPublicKey: aId.publicKey,
      validatorSecretKey: aId.secretKey,
    };
    a.broadcast('prevote', signVote({ ...baseInputs, kind: 'prevote' }) as unknown as Record<string, unknown>);
    a.broadcast('precommit', signVote({ ...baseInputs, kind: 'precommit' }) as unknown as Record<string, unknown>);
    await waitForCondition(() => prevotes.length >= 1 && precommits.length >= 1);

    assert.equal(prevotes.length, 1);
    assert.equal(precommits.length, 1);
  });

  // ── Dedup: same message twice doesn't fire C's handler twice ─────────

  it('duplicate tx broadcasts are deduped — C handler fires only once', async () => {
    const { a, b, c } = await buildStar();
    let firedAtB = 0;
    b.on('transaction:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      firedAtB++;
      relay();
    });
    let firedAtC = 0;
    c.on('transaction:received', () => firedAtC++);

    const tx = { id: 'dedup-tx-1', from: 'x', to: 'y', amount: '1' };
    a.broadcast('new_transaction', tx);
    await wait(50);
    a.broadcast('new_transaction', tx); // exact same id
    await wait(200);

    assert.equal(firedAtC, 1, 'duplicate tx must not double-fire C handler');
    assert.equal(firedAtB, 1, 'B accepted it once and dropped the repeat');
  });

  it('what the hub refuses does not reach the far side', async () => {
    const { a, b, c, aId } = await buildStar();
    const atC: unknown[] = [];
    c.on('transaction:received', (d) => atC.push(d));
    c.on('prevote:received', (d) => atC.push(d));
    let offeredToB = 0;
    b.on('transaction:received', () => offeredToB++); // looks, never accepts
    a.broadcast('new_transaction', { id: 'never-accepted', from: 'x', to: 'y', amount: '1' });
    const vote = signVote({
      kind: 'prevote', height: 5, round: 0, blockHash: HASH_X,
      validatorAccountId: 'node-a', validatorPublicKey: aId.publicKey, validatorSecretKey: aId.secretKey,
    });
    a.broadcast('prevote', { ...vote, signature: '00'.repeat(64) } as unknown as Record<string, unknown>); // forged
    a.broadcast('prevote', signVote({
      kind: 'prevote', height: 5, round: 0, blockHash: HASH_X,
      validatorAccountId: 'stranger', validatorPublicKey: aId.publicKey, validatorSecretKey: aId.secretKey,
    }) as unknown as Record<string, unknown>); // not a validator
    await waitForCondition(() => offeredToB === 1);
    await wait(200);
    assert.deepEqual(atC, []);
  });

  // ── Echo cancellation: relay does not loop ──────────────────────────

  it("relay excludes the sender so messages don't bounce back", async () => {
    const { a, b, c } = await buildStar();
    // A and C accept and relay what B sends them. Their only peer is B, the
    // sender, so with the sender excluded nothing comes back to B.
    let atA = 0;
    let atC = 0;
    a.on('transaction:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      atA++;
      relay();
    });
    c.on('transaction:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      atC++;
      relay();
    });
    let backAtB = 0;
    const handle = (b as unknown as { handleMessage: (m: NetworkMessage, ...rest: unknown[]) => void }).handleMessage.bind(b);
    (b as unknown as { handleMessage: (m: NetworkMessage, ...rest: unknown[]) => void }).handleMessage = (m, ...rest) => {
      if (m.type === 'new_transaction') backAtB++;
      handle(m, ...rest);
    };
    b.broadcast('new_transaction', { id: 'echo-tx', from: 'm', to: 'n', amount: '5' });
    await waitForCondition(() => atA === 1 && atC === 1);
    await wait(200);
    assert.equal(atA, 1, 'A must receive the tx exactly once');
    assert.equal(atC, 1);
    assert.equal(backAtB, 0, 'no relay went back to its sender');
  });
});
