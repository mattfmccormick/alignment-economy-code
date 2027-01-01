// The December 23, 2026 proof-of-human operations, kept only so the switched-off
// modules that use them still build (docs/add-chain-plan.md, "Old lanes"). No block
// carries them: the humanOperations lane carries the add chain's operations (operations.ts).

// Proof-of-human operations (rules 2026-12-23.1, docs/proof-of-human-plan.md):
// what each one carries, the bytes its signatures cover, and how a block
// carries them (the humanOperations lane, folded into the block hash as "|hu:").
//
// Every operation is signed by its accountId over chain-bound bytes
// (core/chain-domain.ts), so it is good on one network only. Some carry a second
// signature over the same bytes: the person a miner met, the accounts a test
// case used, the two accounts a two-key proof joins. Block validation checks
// every signature (a bad one refuses the block); whether an operation fits chain
// state is checked when it applies, where a misfit is skipped the same way on
// every node (human/apply.ts).
//
// Ids come from what was signed, never from a signature: the same operation
// signed twice is still one flag, one test case, one proof.

import { sign, sha256, verify } from '../core/crypto.js';
import { chainOpSigningBytes, derivedIdSeed, type ChainDomain } from '../core/chain-domain.js';

/** A miner's or anyone's flag on an account: locks a deposit, pauses the account's daily points. */
export interface FlagOpen {
  type: 'flag_open';
  /** The flagger. Signer; the deposit comes out of its earned points. */
  accountId: string;
  /** The account flagged (for a pair, either one: the newer is the one paused). */
  targetId: string;
  /** For a same-person flag, the other account; else null. */
  otherId: string | null;
  /** sha256 of what the flagger saw. The evidence itself never rides the chain. */
  evidenceHash: string;
  timestamp: number;
  signature: string;
}

/** The flagger takes a flag back: the deposit goes to the flagged account and the pause lifts. */
export interface FlagWithdraw {
  type: 'flag_withdraw';
  accountId: string;
  flagId: string;
  timestamp: number;
  signature: string;
}

/**
 * A flagged account asks to be checked again: for a flag on one account, a
 * review by drawn miners (a review request does the same and can carry files);
 * for a same-person flag, a pair check: drawn miners each meet both accounts,
 * then say whether they are one person or two (PairVerdict). Signed by the
 * flagged account, or on a same-person flag by the account it pauses.
 */
export interface RecheckRequest {
  type: 'recheck_request';
  accountId: string;
  flagId: string;
  timestamp: number;
  signature: string;
}

/** A drawn miner and the person it met both sign that they met. */
export interface MeetingAttest {
  type: 'meeting_attest';
  /** The miner's account. Signer; must hold a seat for `subject`. */
  accountId: string;
  /** What the meeting was for: a review's id, or a pair check's. */
  subject: string;
  /** The person met (on a pair check, either account the flag names). Signs the same bytes (personSignature). */
  personId: string;
  timestamp: number;
  signature: string;
  personSignature: string;
}

/** A drawn miner who met both accounts of a pair check says whether they are one person or two. */
export interface PairVerdict {
  type: 'pair_verdict';
  /** The miner's account. Signer; must hold a seat on the check and have met both accounts on it. */
  accountId: string;
  /** The pair check's id. */
  subject: string;
  verdict: 'one' | 'two';
  timestamp: number;
  signature: string;
}

/** A test-case maker puts a sealed test on chain before anyone is checked. */
export interface CanaryCommit {
  type: 'canary_commit';
  /** The maker. Signer; must be listed in canary.makers. */
  accountId: string;
  /** canaryCommitHash of what the reveal will say. */
  commitHash: string;
  timestamp: number;
  signature: string;
}

export type CanaryKind = 'fake' | 'real' | 'pair';

/** The maker opens a sealed test: which account it was and what the right answer was. */
export interface CanaryReveal {
  type: 'canary_reveal';
  accountId: string;
  canaryId: string;
  /** fake: should fail; real: should pass; pair: two accounts of one person. */
  kind: CanaryKind;
  subjectId: string;
  /** The second account of a pair test; else null. */
  otherId: string | null;
  /** 64 hex the maker chose, so nobody can guess a sealed test by trying accounts. */
  salt: string;
  timestamp: number;
  signature: string;
  /** The test account signs too, so a maker can only close accounts it controls. */
  subjectSignature: string;
  otherSignature: string | null;
}

/** Two accounts sign one message: they have one owner. The newer closes. */
export interface SameOwnerProof {
  type: 'same_owner_proof';
  /** Who sends it. Signer; gets the finder share (never the newer account). */
  accountId: string;
  olderId: string;
  newerId: string;
  timestamp: number;
  signature: string;
  olderSignature: string;
  newerSignature: string;
}

