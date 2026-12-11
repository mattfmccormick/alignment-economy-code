// ECVRF-EDWARDS25519-SHA512-TAI (RFC 9381, suite 0x03): the verifiable random
// function every block's seed comes from (core/consensus/ecvrf.ts,
// core/consensus/block-vrf.ts). Checked against the RFC's own test vectors
// (Appendix B.3, examples 16 to 18), then against the ways a proof can be bad.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import {
  ECVRF_OUTPUT_BYTES,
  ECVRF_PROOF_BYTES,
  ecvrfProofToHash,
  ecvrfProve,
  ecvrfPublicKey,
  ecvrfVerify,
} from '../src/core/consensus/ecvrf.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';

const VECTORS = [
  {
    name: 'example 16 (empty alpha)',
    sk: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
    pk: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    alpha: '',
    pi: '8657106690b5526245a92b003bb079ccd1a92130477671f6fc01ad16f26f723f26f8a57ccaed74ee1b190bed1f479d9727d2d0f9b005a6e456a35d4fb0daab1268a1b0db10836d9826a528ca76567805',
    beta: '90cf1df3b703cce59e2a35b925d411164068269d7b2d29f3301c03dd757876ff66b71dda49d2de59d03450451af026798e8f81cd2e333de5cdf4f3e140fdd8ae',
  },
  {
    name: 'example 17 (one byte)',
    sk: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
    pk: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
    alpha: '72',
    pi: 'f3141cd382dc42909d19ec5110469e4feae18300e94f304590abdced48aed5933bf0864a62558b3ed7f2fea45c92a465301b3bbf5e3e54ddf2d935be3b67926da3ef39226bbc355bdc9850112c8f4b02',
    beta: 'eb4440665d3891d668e7e0fcaf587f1b4bd7fbfe99d0eb2211ccec90496310eb5e33821bc613efb94db5e5b54c70a848a0bef4553a41befc57663b56373a5031',
  },
  {
    name: 'example 18 (two bytes)',
    sk: 'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
    pk: 'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025',
    alpha: 'af82',
    pi: '9bc0f79119cc5604bf02d23b4caede71393cedfbb191434dd016d30177ccbf8096bb474e53895c362d8628ee9f9ea3c0e52c7a5c691b6c18c9979866568add7a2d41b00b05081ed0f58ee5e31b3a970e',
    beta: '645427e5d00c62a23fb703732fa5d892940935942101e456ecca7bb217c61c452118fec1219202a0edcf038bb6373241578be7217ba85a2687f7a0310b2df19f',
  },
];

describe('ECVRF matches the RFC 9381 test vectors', () => {
  for (const v of VECTORS) {
    it(v.name, () => {
      const sk = hexToBytes(v.sk);
      const alpha = hexToBytes(v.alpha);
      assert.equal(bytesToHex(ecvrfPublicKey(sk)), v.pk);
      const pi = ecvrfProve(sk, alpha);
      assert.equal(pi.length, ECVRF_PROOF_BYTES);
      assert.equal(bytesToHex(pi), v.pi);
      assert.equal(bytesToHex(ecvrfProofToHash(pi)!), v.beta);
      const beta = ecvrfVerify(hexToBytes(v.pk), alpha, pi);
      assert.ok(beta);
      assert.equal(beta.length, ECVRF_OUTPUT_BYTES);
      assert.equal(bytesToHex(beta), v.beta);
    });
  }

  it('a validator VRF key pair (Ed25519VrfProvider) is an ECVRF key pair', () => {
    const kp = Ed25519VrfProvider.generateKeyPair();
    assert.equal(bytesToHex(ecvrfPublicKey(hexToBytes(kp.secretKey))), kp.publicKey);
    const alpha = new TextEncoder().encode('block 7');
    assert.ok(ecvrfVerify(hexToBytes(kp.publicKey), alpha, ecvrfProve(hexToBytes(kp.secretKey), alpha)));
  });
});

describe('ECVRF refuses bad proofs', () => {
  const v = VECTORS[1];
  const pk = hexToBytes(v.pk);
  const alpha = hexToBytes(v.alpha);
  const pi = hexToBytes(v.pi);

  it('a proof under another key, or for another input', () => {
    assert.equal(ecvrfVerify(hexToBytes(VECTORS[0].pk), alpha, pi), null);
    assert.equal(ecvrfVerify(pk, hexToBytes('73'), pi), null);
    assert.equal(ecvrfVerify(pk, new Uint8Array(0), pi), null);
  });

  it('any changed byte of the proof (gamma, c or s)', () => {
    for (const at of [0, 31, 32, 47, 48, 79]) {
      const bad = pi.slice();
      bad[at] ^= 0x01;
      assert.equal(ecvrfVerify(pk, alpha, bad), null, `byte ${at}`);
    }
  });

  it('a proof of the wrong length', () => {
    assert.equal(ecvrfVerify(pk, alpha, pi.slice(0, 79)), null);
    assert.equal(ecvrfVerify(pk, alpha, new Uint8Array([...pi, 0])), null);
    assert.equal(ecvrfProofToHash(pi.slice(0, 79)), null);
  });

  it('s at or above the group order (a second spelling of the same proof)', () => {
    // q = 2^252 + 27742317777372353535851937790883648493, little-endian.
    const q = hexToBytes('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010');
    const bad = pi.slice();
    bad.set(q, 48);
    assert.equal(ecvrfVerify(pk, alpha, bad), null);
    assert.equal(ecvrfProofToHash(bad), null);
  });

  it('a point spelled with y at or above the field prime (strict RFC 8032 decoding, as core/ed25519-strict.ts)', () => {
    // The identity point (y = 1) spelled canonically, and as y = p + 1.
    const canonical = new Uint8Array(32);
    canonical[0] = 1;
    const respelled = hexToBytes('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f');
    const proofWith = (gamma: Uint8Array) => new Uint8Array([...gamma, ...new Uint8Array(48)]);
    assert.ok(ecvrfProofToHash(proofWith(canonical)), 'the canonical spelling decodes');
    assert.equal(ecvrfProofToHash(proofWith(respelled)), null, 'the second spelling does not');
    assert.equal(ecvrfVerify(respelled, alpha, pi), null);
  });

  it('a public key that is not a point, or has small order', () => {
    // y = 2 is not on the curve.
    const notAPoint = new Uint8Array(32);
    notAPoint[0] = 2;
    assert.equal(ecvrfVerify(notAPoint, alpha, pi), null);
    // The identity (y = 1) has order 1: every proof against it would "verify" for many outputs.
    const identity = new Uint8Array(32);
    identity[0] = 1;
    assert.equal(ecvrfVerify(identity, alpha, pi), null);
    assert.equal(ecvrfVerify(pk.slice(0, 31), alpha, pi), null);
  });

  it('proving is deterministic, and only the key holder can make the proof that verifies', () => {
    const sk = hexToBytes(v.sk);
    assert.deepEqual(ecvrfProve(sk, alpha), ecvrfProve(sk, alpha));
    const other = Ed25519VrfProvider.generateKeyPair();
    assert.equal(ecvrfVerify(pk, alpha, ecvrfProve(hexToBytes(other.secretKey), alpha)), null);
  });
});
