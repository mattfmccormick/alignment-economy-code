import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import type { StandingOperation, StandingOrderCancel, StandingOrderSet } from './types';

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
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

// Vouch operations (audit #4/#16). A vouch rides the chain, so the client signs
// a VouchOperation over its CANONICAL pipe-delimited bytes, byte-identical to
// ae-node's verification/vouch-operation.ts canonicalBytesFor(). Raw ML-DSA
// over the canonical string, not a JSON envelope.
export interface VouchOpCreate {
  type: 'vouch_create';
  voucherId: string;
  vouchedId: string;
  stakePercent: number;
  timestamp: number;
  signature: string;
}

export function signVouchCreate(
  voucherId: string,
  vouchedId: string,
  stakePercent: number,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): VouchOpCreate {
  const canonical = `vouch_create|${voucherId}|${vouchedId}|${stakePercent}|${timestamp}`;
  const signature = signOp(domain, canonical, privateKeyHex);
  return { type: 'vouch_create', voucherId, vouchedId, stakePercent, timestamp, signature };
}

// Taking a stake back rides the chain too. POST /miners/vouches/:id/withdraw
// wants a signed vouch_withdraw operation in payload.op, signed over the same
// pipe-joined bytes ae-node's canonicalBytesFor builds for a withdrawal.
export interface VouchOpWithdraw {
  type: 'vouch_withdraw';
  voucherId: string;
  vouchId: string;
  timestamp: number;
  signature: string;
}

export function signVouchWithdraw(
  voucherId: string,
  vouchId: string,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): VouchOpWithdraw {
  const canonical = `vouch_withdraw|${voucherId}|${vouchId}|${timestamp}`;
  const signature = signOp(domain, canonical, privateKeyHex);
  return { type: 'vouch_withdraw', voucherId, vouchId, timestamp, signature };
}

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
 * The owner's half of enrolling a computer (Mining, lib/computer.ts).
 * Canonical bytes must match ae-node core/consensus/validator-change.ts
 * canonicalBytesFor exactly.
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

// A signed panel_score operation (a miner scores an open verification panel,
// Mining, Reviews). Canonical bytes must match ae-node canonicalBytesFor exactly.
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

export interface PanelCreateOp {
  type: 'panel_create';
  accountId: string;
  evidenceHashes: string[];
  evidenceHost: string;
  timestamp: number;
  signature: string;
}

// A signed panel_create operation (the applicant requests verification of their
// own account). It commits to the sha256 of each evidence file and the address
// of the node holding them; both are empty for a request with no files.
// Canonical bytes must match ae-node canonicalBytesFor exactly: hashes sorted
// ascending, joined with commas.
export function signPanelCreate(
  accountId: string,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
  evidence: { hashes: string[]; host: string } = { hashes: [], host: '' },
): PanelCreateOp {
  const evidenceHashes = [...evidence.hashes].sort();
  const evidenceHost = evidenceHashes.length > 0 ? evidence.host : '';
  const canonical = `panel_create|${accountId}|${timestamp}|${evidenceHost}|${evidenceHashes.join(',')}`;
  const signature = signOp(domain, canonical, privateKeyHex);
  return { type: 'panel_create', accountId, evidenceHashes, evidenceHost, timestamp, signature };
}

// A signed panel_withdraw operation: the applicant takes back their own open
// review. The node holding the files deletes them once the withdrawal is on
// chain (until then miners may still be looking).
export function signPanelWithdraw(
  accountId: string,
  panelId: string,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): { type: 'panel_withdraw'; accountId: string; panelId: string; timestamp: number; signature: string } {
  const canonical = `panel_withdraw|${accountId}|${panelId}|${timestamp}`;
  const signature = signOp(domain, canonical, privateKeyHex);
  return { type: 'panel_withdraw', accountId, panelId, timestamp, signature };
}

// ─── Tagging operations (audit #16) ─────────────────────────────────────────
//
// The canonical bytes are a JSON positional array (type tag first), NOT a
// pipe-join: product/space names and categories are free text and can contain
// '|' or quotes, and the tag list is an array. This MUST match ae-node's
// tagging-operation.ts canonicalBytesFor byte-for-byte, or signatures fail to
// verify. JSON.stringify over a positional array is unambiguous and identical in
// V8 here and on the node. A cross-repo byte-match test pins it.

// Recurring transfers the network makes by itself. Byte-identical to ae-node's
// core/standing-order.ts canonicalBytesFor (standing.test.ts pins the bytes).
export function standingCanonical(op: StandingOrderSet | StandingOrderCancel): string {
  return op.type === 'standing_order_set'
    ? JSON.stringify([op.type, op.accountId, op.orderId, op.to, op.kind, op.pointType, op.amount, op.schedule, op.timestamp])
    : JSON.stringify([op.type, op.accountId, op.orderId, op.timestamp]);
}

