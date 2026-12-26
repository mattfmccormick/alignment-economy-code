// Court operations that ride a block.
//
// The court used to run on each node by itself: a filing, a vote or an appeal
// changed only the database of the node that received it, so nodes could hold
// different cases, different juries and different verdicts. Every court step is
// now a signed operation in a block lane, applied at commit on every node in
// block order (court/case-apply.ts), and every deadline runs from block
// timestamps (court/sweep.ts). Same lifecycle as the other lanes: an API route
// or a peer's gossip checks the operation in full and queues it here, the
// proposer drains the queue into the next block, the block hash covers the
// lane, and every node applies it.
//
// Binding. The signed bytes name the network id AND the genesis block hash, and
// every id derived from an operation (case id, argument id) folds both in too.
// The same keys on a testnet, or on an older genesis of this network, sign
// different bytes, so their operations cannot be replayed here.
//
// Replay inside this chain. Every operation is fresh only for a day around the
// block that carries it (SIGNED_OP_MAX_AGE_SEC / SIGNED_OP_MAX_FUTURE_SEC, checked
// against the block timestamp at apply), and every effect is single-use in
// chain state: a filing's case id and an argument's id come from its signature
// and are kept for good, a vote fills one seat once, and withdraw, demand trial
// and appeal each need a case status they move the case out of.

import type { DatabaseSync } from 'node:sqlite';
import { sha256, sign, verify } from '../core/crypto.js';
import { getAccount } from '../core/account.js';
import { chainDomain, chainOpSigningString, derivedIdSeed, type ChainDomain } from '../core/chain-domain.js';
import { SIGNED_OP_MAX_AGE_SEC, SIGNED_OP_MAX_FUTURE_SEC } from '../core/consensus/signed-op-sequence.js';

export type CaseType = 'not_human' | 'duplicate_account';
export type JuryVote = 'human' | 'not_human';
export type ArgumentOffer = 'call' | 'in_person';

/** A file a party points to: its name and SHA-256. The file itself never rides the chain. */
export interface CourtAttachment {
  name: string;
  hash: string;
}

interface CourtOpBase {
  accountId: string;
  /** Unix seconds the account signed at. Fresh for a day around the carrying block. */
  timestamp: number;
  signature: string;
}

export interface CourtOpFile extends CourtOpBase {
  type: 'court_file';
  defendantId: string;
  caseType: CaseType;
  /** The other account of a duplicate_account case; '' for not_human. */
  counterpartId: string;
  /** Percent of the challenger's earned balance to stake (the floor applies). */
  stakePercent: number;
  /** Opening argument, up to MAX_ARGUMENT_CHARS; may be ''. */
  text: string;
  attachments: CourtAttachment[];
}

export interface CourtOpArgue extends CourtOpBase {
  type: 'court_argue';
  caseId: string;
  text: string;
  attachments: CourtAttachment[];
  offers: ArgumentOffer[];
}

export interface CourtOpWithdraw extends CourtOpBase {
  type: 'court_withdraw';
  caseId: string;
}

export interface CourtOpDemandTrial extends CourtOpBase {
  type: 'court_demand_trial';
  caseId: string;
}

export interface CourtOpVoteCommit extends CourtOpBase {
  type: 'court_vote_commit';
  caseId: string;
  round: number;
  /** sha256 of the vote and a secret salt (court/vote-commitment.ts). */
  commitment: string;
}

export interface CourtOpVoteReveal extends CourtOpBase {
  type: 'court_vote_reveal';
  caseId: string;
  round: number;
  vote: JuryVote;
  salt: string;
}

export interface CourtOpAppeal extends CourtOpBase {
  type: 'court_appeal';
  caseId: string;
  /** Challenger: percent of earned to stake again (the floor applies). Defendant: 0 (appeals are free). */
  stakePercent: number;
}

export type CourtOperation =
  | CourtOpFile
  | CourtOpArgue
  | CourtOpWithdraw
  | CourtOpDemandTrial
  | CourtOpVoteCommit
  | CourtOpVoteReveal
  | CourtOpAppeal;

