// Closed lanes: vouches, verification panels and the court.
//
// The add chain (docs/add-chain-plan.md) took their place. Their code is gone,
// but a block still has a place for each of these three lists of operations:
// the block hash covers all three, and a block is checked against the same
// rules as before (shape, a known signer, a signature that verifies, the size
// caps), so every block reads and hashes exactly as it did. This file keeps
// only that: the operations' form, their signed bytes, the lane hashes and
// the checks. Nothing is applied: every node skips every such operation
// (core/consensus/apply-operations.ts). A node with this code never proposes
// one; a node still on older code may, and both skip it the same way.
//
// A new network could drop the three lanes and these checks with them.

import type { DatabaseSync } from 'node:sqlite';
import { sha256, sign, verify } from '../crypto.js';
import { chainDomain, chainOpSigningBytes, chainOpSigningString, type ChainDomain } from '../chain-domain.js';

// ─── Court ─────────────────────────────────────────────────────────────────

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

const ACCOUNT_ID_RE = /^[0-9a-f]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const OFFERS: ReadonlySet<string> = new Set(['call', 'in_person']);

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
 * The exact string a court operation's signature covers.
 */
export function courtCanonicalBytes(op: CourtOperation, binding: ChainBinding): string {
  return chainOpSigningString(binding, `ae.court.op.v1|${JSON.stringify(fieldsFor(op))}`);
}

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

/**
 * Order-dependent hash of the lane (apply order matters), folded into the block
 * hash. It covers each operation's canonical fields (the same positional list
 * the signature covers, so every value of the operation and nothing about how
 * its JSON was laid out) plus the signature. Anything the lane hash does not
 * fix (the key order inside a file object) never reached a consensus table
 * as arrived, when the court applied operations.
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
 * largest argument is about 30 KB, so about 65 of those do. A block over it is
 * refused (network/block-validator.ts).
 */
export const MAX_COURT_LANE_BYTES = 2_000_000;

// ─── Vouches ───────────────────────────────────────────────────────────────

export interface VouchOpCreate {
  type: 'vouch_create';
  /** The account creating the vouch and staking its own points. Signer. */
  voucherId: string;
  /** The account being vouched for. */
  vouchedId: string;
  /** Percentage of the voucher's holdings to stake (0 < p <= 100). */
  stakePercent: number;
  /** Unix seconds; part of the signed bytes and the replay window. */
  timestamp: number;
  /** ML-DSA-65 signature by the voucher over vouchCanonicalBytes(op). */
  signature: string;
}

export interface VouchOpWithdraw {
  type: 'vouch_withdraw';
  /** The voucher withdrawing — must equal the vouch's voucherId. Signer. */
  voucherId: string;
  /** The vouch being withdrawn (deterministic id from the create op). */
  vouchId: string;
  timestamp: number;
  signature: string;
}

export type VouchOperation = VouchOpCreate | VouchOpWithdraw;

/**
 * Stable, fixed-order fingerprint of one operation. None of the values can
 * contain a pipe (hex ids, an integer, a decimal), so no escaping is needed.
 * The 'vouch_create' / 'vouch_withdraw' tag keeps the two shapes from ever
 * producing the same bytes. The signature covers them behind the chain prefix
 * (core/chain-domain.ts: network id and genesis hash), so a vouch signed for
 * one chain is not valid on another.
 */
function vouchCanonicalBytes(op: VouchOperation): string {
  if (op.type === 'vouch_create') {
    return `vouch_create|${op.voucherId}|${op.vouchedId}|${op.stakePercent}|${op.timestamp}`;
  }
  return `vouch_withdraw|${op.voucherId}|${op.vouchId}|${op.timestamp}`;
}

export type SignVouchCreateInput = Omit<VouchOpCreate, 'type' | 'signature'> & {
  voucherPrivateKey: string;
  /** The chain this vouch is for: chainDomain(db), or networkId + genesisHash from /status. */
  domain: ChainDomain;
};
export type SignVouchWithdrawInput = Omit<VouchOpWithdraw, 'type' | 'signature'> & {
  voucherPrivateKey: string;
  domain: ChainDomain;
};

export function signVouchCreate(input: SignVouchCreateInput): VouchOpCreate {
  const unsigned: Omit<VouchOpCreate, 'signature'> = {
    type: 'vouch_create',
    voucherId: input.voucherId,
    vouchedId: input.vouchedId,
    stakePercent: input.stakePercent,
    timestamp: input.timestamp,
  };
  const bytes = chainOpSigningBytes(input.domain, vouchCanonicalBytes(unsigned as VouchOperation));
  return { ...unsigned, signature: sign(bytes, input.voucherPrivateKey) };
}

