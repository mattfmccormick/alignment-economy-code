// Proof-of-human operations, built and signed on this device (rules
// 2026-12-23.1, docs/proof-of-human-plan.md, ae-node/src/human/).
//
// Flags, re-check requests, meetings, pair-check answers and two-key proofs are
// each an operation the person signs here with their own key. The node only checks and queues it
// (POST /human/operations, no login: the signatures are the authority), and it
// counts once a block carries it. The bytes signed must match ae-node's
// humanCanonical exactly (ae-node/src/human/operations.ts), behind the chain
// prefix every operation has (crypto.ts chainOpSigningString: this network's id
// and its genesis block hash, from GET /status), so an operation signed for one
// chain is worthless on another.
//
// Two operations need a second key on a second device, so they travel as a
// code (a QR code shown as a short loop of parts, or the same thing as text):
//
//   meeting_attest    the miner signs the moment it meets the person
//                     (AEMEET1 code); the person's wallet checks it and adds
//                     personSignature, then sends it.
//   same_owner_proof  the older account's wallet signs (AECLOSE1 code); the
//                     newer account's wallet checks it and adds
//                     newerSignature, then sends it. The newer account closes.
//
// An ML-DSA-65 signature is 3,309 bytes, more than one QR code holds, so a
// code is cut into parts (AEPART/<set>/<n>/<of>/<piece>, the same format as a
// pay-in-person code) and the scanner collects them in any order.
//
// The wallet's Prove Human and Flags pages and its Mining pages (My checks)
// all use it; ae-node/tests/human-app-signing.test.ts checks its bytes.

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { chainOpSigningString, type ChainDomain } from './crypto';

// ─── The operations ─────────────────────────────────────────────────────

/** Lock a deposit and pause an account's daily points. For a same-person flag, otherId names the second account. */
export interface FlagOpenOp {
  type: 'flag_open';
  accountId: string;
  targetId: string;
  otherId: string | null;
  /** sha256 of the flagger's note. The note itself never goes on chain. */
  evidenceHash: string;
  timestamp: number;
  signature: string;
}

/** The flagger takes a flag back. */
export interface FlagWithdrawOp {
  type: 'flag_withdraw';
  accountId: string;
  flagId: string;
  timestamp: number;
  signature: string;
}

/** A flagged account asks to be checked again (on a same-person flag, the account it pauses). */
export interface RecheckRequestOp {
  type: 'recheck_request';
  accountId: string;
  flagId: string;
  timestamp: number;
  signature: string;
}

/** A drawn miner and the person it met both sign that they met. */
export interface MeetingAttestOp {
  type: 'meeting_attest';
  /** The miner. */
  accountId: string;
  /** The review's or pair check's id. */
  subject: string;
  /** The person met (on a pair check, either account the flag names). */
  personId: string;
  timestamp: number;
  signature: string;
  personSignature: string;
}

/** A drawn miner who met both accounts of a pair check says whether they are one person or two. */
export interface PairVerdictOp {
  type: 'pair_verdict';
  /** The miner. */
  accountId: string;
  /** The pair check's id. */
  subject: string;
  verdict: 'one' | 'two';
  timestamp: number;
  signature: string;
}

/** Both accounts sign one message: they have one owner. The newer one closes for good. */
export interface SameOwnerProofOp {
  type: 'same_owner_proof';
  /** Who sends it; here always the older account. */
  accountId: string;
  olderId: string;
  newerId: string;
  timestamp: number;
  signature: string;
  olderSignature: string;
  newerSignature: string;
}

