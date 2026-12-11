// ECVRF-EDWARDS25519-SHA512-TAI: the verifiable random function of RFC 9381
// (Section 5, cipher suite 0x03), on the edwards25519 point arithmetic of
// @noble/curves. Proven against the RFC's published test vectors
// (tests/ecvrf.test.ts).
//
// Why this and not a signature: an Ed25519 signer picks its nonce, so one key
// can make many valid signatures over the same message and keep whichever
// hashes best. An ECVRF proof is unique: for one public key and one input
// there is exactly one output (beta) that verifies, so whoever holds the key
// can compute it early but cannot choose it. The chain uses it as the block
// seed (core/block-vrf.ts), and the court draws juries from it.
//
// Keys are ordinary Ed25519 keys (RFC 8032 key generation): a validator's
// registered vrfPublicKey is the public key of the 32-byte secret in its key
// file. Public keys are checked with ECVRF_validate_key (no small-order keys),
// which is what makes the output unique even for a key built to cheat. Points
// (the key and Gamma) decode under the strict RFC 8032 rules the node's
// Ed25519 signatures use (core/ed25519-strict.ts): a y coordinate at or above
// the field prime is refused, so a proof has one accepted spelling.

import { ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { canonicalHexToBytes } from '../hex.js';

const Point = ed25519.Point;
type EdPoint = InstanceType<typeof Point>;

const SUITE = 0x03;
const Q = Point.CURVE().n;
const C_LEN = 16;
const Q_LEN = 32;
const PT_LEN = 32;
/** Proof length in bytes: Gamma (32), c (16), s (32). */
export const ECVRF_PROOF_BYTES = PT_LEN + C_LEN + Q_LEN;
/** Output (beta) length in bytes. */
export const ECVRF_OUTPUT_BYTES = 64;

function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function leToInt(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
  return n;
}

function intToLe(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let v = n;
  for (let i = 0; i < len; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

const mod = (a: bigint, m: bigint): bigint => ((a % m) + m) % m;

/** string_to_point with RFC 8032 decoding (no non-canonical encodings), or null. */
function decodePoint(bytes: Uint8Array): EdPoint | null {
  if (bytes.length !== PT_LEN) return null;
  try {
    return Point.fromBytes(bytes, false);
  } catch {
    return null;
  }
}

/** Scalar multiplication that also accepts 0 (verification may meet it). */
function mul(p: EdPoint, k: bigint): EdPoint {
  const s = mod(k, Q);
  return s === 0n ? Point.ZERO : p.multiply(s);
}

/** RFC 8032 key expansion: the secret scalar x and the nonce prefix. */
function expandSecret(sk: Uint8Array): { x: bigint; prefix: Uint8Array } {
  const h = sha512(sk);
  const a = h.slice(0, 32);
  a[0] &= 248;
  a[31] &= 127;
  a[31] |= 64;
  return { x: leToInt(a), prefix: h.slice(32, 64) };
}

/** Section 5.4.1.1: try-and-increment hash to the curve, salted with the public key's bytes. */
function encodeToCurve(pk: Uint8Array, alpha: Uint8Array): EdPoint {
  for (let ctr = 0; ctr < 256; ctr++) {
    const hash = sha512(concat(Uint8Array.of(SUITE, 0x01), pk, alpha, Uint8Array.of(ctr, 0x00)));
    const p = decodePoint(hash.slice(0, PT_LEN));
    if (!p) continue;
    const h = p.clearCofactor();
    if (h.is0()) continue;
    return h;
  }
  throw new Error('ECVRF encode_to_curve: no point found');
}

/** Section 5.4.3. */
function challenge(points: EdPoint[]): bigint {
  const str = concat(Uint8Array.of(SUITE, 0x02), ...points.map((p) => p.toBytes()), Uint8Array.of(0x00));
  return leToInt(sha512(str).slice(0, C_LEN));
}

function proofToHashOf(gamma: EdPoint): Uint8Array {
  return sha512(concat(Uint8Array.of(SUITE, 0x03), gamma.clearCofactor().toBytes(), Uint8Array.of(0x00)));
}

function decodeProof(pi: Uint8Array): { gamma: EdPoint; c: bigint; s: bigint } | null {
  if (pi.length !== ECVRF_PROOF_BYTES) return null;
  const gamma = decodePoint(pi.slice(0, PT_LEN));
  if (!gamma) return null;
  const c = leToInt(pi.slice(PT_LEN, PT_LEN + C_LEN));
  const s = leToInt(pi.slice(PT_LEN + C_LEN));
  if (s >= Q) return null;
  return { gamma, c, s };
}

/**
 * Why a registered VRF public key is unusable, or null when it is fine: 64
 * lower-case hex characters, a point under strict RFC 8032 decoding, not of
 * small order (Section 5.4.5, ECVRF_validate_key), and in the prime-order
 * subgroup (no torsion part; stricter than the RFC, and every key made by
 * RFC 8032 key generation passes). Checked wherever a key enters the chain
 * (validator registration, genesis, continuation): a key that fails could
 * never prove a block, so every block its validator proposed would get NIL,
 * and a chain whose only validator held one would stop for good.
 */
export function vrfPublicKeyProblem(hex: unknown): string | null {
  const bytes = typeof hex === 'string' ? canonicalHexToBytes(hex, PT_LEN) : null;
  if (!bytes) return 'vrfPublicKey must be 32 bytes as 64 lower-case hex characters';
  const Y = decodePoint(bytes);
  if (!Y) return 'vrfPublicKey is not a valid Ed25519 public key (it does not decode to a curve point)';
  if (Y.clearCofactor().is0()) return 'vrfPublicKey is a small-order point, which cannot be a VRF key';
  if (!Y.isTorsionFree()) return 'vrfPublicKey is not a key Ed25519 key generation makes (it has a torsion component)';
  return null;
}

/** The public key (RFC 8032) of a 32-byte secret. */
export function ecvrfPublicKey(sk: Uint8Array): Uint8Array {
  if (sk.length !== 32) throw new Error('ECVRF secret key must be 32 bytes');
  return Point.BASE.multiply(mod(expandSecret(sk).x, Q)).toBytes();
}

/** Section 5.1: the proof for `alpha` under secret `sk` (80 bytes). Deterministic. */
export function ecvrfProve(sk: Uint8Array, alpha: Uint8Array): Uint8Array {
  if (sk.length !== 32) throw new Error('ECVRF secret key must be 32 bytes');
  const { x, prefix } = expandSecret(sk);
  const xq = mod(x, Q);
  const Y = Point.BASE.multiply(xq);
  const pk = Y.toBytes();
  const H = encodeToCurve(pk, alpha);
  const hString = H.toBytes();
  const gamma = H.multiply(xq);
  const k = mod(leToInt(sha512(concat(prefix, hString))), Q);
  const c = challenge([Y, H, gamma, mul(Point.BASE, k), mul(H, k)]);
  const s = mod(k + c * xq, Q);
  return concat(gamma.toBytes(), intToLe(c, C_LEN), intToLe(s, Q_LEN));
}

/** Section 5.2: the output (beta, 64 bytes) of a well-formed proof, or null. Does not check the proof. */
export function ecvrfProofToHash(pi: Uint8Array): Uint8Array | null {
  const d = decodeProof(pi);
  return d ? proofToHashOf(d.gamma) : null;
}

/**
 * Section 5.3 with key validation: the output (beta) when `pi` is the proof of
 * `alpha` under public key `pk`, else null.
 */
export function ecvrfVerify(pk: Uint8Array, alpha: Uint8Array, pi: Uint8Array): Uint8Array | null {
  const Y = decodePoint(pk);
  if (!Y) return null;
  // Section 5.4.5: a small-order key could make many outputs verify.
  if (Y.clearCofactor().is0()) return null;
  const d = decodeProof(pi);
  if (!d) return null;
  const H = encodeToCurve(pk, alpha);
  const U = mul(Point.BASE, d.s).subtract(mul(Y, d.c));
  const V = mul(H, d.s).subtract(mul(d.gamma, d.c));
  if (challenge([Y, H, d.gamma, U, V]) !== d.c) return null;
  return proofToHashOf(d.gamma);
}
