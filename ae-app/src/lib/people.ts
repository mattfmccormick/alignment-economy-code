// The add chain, on this device (docs/add-chain-plan.md, ae-node/src/people/).
//
// Everyone on the network was added by someone already on it. To add a
// person, the wallet makes a random invite code and puts only the code's
// public key on chain (invite_create). The person types the code when they
// make their account; their wallet signs the registration with the code's key
// (Ed25519), so only they can use it, and nobody who sees it on its way can
// copy it onto another account.
//
//   code  20 letters and numbers (Crockford base 32), shown as 4 groups of 5
//   seed  sha256("ae-invite-code-v1\n" + code, upper case, no dashes)
//   key   the Ed25519 public key of that seed
//   id    sha256("ae-invite-id\n" + key), first 40 hex
//   use   Ed25519 signature over the lines ae-invite-use-v1, network id,
//         genesis hash, the new account id and its type
//
// Flags, answers and adding someone back are operations the person signs
// here with their own key (ML-DSA), sent to POST /people/operations. The bytes
// match ae-node src/human/operations.ts humanCanonical exactly.

import { ed25519 } from '@noble/curves/ed25519.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { chainOpSigningString, type ChainDomain } from './crypto';

const utf8 = (s: string) => new TextEncoder().encode(s);

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ─── Invite codes ───────────────────────────────────────────────────────

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const INVITE_CODE_PREFIX = 'ae-invite-code-v1';
export const INVITE_ID_PREFIX = 'ae-invite-id';
export const INVITE_USE_PREFIX = 'ae-invite-use-v1';
export const INVITE_CREATE_PREFIX = 'ae-invite-create-v1';

/** A code as the chain reads it (upper case, no dashes or spaces; I and L read as 1, O as 0), or null. */
export function normalizeInviteCode(code: string): string | null {
  const c = code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (c.length !== 20) return null;
  for (const ch of c) if (!ALPHABET.includes(ch)) return null;
  return c;
}

/** Four groups of five, the way people read it out. */
export function formatInviteCode(code: string): string {
  const c = normalizeInviteCode(code) ?? code;
  return c.match(/.{1,5}/g)?.join('-') ?? c;
}

/** A fresh random code. */
export function newInviteCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let out = '';
  for (let i = 0; i < 20; i++) out += ALPHABET[bytes[i] & 31];
  return formatInviteCode(out);
}

function seedOf(code: string): Uint8Array {
  const c = normalizeInviteCode(code);
  if (!c) throw new Error('An invite code is 20 letters and numbers.');
  return sha256(utf8(`${INVITE_CODE_PREFIX}\n${c}`));
}

/** The public key the code's invite is known by on chain. */
export function inviteKeyOf(code: string): string {
  return bytesToHex(ed25519.getPublicKey(seedOf(code)));
}

export function inviteIdOf(inviteKey: string): string {
  return bytesToHex(sha256(utf8(`${INVITE_ID_PREFIX}\n${inviteKey}`))).slice(0, 40);
}

export const inviteIdOfCode = (code: string): string => inviteIdOf(inviteKeyOf(code));

/** The new person's wallet signs their registration with the code's key. */
export function signInviteUse(code: string, domain: ChainDomain, accountId: string, type: string): string {
  const bytes = utf8([INVITE_USE_PREFIX, domain.networkId, domain.genesisHash, accountId, type].join('\n'));
  return bytesToHex(ed25519.sign(bytes, seedOf(code)));
}

/**
 * The inviter's wallet proves it holds the code when it puts the invite on
 * chain, so nobody who sees the operation in flight can claim it as theirs.
 */
export function signInviteCreate(code: string, domain: ChainDomain, inviterId: string): string {
  const bytes = utf8([INVITE_CREATE_PREFIX, domain.networkId, domain.genesisHash, inviterId].join('\n'));
  return bytesToHex(ed25519.sign(bytes, seedOf(code)));
}