export type CourtOperationType = CourtOperation['type'];

export const COURT_OPERATION_TYPES: readonly CourtOperationType[] = [
  'court_file',
  'court_argue',
  'court_withdraw',
  'court_demand_trial',
  'court_vote_commit',
  'court_vote_reveal',
  'court_appeal',
];

export const MAX_ARGUMENT_CHARS = 5000;
export const MAX_ATTACHMENTS = 10;
export const MAX_ARGUMENTS_PER_PARTY = 50;
/** Court operations one block may carry. */
export const MAX_COURT_OPS_PER_BLOCK = 200;
/**
 * Of those, operations that read every miner to apply (a filing checks the
 * jury pool; a trial demand and an appeal fix it): at most this many a block.
 */
export const MAX_COURT_POOL_OPS_PER_BLOCK = 20;

/** Does applying this operation read every miner (see MAX_COURT_POOL_OPS_PER_BLOCK)? */
export function isCourtPoolOperation(op: { type?: unknown } | null | undefined): boolean {
  const t = op?.type;
  return t === 'court_file' || t === 'court_demand_trial' || t === 'court_appeal';
}
/** Operations this node keeps queued at most, and per account. */
export const MAX_PENDING_COURT_OPS = 2000;
export const MAX_PENDING_COURT_OPS_PER_ACCOUNT = 20;

const ACCOUNT_ID_RE = /^[0-9a-f]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const OFFERS: ReadonlySet<string> = new Set(['call', 'in_person']);

// ─── Chain binding ─────────────────────────────────────────────────────────

// Court operations bind the chain the way every other lane does
// (core/chain-domain.ts): the signed bytes start with "ae-chain-op-v1", the
// network id and the genesis block hash, and every id derived from an
// operation folds in both.

/** What every court signature and derived id is bound to. */
export type ChainBinding = ChainDomain;

export function chainBinding(db: DatabaseSync): ChainBinding {
  return chainDomain(db);
}

// ─── Canonical bytes ───────────────────────────────────────────────────────

function attachmentsField(list: CourtAttachment[]): string[][] {
  return list.map((a) => [a.name, a.hash]);
}

function fieldsFor(op: CourtOperation): unknown[] {
  switch (op.type) {
    case 'court_file':
      return [op.type, op.accountId, op.timestamp, op.defendantId, op.caseType, op.counterpartId, op.stakePercent, op.text, attachmentsField(op.attachments)];
    case 'court_argue':
      return [op.type, op.accountId, op.timestamp, op.caseId, op.text, attachmentsField(op.attachments), op.offers];
    case 'court_withdraw':
    case 'court_demand_trial':
      return [op.type, op.accountId, op.timestamp, op.caseId];
    case 'court_vote_commit':
      return [op.type, op.accountId, op.timestamp, op.caseId, op.round, op.commitment];
    case 'court_vote_reveal':
      return [op.type, op.accountId, op.timestamp, op.caseId, op.round, op.vote, op.salt];
    case 'court_appeal':
      return [op.type, op.accountId, op.timestamp, op.caseId, op.stakePercent];
  }
}

/**
 * The exact string a court operation's signature covers. The wallet builds the
 * same string (ae-app/src/lib/court-ops.ts; tests/court-app-signing.test.ts checks).
 */
export function courtCanonicalBytes(op: CourtOperation, binding: ChainBinding): string {
  return chainOpSigningString(binding, `ae.court.op.v1|${JSON.stringify(fieldsFor(op))}`);
}

// ─── Derived ids ───────────────────────────────────────────────────────────

function derive(kind: string, signature: string, binding: ChainBinding): string {
  return sha256(derivedIdSeed(binding, `ae.court.${kind}.v1`, signature)).slice(0, 40);
}

export function deriveCaseId(op: CourtOpFile, binding: ChainBinding): string {
  return derive('case', op.signature, binding);
}

export function deriveArgumentId(op: CourtOpFile | CourtOpArgue, binding: ChainBinding): string {
  return derive('argument', op.signature, binding);
}

