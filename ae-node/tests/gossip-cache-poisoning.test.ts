// Consensus gossip: the signature cache cannot be poisoned, and an honest
// relay does not pay for a faulty validator's excess (wave 5 leftovers,
// items 9 and 11, network review of merge 97304ce).
//
//   9. The gossip gate's proposal check skipped the block hash's type and did
//      not check the account id, key or signature as strictly as votes. Its
//      signature cache was keyed on the signed bytes, which join the fields
//      with '|', and an array joins like its contents: blockHash ["<hash>"]
//      (or [["<hash>"]]) made the real proposal's bytes. Verification failed
//      for the array form and that "invalid" was cached under the real
//      proposal's key, so:
//        (a) a copy reaching a node before the real proposal made it refuse
//            the real one as provably invalid (prevote NIL, strikes against
//            the proposer and honest relays);
//        (b) a node that had verified the real one cached "valid" and then
//            admitted and relayed every nested copy, and its neighbours
//            disconnected it after 20;
//        (c) each admitted copy spent the proposer's budget;
//        (d) the block producer filed the array as a named block.
//      Now the full strict shape check (exact types, lower-case hex, no
//      unknown fields) runs before any cache key is built, for proposals and
//      votes, and a verdict remembered from an earlier copy never counts as a
//      strike against the peer that sent a later one.
//  11. A message from a signer over its budget here was dropped, but the
//      relaying peer's token was not given back, so a faulty validator's
//      flood of validly signed votes spent honest relays' own budgets and
//      their honest messages were then dropped. Now that drop refunds the
//      relay, and happens before any signature work.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PeerManager, type GossipRate } from '../src/network/peer.js';
import { ConsensusGossipGate } from '../src/core/consensus/gossip-gate.js';
import { proposalShapeProblem, verifyProposal } from '../src/core/consensus/proposal.js';
import { createMessage, parseMessage } from '../src/network/messages.js';
import type { NetworkMessage } from '../src/network/types.js';
import { generateNodeIdentity, type NodeIdentity } from '../src/network/node-identity.js';
import type { Vote } from '../src/core/consensus/votes.js';
import { makeValidator, freshValidatorDb } from './helpers/bft-chain.js';
import { addValidator, proposalFrom, voteFrom } from './helpers/consensus-harness.js';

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

/** One validator (the proposer at height 5) and a gate deciding height 5. */
function oneValidator() {
  const v = makeValidator('validator-1');
  const { set } = freshValidatorDb(v);
  const gate = () =>
    new ConsensusGossipGate({ validatorSet: set, currentHeight: () => 5, currentRound: () => 0, proposerSeedFor: () => 'ab'.repeat(32) });
  return { v, set, gate };
}

/** A PeerManager with handshaken peers named in `peers`, the gate installed. */
function node(
  gate: ConsensusGossipGate,
  opts: {
    peers?: string[];
    gossipRates?: Partial<Record<NetworkMessage['type'], GossipRate>>;
    signerRates?: Partial<Record<'proposal' | 'prevote' | 'precommit', GossipRate>>;
  } = {},
) {
  const pm = new PeerManager(generateNodeIdentity(), 'self-node', 'gossip-genesis', 'ae-test', 20, {
    gossipRates: opts.gossipRates,
    signerRates: opts.signerRates,
  });
  pm.setConsensusAdmission(gate);
  const table = (pm as unknown as { peers: Map<string, { info: unknown; ws: FakeSocket }> }).peers;
  const peers: Record<string, { identity: NodeIdentity; ws: FakeSocket; deliver: (t: NetworkMessage['type'], d: unknown) => void }> = {};
  for (const id of opts.peers ?? ['proposer', 'attacker', 'relay', 'other']) {
    const identity = generateNodeIdentity();
    const ws = new FakeSocket();
    table.set(id, {
      info: { id, publicKey: identity.publicKey, host: '127.0.0.1', port: 0, lastSeen: 0, status: 'connected', blockHeight: 0, version: '0.1.0' },
      ws,
    });
    peers[id] = {
      identity,
      ws,
      deliver: (type, data) => {
        const msg = parseMessage(createMessage(type, data, id, identity))!;
        (pm as unknown as { handleMessage: (m: NetworkMessage, ws: unknown, h: string, p: number) => void }).handleMessage(msg, ws, '127.0.0.1', 0);
      },
    };
  }
  const got: unknown[] = [];
  for (const e of ['proposal:received', 'prevote:received', 'precommit:received']) pm.on(e, (d: unknown) => got.push(d));
  const dropped: Array<{ publicKey?: string }> = [];
  pm.on('peer:dropped', (e: { publicKey?: string }) => dropped.push(e));
  return { pm, peers, got, dropped };
}

/** The proposal with its block hash wrapped in `depth` arrays, as it arrives off the wire. */
function nested<T extends { blockHash: unknown }>(p: T, depth: number): T {
  let b: unknown = p.blockHash;
  for (let i = 0; i < depth; i++) b = [b];
  return JSON.parse(JSON.stringify({ ...p, blockHash: b })) as T;
}

const H = 'cd'.repeat(32);

