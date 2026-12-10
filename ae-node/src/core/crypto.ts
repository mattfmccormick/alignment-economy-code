import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { createHash } from 'node:crypto';
import { canonicalHexToBytes } from './hex.js';
import { UNSET_CHAIN_DOMAIN, type ChainDomain } from './chain-domain.js';

export interface KeyPair {
  publicKey: string;   // hex-encoded ML-DSA-65 public key (1952 bytes)
  privateKey: string;  // hex-encoded ML-DSA-65 secret key (4032 bytes)
}

export function generateKeyPair(): KeyPair {
  const kp = ml_dsa65.keygen();
  return {
    publicKey: Buffer.from(kp.publicKey).toString('hex'),
    privateKey: Buffer.from(kp.secretKey).toString('hex'),
  };
}

export function deriveAccountId(publicKeyHex: string): string {
  const hash = sha256(Buffer.from(publicKeyHex, 'hex'));
  return hash.slice(0, 40); // first 20 bytes = 40 hex chars
}

export function sign(data: Uint8Array, privateKeyHex: string): string {
  const secretKey = Buffer.from(privateKeyHex, 'hex');
  const sig = ml_dsa65.sign(data, secretKey);
  return Buffer.from(sig).toString('hex');
}

/** ML-DSA-65 sizes in bytes (FIPS 204). Hex is twice as long. */
export const ML_DSA65_PUBLIC_KEY_BYTES = 1952;
const ML_DSA65_SIGNATURE_BYTES = 3309;

/**
 * Verify an ML-DSA-65 signature. The signature and the key must each be
 * lower-case hex of exactly their length (core/hex.ts): one accepted spelling
 * per signature, so a copy with an extra character or a different case, which
 * decodes to the same bytes, is refused instead of verifying under a new id.
 */
export function verify(
  data: Uint8Array,
  signatureHex: string,
  publicKeyHex: string,
): boolean {
  try {
    const sig = canonicalHexToBytes(signatureHex, ML_DSA65_SIGNATURE_BYTES);
    const pubKey = canonicalHexToBytes(publicKeyHex, ML_DSA65_PUBLIC_KEY_BYTES);
    if (!sig || !pubKey) return false;
    return ml_dsa65.verify(sig, data, pubKey);
  } catch {
    return false;
  }
}

export function sha256(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

// ── Transaction signatures ────────────────────────────────────────────
//
// The bytes a payment's signature covers:
//
//   ae-tx-v3 \n <networkId> \n <genesisHash> \n <JSON of the payload> \n <timestamp>
//
// The prefix keeps a payment signature from ever verifying as any other kind
// of signed message (a signed API request, a vouch). The network id and the
// genesis block hash (both from GET /api/v1/status, core/chain-domain.ts) keep
// a payment signed on one chain from being valid on any other: a test network,
// a chain restarted from a stopped one (same people, new genesis), or a fresh
// chain that reused a network id. ae-tx-v2 named only the network id; the
// first format named nothing, so a testnet payment replayed cleanly on mainnet.
//
// The default domain ('ae-local' with no genesis) is what a database that was
// never told its network and has no block 0 reports (unit tests, hand-built
// apps), so callers that pass none sign and verify consistently there. A
// running node always verifies against its real network id and genesis hash.

function transactionMessage(payload: object, timestamp: number, domain: ChainDomain): Uint8Array {
  return new TextEncoder().encode(
    `ae-tx-v3\n${domain.networkId}\n${domain.genesisHash}\n${JSON.stringify(payload)}\n${timestamp.toString()}`,
  );
}

export function signTransactionPayload(
  payload: object,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain = UNSET_CHAIN_DOMAIN,
): string {
  return sign(transactionMessage(payload, timestamp, domain), privateKeyHex);
}

// No default domain on the verifying side: a verifier that forgot to pass one
// would silently check against the wrong chain. The node always passes
// chainDomain(db).
export function verifyTransactionPayload(
  payload: object,
  timestamp: number,
  signatureHex: string,
  publicKeyHex: string,
  domain: ChainDomain,
): boolean {
  if (/[\r\n]/.test(domain.networkId) || /[\r\n]/.test(domain.genesisHash)) return false;
  return verify(transactionMessage(payload, timestamp, domain), signatureHex, publicKeyHex);
}

// ── The old untagged format ───────────────────────────────────────────
//
// JSON + timestamp, with no domain prefix and no network id. Nothing in the
// node verifies this format any more: payments are ae-tx-v3 (above), signed
// requests ae-request-v3 (request-signing.ts), inheritance claims
// ae-inheritance-claim-v2 (inheritance.ts). The signer stays only so tests can
// build an old-format signature and prove every verifier refuses it.
export function signPayload(payload: object, timestamp: number, privateKeyHex: string): string {
  return sign(new TextEncoder().encode(JSON.stringify(payload) + timestamp.toString()), privateKeyHex);
}