export function signStandingOperation(op: StandingOrderSet | StandingOrderCancel, privateKeyHex: string, domain: ChainDomain): StandingOperation {
  return { ...op, signature: signOp(domain, standingCanonical(op), privateKeyHex) };
}

export interface SupportiveTagEntry { productId: string; minutesUsed: number }
export interface AmbientTagEntry { spaceId: string; minutesOccupied: number }

export function signTagProductRegister(
  accountId: string,
  name: string,
  category: string,
  manufacturerId: string | null,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): {
  type: 'product_register';
  accountId: string;
  name: string;
  category: string;
  manufacturerId: string | null;
  timestamp: number;
  signature: string;
} {
  const canonical = JSON.stringify([
    'product_register', accountId, name, category, manufacturerId ?? null, timestamp,
  ]);
  const signature = signOp(domain, canonical, privateKeyHex);
  return { type: 'product_register', accountId, name, category, manufacturerId: manufacturerId ?? null, timestamp, signature };
}

export function signTagSpaceRegister(
  accountId: string,
  name: string,
  spaceType: string,
  parentId: string | null,
  entityId: string | null,
  collectionRate: number,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): {
  type: 'space_register';
  accountId: string;
  name: string;
  spaceType: string;
  parentId: string | null;
  entityId: string | null;
  collectionRate: number;
  timestamp: number;
  signature: string;
} {
  const canonical = JSON.stringify([
    'space_register', accountId, name, spaceType, parentId ?? null, entityId ?? null, collectionRate, timestamp,
  ]);
  const signature = signOp(domain, canonical, privateKeyHex);
  return { type: 'space_register', accountId, name, spaceType, parentId: parentId ?? null, entityId: entityId ?? null, collectionRate, timestamp, signature };
}

export function signTagSupportiveSubmit(
  accountId: string,
  day: number,
  tags: SupportiveTagEntry[],
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): { type: 'supportive_tag_submit'; accountId: string; day: number; tags: SupportiveTagEntry[]; timestamp: number; signature: string } {
  const canonical = JSON.stringify([
    'supportive_tag_submit', accountId, day, tags.map((t) => [t.productId, t.minutesUsed]), timestamp,
  ]);
  const signature = signOp(domain, canonical, privateKeyHex);
  // Only the two signed fields per entry: the node refuses any other field.
  const entries = tags.map((t) => ({ productId: t.productId, minutesUsed: t.minutesUsed }));
  return { type: 'supportive_tag_submit', accountId, day, tags: entries, timestamp, signature };
}

export function signTagAmbientSubmit(
  accountId: string,
  day: number,
  tags: AmbientTagEntry[],
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): { type: 'ambient_tag_submit'; accountId: string; day: number; tags: AmbientTagEntry[]; timestamp: number; signature: string } {
  const canonical = JSON.stringify([
    'ambient_tag_submit', accountId, day, tags.map((t) => [t.spaceId, t.minutesOccupied]), timestamp,
  ]);
  const signature = signOp(domain, canonical, privateKeyHex);
  const entries = tags.map((t) => ({ spaceId: t.spaceId, minutesOccupied: t.minutesOccupied }));
  return { type: 'ambient_tag_submit', accountId, day, tags: entries, timestamp, signature };
}

// ─── Payment signatures (ae-tx-v3) ──────────────────────────────────────
//
// A payment is signed over:
//
//   "ae-tx-v3" \n networkId \n genesisHash \n JSON payload \n timestamp
//
// The tag keeps a payment signature from ever being accepted as some other
// kind of signature, and the network id and genesis hash (GET /status, see
// ChainDomain above) keep a payment signed for one chain from being replayed
// on another: a test network, or a chain restarted under the same name. The JSON is a plain
// JSON.stringify with no sorting, so the key order below is part of the
// format: it must match what the node rebuilds in core/transaction.ts.

/** The seven fields a payment signature covers, in the order they are signed. */
export interface TransactionSigningPayload {
  from: string;
  to: string;
  amount: string;
  pointType: string;
  isInPerson: boolean;
  recipientIsHuman: boolean;
  memo: string;
}

/** The exact text a payment signature covers. Exported for tests. */
export function transactionSigningString(payload: TransactionSigningPayload, timestamp: number, domain: ChainDomain): string {
  // Rebuilt field by field so a caller's object with extra keys, or keys in a
  // different order, still signs the bytes the node expects.
  const ordered = {
    from: payload.from,
    to: payload.to,
    amount: payload.amount,
    pointType: payload.pointType,
    isInPerson: payload.isInPerson,
    recipientIsHuman: payload.recipientIsHuman,
    memo: payload.memo,
  };
  return `ae-tx-v3\n${domain.networkId}\n${domain.genesisHash}\n${JSON.stringify(ordered)}\n${timestamp}`;
}

