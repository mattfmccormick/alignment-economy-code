// The add chain's operations (docs/add-chain-plan.md): what each one carries,
// the bytes its signature covers, and how a block carries them (the
// humanOperations lane, folded into the block hash as "|hu:"). The lane kept
// its name from the December 23 proof of human, whose operations are gone
// (legacy-operations.ts keeps their types for the switched-off code).
//
// Every operation is signed by its accountId over chain-bound bytes
// (core/chain-domain.ts), so it is good on one network only. Block validation
// checks every signature (a bad one refuses the block); whether an operation
// fits chain state is checked when it applies, where a misfit is skipped the
// same way on every node (human/apply.ts).
//
// Ids come from what was signed, never from a signature: the same flag signed
// twice is still one case.

import { sign, sha256, verify } from '../core/crypto.js';
import { chainOpSigningBytes, derivedIdSeed, type ChainDomain } from '../core/chain-domain.js';

/** Make an invite: only the code's public key goes on chain (people/invites.ts). */
export interface InviteCreate {
  type: 'invite_create';
  /** The inviter. Signer. */
  accountId: string;
  /** Ed25519 public key of the invite code (64 hex). */
  inviteKey: string;
  /**
   * The code's key signing the inviter and chain (people/invites.ts,
   * inviteCreateBytes): proof the signer holds the code, so nobody who sees
   * the operation in flight can put the same key on chain as their own.
   */
  inviteProof: string;
  timestamp: number;
  signature: string;
}

/** The inviter cancels an invite nobody has used. */
export interface InviteCancel {
  type: 'invite_cancel';
  accountId: string;
  inviteId: string;
  timestamp: number;
  signature: string;
}

/** Flag an account as fake: locks a deposit and starts a case up the chain (people/cases.ts). */
export interface FlagOpen {
  type: 'flag_open';
  /** The flagger. Signer; the deposit comes out of its savings. */
  accountId: string;
  targetId: string;
  /** sha256 of the flagger's note. The note itself never rides the chain. */
  noteHash: string;
  timestamp: number;
  signature: string;
}

/** The flagger takes a flag back: the deposit goes to the flagged account. */
export interface FlagWithdraw {
  type: 'flag_withdraw';
  accountId: string;
  caseId: string;
  timestamp: number;
  signature: string;
}

/** The direct adder's answer (recorded) or the decider's decision. */
export interface CaseAnswer {
  type: 'case_answer';
  accountId: string;
  caseId: string;
  answer: 'real' | 'fake';
  timestamp: number;
  signature: string;
}

/** An established account adds a paused one back, and is responsible for it from now on. */
export interface Readd {
  type: 'readd';
  accountId: string;
  targetId: string;
  timestamp: number;
  signature: string;
}

export type HumanOperation = InviteCreate | InviteCancel | FlagOpen | FlagWithdraw | CaseAnswer | Readd;
export type HumanOperationType = HumanOperation['type'];
export type UnsignedHumanOperation = HumanOperation extends infer O ? (O extends HumanOperation ? Omit<O, 'signature'> : never) : never;

/** Most add-chain operations in one block. */
export const MAX_HUMAN_OPS_PER_BLOCK = 100;
/** A signed operation is good for a day (and up to 5 minutes early, for clock skew). */
export const HUMAN_OP_MAX_AGE_SEC = 24 * 3600;
export const HUMAN_OP_MAX_FUTURE_SEC = 300;