// ─── Shape ─────────────────────────────────────────────────────────────────

const ALLOWED_KEYS: Record<CourtOperationType, readonly string[]> = {
  court_file: ['type', 'accountId', 'timestamp', 'signature', 'defendantId', 'caseType', 'counterpartId', 'stakePercent', 'text', 'attachments'],
  court_argue: ['type', 'accountId', 'timestamp', 'signature', 'caseId', 'text', 'attachments', 'offers'],
  court_withdraw: ['type', 'accountId', 'timestamp', 'signature', 'caseId'],
  court_demand_trial: ['type', 'accountId', 'timestamp', 'signature', 'caseId'],
  court_vote_commit: ['type', 'accountId', 'timestamp', 'signature', 'caseId', 'round', 'commitment'],
  court_vote_reveal: ['type', 'accountId', 'timestamp', 'signature', 'caseId', 'round', 'vote', 'salt'],
  court_appeal: ['type', 'accountId', 'timestamp', 'signature', 'caseId', 'stakePercent'],
};

/**
 * Text the court stores: well-formed Unicode (no lone surrogate halves) and no
 * control characters except tab, line feed and carriage return (and none at
 * all in file names). Control characters serve no reader, and in JSON each
 * one costs six bytes, so they would let a post outgrow its character limit
 * on the wire.
 */
// eslint-disable-next-line no-control-regex
const TEXT_FORBIDDEN_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// eslint-disable-next-line no-control-regex
const NAME_FORBIDDEN_RE = /[\u0000-\u001f\u007f-\u009f]/;

function textProblem(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > MAX_ARGUMENT_CHARS) return `text must be at most ${MAX_ARGUMENT_CHARS} characters`;
  if (TEXT_FORBIDDEN_RE.test(v)) return 'text may not contain control characters (other than tabs and line breaks) or broken characters';
  return null;
}

function attachmentsProblem(raw: unknown): string | null {
  if (!Array.isArray(raw)) return 'attachments must be a list';
  if (raw.length > MAX_ATTACHMENTS) return `at most ${MAX_ATTACHMENTS} files per post`;
  for (const a of raw) {
    if (a === null || typeof a !== 'object' || Array.isArray(a)) return 'each file must be an object';
    const keys = Object.keys(a);
    if (keys.length !== 2 || !keys.includes('name') || !keys.includes('hash')) return 'each file has exactly a name and a hash';
    const { name, hash } = a as { name: unknown; hash: unknown };
    if (typeof name !== 'string' || name.trim() !== name || name.length < 1 || name.length > 200) {
      return 'each file needs a trimmed name of 1 to 200 characters';
    }
    if (NAME_FORBIDDEN_RE.test(name) || TEXT_FORBIDDEN_RE.test(name)) return 'file names may not contain control characters or broken characters';
    if (typeof hash !== 'string' || !HEX64_RE.test(hash)) return 'each file needs its SHA-256 fingerprint (64 lowercase hex)';
  }
  return null;
}

function percentProblem(v: unknown): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) return 'stakePercent must be a number from 0 to 100';
  // Two decimals at most, so every node computes the same basis points.
  if (Math.round(v * 100) !== v * 100) return 'stakePercent has at most two decimals';
  return null;
}