/** A link that opens Create Account with the code filled in. The app routes on the # part. */
export function inviteLink(code: string, base: string = typeof window !== 'undefined' ? window.location.origin + window.location.pathname : ''): string {
  return `${base}#/onboarding?invite=${normalizeInviteCode(code) ?? code}`;
}

// ─── Operations ─────────────────────────────────────────────────────────

export interface InviteCreateOp { type: 'invite_create'; accountId: string; inviteKey: string; inviteProof: string; timestamp: number; signature: string }
export interface InviteCancelOp { type: 'invite_cancel'; accountId: string; inviteId: string; timestamp: number; signature: string }
export interface FlagOpenOp { type: 'flag_open'; accountId: string; targetId: string; noteHash: string; timestamp: number; signature: string }
export interface FlagWithdrawOp { type: 'flag_withdraw'; accountId: string; caseId: string; timestamp: number; signature: string }
export interface CaseAnswerOp { type: 'case_answer'; accountId: string; caseId: string; answer: 'real' | 'fake'; timestamp: number; signature: string }
export interface ReaddOp { type: 'readd'; accountId: string; targetId: string; timestamp: number; signature: string }

export type PeopleOp = InviteCreateOp | InviteCancelOp | FlagOpenOp | FlagWithdrawOp | CaseAnswerOp | ReaddOp;
export type UnsignedPeopleOp = PeopleOp extends infer O ? (O extends PeopleOp ? Omit<O, 'signature'> : never) : never;

/** The bytes the signature covers, after the chain prefix (ae-node humanCanonical). */
export function peopleCanonical(op: UnsignedPeopleOp | PeopleOp): string {
  switch (op.type) {
    case 'invite_create':
      return JSON.stringify([op.type, op.accountId, op.inviteKey, op.inviteProof, op.timestamp]);
    case 'invite_cancel':
      return JSON.stringify([op.type, op.accountId, op.inviteId, op.timestamp]);
    case 'flag_open':
      return JSON.stringify([op.type, op.accountId, op.targetId, op.noteHash, op.timestamp]);
    case 'flag_withdraw':
      return JSON.stringify([op.type, op.accountId, op.caseId, op.timestamp]);
    case 'case_answer':
      return JSON.stringify([op.type, op.accountId, op.caseId, op.answer, op.timestamp]);
    case 'readd':
      return JSON.stringify([op.type, op.accountId, op.targetId, op.timestamp]);
  }
}

export function signPeopleOp<T extends PeopleOp>(op: Omit<T, 'signature'>, privateKeyHex: string, domain: ChainDomain): T {
  const text = chainOpSigningString(domain, peopleCanonical(op as UnsignedPeopleOp));
  return { ...op, signature: bytesToHex(ml_dsa65.sign(utf8(text), hexToBytes(privateKeyHex))) } as T;
}

/** The id the chain gives the case a flag opens (ae-node human/apply.ts caseIdOf), known before the block. */
export function caseIdOf(op: UnsignedPeopleOp | PeopleOp, domain: ChainDomain): string {
  const seed = `people.case.v1\n${domain.networkId}\n${domain.genesisHash}\n${peopleCanonical(op)}`;
  return bytesToHex(sha256(utf8(seed))).slice(0, 40);
}

/** sha256 of a flag's note (its exact text). Only the hash goes on chain. */
export function noteHashOf(note: string): string {
  return bytesToHex(sha256(utf8(note)));
}

export const ACCOUNT_ID = /^[0-9a-f]{40}$/;
export const isAccountId = (s: string): boolean => ACCOUNT_ID.test(s);

// ─── What the node answers (GET /people/...) ───────────────────────────

export type AddStatus = 'ok' | 'waiting' | 'closed';

export interface PersonBrief {
  accountId: string;
  type: string | null;
  createdAt: number | null;
  addedBy: string | null;
  addedAt: number;
  status: AddStatus;
  waitingUntil: number | null;
  closedAt: number | null;
  closeReason: string | null;
}

