// Gossip relay discipline (December 2026, second consensus review).
//
// Every gossiped item (blocks, payments, account registrations, vouch / miner /
// panel / tagging operations, parameter changes, double-sign evidence) used to
// be relayed to every peer the moment it arrived, before anyone checked it,
// and deduplicated on a field the sender chooses (a signature, a proposal id).
// So one bad item crossed the whole network, every node passing it on, and a
// junk copy reusing a real item's signature or id was "seen" first and
// silently blocked the real one.
//
// Now:
//   - an item is relayed only when the node's handler accepted it (a
//     once-only relay callback handed to the listener);
//   - deduplication is on a digest of the whole content;
//   - candidate blocks are tracked per (hash, round, content) with caps, so a
//     flood of variants under one hash cannot grow memory without bound;
//   - each peer has a token bucket per message type, and a peer over its rate
//     has messages dropped, never a ban.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PeerManager, type GossipRate } from '../src/network/peer.js';
import { createMessage, parseMessage } from '../src/network/messages.js';
import type { NetworkMessage } from '../src/network/types.js';
import { generateNodeIdentity, type NodeIdentity } from '../src/network/node-identity.js';
import { AENode } from '../src/network/node.js';
import { makeValidator, freshValidatorDb } from './helpers/bft-chain.js';
import { candidatePayload, proposalFrom, voteFrom } from './helpers/consensus-harness.js';
import { lowerRegistrationPow, testRegistration } from './helpers/registration.js';
import { isAccountRegistrationPending } from '../src/core/account-registration.js';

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

interface Wired {
  pm: PeerManager;
  sender: { identity: NodeIdentity; id: string; ws: FakeSocket };
  other: { identity: NodeIdentity; id: string; ws: FakeSocket };
  deliver: (type: NetworkMessage['type'], data: unknown) => void;
  bans: string[];
}

/** A PeerManager with two handshaken peers: `sender` delivers, `other` should get relays. */
function wired(gossipRates?: Partial<Record<NetworkMessage['type'], GossipRate>>): Wired {
  const pm = new PeerManager(generateNodeIdentity(), 'self-node', 'gossip-genesis', 'ae-test', 20, { gossipRates });
  const peers = (pm as unknown as { peers: Map<string, { info: unknown; ws: FakeSocket }> }).peers;
  const join = (id: string) => {
    const identity = generateNodeIdentity();
    const ws = new FakeSocket();
    peers.set(id, {
      info: { id, publicKey: identity.publicKey, host: '127.0.0.1', port: 0, lastSeen: 0, status: 'connected', blockHeight: 0, version: '0.1.0' },
      ws,
    });
    return { identity, id, ws };
  };
  const sender = join('sender-node');
  const other = join('other-node');
  const bans: string[] = [];
  pm.on('peer:banned', (e: { publicKey: string }) => bans.push(e.publicKey));
  const deliver = (type: NetworkMessage['type'], data: unknown) => {
    const msg = parseMessage(createMessage(type, data, sender.id, sender.identity))!;
    (pm as unknown as { handleMessage: (m: NetworkMessage, ws: unknown, h: string, p: number) => void }).handleMessage(
      msg,
      sender.ws,
      '127.0.0.1',
      0,
    );
  };
  return { pm, sender, other, deliver, bans };
}

describe('gossip is relayed only after the handler accepted it', () => {
  it('nothing is relayed when no listener accepts the item', () => {
    const { pm, other, deliver } = wired();
    let seen = 0;
    pm.on('account:received', () => seen++); // looks, never accepts
    deliver('new_account', { accountId: 'alice', signature: 'ab'.repeat(32) });
    assert.equal(seen, 1);
    assert.equal(other.ws.sent.length, 0, 'not passed on');
  });

  it('an accepted item is relayed once, however many times the callback runs, and not back to its sender', () => {
    const { pm, sender, other, deliver } = wired();
    pm.on('vouch_op:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      relay();
      relay();
    });
    deliver('new_vouch_op', { op: 'vouch', voucher: 'alice', vouchee: 'bob' });
    assert.equal(other.ws.sent.filter((m) => m.type === 'new_vouch_op').length, 1);
    assert.equal(sender.ws.sent.length, 0);
  });

  it('applies to every operation type, payments and blocks, and names the authenticated sender key', () => {
    const cases: Array<[NetworkMessage['type'], string, unknown]> = [
      ['new_transaction', 'transaction:received', { id: 't1' }],
      ['new_account', 'account:received', { accountId: 'a1' }],
      ['new_miner_op', 'miner_op:received', { op: 'm1' }],
      ['new_panel_op', 'panel_op:received', { op: 'p1' }],
      ['new_tagging_op', 'tagging_op:received', { op: 'g1' }],
      ['new_court_op', 'court_op:received', { op: 'c1' }],
      ['new_vouch_op', 'vouch_op:received', { op: 'v1' }],
      ['new_param_change', 'param_change:received', { proposalId: 'prop-1' }],
      ['new_evidence', 'evidence:received', { first: { height: 1 }, second: {} }],
      ['new_block', 'block:received', candidatePayload({ number: 1, previousHash: '00'.repeat(32) })],
    ];
    for (const [type, event, data] of cases) {
      const { pm, sender, other, deliver } = wired();
      let relayFn: (() => void) | undefined;
      let senderKey: unknown;
      pm.on(event, (...args: unknown[]) => {
        relayFn = args.find((a) => typeof a === 'function') as () => void;
        senderKey = args[2];
      });
      deliver(type, data);
      // The key the connection authenticated, so listeners can key per-peer
      // quotas on it (the sender id is only the sender's claim).
      assert.equal(senderKey, sender.identity.publicKey, `${type}: the listener gets the sender key`);
      assert.equal(typeof relayFn, 'function', `${type}: the listener gets a relay callback`);
      assert.equal(other.ws.sent.length, 0, `${type}: nothing relayed before acceptance`);
      relayFn!();
      assert.equal(other.ws.sent.filter((m) => m.type === type).length, 1, `${type}: relayed on acceptance`);
    }
  });
});