export function signVouchWithdraw(input: SignVouchWithdrawInput): VouchOpWithdraw {
  const unsigned: Omit<VouchOpWithdraw, 'signature'> = {
    type: 'vouch_withdraw',
    voucherId: input.voucherId,
    vouchId: input.vouchId,
    timestamp: input.timestamp,
  };
  const bytes = chainOpSigningBytes(input.domain, vouchCanonicalBytes(unsigned as VouchOperation));
  return { ...unsigned, signature: sign(bytes, input.voucherPrivateKey) };
}

/**
 * Verify an operation's signature against the voucher's account public key,
 * for the chain `domain` names. Pure; does not touch the DB. Returns false on
 * any structural problem instead of throwing, so a block-validation loop can
 * drop the bad ones.
 */
export function verifyVouchOperation(op: VouchOperation, voucherPublicKey: string, domain: ChainDomain): boolean {
  try {
    if (op.type !== 'vouch_create' && op.type !== 'vouch_withdraw') return false;
    if (typeof op.voucherId !== 'string' || op.voucherId.length === 0) return false;
    if (typeof op.timestamp !== 'number' || !Number.isFinite(op.timestamp)) return false;
    if (typeof op.signature !== 'string') return false;
    if (op.type === 'vouch_create') {
      if (typeof op.vouchedId !== 'string' || op.vouchedId.length === 0) return false;
      if (typeof op.stakePercent !== 'number' || !Number.isFinite(op.stakePercent)) return false;
    } else if (typeof op.vouchId !== 'string' || op.vouchId.length === 0) {
      return false;
    }
    return verify(chainOpSigningBytes(domain, vouchCanonicalBytes(op)), op.signature, voucherPublicKey);
  } catch {
    return false;
  }
}

/**
 * Hash of the whole operation set, in shipped order (each op's canonical bytes
 * and signature), folded into the block hash. The block-hash builder passes
 * null (-> '') for the empty case, so a block with no vouch ops hashes exactly
 * as it did before this lane existed.
 */
export function computeVouchOperationsHash(ops: VouchOperation[]): string {
  // Signatures included: apply derived vouch ids from them.
  if (ops.length === 0) return sha256('no-vouch-operations');
  // In shipped (= apply) order; see validator-change.ts computeValidatorChangesHash.
  return sha256(ops.map((o) => `${vouchCanonicalBytes(o)}#${o.signature}`).join('|'));
}

// ─── Verification panels ───────────────────────────────────────────────────

/** Evidence files a panel_create may name at most. */
const EVIDENCE_MAX_FILES = 10;


/** Longest host URL the chain accepts. Generous for a domain plus a proxy path. */
export const MAX_EVIDENCE_HOST_URL_LENGTH = 200;

// scheme://host[:port][/path/segments], lower-case scheme, no trailing slash,
// no userinfo, query or fragment. Host is a DNS name, a dotted IPv4 address
// (which the DNS-name branch also matches) or a bracketed IPv6 literal.
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const HOST_URL_RE = new RegExp(
  `^https?://(?:${LABEL}(?:\\.${LABEL})*|\\[[0-9A-Fa-f:.]{2,45}\\])(?::([0-9]{1,5}))?(?:/[A-Za-z0-9._~-]+)*$`,
);

/**
 * Is this a well-formed evidence host URL? Deterministic: used inside block
 * validation, so every node must give the same answer for the same string.
 */
export function isValidEvidenceHostUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_EVIDENCE_HOST_URL_LENGTH) return false;
  const m = HOST_URL_RE.exec(value);
  if (!m) return false;
  if (m[1] !== undefined) {
    const port = Number(m[1]);
    if (port < 1 || port > 65535) return false;
  }
  // '.' and '..' path segments would let one URL name another path.
  const path = value.replace(/^https?:\/\/[^/]+/, '');
  if (path.split('/').some((seg) => seg === '.' || seg === '..')) return false;
  return true;
}

export interface PanelOpCreate {
  type: 'panel_create';
  /** The individual requesting verification of their own account. Signer. */
  accountId: string;
  /**
   * sha256 (64 lower-case hex) of each evidence file, strictly ascending, at
   * most EVIDENCE_MAX_FILES. Empty for a request with no files (a live call
   * only). The files themselves never ride the chain.
   */
  evidenceHashes: string[];
  /**
   * Public API base URL of the node holding the files (in front of /api/v1),
   * or '' when evidenceHashes is empty.
   */
  evidenceHost: string;
  timestamp: number;
  signature: string;
}