export type CaseStatus = 'open' | 'real' | 'fake' | 'withdrawn' | 'void';

export interface PeopleCase {
  id: string;
  flaggerId: string;
  targetId: string;
  adderId: string | null;
  noteHash: string;
  deposit: string;
  openedAt: number;
  status: CaseStatus;
  deciderId: string | null;
  stepDeadline: number | null;
  adderAnswer: 'real' | 'fake' | null;
  decidedBy: string | null;
  decidedAt: number | null;
  fakeDays: number | null;
  penalty: string | null;
  bounty: string | null;
  selfReport: boolean;
}

export interface CaseStep {
  caseId: string;
  step: number;
  accountId: string;
  askedAt: number;
  deadline: number | null;
  outcome: 'asked' | 'decided' | 'passed' | 'skipped';
}

export interface PeopleAccount {
  account: PersonBrief;
  founder: boolean;
  waitingReason: string | null;
  /** Who added it, then who added them, up to the founder. */
  up: PersonBrief[];
  /** Who it added. */
  added: PersonBrief[];
  history: Array<{ seq: number; addedBy: string | null; kind: 'founder' | 'join' | 'readd'; at: number }>;
  addsLast30Days: number;
  owedDailyPoints: string;
  /** Why it cannot add, flag or decide now, or null. */
  canAct: string | null;
  /** Why it is not established (cannot add someone back or decide a case), or null. */
  established: string | null;
  openCases: PeopleCase[];
  today: { day: number; blocks: number; signed: number };
  tickets: number;
}

export interface Invite {
  id: string;
  inviteKey: string;
  inviterId: string;
  createdAt: number;
  expiresAt: number;
  status: 'open' | 'used' | 'cancelled';
  usedBy: string | null;
  usedAt: number | null;
}

export interface PeopleStatus {
  day: number;
  blocksToday: number;
  pots: { finder: string; miner: string };
  bountiesWaiting: number;
  accounts: Partial<Record<AddStatus, number>>;
  settings: Record<string, number>;
}

export interface Drawing {
  day: number;
  pot: string;
  winnerId: string | null;
  prize: string;
  evenEach: string;
  evenCount: number;
  tickets: number;
  at: number;
}

export interface Bounty {
  caseId: string;
  hunterId: string;
  amount: string;
  paid: string;
  createdAt: number;
  status: 'waiting' | 'paid' | 'void';
}

export interface Lead {
  accountId: string;
  adds: number;
}

// ─── Plain words ────────────────────────────────────────────────────────

export const STATUS_TEXT: Record<AddStatus, string> = {
  ok: 'In good standing',
  waiting: 'Paused: waiting to be added again',
  closed: 'Closed',
};

export const CASE_STATUS_TEXT: Record<CaseStatus, string> = {
  open: 'Open',
  real: 'Found real',
  fake: 'Found fake',
  withdrawn: 'Taken back',
  void: 'Ended with no decision',
};

export const DAY_SEC = 86_400;

/** Whole points from storage units (10^8), shown without decimals when whole. */
export function pointsText(units: string | null | undefined): string {
  if (!units) return '0';
  const n = BigInt(units);
  const whole = n / 100_000_000n;
  const frac = n % 100_000_000n;
  if (frac === 0n) return whole.toLocaleString('en-US');
  return (Number(n) / 1e8).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function dateText(sec: number | null | undefined): string {
  if (!sec) return '';
  return new Date(sec * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

export function daysLeftText(untilSec: number | null, nowSec: number = Math.floor(Date.now() / 1000)): string {
  if (!untilSec) return '';
  const days = Math.ceil((untilSec - nowSec) / DAY_SEC);
  if (days <= 0) return 'less than a day';
  return days === 1 ? '1 day' : `${days} days`;
}
