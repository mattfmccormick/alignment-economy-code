// Ed25519 is verified under RFC 8032's strict rules (wave 5 leftovers, item 12).
//
// @noble/curves verifies Ed25519 under ZIP-215 unless told otherwise, and no
// call told it otherwise. ZIP-215 accepts a second (non-canonical) spelling
// of some points and small-order public keys; with the identity point as the
// key, the identity as R and S zero, a "signature" verifies for every
// message. Now every verifier (votes, proposals, and so certificates and
// evidence; node messages and handshakes; VRF proofs) uses
// core/ed25519-strict.ts, which passes zip215: false. Signatures @noble's own
// signer makes still verify.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { randomBytes } from 'node:crypto';

import { verifyEd25519 } from '../src/core/ed25519-strict.js';
import { signVote, verifyVote, type Vote } from '../src/core/consensus/votes.js';
import { signProposal, verifyProposal, type Proposal } from '../src/core/consensus/proposal.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { createMessage, parseMessage } from '../src/network/messages.js';
import { generateNodeIdentity, signNodeMessage, verifyNodeMessage } from '../src/network/node-identity.js';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

// The identity point, canonically (y = 1) and non-canonically (y = p + 1,
// p = 2^255 - 19, little-endian). Both are of small order.
const IDENTITY = '01' + '00'.repeat(31);
const IDENTITY_NONCANONICAL = 'ee' + 'ff'.repeat(30) + '7f';
const S_ZERO = '00'.repeat(32);

/** Key and signature pairs that verify for ANY message under ZIP-215. */
const FORGERIES: Array<[string, string, string]> = [
  ['small-order key, identity R', IDENTITY, IDENTITY + S_ZERO],
  ['small-order key, R spelled non-canonically', IDENTITY, IDENTITY_NONCANONICAL + S_ZERO],
  ['small-order key spelled non-canonically', IDENTITY_NONCANONICAL, IDENTITY + S_ZERO],
];

describe('Ed25519 verification is strict', () => {
  it('signatures made by @noble always verify', () => {
    for (let i = 0; i < 300; i++) {
      const sk = ed25519.utils.randomSecretKey();
      const pk = ed25519.getPublicKey(sk);
      const msg = randomBytes(i % 97);
      const sig = ed25519.sign(msg, sk);
      assert.equal(verifyEd25519(sig, msg, pk), true, `sample ${i}`);
      const other = Uint8Array.from(msg);
      if (other.length > 0) {
        other[0] ^= 1;
        assert.equal(verifyEd25519(sig, other, pk), false, `sample ${i}, message changed`);
      }
    }
  });

  it('the forgeries ZIP-215 accepts for any message are refused', () => {
    const msg = new TextEncoder().encode('any message at all');
    for (const [label, pk, sig] of FORGERIES) {
      const pkb = Buffer.from(pk, 'hex');
      const sigb = Buffer.from(sig, 'hex');
      assert.equal(ed25519.verify(sigb, msg, pkb), true, `${label}: the library default accepts it`);
      assert.equal(verifyEd25519(sigb, msg, pkb), false, `${label}: refused`);
    }
  });

  it('votes and proposals: honest ones verify, forged ones for a small-order key do not', () => {
    const id = generateNodeIdentity();
    const now = Math.floor(Date.now() / 1000);
    const vote = signVote({
      kind: 'prevote',
      height: 5,
      round: 0,
      blockHash: 'ab'.repeat(32),
      validatorAccountId: 'validator-1',
      validatorPublicKey: id.publicKey,
      validatorSecretKey: id.secretKey,
    });
    assert.equal(verifyVote(vote, { nowSec: now }), true);
    const proposal = signProposal({
      height: 5,
      round: 0,
      blockHash: 'ab'.repeat(32),
      proposerAccountId: 'validator-1',
      proposerPublicKey: id.publicKey,
      proposerSecretKey: id.secretKey,
    });
    assert.equal(verifyProposal(proposal, { nowSec: now }), true);

    for (const [label, pk, sig] of FORGERIES) {
      if (pk !== IDENTITY) continue; // the hex check already refuses the non-canonical key text
      const forgedVote: Vote = { ...vote, validatorPublicKey: pk, signature: sig };
      assert.equal(verifyVote(forgedVote, { nowSec: now }), false, `${label}: vote`);
      const forgedProposal: Proposal = { ...proposal, proposerPublicKey: pk, signature: sig };
      assert.equal(verifyProposal(forgedProposal, { nowSec: now }), false, `${label}: proposal`);
    }
  });

  it('node messages, wire messages and VRF proofs: same', () => {
    const id = generateNodeIdentity();
    const payload = 'hello';
    assert.equal(verifyNodeMessage(id.publicKey, payload, signNodeMessage(id.secretKey, payload)), true);
    const raw = createMessage('ping', {}, 'node-1', id);
    assert.ok(parseMessage(raw), 'an honest wire message parses');

    const vrf = new Ed25519VrfProvider();
    const keys = Ed25519VrfProvider.generateKeyPair();
    const proof = vrf.generateProof('seed', keys.secretKey);
    assert.equal(vrf.verifyProof('seed', keys.publicKey, proof.proof), true);

    for (const [label, pk, sig] of FORGERIES) {
      if (pk !== IDENTITY) continue;
      assert.equal(verifyNodeMessage(pk, payload, sig), false, `${label}: node message`);
      const forged = { ...(JSON.parse(raw) as Record<string, unknown>), publicKey: pk, signature: sig };
      assert.equal(parseMessage(JSON.stringify(forged)), null, `${label}: wire message`);
      assert.equal(vrf.verifyProof('seed', pk, sig), false, `${label}: VRF proof`);
    }
  });

  it('S at or above the group order stays refused', () => {
    const sk = ed25519.utils.randomSecretKey();
    const pk = ed25519.getPublicKey(sk);
    const msg = new TextEncoder().encode('m');
    const sig = ed25519.sign(msg, sk);
    // S + L: the same point equation, a second spelling of S.
    const L = 2n ** 252n + 27742317777372353535851937790883648493n;
    let s = 0n;
    for (let i = 31; i >= 0; i--) s = (s << 8n) | BigInt(sig[32 + i]);
    const s2 = s + L;
    const out = Uint8Array.from(sig);
    for (let i = 0; i < 32; i++) out[32 + i] = Number((s2 >> BigInt(8 * i)) & 0xffn);
    assert.equal(verifyEd25519(out, msg, pk), false);
    assert.notEqual(hex(out), hex(sig));
  });
});