export interface PanelOpScore {
  type: 'panel_score';
  /** The scoring miner's account. Signer; must own an active miner. */
  accountId: string;
  /** Derived id of the panel being scored. */
  panelId: string;
  /** 0-100 whole number. */
  score: number;
  timestamp: number;
  signature: string;
}

export interface PanelOpWithdraw {
  type: 'panel_withdraw';
  /** The applicant taking back their own open request. Signer. */
  accountId: string;
  panelId: string;
  timestamp: number;
  signature: string;
}

export type PanelOperation = PanelOpCreate | PanelOpScore | PanelOpWithdraw;


/**
 * Most panel_create ops one block may carry. A block with more is invalid
 * (block-validator.ts), and apply skips any past it. Each panel asks every
 * active miner for attention, so new requests are let in at a steady pace.
 */
export const MAX_PANEL_CREATES_PER_BLOCK = 10;
/** Most panel ops of any kind one block may carry (block validation refuses more). */
export const MAX_PANEL_OPERATIONS_PER_BLOCK = 200;

// Defensive about types: this also runs on ops straight off the wire (hashing,
// queue cleanup) before or without a shape check, and must never throw there.
function panelCanonicalBytes(op: PanelOperation): string {
  switch (op.type) {
    case 'panel_create': {
      const hashes = Array.isArray(op.evidenceHashes) ? op.evidenceHashes.join(',') : '';
      return `panel_create|${op.accountId}|${op.timestamp}|${String(op.evidenceHost ?? '')}|${hashes}`;
    }
    case 'panel_score':
      return `panel_score|${op.accountId}|${op.panelId}|${op.score}|${op.timestamp}`;
    case 'panel_withdraw':
      return `panel_withdraw|${op.accountId}|${op.panelId}|${op.timestamp}`;
    default:
      return `unknown|${JSON.stringify(op)}`;
  }
}

const HASH_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[0-9a-f]{40}$/;

// Exactly the fields each op defines. A signature covers only these, so any
// other field could be added by whoever relays the op (a proposer included)
// and would ride the block unsigned. Refusing them keeps the lane minimal.
const PANEL_OP_KEYS: Record<PanelOperation['type'], readonly string[]> = {
  panel_create: ['type', 'accountId', 'evidenceHashes', 'evidenceHost', 'timestamp', 'signature'],
  panel_score: ['type', 'accountId', 'panelId', 'score', 'timestamp', 'signature'],
  panel_withdraw: ['type', 'accountId', 'panelId', 'timestamp', 'signature'],
};

/**
 * Why this op is malformed, or null when its shape is acceptable. Pure and
 * deterministic: runs in block validation (checkOperationListShapes), in
 * verifyPanelOperation (so gossip and the API refuse the same ops) and at apply.
 */
export function panelOperationShapeProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  const op = raw as Record<string, unknown>;
  const type = op.type;
  if (type !== 'panel_create' && type !== 'panel_score' && type !== 'panel_withdraw') return 'unknown panel operation type';
  const allowed = PANEL_OP_KEYS[type];
  for (const key of Object.keys(op)) {
    if (!allowed.includes(key)) return `unexpected field "${key}"`;
  }
  if (typeof op.accountId !== 'string' || op.accountId.length === 0) return 'accountId must be a string';
  if (typeof op.timestamp !== 'number' || !Number.isSafeInteger(op.timestamp)) return 'timestamp must be an integer';
  if (typeof op.signature !== 'string' || op.signature.length === 0) return 'signature must be a string';
  if (type === 'panel_create') {
    const hashes = op.evidenceHashes;
    if (!Array.isArray(hashes)) return 'evidenceHashes must be a list';
    if (hashes.length > EVIDENCE_MAX_FILES) return `at most ${EVIDENCE_MAX_FILES} evidence files`;
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      if (typeof h !== 'string' || !HASH_RE.test(h)) return 'each evidence hash must be 64 lower-case hex characters';
      // Strictly ascending: one canonical order and no duplicates, so the same
      // set of files always signs and hashes the same way.
      if (i > 0 && !(h > (hashes[i - 1] as string))) return 'evidence hashes must be sorted and unique';
    }
    if (typeof op.evidenceHost !== 'string') return 'evidenceHost must be a string';
    if (hashes.length === 0) {
      if (op.evidenceHost !== '') return 'evidenceHost must be empty when no files are shared';
    } else if (!isValidEvidenceHostUrl(op.evidenceHost)) {
      return 'evidenceHost must be a plain http(s) address with no query string';
    }
    return null;
  }
  if (typeof op.panelId !== 'string' || !ID_RE.test(op.panelId)) return 'panelId must be a panel id';
  if (type === 'panel_score') {
    if (typeof op.score !== 'number' || !Number.isInteger(op.score) || op.score < 0 || op.score > 100) {
      return 'score must be a whole number 0-100';
    }
  }
  return null;
}

