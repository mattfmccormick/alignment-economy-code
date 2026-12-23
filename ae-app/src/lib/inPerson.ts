// Paying someone in person (docs/proof-of-human-plan.md, package 2).
//
// An in-person payment is evidence that two real people met: the payer signs
// it, and the receiver countersigns the same payment on their own device. The
// node accepts one only with both signatures (ae-node core/transaction.ts,
// processTransaction and replayTransaction): the receiver's countersignature
// is checked with the receiver's public key over the same payload and
// timestamp the payer signed. Nothing about how blocks apply changes here.
//
// How it travels, and why this way:
//
//   1. The payer's wallet signs the payment with isInPerson set and shows it
//      as a payment code (a QR code and the same thing as text). It does NOT
//      send it to the node: without the countersignature the node refuses it.
//   2. The receiver's wallet reads the code, checks it (for this account, this
//      network, still fresh, not changed, not already used), shows who pays
//      how much, and on Confirm countersigns and submits the whole payment to
//      the receiver's own node.
//   3. The node gossips it like any payment; the payer sees it arrive.
//
//   POST /transactions has no login: the payer's signature is the authority,
//   and the node checks it against the payer's key whoever hands it over. So
//   the receiver, who signs last, can submit it, and nothing has to travel
//   back to the payer. The two wallets usually sit on different computers,
//   each talking to its own node, so the screen is the only path between them.
//
// What the code carries is not secret. The payer's signature commits to
// exactly this payment to exactly this receiver; it can't be changed, and only
// the receiver's key can complete it. A payment signature verifies as nothing
// else (its "ae-tx-v3" tag keeps it from passing as a signed login request).
//
// Size: an ML-DSA-65 signature is 3,309 bytes, more than the largest QR code
// holds (2,953 bytes), so the QR code is shown as a short loop of parts and
// the scanner collects them in any order. The text code is the same thing in
// one piece, for pasting.

import { sha256 } from '@noble/hashes/sha2.js';
import {
  bytesToHex,
  hexToBytes,
  ML_DSA65_SIGNATURE_BYTES,
  signTransaction,
  verifyTransaction,
  type ChainDomain,
  type TransactionSigningPayload,
} from './crypto';
import { displayPoints, pointTypeLabel } from './formatting';
import type { ApiResponse } from './api';

/** The text every payment code starts with (version 1 of the format). */
export const IN_PERSON_CODE_PREFIX = 'AEPAY1';

/**
 * How long a receiver's wallet takes a code after it was made. The two people
 * are standing together, so a few minutes is plenty. The network itself takes
 * a signed payment for an hour (ae-node core/tx-expiry.ts TX_MAX_AGE_SEC);
 * keeping well inside that means a confirmed payment always has time to get
 * into a block.
 */
export const IN_PERSON_CODE_LIFETIME_SEC = 15 * 60;

/**
 * How far ahead of the receiver's clock a code may be dated: the clock
 * difference the node allows (ae-node core/tx-expiry.ts TX_MAX_FUTURE_SEC).
 */
export const IN_PERSON_CLOCK_SKEW_SEC = 5 * 60;

/** Longest memo on an in-person payment, so the code stays a few QR parts. */
export const IN_PERSON_MEMO_MAX = 140;

/** Characters of the code in each QR part: small enough for a laptop camera to read off a phone. */
export const QR_PART_CHARS = 700;

const POINT_TYPES = new Set(['active', 'supportive', 'ambient', 'earned']);
const ACCOUNT_ID = /^[0-9a-f]{40}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A payment the payer signed, as a payment code carries it. */
export interface InPersonPayment {
  /** The network it is for (GET /status), so a code for another one is refused by name. */
  networkId: string;
  genesisHash: string;
  from: string;
  to: string;
  /** Base units (10^8 per point), the exact string that was signed. */
  amount: string;
  pointType: string;
  recipientIsHuman: boolean;
  memo: string;
  /** Seconds. Signed, and the same timestamp the receiver countersigns. */
  timestamp: number;
  /** The payer's signature, lower-case hex. */
  signature: string;
}

/** The seven signed fields. isInPerson is always true: that is what this code is. */
export function inPersonSigningPayload(p: Omit<InPersonPayment, 'networkId' | 'genesisHash' | 'signature'>): TransactionSigningPayload {
  return {
    from: p.from,
    to: p.to,
    amount: p.amount,
    pointType: p.pointType,
    isInPerson: true,
    recipientIsHuman: p.recipientIsHuman,
    memo: p.memo,
  };
}