/** Why `raw` is not a well-formed court operation, or null. Checks shape only, not signature or state. */
export function courtOperationShapeProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'operation must be an object';
  const op = raw as Record<string, unknown>;
  const type = op.type as CourtOperationType;
  if (!COURT_OPERATION_TYPES.includes(type)) return `unknown court operation type ${JSON.stringify(op.type)}`;
  const allowed = ALLOWED_KEYS[type];
  for (const k of Object.keys(op)) if (!allowed.includes(k)) return `unexpected field ${k}`;
  for (const k of allowed) if (!(k in op)) return `missing field ${k}`;
  if (typeof op.accountId !== 'string' || !ACCOUNT_ID_RE.test(op.accountId)) return 'accountId must be 40 lowercase hex';
  if (typeof op.timestamp !== 'number' || !Number.isSafeInteger(op.timestamp) || op.timestamp <= 0) return 'timestamp must be whole seconds';
  if (typeof op.signature !== 'string' || !/^[0-9a-f]+$/.test(op.signature) || op.signature.length > 20_000) {
    return 'signature must be hex';
  }
  if (type !== 'court_file' && (typeof op.caseId !== 'string' || !ACCOUNT_ID_RE.test(op.caseId))) {
    return 'caseId must be 40 lowercase hex';
  }
  switch (type) {
    case 'court_file': {
      if (typeof op.defendantId !== 'string' || !ACCOUNT_ID_RE.test(op.defendantId)) return 'defendantId must be 40 lowercase hex';
      if (op.caseType !== 'not_human' && op.caseType !== 'duplicate_account') return 'caseType must be not_human or duplicate_account';
      if (typeof op.counterpartId !== 'string') return 'counterpartId must be a string';
      if (op.caseType === 'not_human' && op.counterpartId !== '') return 'a not_human case has no counterpart';
      if (op.caseType === 'duplicate_account' && !ACCOUNT_ID_RE.test(op.counterpartId)) {
        return 'a duplicate_account case names the other account (40 lowercase hex)';
      }
      const p = percentProblem(op.stakePercent);
      if (p) return p;
      const t = textProblem(op.text);
      if (t) return t;
      return attachmentsProblem(op.attachments);
    }
    case 'court_argue': {
      const t = textProblem(op.text);
      if (t) return t;
      const a = attachmentsProblem(op.attachments);
      if (a) return a;
      if (!Array.isArray(op.offers) || op.offers.length > 2) return 'offers must be a list of call and/or in_person';
      const seen = new Set<string>();
      for (const o of op.offers) {
        if (typeof o !== 'string' || !OFFERS.has(o) || seen.has(o)) return 'offers must be a list of call and/or in_person, each once';
        seen.add(o);
      }
      if ((op.text as string).trim() === '' && (op.attachments as unknown[]).length === 0 && op.offers.length === 0) {
        return 'an argument needs text, a file or an offer to meet';
      }
      return null;
    }
    case 'court_withdraw':
    case 'court_demand_trial':
      return null;
    case 'court_vote_commit':
      if (op.round !== 1 && op.round !== 2) return 'round must be 1 or 2';
      if (typeof op.commitment !== 'string' || !HEX64_RE.test(op.commitment)) return 'commitment must be 64 lowercase hex';
      return null;
    case 'court_vote_reveal':
      if (op.round !== 1 && op.round !== 2) return 'round must be 1 or 2';
      if (op.vote !== 'human' && op.vote !== 'not_human') return 'vote must be human or not_human';
      if (typeof op.salt !== 'string' || !HEX64_RE.test(op.salt)) return 'salt must be 64 lowercase hex';
      return null;
    case 'court_appeal':
      return percentProblem(op.stakePercent);
  }
}

// ─── Sign / verify ─────────────────────────────────────────────────────────

/** An operation before it is signed. */
export type UnsignedCourtOperation = CourtOperation extends infer T
  ? T extends CourtOperation
    ? Omit<T, 'signature'>
    : never
  : never;

export function signCourtOperation(
  unsigned: UnsignedCourtOperation,
  privateKey: string,
  binding: ChainBinding,
): CourtOperation {
  const withBlank = { ...unsigned, signature: '' } as CourtOperation;
  const bytes = new TextEncoder().encode(courtCanonicalBytes(withBlank, binding));
  return { ...unsigned, signature: sign(bytes, privateKey) } as CourtOperation;
}

/** Does the signature verify against this account key, on this network and genesis? Checks shape too. */
export function verifyCourtOperation(op: CourtOperation, accountPublicKey: string, binding: ChainBinding): boolean {
  try {
    if (courtOperationShapeProblem(op) !== null) return false;
    const bytes = new TextEncoder().encode(courtCanonicalBytes(op, binding));
    return verify(bytes, op.signature, accountPublicKey);
  } catch {
    return false;
  }
}