export type HumanOperation = FlagOpen | FlagWithdraw | RecheckRequest | MeetingAttest | PairVerdict | CanaryCommit | CanaryReveal | SameOwnerProof;
export type HumanOperationType = HumanOperation['type'];

/** The fields a signature covers: everything but the signatures. */
type CoSignatures = 'signature' | 'personSignature' | 'subjectSignature' | 'otherSignature' | 'olderSignature' | 'newerSignature';
export type UnsignedHumanOperation = HumanOperation extends infer O ? (O extends HumanOperation ? Omit<O, CoSignatures & keyof O> : never) : never;

/** Most proof-of-human operations in one block. */
export const MAX_HUMAN_OPS_PER_BLOCK = 100;
/** A signed operation is good for a day (and up to 5 minutes early, for clock skew). */
export const HUMAN_OP_MAX_AGE_SEC = 24 * 3600;
export const HUMAN_OP_MAX_FUTURE_SEC = 300;
/**
 * A meeting must land within this long of the time its miner signed: the
 * person countersigns while with the miner, so an old code (a photo of one)
 * is worth nothing later. Not less: a block may be stamped up to 5 minutes
 * ahead (network/block-validator.ts DEFAULT_MAX_TIMESTAMP_DRIFT_SEC), and one
 * stamped so must not be able to refuse, or clear from every queue, the
 * meetings signed just before it.
 */
export const MEETING_MAX_AGE_SEC = 600;

/** The bytes every signature on the op covers, behind the chain prefix. The apps build exactly the same. */
export function humanCanonical(op: UnsignedHumanOperation | HumanOperation): string {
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
    case 'canary_commit':
      return JSON.stringify([op.type, op.accountId, op.commitHash, op.timestamp]);
    case 'canary_reveal':
      return JSON.stringify([op.type, op.accountId, op.canaryId, op.kind, op.subjectId, op.otherId, op.salt, op.timestamp]);
    case 'same_owner_proof':
      return JSON.stringify([op.type, op.accountId, op.olderId, op.newerId, op.timestamp]);
  }
}

/** What a test case's commit seals. The maker keeps kind, accounts and salt until the reveal. */
export function canaryCommitHash(kind: CanaryKind, subjectId: string, otherId: string | null, salt: string): string {
  return sha256(JSON.stringify(['ae.canary.v1', kind, subjectId, otherId, salt]));
}

/** An id for a row an op makes, from what was signed and the chain it was signed for. */
export function humanOpId(op: HumanOperation | UnsignedHumanOperation, domain: ChainDomain, tag: string): string {
  return sha256(derivedIdSeed(domain, tag, humanCanonical(op))).slice(0, 40);
}

export function signHumanBytes(op: UnsignedHumanOperation | HumanOperation, privateKey: string, domain: ChainDomain): string {
  return sign(chainOpSigningBytes(domain, humanCanonical(op)), privateKey);
}

/** Sign as the op's accountId. Co-signatures are added by the other key holders with signHumanBytes. */
export function signHumanOperation<T extends UnsignedHumanOperation>(op: T, privateKey: string, domain: ChainDomain): T & { signature: string } {
  return { ...op, signature: signHumanBytes(op, privateKey, domain) };
}

const ID = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const isHash = (v: unknown): v is string => typeof v === 'string' && HASH.test(v);
const isSig = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 16_384;

const KEYS: Record<HumanOperationType, readonly string[]> = {
  flag_open: ['type', 'accountId', 'targetId', 'otherId', 'evidenceHash', 'timestamp', 'signature'],
  flag_withdraw: ['type', 'accountId', 'flagId', 'timestamp', 'signature'],
  recheck_request: ['type', 'accountId', 'flagId', 'timestamp', 'signature'],
  meeting_attest: ['type', 'accountId', 'subject', 'personId', 'timestamp', 'signature', 'personSignature'],
  pair_verdict: ['type', 'accountId', 'subject', 'verdict', 'timestamp', 'signature'],
  canary_commit: ['type', 'accountId', 'commitHash', 'timestamp', 'signature'],
  canary_reveal: [
    'type', 'accountId', 'canaryId', 'kind', 'subjectId', 'otherId', 'salt', 'timestamp', 'signature', 'subjectSignature', 'otherSignature',
  ],
  same_owner_proof: ['type', 'accountId', 'olderId', 'newerId', 'timestamp', 'signature', 'olderSignature', 'newerSignature'],
};