/** The payer's side: sign the payment for the network this wallet's node is on. */
export function makeInPersonPayment(
  fields: Omit<InPersonPayment, 'networkId' | 'genesisHash' | 'signature'>,
  privateKeyHex: string,
  domain: ChainDomain,
): InPersonPayment {
  const signature = signTransaction(inPersonSigningPayload(fields), fields.timestamp, privateKeyHex, domain);
  return { networkId: domain.networkId, genesisHash: domain.genesisHash, ...fields, signature };
}

/**
 * The transaction id the node will give this payment: ae-node core/transaction.ts
 * deriveTxId, sha256 of "ae.txid.v1\n" + the payer's signature. The payer's
 * wallet watches for it; the receiver's wallet asks whether it was already used.
 */
export function inPersonTxId(signature: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(`ae.txid.v1\n${signature}`)));
}

// ─── The text code ──────────────────────────────────────────────────────
//
//   AEPAY1.<base64url of the JSON fields>.<base64url of the signature bytes>
//
// The signature is carried as bytes, not hex, which keeps the code about a
// third shorter. Whitespace is ignored when reading one back, since messaging
// apps break long text into lines.

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function encodeInPersonCode(p: InPersonPayment): string {
  const fields = {
    networkId: p.networkId,
    genesisHash: p.genesisHash,
    from: p.from,
    to: p.to,
    amount: p.amount,
    pointType: p.pointType,
    recipientIsHuman: p.recipientIsHuman,
    memo: p.memo,
    timestamp: p.timestamp,
  };
  const head = toBase64Url(new TextEncoder().encode(JSON.stringify(fields)));
  return `${IN_PERSON_CODE_PREFIX}.${head}.${toBase64Url(hexToBytes(p.signature))}`;
}

const NOT_A_CODE = "This isn't an Alignment Economy payment code. Check that you copied all of it, starting with AEPAY1.";
const DAMAGED = 'This code is damaged or incomplete. Ask them to copy it again, or scan their QR code.';

export type DecodedCode = { ok: true; payment: InPersonPayment } | { ok: false; problem: string };

/** Read a code back. Says what is wrong in plain words when it can't. */
export function decodeInPersonCode(text: string): DecodedCode {
  const compact = text.replace(/\s+/g, '');
  if (!compact.startsWith(`${IN_PERSON_CODE_PREFIX}.`)) return { ok: false, problem: NOT_A_CODE };
  const parts = compact.split('.');
  if (parts.length !== 3) return { ok: false, problem: DAMAGED };
  const headBytes = fromBase64Url(parts[1]);
  const sigBytes = fromBase64Url(parts[2]);
  if (!headBytes || !sigBytes || sigBytes.length !== ML_DSA65_SIGNATURE_BYTES) return { ok: false, problem: DAMAGED };

  let f: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headBytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, problem: DAMAGED };
    f = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, problem: DAMAGED };
  }
  const shapeOk =
    typeof f.networkId === 'string' && f.networkId.length > 0 &&
    typeof f.genesisHash === 'string' &&
    typeof f.from === 'string' && ACCOUNT_ID.test(f.from) &&
    typeof f.to === 'string' && ACCOUNT_ID.test(f.to) &&
    typeof f.amount === 'string' && /^[1-9]\d*$/.test(f.amount) &&
    typeof f.pointType === 'string' && POINT_TYPES.has(f.pointType) &&
    typeof f.recipientIsHuman === 'boolean' &&
    typeof f.memo === 'string' &&
    typeof f.timestamp === 'number' && Number.isInteger(f.timestamp) && f.timestamp > 0;
  if (!shapeOk) return { ok: false, problem: DAMAGED };

  return {
    ok: true,
    payment: {
      networkId: f.networkId as string,
      genesisHash: f.genesisHash as string,
      from: f.from as string,
      to: f.to as string,
      amount: f.amount as string,
      pointType: f.pointType as string,
      recipientIsHuman: f.recipientIsHuman as boolean,
      memo: f.memo as string,
      timestamp: f.timestamp as number,
      signature: bytesToHex(sigBytes),
    },
  };
}

// ─── The checks before the receiver confirms ────────────────────────────

/** "1,234.50 Daily points" */
export function inPersonAmountText(p: Pick<InPersonPayment, 'amount' | 'pointType'>): string {
  return `${displayPoints(p.amount)} ${pointTypeLabel(p.pointType)} points`;
}