/** The signer's key from chain state, or why it cannot be had. */
export function courtSignatureProblem(db: DatabaseSync, op: CourtOperation): string | null {
  const shape = courtOperationShapeProblem(op);
  if (shape) return shape;
  const acct = getAccount(db, op.accountId);
  if (!acct) return `account not found: ${op.accountId}`;
  if (!verifyCourtOperation(op, acct.publicKey, chainBinding(db))) return 'signature does not verify';
  return null;
}

/** Is the operation's timestamp fresh against this time (a block timestamp at apply, the clock at admission)? */
export function courtTimestampProblem(op: CourtOperation, nowSec: number): string | null {
  if (op.timestamp < nowSec - SIGNED_OP_MAX_AGE_SEC) return 'operation is more than a day old';
  if (op.timestamp > nowSec + SIGNED_OP_MAX_FUTURE_SEC) return 'operation is signed in the future';
  return null;
}

/**
 * Order-dependent hash of the lane (apply order matters), folded into the block
 * hash. It covers each operation's canonical fields (the same positional list
 * the signature covers, so every value of the operation and nothing about how
 * its JSON was laid out) plus the signature. Anything the lane hash does not
 * fix (the key order inside a file object) must never reach a consensus table
 * as arrived: case-apply.ts stores a rebuilt form.
 */
export function computeCourtOperationsHash(ops: CourtOperation[]): string {
  if (ops.length === 0) return sha256('no-court-operations');
  // Signatures included: case and argument ids come from them.
  return sha256(JSON.stringify(ops.map((op) => [fieldsFor(op), op.signature])));
}


/**
 * What an operation says, without its signature: the hash of its canonical
 * fields. Two copies of one operation with differently encoded signatures have
 * the same key, so the queue and the block lane treat them as one operation.
 */
export function courtOpContentKey(op: CourtOperation): string {
  return sha256(`ae.court.opkey.v1|${JSON.stringify(fieldsFor(op))}`);
}

/** Bytes an operation takes on the wire (its JSON, UTF-8). The block lane has a budget of these. */
export function courtOpWireBytes(op: CourtOperation): number {
  return Buffer.byteLength(JSON.stringify(op), 'utf8');
}

/**
 * Wire bytes of court operations one block may carry, so a full lane stays far
 * below the block build budget and size limit (core/block-size.ts: 6 MiB and
 * 8 MiB of block content, inside a 16 MiB peer message). A signed vote is
 * about 7 KB (the ML-DSA-65 signature is most of it), so 200 votes fit; the
 * largest argument is about 30 KB, so about 65 of those do. The producer stops
 * filling at this budget (court/admission.ts) and a block over it is refused
 * (network/block-validator.ts).
 */
export const MAX_COURT_LANE_BYTES = 2_000_000;

// ─── Persisted queue ───────────────────────────────────────────────────────

/** Who put an operation in this node's queue: this node's own API, or a peer (by its authenticated key). */
export type CourtOpSource = 'local' | `peer:${string}`;

/** Operations from peers stop being taken past this many queued, keeping the rest of the queue for this node's own users. */
export const PEER_COURT_QUEUE_LIMIT = 1500;
/** Operations one peer may have waiting here. */
export const MAX_PENDING_COURT_OPS_PER_PEER = 200;

/** Why the queue cannot take this operation now, or null. */
export function courtQueueProblem(db: DatabaseSync, op: CourtOperation, source: CourtOpSource = 'local'): string | null {
  const count = (sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { c: number }).c;
  if (db.prepare('SELECT 1 FROM pending_court_operations WHERE op_key = ?').get(courtOpContentKey(op))) return 'already queued';
  const total = count('SELECT COUNT(*) AS c FROM pending_court_operations');
  if (total >= MAX_PENDING_COURT_OPS) return 'the court queue is full; try again shortly';
  if (count('SELECT COUNT(*) AS c FROM pending_court_operations WHERE account_id = ?', op.accountId) >= MAX_PENDING_COURT_OPS_PER_ACCOUNT) {
    return `this account already has ${MAX_PENDING_COURT_OPS_PER_ACCOUNT} court operations waiting`;
  }
  if (source !== 'local') {
    if (total >= PEER_COURT_QUEUE_LIMIT) return "the court queue is nearly full; keeping the rest for this node's own users";
    if (count('SELECT COUNT(*) AS c FROM pending_court_operations WHERE source = ?', source) >= MAX_PENDING_COURT_OPS_PER_PEER) {
      return `this peer already has ${MAX_PENDING_COURT_OPS_PER_PEER} court operations waiting here`;
    }
  }
  return null;
}

