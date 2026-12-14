// Candidate blocks cannot be padded through the fields the size rule skips
// (wave 5 leftovers, item 10, network review of merge 97304ce).
//
// The block size rule (MAX_BLOCK_BYTES) skips the fields that ride outside
// the block: parent certificate, parent validator snapshot, the block's own
// certificate, the round tag and the per-table state digests. Only the parent
// certificate was checked. Anyone could pad a real block through the others
// (same hash, valid contents) up to the 16 MiB message limit; the padded copy
// had a different content digest, a node that saw it first kept it (first
// copy wins) and passed the padded copy on.
//
// Now:
//   - the per-table digests must be exactly the ones behind the
//     parentStateRoot the hash commits to (or be left out);
//   - gossip strips the parent validator snapshot (no receiver reads it), the
//     block's own certificate (catch-up sync only) and a round tag that is not
//     a whole number, before it digests, hands on or relays a candidate;
//   - the producer no longer sends the snapshot;
//   - a candidate message over MAX_NEW_BLOCK_MESSAGE_BYTES (9 MiB) is dropped
//     and counts against its sender, and an honest one always fits.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_BLOCK_BYTES, MAX_NEW_BLOCK_MESSAGE_BYTES, blockContentBytes, jsonBytes } from '../src/core/block-size.js';
import { checkBlockContentIntegrity, type IncomingBlockPayload } from '../src/network/block-validator.js';
import { PeerManager } from '../src/network/peer.js';
import { createMessage, parseMessage } from '../src/network/messages.js';
import type { NetworkMessage } from '../src/network/types.js';
import { generateNodeIdentity, type NodeIdentity } from '../src/network/node-identity.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { MAX_CERT_PRECOMMITS } from '../src/core/consensus/commit-certificate.js';
import { getLatestBlock } from '../src/core/block.js';
import { computeStateTableDigests, stateRootFromTableDigests } from '../src/core/state-root.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { MAX_PROPOSER_ROUND } from '../src/core/consensus/block-vrf.js';
import { makeValidator, freshValidatorDb } from './helpers/bft-chain.js';
import { ManualClock, BusPeer, candidatePayload, voteFrom } from './helpers/consensus-harness.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

class FakeSocket {
  readyState = 1;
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

/** A PeerManager with two handshaken peers and a block listener that accepts every candidate. */
function net(opts: { invalidMessageLimit?: number } = {}) {
  const pm = new PeerManager(generateNodeIdentity(), 'self-node', 'gossip-genesis', 'ae-test', 20, {
    invalidMessageLimit: opts.invalidMessageLimit,
  });
  const table = (pm as unknown as { peers: Map<string, { info: unknown; ws: FakeSocket }> }).peers;
  const peers: Record<string, { identity: NodeIdentity; ws: FakeSocket }> = {};
  for (const id of ['sender', 'other']) {
    const identity = generateNodeIdentity();
    const ws = new FakeSocket();
    table.set(identity.publicKey, {
      info: { id, publicKey: identity.publicKey, host: '127.0.0.1', port: 0, lastSeen: 0, status: 'connected', blockHeight: 0, version: '0.1.0' },
      ws,
    });
    peers[id] = { identity, ws };
  }
  const internals = pm as unknown as {
    onRawMessage: (ws: unknown, data: Buffer, host: string, port: number) => void;
  };
  /** Deliver `data` from `sender` as raw bytes off its socket, as the WebSocket would. */
  const deliver = (data: unknown) => {
    const raw = createMessage('new_block', data, 'sender', peers.sender.identity);
    internals.onRawMessage(peers.sender.ws, Buffer.from(raw, 'utf8'), '127.0.0.1', 0);
  };
  const got: unknown[] = [];
  pm.on('block:received', (d: unknown, _id: unknown, _pk: unknown, relay: () => void) => {
    got.push(d);
    relay();
  });
  return { pm, peers, deliver, got };
}

const wire = (x: unknown) => JSON.parse(JSON.stringify(x)) as unknown;

describe('the per-table state digests must be the ones behind parentStateRoot', () => {
  it('a copy padded through them is refused; the real ones, or none, pass', () => {
    const { db } = freshValidatorDb(makeValidator('validator-1'));
    const tables = computeStateTableDigests(db);
    const block = candidatePayload({
      number: 1,
      previousHash: getLatestBlock(db)!.hash,
      parentStateRoot: stateRootFromTableDigests(tables)!,
    });
    assert.equal(checkBlockContentIntegrity({ ...block, parentStateTables: tables }).valid, true, 'the real digests');
    assert.equal(checkBlockContentIntegrity(block).valid, true, 'none (sync replies carry none)');
    const first = Object.keys(tables)[0];
    const bad: Array<[string, unknown]> = [
      ['an extra key holding padding', { ...tables, padding: 'x'.repeat(100_000) }],
      ['a digest padded out', { ...tables, [first]: tables[first] + 'x'.repeat(100_000) }],
      ['a digest that is not the one behind the root', { ...tables, [first]: '00'.repeat(32) }],
      ['a list', [tables]],
      ['text', 'x'.repeat(100_000)],
      ['null', null],
    ];
    for (const [label, t] of bad) {
      const r = checkBlockContentIntegrity({ ...block, parentStateTables: t } as unknown as IncomingBlockPayload);
      assert.equal(r.valid, false, label);
      assert.match(r.error ?? '', /parentStateTables/, label);
    }
  });

  it('the block producer refuses a padded copy delivered first and keeps the real one after it', () => {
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
    const tables = computeStateTableDigests(db);
    const block = {
      ...candidatePayload({ number: 1, previousHash: getLatestBlock(db)!.hash, parentStateRoot: stateRootFromTableDigests(tables)! }),
      parentStateTables: tables,
    };
    peer.deliverBlock({ ...block, parentStateTables: { ...tables, padding: 'x'.repeat(100_000) } } as IncomingBlockPayload, 'relay', 'aa'.repeat(32));
    assert.equal(producer.hasStashed(block.hash), false, 'the padded copy is not held');
    peer.deliverBlock(block, 'relay', 'aa'.repeat(32));
    const held = (producer as unknown as { stash: Map<string, { payload: IncomingBlockPayload }> }).stash.get(block.hash);
    assert.deepEqual(held?.payload.parentStateTables, tables, 'the real copy is held');
  });
});

describe('gossip strips the fields nobody reads before it digests, hands on or relays a candidate', () => {
  it('a copy padded through the snapshot, its own certificate or the round tag is the real copy', () => {
    const { peers, deliver, got } = net();
    const real = candidatePayload({ number: 1, previousHash: 'cd'.repeat(32) });
    deliver({
      ...real,
      parentValidatorSnapshot: Array(200).fill({ accountId: 'x'.repeat(128), stake: '1' }),
      commitCertificate: { padding: 'y'.repeat(50_000) },
      proposalRound: 'z'.repeat(50_000),
    });
    assert.equal(got.length, 1);
    assert.deepEqual(got[0], wire(real), 'handed on without the padding');
    const relayed = peers.other.ws.sent.filter((m) => m.type === 'new_block');
    assert.equal(relayed.length, 1);
    assert.deepEqual(relayed[0].data, wire(real), 'passed on without the padding');

    deliver(real);
    assert.equal(got.length, 1, 'the real copy is the copy already taken');
    assert.equal(peers.other.ws.sent.filter((m) => m.type === 'new_block').length, 1);
  });

  it('a whole-number round tag is kept (a locked re-proposal needs it)', () => {
    const { deliver, got } = net();
    const real = candidatePayload({ number: 1, previousHash: 'cd'.repeat(32) });
    deliver({ ...real, proposalRound: 3 });
    assert.equal((got[0] as { proposalRound?: number }).proposalRound, 3);
  });

  it('the producer no longer sends the parent validator snapshot', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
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
      blockIntervalMs: 1000,
    });
    cleanups.push(() => producer.stop());
    producer.start();
    for (let i = 0; i < 10 && (getLatestBlock(db)?.number ?? 0) < 3; i++) clock.advance(1000);
    producer.stop();
    const later = peer.blocksBroadcast().filter((b) => (b.number as number) >= 2);
    assert.ok(later.length > 0, 'the producer built blocks past block 1');
    for (const b of later) {
      assert.ok(b.parentCertificate, `block ${b.number} carries its parent certificate`);
      assert.equal(b.parentValidatorSnapshot, undefined, `block ${b.number} carries no snapshot`);
      assert.equal(checkBlockContentIntegrity(b as unknown as IncomingBlockPayload).valid, true);
    }
  });
});