export type HumanOp = FlagOpenOp | FlagWithdrawOp | RecheckRequestOp | MeetingAttestOp | PairVerdictOp | SameOwnerProofOp;
type Signatures = 'signature' | 'personSignature' | 'olderSignature' | 'newerSignature';
export type UnsignedHumanOp = HumanOp extends infer O ? (O extends HumanOp ? Omit<O, Signatures & keyof O> : never) : never;

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/** The bytes every signature on the op covers, after the chain prefix (ae-node humanCanonical). */
export function humanCanonical(op: UnsignedHumanOp | HumanOp): string {
  switch (op.type) {
    case 'flag_open':
      return JSON.stringify([op.type, op.accountId, op.targetId, op.otherId, op.evidenceHash, op.timestamp]);
    case 'flag_withdraw':
    case 'recheck_request':
      return JSON.stringify([op.type, op.accountId, op.flagId, op.timestamp]);
    case 'meeting_attest':
      return JSON.stringify([op.type, op.accountId, op.subject, op.personId, op.timestamp]);
    case 'pair_verdict':
      return JSON.stringify([op.type, op.accountId, op.subject, op.verdict, op.timestamp]);
    case 'same_owner_proof':
      return JSON.stringify([op.type, op.accountId, op.olderId, op.newerId, op.timestamp]);
  }
}

/** The exact text a signature covers. */
export function humanSigningString(op: UnsignedHumanOp | HumanOp, domain: ChainDomain): string {
  return chainOpSigningString(domain, humanCanonical(op));
}

/** Sign the op's bytes with this key (the op's own signer, or a second key holder). */
export function signHumanBytes(op: UnsignedHumanOp | HumanOp, privateKeyHex: string, domain: ChainDomain): string {
  return bytesToHex(ml_dsa65.sign(utf8(humanSigningString(op, domain)), hexToBytes(privateKeyHex)));
}

/** ML-DSA-65 sizes in bytes (FIPS 204), as the node checks them. */
export const SIGNATURE_BYTES = 3309;
const PUBLIC_KEY_BYTES = 1952;
const exactHex = (hex: string, bytes: number) => typeof hex === 'string' && hex.length === bytes * 2 && /^[0-9a-f]*$/.test(hex);

/** Does `signatureHex` sign this op's bytes under `publicKeyHex`? Checked the way the node does. */
export function verifyHumanBytes(op: UnsignedHumanOp | HumanOp, signatureHex: string, publicKeyHex: string, domain: ChainDomain): boolean {
  if (!exactHex(signatureHex, SIGNATURE_BYTES) || !exactHex(publicKeyHex, PUBLIC_KEY_BYTES)) return false;
  try {
    return ml_dsa65.verify(hexToBytes(signatureHex), utf8(humanSigningString(op, domain)), hexToBytes(publicKeyHex));
  } catch {
    return false;
  }
}

/** Sign an op that only its accountId signs (a flag, taking one back, asking for a re-check, a pair-check answer). */
export function signHumanOp<T extends FlagOpenOp | FlagWithdrawOp | RecheckRequestOp | PairVerdictOp>(op: Omit<T, 'signature'>, privateKeyHex: string, domain: ChainDomain): T {
  return { ...op, signature: signHumanBytes(op as UnsignedHumanOp, privateKeyHex, domain) } as T;
}

/** The miner's half of a meeting, signed now. personSignature is added on the person's wallet. */
export function signMeeting(
  fields: Pick<MeetingAttestOp, 'accountId' | 'subject' | 'personId' | 'timestamp'>,
  privateKeyHex: string,
  domain: ChainDomain,
): MeetingAttestOp {
  const op = { type: 'meeting_attest' as const, ...fields };
  return { ...op, signature: signHumanBytes(op, privateKeyHex, domain), personSignature: '' };
}

/** The person's half: the same bytes, signed with the person's key. */
export function countersignMeeting(op: MeetingAttestOp, privateKeyHex: string, domain: ChainDomain): MeetingAttestOp {
  return { ...op, personSignature: signHumanBytes(op, privateKeyHex, domain) };
}

/**
 * The older account's half of a two-key proof. It sends the proof (accountId)
 * and is one of the two accounts, so the one signature serves as both
 * `signature` and `olderSignature` (the node checks each against the older
 * account's key over the same bytes).
 */