/**
 * Queue a checked operation for the next block this node proposes. Returns
 * false when it is already queued or the queue is full (overall, for this
 * account, or for this peer). Callers check the operation in full first
 * (court/admission.ts).
 */
export function enqueueCourtOperation(
  db: DatabaseSync,
  op: CourtOperation,
  nowSec = Math.floor(Date.now() / 1000),
  source: CourtOpSource = 'local',
): boolean {
  if (courtQueueProblem(db, op, source) !== null) return false;
  const res = db
    .prepare(
      `INSERT OR IGNORE INTO pending_court_operations (account_id, signature, op_json, created_at, source, op_key, op_timestamp, op_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(op.accountId, op.signature, JSON.stringify(op), nowSec, source, courtOpContentKey(op), op.timestamp, courtOpWireBytes(op));
  return Number(res.changes) > 0;
}

export interface QueuedCourtOperation {
  id: number;
  op: CourtOperation | null;
  bytes: number;
}

/**
 * Queued operations in the order a proposer considers them: this node's own
 * users' first, then one from each peer in turn (each peer's oldest, then each
 * peer's second, ...), so one source flooding the queue cannot crowd out the
 * rest. Pages of `limit`, skipping the ids in `skip` (already taken or kept).
 * A row whose JSON does not parse comes back with op null (the caller drops it).
 */
export function pageCourtQueue(db: DatabaseSync, skip: number[], limit: number): QueuedCourtOperation[] {
  const rows = db
    .prepare(
      `SELECT id, op_json, op_bytes FROM (
         SELECT id, op_json, op_bytes,
                CASE WHEN source = 'local' THEN 0 ELSE 1 END AS grp,
                ROW_NUMBER() OVER (PARTITION BY source ORDER BY id) AS rk
           FROM pending_court_operations
          WHERE id NOT IN (SELECT value FROM json_each(?))
       )
       ORDER BY grp ASC, rk ASC, id ASC
       LIMIT ?`,
    )
    .all(JSON.stringify(skip), limit) as Array<{ id: number; op_json: string; op_bytes: number }>;
  return rows.map((r) => {
    let op: CourtOperation | null = null;
    try {
      op = JSON.parse(r.op_json) as CourtOperation;
    } catch {
      op = null;
    }
    return { id: r.id, op, bytes: r.op_bytes };
  });
}

export function deleteQueuedCourtOperation(db: DatabaseSync, id: number): void {
  db.prepare('DELETE FROM pending_court_operations WHERE id = ?').run(id);
}

/** Drop operations a committed block carried (by content: one operation, however its signature is written). */
export function removeAppliedCourtOperations(db: DatabaseSync, applied: CourtOperation[]): number {
  let removed = 0;
  const del = db.prepare('DELETE FROM pending_court_operations WHERE op_key = ? OR signature = ?');
  for (const op of applied) removed += Number(del.run(courtOpContentKey(op), op.signature).changes);
  return removed;
}

/**
 * Drop queued operations too old to ever apply: by the time the operation was
 * SIGNED (its own timestamp), which is what apply checks, not by when this node
 * queued it. An operation signed a day ago and queued a minute ago is dead.
 */
export function removeStaleCourtOperations(db: DatabaseSync, nowSec: number): number {
  return Number(
    db.prepare('DELETE FROM pending_court_operations WHERE op_timestamp < ?').run(nowSec - SIGNED_OP_MAX_AGE_SEC).changes,
  );
}

export function pendingCourtOperationCount(db: DatabaseSync): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM pending_court_operations').get() as { c: number }).c;
}