describe('a candidate block message has a cap, and an honest one always fits', () => {
  it('a block at the limit with a full parent certificate (longest account ids) and its state digests fits', () => {
    const v = makeValidator('validator-1');
    const { db } = freshValidatorDb(v);
    const vote = {
      ...voteFrom(v, 'precommit', 41, MAX_PROPOSER_ROUND, 'ab'.repeat(32), chainDomainFor(db)),
      validatorAccountId: 'a'.repeat(128),
    };
    const certificate = { height: 41, round: MAX_PROPOSER_ROUND, blockHash: 'ab'.repeat(32), precommits: Array(MAX_CERT_PRECOMMITS).fill(vote) };
    const tables = computeStateTableDigests(db);
    const block = candidatePayload({ number: 42, previousHash: 'cd'.repeat(32), parentStateRoot: stateRootFromTableDigests(tables)! });
    const base = blockContentBytes(block);
    const full = {
      ...block,
      padding: 'x'.repeat(MAX_BLOCK_BYTES - base - jsonBytes('padding') - jsonBytes('') - 2),
      parentCertificate: certificate,
      parentStateTables: tables,
      proposalRound: MAX_PROPOSER_ROUND,
    };
    assert.equal(blockContentBytes(full), MAX_BLOCK_BYTES);
    const raw = createMessage('new_block', full, 'n'.repeat(128), v.identity);
    const bytes = Buffer.byteLength(raw, 'utf8');
    // With room to spare for differences in how a relay re-wraps it.
    assert.ok(bytes + 256 * 1024 <= MAX_NEW_BLOCK_MESSAGE_BYTES, `${bytes} bytes`);
  });

  it('a bigger one is dropped and counts against the peer that sent it', () => {
    const { peers, deliver, got } = net({ invalidMessageLimit: 1 });
    const real = candidatePayload({ number: 1, previousHash: 'cd'.repeat(32) });
    // Padded through a field gossip would strip: the cap applies to the message as sent.
    deliver({ ...real, parentValidatorSnapshot: ['x'.repeat(MAX_NEW_BLOCK_MESSAGE_BYTES)] });
    assert.deepEqual(got, [], 'not handed on');
    assert.equal(peers.other.ws.sent.length, 0, 'not passed on');
    assert.deepEqual(peers.sender.ws.closed, [4008], 'counted against the sender');
  });
});
