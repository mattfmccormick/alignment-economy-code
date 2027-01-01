// Gossip relay discipline (December 2026, second consensus review).
//
// Every gossiped item (blocks, payments, account registrations, miner /
// tagging / standing / add-chain operations, parameter changes, double-sign
// evidence; vouch, panel and court operations too, until those lanes closed) used to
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
//     has messages dropped, never a ban;
//   - an item is marked seen only once a listener accepted it, so a copy from
//     another peer is considered afresh after a passing local refusal;
//   - proposals and votes pass the consensus gate before they are handed on
//     or passed on (gossip-admission.test.ts covers the gate in depth).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PeerManager, type GossipRate } from '../src/network/peer.js';
import { ConsensusGossipGate } from '../src/core/consensus/gossip-gate.js';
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
function wired(
  gossipRates?: Partial<Record<NetworkMessage['type'], GossipRate>>,
  gate?: ConsensusGossipGate,
  now?: () => number,
): Wired {
  const pm = new PeerManager(generateNodeIdentity(), 'self-node', 'gossip-genesis', 'ae-test', 20, { gossipRates, now });
  if (gate) pm.setConsensusAdmission(gate);
  const peers = (pm as unknown as { peers: Map<string, { info: unknown; ws: FakeSocket }> }).peers;
  const join = (id: string) => {
    const identity = generateNodeIdentity();
    const ws = new FakeSocket();
    peers.set(identity.publicKey, {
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
    pm.on('miner_op:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      relay();
      relay();
    });
    deliver('new_miner_op', { op: 'miner', accountId: 'alice' });
    assert.equal(other.ws.sent.filter((m) => m.type === 'new_miner_op').length, 1);
    assert.equal(sender.ws.sent.length, 0);
  });

  it('applies to every operation type, payments and blocks, and names the authenticated sender key', () => {
    const cases: Array<[NetworkMessage['type'], string, unknown]> = [
      ['new_transaction', 'transaction:received', { id: 't1' }],
      ['new_account', 'account:received', { accountId: 'a1' }],
      ['new_miner_op', 'miner_op:received', { op: 'm1' }],
      ['new_tagging_op', 'tagging_op:received', { op: 'g1' }],
      ['new_standing_op', 'standing_op:received', { op: 's1' }],
      ['new_human_op', 'human_op:received', { op: 'h1' }],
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

describe('the closed lanes are not gossiped', () => {
  it('a vouch, panel or court operation from a peer is ignored: no listener hears it, nothing is relayed, no ban', () => {
    // Those message types are gone (closed-lanes.ts): an older node may still
    // send one, and this node drops it like any type it does not know.
    for (const [type, event] of [
      ['new_vouch_op', 'vouch_op:received'],
      ['new_panel_op', 'panel_op:received'],
      ['new_court_op', 'court_op:received'],
    ] as const) {
      const { pm, sender, other, deliver, bans } = wired();
      let heard = 0;
      pm.on(event, (_d: unknown, _s: string, _k: string, relay: () => void) => {
        heard++;
        relay();
      });
      deliver(type as unknown as NetworkMessage['type'], { op: type, accountId: 'alice', signature: 'ab'.repeat(32) });
      assert.equal(heard, 0, `${type}: nobody listens for it`);
      assert.equal(other.ws.sent.length, 0, `${type}: not relayed`);
      assert.deepEqual(bans, [], `${type}: an older peer is not punished for it`);
      assert.deepEqual(sender.ws.closed, []);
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
    const real = candidatePayload({ number: 1, previousHash: '00'.repeat(32) });
    // The listener accepts the real copy (relays it), not the junk one.
    pm.on('block:received', (d: { merkleRoot: string }, _s: string, _k: string, relay: () => void) => {
      got.push(d);
      if (d.merkleRoot === real.merkleRoot) relay();
    });
    deliver('new_block', { ...real, merkleRoot: 'ee'.repeat(32) });
    deliver('new_block', real);
    deliver('new_block', real);
    assert.equal(got.length, 2);
  });

  it('caps the round tags and the copies tracked per block hash', () => {
    const { pm, deliver } = wired({ new_block: { burst: 1000, perSec: 0 } });
    let got = 0;
    // The caps bound what is remembered as accepted: the listener accepts all.
    pm.on('block:received', (_d: unknown, _s: string, _k: string, relay: () => void) => {
      got++;
      relay();
    });
    const real = candidatePayload({ number: 1, previousHash: '00'.repeat(32) });
    for (let round = 0; round < 20; round++) deliver('new_block', { ...real, proposalRound: round });
    assert.equal(got, 16, 'at most 16 round tags per hash');

    got = 0;
    for (let i = 0; i < 8; i++) deliver('new_block', { ...real, proposalRound: 0, merkleRoot: i.toString(16).padStart(64, '0') });
    assert.equal(got, 3, 'at most 4 copies per hash and round (the real copy was the first)');
  });

  it('made-up round tags do not stop a block the others need from being passed on later', () => {
    // A block 2/3 agreed on is proposed again in every round until it commits,
    // and a validator that restarted without it may get it only through here.
    const clock = { now: 1_800_000_000_000 };
    const { pm, deliver } = wired({ new_block: { burst: 1000, perSec: 0 } }, undefined, () => clock.now);
    const got: number[] = [];
    pm.on('block:received', (d: { proposalRound: number }, _s: string, _k: string, relay: () => void) => {
      got.push(d.proposalRound);
      relay();
    });
    const real = candidatePayload({ number: 1, previousHash: '00'.repeat(32) });
    for (let i = 0; i < 40; i++) deliver('new_block', { ...real, proposalRound: 1000 + i });
    assert.equal(got.length, 16);

    for (let round = 20; round < 60; round++) {
      clock.now += 5000;
      deliver('new_block', { ...real, proposalRound: round });
      deliver('new_block', { ...real, proposalRound: round });
    }
    const later = got.slice(16);
    assert.ok(later.length >= 10 && later.length <= 14, `one every 15 s in 200 s: ${later}`);
    assert.equal(new Set(later).size, later.length, 'never the same one twice');
  });
});

describe('consensus messages are checked, then deduplicated on their whole content', () => {
  // With the old key (kind, height, round, validator, block hash, no
  // signature) a peer that saw a proposal could send a junk prevote for every
  // validator under that key, or NIL votes for rounds ahead; every node marked
  // the key seen, and the real votes were dropped everywhere: no quorum, ever.
  // Now a forged copy does not pass the gate at all (gossip-admission.test.ts),
  // and the real one is deduplicated on its whole content.
  function gated() {
    const v = makeValidator('validator-2');
    const { set } = freshValidatorDb(v);
    const gate = new ConsensusGossipGate({ validatorSet: set, currentHeight: () => 5 });
    return { v, ...wired(undefined, gate) };
  }

  it("a junk vote under a real vote's slot does not block the real vote", () => {
    const { pm, v, other, deliver } = gated();
    const got: Array<{ signature: string }> = [];
    pm.on('prevote:received', (d: { signature: string }) => got.push(d));
    const real = voteFrom(v, 'prevote', 5, 0, null);
    deliver('prevote', { ...real, signature: '00'.repeat(64) });
    deliver('prevote', { ...real, timestamp: real.timestamp + 1 }); // real signature, wrong field
    assert.equal(got.length, 0, 'forgeries are neither handed on nor passed on');
    assert.equal(other.ws.sent.length, 0);
    deliver('prevote', real);
    assert.equal(got.length, 1);
    deliver('prevote', real); // an exact repeat: consensus sees it again (its signer is still there), nobody else does
    assert.deepEqual(got, [real, real]);
    assert.equal(other.ws.sent.filter((m) => m.type === 'prevote').length, 1, 'the real vote is passed on once');
  });

  it("a junk proposal under a real proposal's slot does not block the real proposal", () => {
    const { pm, v, other, deliver } = gated();
    let got = 0;
    pm.on('proposal:received', () => got++);
    const real = proposalFrom(v, 5, 0, 'ab'.repeat(32));
    deliver('proposal', { ...real, signature: '00'.repeat(64) });
    deliver('proposal', real);
    deliver('proposal', real);
    assert.equal(got, 1);
    assert.equal(other.ws.sent.filter((m) => m.type === 'proposal').length, 1);
  });

  it('without a gate, consensus messages are handed to listeners but never passed on', () => {
    const { pm, other, deliver } = wired();
    let got = 0;
    pm.on('prevote:received', () => got++);
    deliver('prevote', voteFrom(makeValidator('validator-2'), 'prevote', 5, 0, null));
    assert.equal(got, 1);
    assert.equal(other.ws.sent.length, 0);
  });
});

describe('per-peer gossip rate limits', () => {
  it('drops messages over a peer\'s rate for that type, without a ban', () => {
    const { pm, sender, deliver, bans } = wired({ new_transaction: { burst: 3, perSec: 0 } });
    let txs = 0;
    let votes = 0;
    pm.on('transaction:received', () => txs++);
    pm.on('miner_op:received', () => votes++);
    for (let i = 0; i < 10; i++) deliver('new_transaction', { id: `t${i}` });
    assert.equal(txs, 3);
    // Other types have their own buckets.
    deliver('new_miner_op', { op: 'm' });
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