/** Why this is not a well-formed operation, or null. Reads no state: block validation refuses a block over it. */
export function humanOperationShapeProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  const op = raw as Record<string, unknown>;
  // Own keys only: 'toString' or '__proto__' are "in" every object.
  if (typeof op.type !== 'string' || !Object.hasOwn(KEYS, op.type)) return 'unknown proof-of-human operation';
  const keys = KEYS[op.type as HumanOperationType];
  for (const key of keys) if (!Object.hasOwn(op, key)) return `missing field "${key}"`;
  for (const key of Object.keys(op)) if (!keys.includes(key)) return `unexpected field "${key}"`;
  if (!isId(op.accountId)) return 'accountId must be a full account number';
  if (!Number.isSafeInteger(op.timestamp) || (op.timestamp as number) < 0) return 'timestamp must be a whole number of seconds';
  if (!isSig(op.signature)) return 'signature must be a signature';
  switch (op.type as HumanOperationType) {
    case 'flag_open':
      if (!isId(op.targetId)) return 'targetId must be a full account number';
      if (op.otherId !== null && !isId(op.otherId)) return 'otherId must be a full account number, or null';
      if (op.targetId === op.accountId || op.otherId === op.accountId) return 'an account cannot flag itself';
      if (op.otherId === op.targetId) return 'a same-person flag names two different accounts';
      return isHash(op.evidenceHash) ? null : 'evidenceHash must be a sha256 hash';
    case 'flag_withdraw':
    case 'recheck_request':
      return isId(op.flagId) ? null : 'flagId must name a flag';
    case 'meeting_attest':
      if (!isId(op.subject)) return 'subject must name a review or a pair check';
      if (!isId(op.personId)) return 'personId must be a full account number';
      if (op.personId === op.accountId) return 'a miner cannot meet itself';
      return isSig(op.personSignature) ? null : 'personSignature must be a signature';
    case 'pair_verdict':
      if (!isId(op.subject)) return 'subject must name a pair check';
      return op.verdict === 'one' || op.verdict === 'two' ? null : 'verdict must be one or two';
    case 'canary_commit':
      return isHash(op.commitHash) ? null : 'commitHash must be a sha256 hash';
    case 'canary_reveal':
      if (!isId(op.canaryId)) return 'canaryId must name a test case';
      if (op.kind !== 'fake' && op.kind !== 'real' && op.kind !== 'pair') return 'kind must be fake, real or pair';
      if (!isId(op.subjectId)) return 'subjectId must be a full account number';
      if (!isHash(op.salt)) return 'salt must be 64 hex characters';
      if (!isSig(op.subjectSignature)) return 'subjectSignature must be a signature';
      if (op.kind === 'pair') {
        if (!isId(op.otherId) || op.otherId === op.subjectId) return 'a pair test names a second, different account';
        return isSig(op.otherSignature) ? null : 'otherSignature must be a signature';
      }
      if (op.otherId !== null || op.otherSignature !== null) return 'only a pair test names a second account';
      return null;
    case 'same_owner_proof':
      if (!isId(op.olderId) || !isId(op.newerId)) return 'olderId and newerId must be full account numbers';
      if (op.olderId === op.newerId) return 'a proof joins two different accounts';
      if (op.accountId === op.newerId) return 'the account that closes cannot send its own proof';
      if (!isSig(op.olderSignature) || !isSig(op.newerSignature)) return 'both accounts must sign';
      return null;
  }
}

/** Every key that must have signed, with its signature. */
export function humanSigners(op: HumanOperation): Array<{ accountId: string; signature: string }> {
  const out = [{ accountId: op.accountId, signature: op.signature }];
  if (op.type === 'meeting_attest') out.push({ accountId: op.personId, signature: op.personSignature });
  if (op.type === 'canary_reveal') {
    out.push({ accountId: op.subjectId, signature: op.subjectSignature });
    if (op.otherId !== null && op.otherSignature !== null) out.push({ accountId: op.otherId, signature: op.otherSignature });
  }
  if (op.type === 'same_owner_proof') {
    out.push({ accountId: op.olderId, signature: op.olderSignature }, { accountId: op.newerId, signature: op.newerSignature });
  }
  return out;
}

/**
 * Why the op's signatures do not all verify, or null. `keyOf` gives an account's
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

/** One op once, however its signatures are written. */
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
  if (op.type === 'meeting_attest' && atSec - op.timestamp > MEETING_MAX_AGE_SEC) return 'a meeting must reach the chain within 10 minutes of being signed';
  if (op.timestamp - atSec > HUMAN_OP_MAX_FUTURE_SEC) return "this operation is signed with a time in the future; check this device's clock";
  return null;
}
