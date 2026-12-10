// Catch-up sync and live gossip, hardened (December 2026, second consensus
// review).
//
//   6. Live gossip: the expensive checks on a candidate (certificate and
//      operation signatures) run once per block hash at the current head, not
//      once per relayed copy.
//   7. Sync peer pinning: a peer that claimed to be ahead and then sent
//      nothing (an empty reply, no reply, a short reply) was picked again on
//      every tick, forever, while honest peers sat idle. Now its recorded
//      height is lowered to what it delivered and it cools down, and the sync
//      peer is picked at random rather than by the highest claim.
//  13. A gossiped candidate shows that its sender holds the block BEFORE it,
//      not the candidate itself; recording the candidate's own height started
//      syncs for blocks that did not exist yet.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';

import { ChainSync } from '../src/network/sync.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';
import type { PeerManager } from '../src/network/peer.js';
import { makeValidator, freshValidatorDb, appendCertifiedBlock } from './helpers/bft-chain.js';
import { nextBlockOn } from './helpers/consensus-harness.js';

interface FakePeer {
  id: string;
  publicKey: string;
  blockHeight: number;
  status: 'connected';
}

/** Just enough of PeerManager for ChainSync, recording what sync does to it. */
class FakePeerManager extends EventEmitter {
  peers: FakePeer[] = [];
  requests: Array<{ peer: string; from: number; to: number }> = [];
  bans: string[] = [];
  recorded: Array<{ id: string; height: number }> = [];
  getConnectedPeers(): FakePeer[] {
    return this.peers;
  }
  sendTo(peerId: string, type: string, data: { fromHeight: number; toHeight: number }): void {
    if (type === 'get_blocks') this.requests.push({ peer: peerId, from: data.fromHeight, to: data.toHeight });
  }
  sendToWs(): void {}
  setBlockHeight(): void {}
  banPeer(publicKey: string): void {
    this.bans.push(publicKey);
  }
  recordPeerHeight(id: string, publicKey: string, height: number): void {
    this.recorded.push({ id, height });
    const p = this.peers.find((x) => x.id === id && x.publicKey === publicKey);
    if (p && height > p.blockHeight) p.blockHeight = height;
  }
  resetPeerHeight(id: string, publicKey: string, height: number): void {
    const p = this.peers.find((x) => x.id === id && x.publicKey === publicKey);
    if (p && height < p.blockHeight) p.blockHeight = height;
  }
}

function setup(opts: { random?: () => number; peerCooldownMs?: number } = {}) {
  const v = makeValidator('validator-1');
  const chain = freshValidatorDb(v);
  const pm = new FakePeerManager();
  const consensus = new BFTConsensus({ validatorSet: chain.set, localNodePublicKey: '00'.repeat(32) });
  const sync = new ChainSync(chain.db, pm as unknown as PeerManager, consensus, chain.set, {
    batchTimeoutMs: 20,
    maxBatchRetries: 0,
    random: opts.random,
    peerCooldownMs: opts.peerCooldownMs,
  });
  return { v, chain, pm, sync };
}

