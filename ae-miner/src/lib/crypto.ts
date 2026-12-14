import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ─── Which chain an operation is for ────────────────────────────────────
//
// Every operation that rides a block (vouches, miner sign-ups, verification
// requests and scores, tags) is signed over the chain's network id AND its
// genesis block hash, then the op's own canonical bytes:
//   ae-chain-op-v1 \n networkId \n genesisHash \n canonical
// Both come from GET /status (api.getChainDomain). Without them an op signed
// for a test chain worked, letter for letter, on the real one. Must match
// ae-node core/chain-domain.ts exactly.
export interface ChainDomain {
  networkId: string;
  genesisHash: string;
}

export function chainOpSigningString(domain: ChainDomain, canonical: string): string {
  return `ae-chain-op-v1\n${domain.networkId}\n${domain.genesisHash}\n${canonical}`;
}

function signOp(domain: ChainDomain, canonical: string, privateKeyHex: string): string {
  return bytesToHex(ml_dsa65.sign(new TextEncoder().encode(chainOpSigningString(domain, canonical)), hexToBytes(privateKeyHex)));
}

// API requests are signed in request-signing.ts (ae-request-v3, with the
// network id, the genesis hash and a nonce). The old untagged "JSON + timestamp" signer is gone:
// a signature in that shape could be lifted from one route and replayed on
// another.

export function signMinerRegister(
  accountId: string,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): { type: 'miner_register'; accountId: string; timestamp: number; signature: string } {
  const canonical = `miner_register|${accountId}|${timestamp}`;
  const signature = signOp(domain, canonical, privateKeyHex);
  return { type: 'miner_register', accountId, timestamp, signature };
}

/** A computer's agreement to work for an account, from the node on it (ae-node validator-change.ts SeatConsent). */
export interface SeatConsent {
  nodePublicKey: string;
  vrfPublicKey: string;
  timestamp: number;
  nodeSignature: string;
  vrfProof: string;
}

/**
 * The owner's half of enrolling a computer. Canonical bytes must match ae-node
 * core/consensus/validator-change.ts canonicalBytesFor exactly.
 */
export function signSeatEnroll(
  accountId: string,
  consent: SeatConsent,
  privateKeyHex: string,
  domain: ChainDomain,
): SeatConsent & { type: 'enroll'; accountId: string; signature: string } {
  const { nodePublicKey, vrfPublicKey, timestamp, nodeSignature, vrfProof } = consent;
  const canonical = `seat-enroll|${accountId}|${nodePublicKey}|${vrfPublicKey}|${timestamp}`;
  return { type: 'enroll', accountId, nodePublicKey, vrfPublicKey, timestamp, nodeSignature, vrfProof, signature: signOp(domain, canonical, privateKeyHex) };
}

// A signed panel_score operation (a miner scores an open verification panel).
// Canonical bytes must match ae-node canonicalBytesFor exactly.
export function signPanelScore(
  accountId: string,
  panelId: string,
  score: number,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): { type: 'panel_score'; accountId: string; panelId: string; score: number; timestamp: number; signature: string } {
  const canonical = `panel_score|${accountId}|${panelId}|${score}|${timestamp}`;
  const signature = signOp(domain, canonical, privateKeyHex);
  return { type: 'panel_score', accountId, panelId, score, timestamp, signature };
}

// Vouch signing lives in the wallet (ae-app). People vouch; miners verify.

export function newMnemonic(): string {
  return generateMnemonic(wordlist, 128);
}

export function isValidMnemonic(phrase: string): boolean {
  return validateMnemonic(phrase.trim(), wordlist);
}

export function mnemonicToKeypair(phrase: string): { publicKey: string; privateKey: string } {
  const seed64 = mnemonicToSeedSync(phrase.trim(), '');
  const seed32 = seed64.slice(0, 32);
  const kp = ml_dsa65.keygen(seed32);
  return {
    publicKey: bytesToHex(kp.publicKey),
    privateKey: bytesToHex(kp.secretKey),
  };
}

export { hexToBytes, bytesToHex };