export function signCloseProof(
  fields: Pick<SameOwnerProofOp, 'olderId' | 'newerId' | 'timestamp'>,
  olderPrivateKeyHex: string,
  domain: ChainDomain,
): SameOwnerProofOp {
  const op = { type: 'same_owner_proof' as const, accountId: fields.olderId, ...fields };
  const signature = signHumanBytes(op, olderPrivateKeyHex, domain);
  return { ...op, signature, olderSignature: signature, newerSignature: '' };
}

/** The newer account's half. */
export function countersignCloseProof(op: SameOwnerProofOp, newerPrivateKeyHex: string, domain: ChainDomain): SameOwnerProofOp {
  return { ...op, newerSignature: signHumanBytes(op, newerPrivateKeyHex, domain) };
}

/**
 * The id the chain gives a row an op makes (ae-node humanOpId): from what was
 * signed and the chain, never from a signature. A flag's is
 * humanOpId(op, domain, 'human.flag.v1'), so the app can open the flag's page
 * before the block that makes it.
 */
export function humanOpId(op: UnsignedHumanOp | HumanOp, domain: ChainDomain, tag: string): string {
  const seed = `${tag}\n${domain.networkId}\n${domain.genesisHash}\n${humanCanonical(op)}`;
  return bytesToHex(sha256(utf8(seed))).slice(0, 40);
}

export const flagIdOf = (op: FlagOpenOp | Omit<FlagOpenOp, 'signature'>, domain: ChainDomain): string => humanOpId(op as UnsignedHumanOp, domain, 'human.flag.v1');

/** The evidence hash of a flag: sha256 of the note's exact text (UTF-8), lower-case hex. Anyone with the note can check it. */
export function noteFingerprint(note: string): string {
  return bytesToHex(sha256(utf8(note)));
}

export const ACCOUNT_ID = /^[0-9a-f]{40}$/;
export const isAccountId = (s: string): boolean => ACCOUNT_ID.test(s);

// ─── Codes between two devices ──────────────────────────────────────────
//
//   AEMEET1.<base64url of the JSON fields>.<base64url of the miner's signature>
//   AECLOSE1.<base64url of the JSON fields>.<base64url of the older account's signature>
//
// The JSON carries the network too, so a code for another network is refused
// by name. Whitespace is ignored when one is read back (messaging apps break
// long text into lines).

export const MEETING_CODE_PREFIX = 'AEMEET1';
export const CLOSE_CODE_PREFIX = 'AECLOSE1';

/**
 * How long a person's wallet takes a meeting code: they are with the miner.
 * The network refuses a meeting that reaches it more than 10 minutes after
 * the miner signed it (ae-node human/operations.ts MEETING_MAX_AGE_SEC); the
 * wallet stops at 2, so a code is used while the two are together and there is
 * time left for it to reach a block.
 */
export const MEETING_CODE_LIFETIME_SEC = 2 * 60;
/** How far ahead of this device's clock a meeting code may be dated: a minute (the two devices are side by side). */
export const MEETING_CLOCK_SKEW_SEC = 60;
/** A drawn miner's act signed by its deadline still counts up to this long after it (ae-node human/seats.ts SEAT_GRACE_SEC). */
export const SEAT_GRACE_SEC = 600;
/** How long the newer account's wallet takes a closing code. The network itself takes a signed operation for a day. */
export const CLOSE_CODE_LIFETIME_SEC = 60 * 60;
/** How far ahead of this device's clock a code may be dated (the node allows 5 minutes). */
export const CODE_CLOCK_SKEW_SEC = 5 * 60;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null;
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function encode(prefix: string, fields: object, signatureHex: string): string {
  return `${prefix}.${toBase64Url(utf8(JSON.stringify(fields)))}.${toBase64Url(hexToBytes(signatureHex))}`;
}

type Decoded = { ok: true; fields: Record<string, unknown>; signature: string } | { ok: false; problem: string };