describe('gossip is deduplicated on its whole content', () => {
  it('a junk registration reusing a real one\'s signature does not block the real one', () => {
    const { pm, deliver } = wired();
    const got: unknown[] = [];
    pm.on('account:received', (d: unknown) => got.push(d));
    const real = { accountId: 'alice', publicKey: 'aa'.repeat(32), signature: 'cd'.repeat(64) };
    deliver('new_account', { ...real, publicKey: 'ff'.repeat(32) }); // junk, same signature
    deliver('new_account', real);
    deliver('new_account', real); // an exact repeat is still dropped
    assert.equal(got.length, 2);
    assert.deepEqual(got[1], real);
  });

  it('a junk parameter change or evidence naming a real one\'s id does not shadow it', () => {
    const { pm, deliver } = wired();
    let changes = 0;
    let evidence = 0;
    pm.on('param_change:received', () => changes++);
    pm.on('evidence:received', () => evidence++);
    deliver('new_param_change', { proposalId: 'prop-1', key: 'fee', value: 'junk' });
    deliver('new_param_change', { proposalId: 'prop-1', key: 'fee', value: 'real' });
    const slot = { height: 4, round: 0, kind: 'prevote', validatorAccountId: 'validator-2' };
    deliver('new_evidence', { first: { ...slot, blockHash: 'aa' }, second: { ...slot, blockHash: 'junk' } });
    deliver('new_evidence', { first: { ...slot, blockHash: 'aa' }, second: { ...slot, blockHash: 'bb' } });
    assert.equal(changes, 2);
    assert.equal(evidence, 2);
  });

  it('a junk copy of a candidate block under the real hash and round does not shadow the real copy', () => {
    const { pm, deliver } = wired();
    const got: unknown[] = [];
    pm.on('block:received', (d: unknown) => got.push(d));
    const real = candidatePayload({ number: 1, previousHash: '00'.repeat(32) });
    deliver('new_block', { ...real, merkleRoot: 'ee'.repeat(32) });
    deliver('new_block', real);
    deliver('new_block', real);
    assert.equal(got.length, 2);
  });

  it('caps the round tags and the copies tracked per block hash', () => {
    const { pm, deliver } = wired({ new_block: { burst: 1000, perSec: 0 } });
    let got = 0;
    pm.on('block:received', () => got++);
    const real = candidatePayload({ number: 1, previousHash: '00'.repeat(32) });
    for (let round = 0; round < 20; round++) deliver('new_block', { ...real, proposalRound: round });
    assert.equal(got, 16, 'at most 16 round tags per hash');

    got = 0;
    for (let i = 0; i < 8; i++) deliver('new_block', { ...real, proposalRound: 0, merkleRoot: i.toString(16).padStart(64, '0') });
    assert.equal(got, 3, 'at most 4 copies per hash and round (the real copy was the first)');
  });
});