/** Sign a payment (the sender's signature, or the receiver's countersignature). */
export function signTransaction(
  payload: TransactionSigningPayload,
  timestamp: number,
  privateKeyHex: string,
  domain: ChainDomain,
): string {
  const data = new TextEncoder().encode(transactionSigningString(payload, timestamp, domain));
  return bytesToHex(ml_dsa65.sign(data, hexToBytes(privateKeyHex)));
}

/** ML-DSA-65 sizes in bytes (FIPS 204), as the node checks them (ae-node core/crypto.ts). */
export const ML_DSA65_SIGNATURE_BYTES = 3309;
const ML_DSA65_PUBLIC_KEY_BYTES = 1952;

/**
 * Check a payment signature the way the node does (ae-node core/crypto.ts
 * verifyTransactionPayload): over the same text signTransaction signs, with the
 * signature and key as lower-case hex of exactly their length. Used before the
 * wallet countersigns someone else's payment, so a changed or damaged one is
 * caught here with a plain message instead of being refused by the node.
 */
export function verifyTransaction(
  payload: TransactionSigningPayload,
  timestamp: number,
  signatureHex: string,
  publicKeyHex: string,
  domain: ChainDomain,
): boolean {
  const exactHex = (hex: string, bytes: number) => hex.length === bytes * 2 && /^[0-9a-f]*$/.test(hex);
  if (!exactHex(signatureHex, ML_DSA65_SIGNATURE_BYTES) || !exactHex(publicKeyHex, ML_DSA65_PUBLIC_KEY_BYTES)) return false;
  try {
    const data = new TextEncoder().encode(transactionSigningString(payload, timestamp, domain));
    return ml_dsa65.verify(hexToBytes(signatureHex), data, hexToBytes(publicKeyHex));
  } catch {
    return false;
  }
}

// The old untagged "JSON + timestamp" signer (signPayload) is gone from the
// wallet: payments use signTransaction above and API requests use
// request-signing.ts, each with its own tag, the network id and the genesis hash.

// ─── BIP39 mnemonic-derived keys ─────────────────────────────────────────
//
// A user's wallet boils down to a 12-word phrase. From it we deterministically
// derive a 32-byte seed (BIP39 PBKDF2), feed that to ML-DSA-65 keygen, and get
// the same publicKey/privateKey every time. Storing only the mnemonic locally
// means a user can recover their wallet on any device by typing 12 words.

/** Generate a fresh BIP39 mnemonic (12 words, 128 bits of entropy). */
export function newMnemonic(): string {
  return generateMnemonic(wordlist, 128);
}

/** Validate a user-typed mnemonic against the BIP39 wordlist + checksum. */
export function isValidMnemonic(phrase: string): boolean {
  return validateMnemonic(phrase.trim(), wordlist);
}

/** Derive the ML-DSA-65 keypair (hex-encoded) from a BIP39 mnemonic. */
export function mnemonicToKeypair(phrase: string): { publicKey: string; privateKey: string } {
  // BIP39 standard derivation: mnemonic + passphrase => 64-byte seed.
  // We use the empty passphrase (most common BIP39 setup); ML-DSA keygen
  // takes 32 bytes, so we use the first half.
  const seed64 = mnemonicToSeedSync(phrase.trim(), '');
  const seed32 = seed64.slice(0, 32);
  const kp = ml_dsa65.keygen(seed32);
  return {
    publicKey: bytesToHex(kp.publicKey),
    privateKey: bytesToHex(kp.secretKey),
  };
}

/**
 * Derive the accountId from a public key: the first 20 bytes of its SHA-256,
 * hex-encoded. Must stay byte-identical to ae-node's deriveAccountId in
 * core/crypto.ts, which is what actually assigns ids on the server.
 *
 * This exists so a 12-word recovery phrase is genuinely sufficient to restore
 * a wallet. Before it, the accountId was only ever computed server-side and
 * read back off the create-account response, so recovery demanded the phrase
 * AND a 40-character hex id the user had no reason to have written down.
 * Handing someone twelve words, calling them a recovery phrase, and then
 * requiring a second secret to use them is a data-loss trap: the phrase alone
 * is what every wallet in the world teaches people to keep.
 *
 * The derivation is deterministic and offline, so recovery needs no server
 * lookup and no by-public-key endpoint.
 */
export function deriveAccountId(publicKeyHex: string): string {
  return bytesToHex(sha256(hexToBytes(publicKeyHex)).slice(0, 20));
}

export { hexToBytes, bytesToHex };