function decode(text: string, prefix: string, what: string): Decoded {
  const compact = text.replace(/\s+/g, '');
  const damaged = `This ${what} is damaged or incomplete. Scan it again, or copy all of it.`;
  if (!compact.startsWith(`${prefix}.`)) return { ok: false, problem: `This isn't an Alignment Economy ${what}. Check that you copied all of it, starting with ${prefix}.` };
  const parts = compact.split('.');
  if (parts.length !== 3) return { ok: false, problem: damaged };
  const head = fromBase64Url(parts[1]);
  const sig = fromBase64Url(parts[2]);
  if (!head || !sig || sig.length !== SIGNATURE_BYTES) return { ok: false, problem: damaged };
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(head));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, problem: damaged };
    return { ok: true, fields: parsed as Record<string, unknown>, signature: bytesToHex(sig) };
  } catch {
    return { ok: false, problem: damaged };
  }
}

const SUBJECT = /^[0-9a-f]{40}$/;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isNetwork = (f: Record<string, unknown>) => typeof f.networkId === 'string' && f.networkId.length > 0 && typeof f.genesisHash === 'string' && f.genesisHash.length > 0;

/** A meeting the miner signed, with the network it is for. */
export interface MeetingCode {
  domain: ChainDomain;
  op: MeetingAttestOp;
}

export function encodeMeetingCode(op: MeetingAttestOp, domain: ChainDomain): string {
  return encode(MEETING_CODE_PREFIX, { ...domain, accountId: op.accountId, subject: op.subject, personId: op.personId, timestamp: op.timestamp }, op.signature);
}

export function decodeMeetingCode(text: string): { ok: true; code: MeetingCode } | { ok: false; problem: string } {
  const d = decode(text, MEETING_CODE_PREFIX, 'meeting code');
  if (!d.ok) return d;
  const f = d.fields;
  const shapeOk =
    isNetwork(f) && typeof f.accountId === 'string' && isAccountId(f.accountId) && typeof f.subject === 'string' && SUBJECT.test(f.subject) &&
    typeof f.personId === 'string' && isAccountId(f.personId) && isTime(f.timestamp);
  if (!shapeOk) return { ok: false, problem: 'This meeting code is damaged or incomplete. Scan it again, or copy all of it.' };
  return {
    ok: true,
    code: {
      domain: { networkId: f.networkId as string, genesisHash: f.genesisHash as string },
      op: {
        type: 'meeting_attest',
        accountId: f.accountId as string,
        subject: f.subject as string,
        personId: f.personId as string,
        timestamp: f.timestamp as number,
        signature: d.signature,
        personSignature: '',
      },
    },
  };
}

/** A two-key proof the older account signed, with the network it is for. */
export interface CloseCode {
  domain: ChainDomain;
  op: SameOwnerProofOp;
}

export function encodeCloseCode(op: SameOwnerProofOp, domain: ChainDomain): string {
  return encode(CLOSE_CODE_PREFIX, { ...domain, olderId: op.olderId, newerId: op.newerId, timestamp: op.timestamp }, op.signature);
}

export function decodeCloseCode(text: string): { ok: true; code: CloseCode } | { ok: false; problem: string } {
  const d = decode(text, CLOSE_CODE_PREFIX, 'closing code');
  if (!d.ok) return d;
  const f = d.fields;
  const shapeOk =
    isNetwork(f) && typeof f.olderId === 'string' && isAccountId(f.olderId) && typeof f.newerId === 'string' && isAccountId(f.newerId) &&
    f.olderId !== f.newerId && isTime(f.timestamp);
  if (!shapeOk) return { ok: false, problem: 'This closing code is damaged or incomplete. Scan it again, or copy all of it.' };
  const olderId = f.olderId as string;
  return {
    ok: true,
    code: {
      domain: { networkId: f.networkId as string, genesisHash: f.genesisHash as string },
      op: {
        type: 'same_owner_proof',
        accountId: olderId,
        olderId,
        newerId: f.newerId as string,
        timestamp: f.timestamp as number,
        signature: d.signature,
        olderSignature: d.signature,
        newerSignature: '',
      },
    },
  };
}