function minutes(seconds: number): string {
  const m = Math.max(1, Math.round(seconds / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
}

/**
 * What is wrong with a code before anything is asked of the node: for this
 * account, for this network, and still fresh. Null when it passes.
 */
export function inPersonCodeProblem(
  p: InPersonPayment,
  ctx: { me: string; domain: ChainDomain; now: number },
): string | null {
  if (p.from === ctx.me) {
    return 'This is your own payment code. The person you are paying scans it on their wallet, under Receive.';
  }
  if (p.to !== ctx.me) {
    return `This payment is for account ${p.to}, not yours. Only that account can accept it.`;
  }
  if (p.networkId !== ctx.domain.networkId || p.genesisHash !== ctx.domain.genesisHash) {
    return 'This payment is for a different Alignment Economy network than the one this wallet uses, so it can\'t be accepted here.';
  }
  const age = ctx.now - p.timestamp;
  if (age > IN_PERSON_CODE_LIFETIME_SEC) {
    return `This code ran out ${minutes(age - IN_PERSON_CODE_LIFETIME_SEC)} ago (a code works for ${minutes(IN_PERSON_CODE_LIFETIME_SEC)}). Ask them to make a new one.`;
  }
  if (-age > IN_PERSON_CLOCK_SKEW_SEC) {
    return 'This code is dated in the future, so the clock is wrong on one of the two devices. Check the time on both, then ask them to make a new one.';
  }
  return null;
}

/** What the receiver's wallet needs from its node to check a code. */
export interface ReviewDeps {
  me: string;
  domain: ChainDomain;
  /** Seconds. */
  now: number;
  getAccount: (id: string) => Promise<ApiResponse<{ publicKey: string; percentHuman: number; type: string }>>;
  getTransaction: (id: string) => Promise<ApiResponse<unknown>>;
}

export type Review =
  | { ok: true; payment: InPersonPayment; payer: { percentHuman: number; type: string }; expiresAt: number }
  | { ok: false; problem: string };

/**
 * Everything the receiver's wallet checks before it shows Confirm: the code
 * reads, is for this account and network, is fresh, the payer exists, the
 * payer's signature matches every field (so nothing was changed), and the
 * payment was not already accepted.
 */
export async function reviewInPersonCode(text: string, deps: ReviewDeps): Promise<Review> {
  const decoded = decodeInPersonCode(text);
  if (!decoded.ok) return decoded;
  const p = decoded.payment;
  const problem = inPersonCodeProblem(p, deps);
  if (problem) return { ok: false, problem };

  const payer = await deps.getAccount(p.from);
  if (!payer.success || !payer.data?.publicKey) {
    return payer.error?.code === 'NOT_FOUND' || payer.success
      ? { ok: false, problem: `The account paying you, ${p.from}, isn't on this network.` }
      : { ok: false, problem: "Couldn't reach your node to check this code. Try again in a moment." };
  }
  if (!verifyTransaction(inPersonSigningPayload(p), p.timestamp, p.signature, payer.data.publicKey, deps.domain)) {
    return { ok: false, problem: 'This code was changed after it was made, so it can\'t be accepted. Ask them to make a new one.' };
  }
  const used = await deps.getTransaction(inPersonTxId(p.signature));
  if (used.success) return { ok: false, problem: 'This payment was already accepted. Check your history.' };

  return {
    ok: true,
    payment: p,
    payer: { percentHuman: payer.data.percentHuman, type: payer.data.type },
    expiresAt: p.timestamp + IN_PERSON_CODE_LIFETIME_SEC,
  };
}

/**
 * What the receiver gets, in base units, worked out the way the node does
 * (ae-node core/transaction.ts deriveSpendValue): a daily-point payment by a
 * person delivers their percent human of it (the rest burns), and 0.5% of what
 * is delivered is the fee.
 */
export function inPersonReceived(amount: string, pointType: string, payer: { percentHuman: number; type: string }) {
  const total = BigInt(amount);
  const discounted = pointType !== 'earned' && payer.type === 'individual';
  const effective = discounted ? (total * BigInt(Math.round(payer.percentHuman))) / 100n : total;
  const fee = (effective * 50n) / 10_000n;
  return { burn: total - effective, fee, net: effective - fee };
}

// ─── The receiver's countersignature ────────────────────────────────────

/** The receiver signs the same payload and timestamp the payer signed. */
export function countersignInPersonPayment(p: InPersonPayment, privateKeyHex: string, domain: ChainDomain): string {
  return signTransaction(inPersonSigningPayload(p), p.timestamp, privateKeyHex, domain);
}

/** The POST /transactions body: the payer's payment, with the receiver's countersignature added. */
export function inPersonSubmission(p: InPersonPayment, receiverSignature: string) {
  return {
    accountId: p.from,
    timestamp: p.timestamp,
    signature: p.signature,
    payload: {
      to: p.to,
      amount: p.amount,
      pointType: p.pointType,
      isInPerson: true,
      recipientIsHuman: p.recipientIsHuman,
      memo: p.memo,
      receiverSignature,
    },
  };
}

/** The node's refusal of a confirmed payment, in plain words. */
export function inPersonSubmitProblem(error: { code?: string; message?: string } | undefined, p: InPersonPayment): string {
  switch (error?.code) {
    case 'INSUFFICIENT_BALANCE':
      return `The person paying you doesn't have enough ${pointTypeLabel(p.pointType)} points for this right now. Ask them to check their balance and make a new code.`;
    case 'DUPLICATE_TRANSACTION':
      return 'This payment was already accepted. Check your history.';
    case 'TX_EXPIRED':
      return 'This code ran out before it reached the network. Ask them to make a new one.';
    case 'INVALID_SIGNATURE':
      return 'The network refused the payer\'s signature. The code may be for another network or changed. Ask them to make a new one.';
    case 'INVALID_COUNTERSIGNATURE':
      return 'The network refused your confirmation. Make sure this wallet is the account the payment is for.';
    case 'ACCOUNT_ESCROWED':
      return 'Their earned points are frozen by a court case, so they can\'t pay with earned points right now. Daily points still work.';
    case 'CYCLE_PHASE_BLOCKED':
      return 'Daily-point payments pause for about a minute while the day changes over. Try again in a minute, if the code still works.';
    case 'ACCOUNT_INACTIVE':
      return 'One of the two accounts is closed, so this payment can\'t go through.';
    default:
      return error?.message || 'The payment could not be sent. Try again.';
  }
}

// ─── QR parts ───────────────────────────────────────────────────────────
//
//   AEPART/<set>/<n>/<of>/<piece of the code>
//
// <set> is the first 8 hex characters of the code's sha256, so parts of two
// different codes never mix, and the joined code is checked against it.

const PART = /^AEPART\/([0-9a-f]{8})\/(\d+)\/(\d+)\/(.+)$/;

function setId(code: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(code))).slice(0, 8);
}

