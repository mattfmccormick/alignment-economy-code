import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { createHash, createHmac } from 'node:crypto';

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

export function verify(
  data: Uint8Array,
  signatureHex: string,
  publicKeyHex: string,
): boolean {
  try {
    const sig = Buffer.from(signatureHex, 'hex');
    const pubKey = Buffer.from(publicKeyHex, 'hex');
    return ml_dsa65.verify(sig, data, pubKey);
  } catch {
    return false;
  }
}

export function sha256(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hmacSha256(key: Buffer | string, data: Buffer | string): string {
  return createHmac('sha256', key).update(data).digest('hex');
}

// ── Transaction signatures ────────────────────────────────────────────
//
// The bytes a payment's signature covers:
//
//   ae-tx-v2 \n <networkId> \n <JSON of the payload> \n <timestamp>
//
// The prefix keeps a payment signature from ever verifying as any other kind
// of signed message (a signed API request, a vouch), and the network id keeps
// a payment signed on a test network from being valid on the real one. The old
// format was just JSON + timestamp, so the same key's testnet payment replayed
// cleanly on mainnet.
//
// DEFAULT_NETWORK_ID ('ae-local') is what a database that was never told its
// network uses (unit tests, hand-built apps), so callers that do not pass a
// network id sign and verify consistently with each other there. A running
// node always verifies against its real genesis network id.
const DEFAULT_TX_NETWORK_ID = 'ae-local';

function transactionMessage(payload: object, timestamp: number, networkId: string): Uint8Array {
  return new TextEncoder().encode(
    `ae-tx-v2\n${networkId}\n${JSON.stringify(payload)}\n${timestamp.toString()}`,
  );
}

export function signTransactionPayload(
  payload: object,
  timestamp: number,
  privateKeyHex: string,
  networkId: string = DEFAULT_TX_NETWORK_ID,
): string {
  return sign(transactionMessage(payload, timestamp, networkId), privateKeyHex);
}

// No default network id on the verifying side: a verifier that forgot to pass
// one would silently check against the wrong network. The node always passes
// getNetworkId(db).
export function verifyTransactionPayload(
  payload: object,
  timestamp: number,
  signatureHex: string,
  publicKeyHex: string,
  networkId: string,
): boolean {
  return verify(transactionMessage(payload, timestamp, networkId), signatureHex, publicKeyHex);
}

// ── Generic signed messages ───────────────────────────────────────────
//
// JSON + timestamp, with no domain prefix. Still used for things that are not
// payments (inheritance claims). Payments must use the transaction functions
// above, which the node now requires.
export function signPayload(payload: object, timestamp: number, privateKeyHex: string): string {
  return sign(new TextEncoder().encode(JSON.stringify(payload) + timestamp.toString()), privateKeyHex);
}

export function verifyPayload(
  payload: object,
  timestamp: number,
  signatureHex: string,
  publicKeyHex: string,
): boolean {
  return verify(new TextEncoder().encode(JSON.stringify(payload) + timestamp.toString()), signatureHex, publicKeyHex);
}