describe('a proposal with an array block hash cannot poison the signature cache (item 9)', () => {
  it('(a) a copy that arrives first does not make the real proposal look invalid', () => {
    const { v, gate } = oneValidator();
    const g = gate();
    const real = proposalFrom(v, 5, 0, H);
    const first = g.check('proposal', nested(real, 1));
    assert.equal(first.ok, false);
    assert.equal(!first.ok && first.invalid, true, 'the copy itself is provably malformed');
    const verdict = g.check('proposal', real);
    assert.equal(verdict.ok, true, 'the real proposal is still admitted');
    assert.equal(verifyProposal(real), true);
  });

  it('(b) after the real proposal, nested copies are refused, never admitted or passed on', () => {
    const { v, gate } = oneValidator();
    const g = gate();
    const real = proposalFrom(v, 5, 0, H);
    assert.equal(g.check('proposal', real).ok, true);
    for (let depth = 1; depth <= 5; depth++) {
      const verdict = g.check('proposal', nested(real, depth));
      assert.equal(verdict.ok, false, `depth ${depth} refused`);
    }
  });

  it('end to end: an honest relay passes on only the real proposal, and its neighbour neither refuses it nor drops the relay', () => {
    const { v, gate } = oneValidator();
    const real = proposalFrom(v, 5, 0, H);
    const x = node(gate());
    x.peers.proposer.deliver('proposal', real);
    for (let depth = 1; depth <= 25; depth++) x.peers.attacker.deliver('proposal', nested(real, depth));
    assert.equal(x.got.length, 1, 'X hands on the real proposal only');
    assert.equal(x.peers.other.ws.sent.filter((m) => m.type === 'proposal').length, 1, 'X passes on the real proposal only');
    assert.deepEqual(x.peers.attacker.ws.closed, [4008], 'the attacker, not an honest peer, is disconnected');

    const y = node(gate());
    y.peers.attacker.deliver('proposal', nested(real, 1));
    y.peers.proposer.deliver('proposal', real);
    assert.equal(y.got.length, 1, 'Y still takes the real proposal');
    assert.deepEqual(y.peers.proposer.ws.closed, []);
    assert.equal(y.dropped.length, 0);
  });

  it('every field is checked strictly before anything is built from it, for proposals and votes', () => {
    const { v, gate } = oneValidator();
    const g = gate();
    const real = proposalFrom(v, 5, 0, H);
    const bad: Array<[string, unknown]> = [
      ['block hash in upper case', { ...real, blockHash: H.toUpperCase() }],
      ['account id wrapped in an array', { ...real, proposerAccountId: [real.proposerAccountId] }],
      ['key wrapped in an array', { ...real, proposerPublicKey: [real.proposerPublicKey] }],
      ['signature wrapped in an array', { ...real, signature: [real.signature] }],
      ['timestamp as text', { ...real, timestamp: String(real.timestamp) }],
      ['fractional timestamp', { ...real, timestamp: real.timestamp + 0.5 }],
      ['an extra field', { ...real, note: 'hi' }],
    ];
    for (const [label, p] of bad) {
      assert.notEqual(proposalShapeProblem(p), null, label);
      const verdict = g.check('proposal', JSON.parse(JSON.stringify(p)));
      assert.equal(verdict.ok, false, label);
      assert.equal(!verdict.ok && verdict.invalid, true, `${label}: provably malformed`);
    }
    assert.equal(g.check('proposal', real).ok, true, 'none of them poisoned the real one');

    const vote = voteFrom(v, 'prevote', 5, 0, H);
    for (const copy of [{ ...vote, blockHash: [H] }, { ...vote, note: 'hi' }, { ...vote, validatorAccountId: [vote.validatorAccountId] }]) {
      const verdict = g.check('prevote', JSON.parse(JSON.stringify(copy)));
      assert.equal(verdict.ok, false);
    }
    const ok = g.check('prevote', vote);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.ok && (ok.message as Vote), vote);
  });

  it('a verdict remembered from an earlier copy never counts against a later sender', () => {
    const { v, gate } = oneValidator();
    const g = gate();
    const forged = { ...voteFrom(v, 'prevote', 5, 0, null), signature: '11'.repeat(64) };
    const first = g.check('prevote', forged);
    assert.equal(!first.ok && first.invalid, true, 'checked now: provably invalid');
    const again = g.check('prevote', forged);
    assert.equal(again.ok, false);
    assert.equal(!again.ok && again.invalid, false, 'remembered: refused without a strike');

    // So a relay that passes the same copy on 25 times is not disconnected for it.
    const y = node(gate());
    for (let i = 0; i < 25; i++) y.peers.relay.deliver('prevote', forged);
    assert.deepEqual(y.peers.relay.ws.closed, []);
  });
});

describe("an honest relay does not pay for a faulty validator's excess (item 11)", () => {
  it("votes past a signer's budget give the relay its token back, so its other votes still pass", () => {
    const a = makeValidator('validator-1');
    const b = makeValidator('validator-2');
    const { db, set } = freshValidatorDb(a);
    addValidator(db, b);
    const gate = new ConsensusGossipGate({ validatorSet: set, currentHeight: () => 5, currentRound: () => 0 });
    // The relay may send 5 prevotes; validator-1 may sign 3.
    const y = node(gate, {
      peers: ['relay', 'other'],
      gossipRates: { prevote: { burst: 5, perSec: 0 } },
      signerRates: { prevote: { burst: 3, perSec: 0 } },
    });
    for (let round = 0; round < 12; round++) y.peers.relay.deliver('prevote', voteFrom(a, 'prevote', 5, round, null));
    y.peers.relay.deliver('prevote', voteFrom(b, 'prevote', 5, 0, null));
    const from = (y.got as Vote[]).map((x) => x.validatorAccountId);
    assert.deepEqual(from, [a.accountId, a.accountId, a.accountId, b.accountId], "validator-2's vote still passes the relay");
  });
});
