// Ed25519 verification under the strict RFC 8032 rules, everywhere.
//
// @noble/curves verifies Ed25519 under ZIP-215 by default. That accepts a
// point encoded with its y coordinate at or above the field prime (a second
// spelling of the same point, for the few points where one exists) and public
// keys of small order. With a small-order key, R the identity point and S
// zero, a "signature" verifies for every message: anyone could sign votes,
// proposals or handshakes for a validator registered with such a key. And a
// second accepted spelling of a key or signature is the same malleability
// core/hex.ts closes for hex text: different bytes for the same signed
// content slip past de-duplication, first-copy rules and caches keyed on the
// signature bytes.
//
// Strict mode (zip215: false) accepts only canonical encodings (y below the
// prime) and refuses small-order public keys. Signatures made by @noble's own
// ed25519.sign (every node's signer) are always canonical, so they verify as
// before (tests/ed25519-strict.test.ts). S at or above the group order is
// refused in both modes.
//
// Every Ed25519 verifier in the node goes through verifyEd25519: votes,
// proposals (and so commit certificates and double-sign evidence, which are
// made of votes), node messages and handshakes, and VRF proofs.

import { ed25519 } from '@noble/curves/ed25519.js';

/** Does `signature` (64 bytes) sign `message` under `publicKey` (32 bytes), by RFC 8032's strict rules? Never throws. */
export function verifyEd25519(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}