/** Cut a code into the QR parts the payer's screen cycles through. */
export function qrParts(code: string, size = QR_PART_CHARS): string[] {
  const count = Math.max(1, Math.ceil(code.length / size));
  const id = setId(code);
  return Array.from({ length: count }, (_, i) => `AEPART/${id}/${i + 1}/${count}/${code.slice(i * size, (i + 1) * size)}`);
}

export type ScanProgress =
  | { kind: 'code'; code: string }
  | { kind: 'part'; have: number; of: number }
  | { kind: 'other'; text: string };

/**
 * Collects scanned QR parts until it has a whole code. Parts may come in any
 * order and more than once. A part from a different code starts over (the
 * payer made a new one). A whole code scanned in one piece is taken as it is.
 */
export class QrPartCollector {
  private id: string | null = null;
  private of = 0;
  private pieces = new Map<number, string>();

  add(text: string): ScanProgress {
    const trimmed = text.trim();
    if (trimmed.startsWith(`${IN_PERSON_CODE_PREFIX}.`)) return { kind: 'code', code: trimmed };
    const m = PART.exec(trimmed);
    if (!m) return { kind: 'other', text: trimmed };
    const [, id, nText, ofText, piece] = m;
    const n = Number(nText);
    const of = Number(ofText);
    if (of < 1 || n < 1 || n > of) return { kind: 'other', text: trimmed };
    if (id !== this.id || of !== this.of) {
      this.id = id;
      this.of = of;
      this.pieces = new Map();
    }
    this.pieces.set(n, piece);
    if (this.pieces.size < of) return { kind: 'part', have: this.pieces.size, of };
    const code = Array.from({ length: of }, (_, i) => this.pieces.get(i + 1)).join('');
    if (setId(code) !== id) {
      // A misread piece: start again rather than offer a broken code.
      this.pieces = new Map();
      return { kind: 'part', have: 0, of };
    }
    return { kind: 'code', code };
  }
}