/** The bytes the signature covers, behind the chain prefix. The apps build exactly the same. */
export function humanCanonical(op: UnsignedHumanOperation | HumanOperation): string {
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

/** An id for a row an op makes, from what was signed and the chain it was signed for. */
export function humanOpId(op: HumanOperation | UnsignedHumanOperation, domain: ChainDomain, tag: string): string {
  return sha256(derivedIdSeed(domain, tag, humanCanonical(op))).slice(0, 40);
}

export function signHumanBytes(op: UnsignedHumanOperation | HumanOperation, privateKey: string, domain: ChainDomain): string {
  return sign(chainOpSigningBytes(domain, humanCanonical(op)), privateKey);
}

/** Sign as the op's accountId. */
export function signHumanOperation<T extends UnsignedHumanOperation>(op: T, privateKey: string, domain: ChainDomain): T & { signature: string } {
  return { ...op, signature: signHumanBytes(op, privateKey, domain) };
}

const ID = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const isHash = (v: unknown): v is string => typeof v === 'string' && HASH.test(v);
const isSig = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 16_384;

const KEYS: Record<HumanOperationType, readonly string[]> = {
  invite_create: ['type', 'accountId', 'inviteKey', 'inviteProof', 'timestamp', 'signature'],
  invite_cancel: ['type', 'accountId', 'inviteId', 'timestamp', 'signature'],
  flag_open: ['type', 'accountId', 'targetId', 'noteHash', 'timestamp', 'signature'],
  flag_withdraw: ['type', 'accountId', 'caseId', 'timestamp', 'signature'],
  case_answer: ['type', 'accountId', 'caseId', 'answer', 'timestamp', 'signature'],
  readd: ['type', 'accountId', 'targetId', 'timestamp', 'signature'],
};

/** Why this is not a well-formed operation, or null. Reads no state: block validation refuses a block over it. */
export function humanOperationShapeProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  const op = raw as Record<string, unknown>;
  // Own keys only: 'toString' or '__proto__' are "in" every object.
  if (typeof op.type !== 'string' || !Object.hasOwn(KEYS, op.type)) return 'unknown add-chain operation';
  const keys = KEYS[op.type as HumanOperationType];
  for (const key of keys) if (!Object.hasOwn(op, key)) return `missing field "${key}"`;
  for (const key of Object.keys(op)) if (!keys.includes(key)) return `unexpected field "${key}"`;
  if (!isId(op.accountId)) return 'accountId must be a full account number';
  if (!Number.isSafeInteger(op.timestamp) || (op.timestamp as number) < 0) return 'timestamp must be a whole number of seconds';
  if (!isSig(op.signature)) return 'signature must be a signature';
  switch (op.type as HumanOperationType) {
    case 'invite_create':
      if (!isHash(op.inviteKey)) return 'inviteKey must be an Ed25519 public key (64 lowercase hex)';
      return typeof op.inviteProof === 'string' && /^[0-9a-f]{128}$/.test(op.inviteProof) ? null : 'inviteProof must be an Ed25519 signature (128 lowercase hex)';
    case 'invite_cancel':
      return isId(op.inviteId) ? null : 'inviteId must name an invite';
    case 'flag_open':
      if (!isId(op.targetId)) return 'targetId must be a full account number';
      if (op.targetId === op.accountId) return 'an account cannot flag itself';
      return isHash(op.noteHash) ? null : 'noteHash must be a sha256 hash';
    case 'flag_withdraw':
      return isId(op.caseId) ? null : 'caseId must name a case';
    case 'case_answer':
      if (!isId(op.caseId)) return 'caseId must name a case';
      return op.answer === 'real' || op.answer === 'fake' ? null : 'answer must be real or fake';
    case 'readd':
      if (!isId(op.targetId)) return 'targetId must be a full account number';
      return op.targetId === op.accountId ? 'an account cannot add itself back' : null;
  }
}

/** Every key that must have signed, with its signature. */
export function humanSigners(op: HumanOperation): Array<{ accountId: string; signature: string }> {
  return [{ accountId: op.accountId, signature: op.signature }];
}

/**
 * Why the op's signature does not verify, or null. `keyOf` gives an account's
 * public key from chain state (null for one this chain does not know).
 */
export function humanSignatureProblem(op: HumanOperation, domain: ChainDomain, keyOf: (accountId: string) => string | null): string | null {
  if (humanOperationShapeProblem(op) !== null) return 'malformed';
  const bytes = chainOpSigningBytes(domain, humanCanonical(op));
  for (const s of humanSigners(op)) {
    const key = keyOf(s.accountId);
    if (!key) return `is signed by ${s.accountId}, an account this chain does not know`;
    let ok = false;
    try {
      ok = verify(bytes, s.signature, key);
    } catch {
      ok = false;
    }
    if (!ok) return `has a signature that does not verify against ${s.accountId}`;
  }
  return null;
}

/** One op once, however its signature is written. */
export function humanOpKey(op: HumanOperation): string {
  return sha256(`human.op.key\n${humanCanonical(op)}`);
}

const wireKey = (op: HumanOperation): string => `${humanCanonical(op)}#${humanSigners(op).map((s) => s.signature).join(',')}`;

/** Folded into the block hash. Sorted, so the payload's order means nothing. */
export function computeHumanOperationsHash(ops: HumanOperation[]): string {
  return sha256(ops.map(wireKey).sort().join('|'));
}

/** The order a block's operations apply in: as they were signed, then by content. */
export function orderHumanOperationsForApply(ops: HumanOperation[]): HumanOperation[] {
  return [...ops].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    const [x, y] = [humanOpKey(a), humanOpKey(b)];
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/** Block-level lane rules on the payload alone: so many ops at most, each once. */
export function humanLaneProblem(ops: unknown[]): string | null {
  if (ops.length > MAX_HUMAN_OPS_PER_BLOCK) return `humanOperations carries ${ops.length} entries, more than ${MAX_HUMAN_OPS_PER_BLOCK}`;
  const seen = new Set<string>();
  for (const [i, op] of ops.entries()) {
    const problem = humanOperationShapeProblem(op);
    if (problem) return `humanOperations[${i}]: ${problem}`;
    const key = humanOpKey(op as HumanOperation);
    if (seen.has(key)) return 'humanOperations repeats an operation';
    seen.add(key);
  }
  return null;
}

/** Why the op's signing time does not fit `atSec`, or null. */
export function humanOpTimeProblem(op: HumanOperation, atSec: number): string | null {
  if (atSec - op.timestamp > HUMAN_OP_MAX_AGE_SEC) return 'this operation was signed more than a day ago';
  if (op.timestamp - atSec > HUMAN_OP_MAX_FUTURE_SEC) return "this operation is signed with a time in the future; check this device's clock";
  return null;
}