/**
 * Why a block's panel lane is too big, or null. Pure, so it runs with the
 * other shape checks before anything else is known about the block.
 */
export function blockPanelLaneSizeProblem(ops: unknown[]): string | null {
  if (ops.length > MAX_PANEL_OPERATIONS_PER_BLOCK) {
    return `block carries ${ops.length} panel operations; at most ${MAX_PANEL_OPERATIONS_PER_BLOCK} are allowed`;
  }
  const creates = ops.filter((o) => (o as { type?: unknown } | null)?.type === 'panel_create').length;
  if (creates > MAX_PANEL_CREATES_PER_BLOCK) {
    return `block carries ${creates} verification requests; at most ${MAX_PANEL_CREATES_PER_BLOCK} are allowed`;
  }
  return null;
}

/** Signing inputs take the chain the op is for: chainDomain(db), or networkId + genesisHash from /status. */
export type SignPanelCreateInput = {
  accountId: string;
  timestamp: number;
  accountPrivateKey: string;
  domain: ChainDomain;
  /** Defaults to none. Sorted here, so callers may pass them in any order. */
  evidenceHashes?: string[];
  /** Required when evidenceHashes is non-empty. */
  evidenceHost?: string;
};
export type SignPanelScoreInput = {
  accountId: string;
  panelId: string;
  score: number;
  timestamp: number;
  accountPrivateKey: string;
  domain: ChainDomain;
};
export type SignPanelWithdrawInput = {
  accountId: string;
  panelId: string;
  timestamp: number;
  accountPrivateKey: string;
  domain: ChainDomain;
};

export function signPanelCreate(input: SignPanelCreateInput): PanelOpCreate {
  const evidenceHashes = [...(input.evidenceHashes ?? [])].sort();
  const unsigned: Omit<PanelOpCreate, 'signature'> = {
    type: 'panel_create',
    accountId: input.accountId,
    evidenceHashes,
    evidenceHost: evidenceHashes.length > 0 ? (input.evidenceHost ?? '') : '',
    timestamp: input.timestamp,
  };
  const bytes = chainOpSigningBytes(input.domain, panelCanonicalBytes(unsigned as PanelOperation));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

export function signPanelScore(input: SignPanelScoreInput): PanelOpScore {
  const unsigned: Omit<PanelOpScore, 'signature'> = {
    type: 'panel_score',
    accountId: input.accountId,
    panelId: input.panelId,
    score: input.score,
    timestamp: input.timestamp,
  };
  const bytes = chainOpSigningBytes(input.domain, panelCanonicalBytes(unsigned as PanelOperation));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

export function signPanelWithdraw(input: SignPanelWithdrawInput): PanelOpWithdraw {
  const unsigned: Omit<PanelOpWithdraw, 'signature'> = {
    type: 'panel_withdraw',
    accountId: input.accountId,
    panelId: input.panelId,
    timestamp: input.timestamp,
  };
  const bytes = chainOpSigningBytes(input.domain, panelCanonicalBytes(unsigned as PanelOperation));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

export function verifyPanelOperation(op: PanelOperation, accountPublicKey: string, domain: ChainDomain): boolean {
  try {
    if (panelOperationShapeProblem(op) !== null) return false;
    return verify(chainOpSigningBytes(domain, panelCanonicalBytes(op)), op.signature, accountPublicKey);
  } catch {
    return false;
  }
}

/** Order-independent hash of the operation set, folded into the block hash. */
export function computePanelOperationsHash(ops: PanelOperation[]): string {
  // Signatures included: apply derives panel/review ids from them.
  if (ops.length === 0) return sha256('no-panel-operations');
  // In shipped (= apply) order; see validator-change.ts computeValidatorChangesHash.
  return sha256(ops.map((o) => `${panelCanonicalBytes(o)}#${o.signature}`).join('|'));
}