const peer = (id: string, blockHeight: number): FakePeer => ({
  id,
  publicKey: id.padEnd(64, '0'),
  blockHeight,
  status: 'connected',
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('catch-up sync does not stay pinned to a peer that delivers nothing', () => {
  it('picks the sync peer at random, not by the highest claim', () => {
    const low = setup({ random: () => 0 });
    low.pm.peers = [peer('honest', 3), peer('boaster', 1_000_000)];
    low.sync.startSync();
    assert.equal(low.sync.getState().syncPeer, 'honest', 'a huge claim does not win the pick');

    const high = setup({ random: () => 0.99 });
    high.pm.peers = [peer('honest', 3), peer('boaster', 1_000_000)];
    high.sync.startSync();
    assert.equal(high.sync.getState().syncPeer, 'boaster');
  });

  it('an empty reply cools the peer down, lowers its height, and the next sync asks someone else', () => {
    const { pm, sync } = setup({ random: () => 0 });
    const liar = peer('liar', 50);
    const other = peer('other', 50);
    pm.peers = [liar, other];
    sync.startSync();
    assert.equal(sync.getState().syncPeer, 'liar');

    pm.emit('blocks:received', [], liar.id, liar.publicKey);
    assert.equal(sync.getState().isSyncing, false);
    assert.equal(sync.isCoolingDown(liar.publicKey), true);
    assert.equal(liar.blockHeight, 0, 'its claim is lowered to what it delivered');
    assert.deepEqual(pm.bans, [], 'not proof of dishonesty, so no ban');

    sync.startSync();
    assert.equal(sync.getState().syncPeer, 'other');
  });

  it('a peer that never answers cools down too', async () => {
    const { pm, sync } = setup({ random: () => 0 });
    const silent = peer('silent', 50);
    pm.peers = [silent, peer('other', 50)];
    sync.startSync();
    await wait(60);
    assert.equal(sync.getState().isSyncing, false);
    assert.equal(sync.isCoolingDown(silent.publicKey), true);
    sync.startSync();
    assert.equal(sync.getState().syncPeer, 'other');
  });

  it('a reply that proves nothing (no commit certificate) cools the peer down without a ban', () => {
    const { v, chain, pm, sync } = setup({ random: () => 0 });
    // The peer's chain: block 1 exists, but it ships no certificate for it.
    const source = freshValidatorDb(v, chain.db);
    appendCertifiedBlock(source, v);
    const block1 = blockForWire(source.db, 1);
    const p = peer('peer', 9);
    pm.peers = [p];
    sync.startSync();
    pm.emit('blocks:received', [{ ...block1, commitCertificate: undefined }], p.id, p.publicKey);
    assert.equal(sync.getState().isSyncing, false);
    assert.equal(sync.isCoolingDown(p.publicKey), true);
    assert.deepEqual(pm.bans, []);
  });
});

/** A block from `db` in the shape a sync reply ships it. */
function blockForWire(db: DatabaseSync, n: number) {
  const row = db.prepare('SELECT * FROM blocks WHERE number = ?').get(n) as Record<string, unknown>;
  return {
    number: row.number as number,
    day: row.day as number,
    timestamp: row.timestamp as number,
    previousHash: row.previous_hash as string,
    hash: row.hash as string,
    merkleRoot: row.merkle_root as string,
    transactionCount: row.transaction_count as number,
    rebaseEvent: null,
    txIds: [],
    transactions: [],
    prevCommitCertHash: (row.prev_commit_cert_hash as string | null) ?? null,
    ...(row.parent_state_root ? { parentStateRoot: row.parent_state_root as string } : {}),
  };
}

describe('live gossip', () => {
  it('records a candidate\'s sender as holding the block before it', () => {
    const { chain, pm } = setup();
    const p = peer('relay', 0);
    pm.peers = [p];
    const block1 = nextBlockOn(chain.db);
    pm.emit('block:received', block1, p.id, p.publicKey, () => {});
    assert.deepEqual(pm.recorded, [{ id: 'relay', height: 0 }]);
    assert.equal(p.blockHeight, 0, 'not 1: nobody has committed block 1 yet');
  });

  it('checks the signatures of a candidate once per hash, however many copies arrive', () => {
    const v = makeValidator('validator-1');
    const chain = freshValidatorDb(v);
    appendCertifiedBlock(chain, v); // block 2 seals cert(1): signatures to check
    const pm = new FakePeerManager();
    const consensus = new BFTConsensus({ validatorSet: chain.set, localNodePublicKey: '00'.repeat(32) });
    const sync = new ChainSync(chain.db, pm as unknown as PeerManager, consensus, chain.set);
    const verdicts = (sync as unknown as { liveVerdicts: Map<string, { valid: boolean; error?: string }> }).liveVerdicts;

    const block2 = nextBlockOn(chain.db);
    let relayed = 0;
    pm.emit('block:received', block2, 'relay-a', 'aa'.repeat(32), () => relayed++);
    assert.equal(relayed, 1, 'a valid candidate is passed on');
    assert.equal(verdicts.size, 1, 'and its verdict kept for this head');
    for (let i = 0; i < 20; i++) {
      pm.emit('block:received', { ...block2 }, `relay-${i}`, i.toString(16).padStart(64, '0'), () => relayed++);
    }
    assert.equal(verdicts.size, 1, 'one verdict per hash, not per copy');
    assert.equal(relayed, 21, 'each listener call relays its own copy (peer.ts dedupes the actual sends)');

    // Proof that later copies use the kept verdict and do not re-run the checks.
    const [key] = [...verdicts.keys()];
    verdicts.set(key, { valid: false, error: 'marker' });
    pm.emit('block:received', { ...block2 }, 'relay-z', 'bb'.repeat(32), () => relayed++);
    assert.equal(relayed, 21);
    assert.deepEqual(pm.bans, []);
  });
});