describe('consensus messages are deduplicated on their whole content', () => {
  // Votes and proposals are still passed on as they arrive (the round state
  // verifies them), but a forged copy can no longer shadow the real one. With
  // the old key (kind, height, round, validator, block hash, no signature) a
  // peer that saw a proposal could send a junk prevote for every validator
  // under that key, or NIL votes for rounds ahead; every node marked the key
  // seen, and the real votes were dropped everywhere: no quorum, ever.
  it("a junk vote under a real vote's slot does not block the real vote", () => {
    const { pm, deliver } = wired();
    const got: Array<{ signature: string }> = [];
    pm.on('prevote:received', (d: { signature: string }) => got.push(d));
    const v = makeValidator('validator-2');
    const real = voteFrom(v, 'prevote', 5, 0, null);
    deliver('prevote', { ...real, signature: '00'.repeat(64) });
    deliver('prevote', { ...real, timestamp: real.timestamp + 1 }); // real signature, wrong field
    deliver('prevote', real);
    deliver('prevote', real); // an exact repeat is still dropped
    assert.equal(got.length, 3);
    assert.deepEqual(got[2], real);
  });

  it("a junk proposal under a real proposal's slot does not block the real proposal", () => {
    const { pm, deliver } = wired();
    let got = 0;
    pm.on('proposal:received', () => got++);
    const v = makeValidator('validator-2');
    const real = proposalFrom(v, 5, 0, 'ab'.repeat(32));
    deliver('proposal', { ...real, signature: '00'.repeat(64) });
    deliver('proposal', real);
    deliver('proposal', real);
    assert.equal(got, 2);
  });
});

describe('per-peer gossip rate limits', () => {
  it('drops messages over a peer\'s rate for that type, without a ban', () => {
    const { pm, sender, deliver, bans } = wired({ new_transaction: { burst: 3, perSec: 0 } });
    let txs = 0;
    let votes = 0;
    pm.on('transaction:received', () => txs++);
    pm.on('vouch_op:received', () => votes++);
    for (let i = 0; i < 10; i++) deliver('new_transaction', { id: `t${i}` });
    assert.equal(txs, 3);
    // Other types have their own buckets.
    deliver('new_vouch_op', { op: 'v' });
    assert.equal(votes, 1);
    assert.deepEqual(bans, []);
    assert.equal(pm.isBanned(sender.identity.publicKey), false);
    assert.deepEqual(sender.ws.closed, []);
  });

  it('the bucket refills over time', () => {
    const { pm, deliver } = wired({ new_transaction: { burst: 1, perSec: 1_000_000 } });
    let txs = 0;
    pm.on('transaction:received', () => txs++);
    deliver('new_transaction', { id: 'a' });
    const until = Date.now() + 5;
    while (Date.now() < until) {
      /* let a few milliseconds pass */
    }
    deliver('new_transaction', { id: 'b' });
    assert.equal(txs, 2);
  });
});

describe('the node relays a gossiped item only once it is queued', () => {
  function node() {
    const chain = freshValidatorDb(makeValidator('validator-1'));
    lowerRegistrationPow(chain.db);
    const n = new AENode(chain.db, {
      nodeId: 'validator-1',
      genesisHash: 'g',
      networkId: 'ae-test',
      p2pPort: 0,
      identity: makeValidator('observer').identity,
      validatorSet: chain.set,
    });
    return { db: chain.db, node: n };
  }

  it('a valid registration is queued and relayed; a forged one is neither', () => {
    const { db, node: n } = node();
    const reg = testRegistration(db);
    const other = testRegistration(db);
    let relayed = 0;
    n.peerManager.emit('account:received', { ...reg, signature: other.signature }, 'peer-1', undefined, () => relayed++);
    assert.equal(relayed, 0);
    n.peerManager.emit('account:received', reg, 'peer-1', undefined, () => relayed++);
    assert.equal(isAccountRegistrationPending(db, reg.accountId), true);
    assert.equal(relayed, 1);
  });

  it("a gossiped registration counts against the sender's authenticated key", () => {
    const { db, node: n } = node();
    const reg = testRegistration(db);
    const key = 'ab'.repeat(32);
    n.peerManager.emit('account:received', reg, 'any-claimed-id', key, () => {});
    const row = db.prepare('SELECT source FROM pending_account_registrations WHERE account_id = ?').get(reg.accountId) as
      | { source: string }
      | undefined;
    assert.equal(row?.source, `peer:${key}`);
  });

  it('an unapproved parameter change and evidence that does not verify are not relayed', () => {
    const { node: n } = node();
    let relayed = 0;
    n.peerManager.emit('param_change:received', { proposalId: 'prop-1', key: 'fee', value: 1 }, 'peer-1', undefined, () => relayed++);
    n.peerManager.emit(
      'evidence:received',
      { first: { kind: 'prevote', height: 1 }, second: { kind: 'prevote', height: 1 } },
      'peer-1',
      undefined,
      () => relayed++,
    );
    n.peerManager.emit('transaction:received', { id: 'junk' }, 'peer-1', undefined, () => relayed++);
    assert.equal(relayed, 0);
  });
});