function minutes(seconds: number): string {
  const m = Math.max(1, Math.round(seconds / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
}

/** Why a code dated `timestamp` can't be used at `now`, or null. */
export function codeTimeProblem(timestamp: number, now: number, lifetimeSec: number, skewSec: number = CODE_CLOCK_SKEW_SEC): string | null {
  const age = now - timestamp;
  if (age > lifetimeSec) return `This code ran out ${minutes(age - lifetimeSec)} ago (a code works for ${minutes(lifetimeSec)}). Ask for a new one.`;
  if (-age > skewSec) return 'This code is dated in the future, so the clock is wrong on one of the two devices. Check the time on both, then make a new one.';
  return null;
}

export const sameDomain = (a: ChainDomain, b: ChainDomain): boolean => a.networkId === b.networkId && a.genesisHash === b.genesisHash;

// ─── QR parts ───────────────────────────────────────────────────────────

/** Characters of a code in each QR part: small enough for a laptop camera to read off a phone. */
export const CODE_PART_CHARS = 700;
const PART = /^AEPART\/([0-9a-f]{8})\/(\d+)\/(\d+)\/(.+)$/;

function setId(code: string): string {
  return bytesToHex(sha256(utf8(code))).slice(0, 8);
}

/** Cut a code into the QR parts a screen cycles through. */
export function codeParts(code: string, size = CODE_PART_CHARS): string[] {
  const count = Math.max(1, Math.ceil(code.length / size));
  const id = setId(code);
  return Array.from({ length: count }, (_, i) => `AEPART/${id}/${i + 1}/${count}/${code.slice(i * size, (i + 1) * size)}`);
}

export type PartProgress = { kind: 'code'; code: string } | { kind: 'part'; have: number; of: number } | { kind: 'other'; text: string };

/**
 * Collects scanned QR parts until it has a whole code. Parts may come in any
 * order and more than once; a part of another code starts over. A whole code
 * (starting with one of `prefixes`) scanned in one piece is taken as it is.
 */
export class CodePartCollector {
  private id: string | null = null;
  private of = 0;
  private pieces = new Map<number, string>();
  private readonly prefixes: string[];

  constructor(prefixes: string[]) {
    this.prefixes = prefixes;
  }

  add(text: string): PartProgress {
    const trimmed = text.trim();
    if (this.prefixes.some((p) => trimmed.startsWith(`${p}.`))) return { kind: 'code', code: trimmed };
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
      this.pieces = new Map();
      return { kind: 'part', have: 0, of };
    }
    return { kind: 'code', code };
  }
}

// ─── What the node answers (GET /human/...) ─────────────────────────────

export interface HumanSettings {
  /** Base units (10^8 per point). */
  flagDeposit: string;
  respondDays: number;
  retryWaitDays: number;
  passMark: number;
  /** Hours a drawn miner has on a pair check to meet both accounts and answer. */
  pairCheckHours: number;
  pairClearDays: number;
  reviewSeatHours: number;
  recheckSeatHours: number;
  holdDays: number;
  fadePointsPerMonth: number;
  finderFeeShare: number;
  ticketWindowDays: number;
  ticketCapPerDay: number;
  canaryMakers: string[];
  canaryWindow: number;
  tier2CanaryPassRate: number;
  leakBountyMinDays: number;
}

export interface HumanStatus {
  /** False until the network switches to the proof-of-human rules. */
  active: boolean;
  since: number | null;
  settings: HumanSettings;
}

export type FlagStatus = 'open' | 'passed' | 'failed' | 'cleared' | 'withdrawn';

export interface Flag {
  id: string;
  kind: 'single' | 'pair';
  flaggerId: string;
  /** The account flagged (for a pair, the newer one). */
  targetId: string;
  /** For a pair, the older account; else null. */
  otherId: string | null;
  /**
   * Whom the flag pauses while open or failed. A pair flag starts with the
   * newer; a pair check that ends without an answer frees an account that
   * came to the miners and pauses one that stayed away.
   */
  targetPaused: boolean;
  otherPaused: boolean;
  /** Base units of the deposit paid to the flagged account. */
  paidToTarget: string;
  paidToOther: string;
  /** When the waits before the next check end (unix seconds), or null. */
  nextCheckAt: number | null;
  evidenceHash: string;
  /** Base units. */
  deposit: string;
  quiet: boolean;
  status: FlagStatus;
  openedAt: number;
  openedHeight: number;
  respondBy: number;
  settledAt: number | null;
  settledHeight: number | null;
  clearedAt: number | null;
  outcome: string | null;
}

export type CheckKind = 'review' | 'recheck' | 'pair';

export interface CheckDraw {
  subject: string;
  kind: CheckKind;
  accountId: string;
  flagId: string | null;
  seedHeight: number;
  seatHours: number;
  size: number | null;
  drawnAt: number | null;
  drawnHeight: number | null;
  status: 'drawing' | 'open' | 'closed';
}

export interface CheckSeat {
  subject: string;
  seat: number;
  accountId: string;
  minerId: string;
  status: 'waiting' | 'seated' | 'done' | 'missed' | 'released';
  seatedAt: number | null;
  deadline: number | null;
  closedAt: number | null;
  /** A pair check's answer from this seat: one person or two. */
  verdict: 'one' | 'two' | null;
}

export interface CheckMeeting {
  id: string;
  subject: string;
  minerAccountId: string;
  personId: string;
  metAt: number;
  height: number;
}

export interface Check {
  draw: CheckDraw;
  /** The accounts the check meets: the person reviewed, or both accounts of a pair check (the newer first). */
  people: string[];
  seats: CheckSeat[];
  meetings: CheckMeeting[];
}

export interface FlagDetail {
  flag: Flag;
  checks: Array<Check | null>;
}

/** A seat this miner holds now, with what it is for. */
export interface MySeat extends CheckSeat {
  kind: CheckKind;
  /** The person to review or meet (on a pair check, the newer account). */
  personId: string;
  /** On a pair check, the other (older) account, also to meet; else null. */
  otherId: string | null;
  flagId: string | null;
}

export interface CanaryRecord {
  graded: number;
  passed: number;
  window: number;
  rate: number | null;
  passing: boolean;
}

export interface HumanAccount {
  accountId: string;
  paused: Flag | null;
  flags: Flag[];
  holdStart: number | null;
  renewBy: number | null;
  nextFadeAt: number | null;
  /** When the account may ask for a new review (a week after its last one ended), or null. */
  nextReviewAt: number | null;
  miner: { minerId: string; tier: number; seats: MySeat[]; canaries: CanaryRecord; lotteryTickets: number } | null;
  pending: Array<{ type: string; timestamp: number }>;
}

export interface LeakMonth {
  month: string;
  proofs: number;
  byEvidence: Record<string, number>;
  byReviewer: Record<string, number>;
  medianAgeDays: number | null;
}

export interface LeakReport {
  total: number;
  months: LeakMonth[];
}

// ─── Words ──────────────────────────────────────────────────────────────

export const DAY_SEC = 86_400;
/** After a finished review, a new one waits this long (ae-node human/flags.ts REVIEW_RETRY_WAIT_SEC). */
export const REVIEW_RETRY_WAIT_SEC = 7 * DAY_SEC;
/** The chain draws a check's miners about this long after it opens (16 blocks of about 10 seconds, and the block after). */
export const DRAW_DELAY_TEXT = 'about 3 minutes';

export const FLAG_STATUS_TEXT: Record<FlagStatus, string> = {
  open: 'Open',
  passed: 'Passed',
  failed: 'Failed',
  cleared: 'Cleared',
  withdrawn: 'Ended early',
};

/** What a status means, in a sentence. */
export function flagStatusMeaning(f: Pick<Flag, 'status' | 'kind'>): string {
  switch (f.status) {
    case 'open':
      return f.kind === 'pair'
        ? 'The paused account stays paused until a pair check finds two people, or until it comes to one the other account stays away from.'
        : 'Daily points are paused until a re-check passes.';
    case 'passed':
      return f.kind === 'pair'
        ? 'The miners who met both accounts found two people. The pause lifted, half the deposit went to the paused account and half was burned.'
        : 'A re-check passed. The pause lifted and the deposit went to the flagged account.';
    case 'failed':
      return f.kind === 'pair'
        ? 'The miners found one person, or no pair check found two in time. The paused account stays paused until a later check finds two people, or until it comes to one the other stays away from. The flagger got the deposit back.'
        : 'No re-check passed in time. Daily points stay paused until a later re-check passes. The flagger got the deposit back.';
    case 'cleared':
      return 'It failed at first, then a later re-check passed. The pause lifted.';
    case 'withdrawn':
      return 'It ended before a decision: the flagger took it back, or an account it named closed. The pause lifted.';
  }
}

export const CHECK_KIND_TEXT: Record<CheckKind, string> = {
  review: 'Prove Human review',
  recheck: 'Re-check',
  pair: 'Pair check',
};

export const SEAT_STATUS_TEXT: Record<CheckSeat['status'], string> = {
  waiting: 'Waiting as an alternate',
  seated: 'Drawn, has not acted yet',
  done: 'Done',
  missed: 'Missed the deadline',
  released: 'Not needed',
};

/** What a drawn miner did on a check, in a few words: on a pair check, its answer or whom it met. */
export function seatText(check: Pick<Check, 'draw' | 'meetings'>, s: CheckSeat): string {
  if (check.draw.kind === 'pair') {
    if (s.verdict) return s.verdict === 'two' ? 'Answered: two different people' : 'Answered: the same person';
    if (s.status === 'released' && s.seatedAt !== null) {
      const met = new Set(check.meetings.filter((m) => m.minerAccountId === s.accountId).map((m) => m.personId)).size;
      if (met === 1) return 'Met only one of the two';
      if (met === 0) return 'Nobody met';
    }
  }
  return SEAT_STATUS_TEXT[s.status];
}

/** "Thu, Jan 7, 2027, 3:05 PM" */
export function whenText(sec: number): string {
  return new Date(sec * 1000).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "Thu, Jan 7, 2027" */
export function dayText(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

/** Is a flag still pausing its account (open or failed)? */
export const isLive = (f: Pick<Flag, 'status'>): boolean => f.status === 'open' || f.status === 'failed';

/** The accounts a live flag pauses now (none once it is settled). */
export function pausedIds(f: Pick<Flag, 'status' | 'targetId' | 'otherId' | 'targetPaused' | 'otherPaused'>): string[] {
  if (!isLive(f)) return [];
  return [...(f.targetPaused ? [f.targetId] : []), ...(f.otherPaused && f.otherId ? [f.otherId] : [])];
}

/**
 * When the account may ask for the next check, or null when nothing says to
 * wait: the network's own answer (nextCheckAt), else a failed flag's retry wait.
 */
export function retryAt(f: Pick<Flag, 'status' | 'settledAt'> & { nextCheckAt?: number | null }, settings: Pick<HumanSettings, 'retryWaitDays'>): number | null {
  if (f.nextCheckAt !== undefined && f.nextCheckAt !== null) return f.nextCheckAt;
  if (f.status !== 'failed' || f.settledAt === null) return null;
  return f.settledAt + settings.retryWaitDays * DAY_SEC;
}

/** Has a check of this flag been asked for (being drawn, or miners drawn)? Then the flag can no longer be taken back. */
export function checkAsked(detail: Pick<FlagDetail, 'checks'> | null): boolean {
  return (detail?.checks ?? []).some((c) => c !== null && (c.draw.status === 'drawing' || (c.draw.size ?? 0) > 0));
}

/**
 * Is any check of this flag still running: being drawn, or with a miner seated
 * or waiting to be (as the network counts it)? No new check can be asked for
 * then, and the flag cannot be taken back.
 */
export function checkRunning(detail: Pick<FlagDetail, 'checks'> | null): boolean {
  return (detail?.checks ?? []).some(
    (c) => c !== null && (c.draw.status === 'drawing' || (c.draw.status === 'open' && c.seats.some((s) => s.status === 'seated' || s.status === 'waiting'))),
  );
}
