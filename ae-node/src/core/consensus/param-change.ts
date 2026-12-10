// On-chain protocol-param changes.
//
// Params used to be a table each node seeded from its own defaults and could
// rewrite locally, so two nodes could quietly run different rules. Now a
// network's starting values come from its genesis file and every later change
// is an operation in a block, applied identically on every node.
//
// A change names a key, a new value, the value it replaces, the last block it
// may apply in, and a random proposal id, and carries approvals: ML-DSA-65
// signatures by validators' ACCOUNT keys over
//
//   ae-param-change-v2
//   <networkId>          the network the change is for
//   <genesisHash>        that network's genesis block hash (64 hex)
//   <proposalId>         32 lower-case hex characters, chosen by the proposer
//   <key>                the param
//   <canonical JSON>     the new value, object keys sorted at every level
//   <canonical JSON>     the previous value: the one in force when approved
//   <expiresAtHeight>    the last block height the change may apply in
//
// joined with "\n". The first line is a fixed tag, so an approval can never
// verify as a payment, a signed request, a chain operation or an inheritance
// claim. What each other line stops:
//   - network id: an approval made on a test network replayed on the real one;
//   - genesis hash: a fresh genesis that reuses a network id replaying the old
//     chain's approvals;
//   - proposal id: one approval reused for a second change of the same key to
//     the same value later;
//   - previous value: a stale approval undoing a newer decision (once the
//     setting has moved on, the old approvals no longer apply);
//   - expiry height: a bundle (or any big enough subset of one) sitting unused
//     and being replayed months later. The expiry may be at most
//     MAX_PARAM_APPROVAL_LIFETIME_BLOCKS ahead of the block it applies in, so
//     "never expires" cannot be signed either.
//
// A change applies, after every operation lane and the fee distribution of its
// block (and before the day cycle; see applyBlockParamChanges), only when:
//   - the key may be governed and the value is inside its bounds or shape
//     (validateParamChange) and of the type the code reads (paramValueProblem);
//   - the block is at or before the expiry height, and not too far before it;
//   - the setting still holds the previous value the approvals name;
//   - every approval is from a different validator in the PARENT block's
//     validator set (the set that signed this block, recorded before any of
//     this block's validator changes, evidence or removals), and its signature
//     verifies;
//   - the approvers are more than two thirds of that set by COUNT and hold
//     more than two thirds of its stake. Consensus counts heads, and stake is
//     self-chosen with no cap, so stake alone would let one rich account
//     decide; both must agree;
//   - the proposal id has never applied before on this chain.
// Otherwise it is skipped, the same way on every node, and stays recorded in
// the block. A malformed change (wrong field types, too many approvals) makes
// the whole block invalid instead (block-validator.ts).
//
// This is a STAND-IN for the white paper's citizen referendum (10% quorum of
// verified participants, two-thirds supermajority of votes cast). Validators
// approve here because they are the only signers the chain can count today;
// the referendum is not built.

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sign, verify, sha256 } from '../crypto.js';
import { getNetworkId } from '../network-id.js';
import { canonicalParamJson, paramValueProblem, validateParamChange } from '../../config/governance.js';
import { getParam, isParamProposalApplied, writeParamFromChain } from '../../config/params.js';
import { getAccount } from '../account.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import { SqliteBlockStore } from '../stores/SqliteBlockStore.js';
import type { ValidatorInfo } from './IValidatorSet.js';
import { logger } from '../../node/logger.js';

export const PARAM_CHANGE_PREFIX = 'ae-param-change-v2';

/** Most param changes one block may carry. */
export const MAX_PARAM_CHANGES_PER_BLOCK = 16;

/** Most approvals one change may carry (more than any validator set we expect). */
export const MAX_APPROVALS_PER_CHANGE = 256;

/**
 * Furthest ahead of the block it applies in that a change's expiry may be:
 * 259,200 blocks, about 30 days at the default 10-second block interval.
 * Long enough to collect every validator's approval by hand; short enough that
 * an unused bundle cannot sit around for months.
 */
export const MAX_PARAM_APPROVAL_LIFETIME_BLOCKS = 259_200;

/** Rough byte budget for one block's parameter-change lane (see drainParamChanges). */
const MAX_PARAM_LANE_BYTES = 1024 * 1024;

const PROPOSAL_ID_RE = /^[0-9a-f]{32}$/;
const GENESIS_HASH_RE = /^[0-9a-f]{64}$/;
// Every registered key is lower-case letters, digits, dots and underscores.
// Keeping the shape that narrow also keeps log lines and signed strings plain.
const PARAM_KEY_RE = /^[a-z0-9_.]{1,100}$/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// An ML-DSA-65 signature is 3,309 bytes (6,618 hex characters).
const SIGNATURE_RE = /^[0-9a-f]{2,8000}$/;

export interface ParamApproval {
  validatorAccountId: string;
  /** ML-DSA-65 signature by the validator's account key over paramApprovalSigningString. */
  signature: string;
}

export interface ParamChange {
  proposalId: string;
  key: string;
  value: unknown;
  /** The value in force when the approvals were made; the change applies only while the setting still holds it. */
  previousValue: unknown;
  /** The last block height the change may apply in. */
  expiresAtHeight: number;
  approvals: ParamApproval[];
}

export interface ParamApprovalInput {
  networkId: string;
  /** The network's genesis block hash, 64 lower-case hex characters. */
  genesisHash: string;
  proposalId: string;
  key: string;
  value: unknown;
  previousValue: unknown;
  expiresAtHeight: number;
}

/** A fresh proposal id: 16 random bytes as hex. */
export function newProposalId(): string {
  return randomBytes(16).toString('hex');
}

function isHeight(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

/** The exact string an approval signs. See the header comment. */
export function paramApprovalSigningString(input: ParamApprovalInput): string {
  return [
    PARAM_CHANGE_PREFIX,
    input.networkId,
    input.genesisHash,
    input.proposalId,
    input.key,
    canonicalParamJson(input.value),
    canonicalParamJson(input.previousValue),
    String(input.expiresAtHeight),
  ].join('\n');
}

export function signParamApproval(input: ParamApprovalInput, accountPrivateKeyHex: string): string {
  return sign(new TextEncoder().encode(paramApprovalSigningString(input)), accountPrivateKeyHex);
}

export function verifyParamApproval(input: ParamApprovalInput, signatureHex: string, publicKeyHex: string): boolean {
  try {
    if (typeof input.networkId !== 'string' || /[\r\n]/.test(input.networkId)) return false;
    if (typeof input.genesisHash !== 'string' || !GENESIS_HASH_RE.test(input.genesisHash)) return false;
    if (typeof input.proposalId !== 'string' || !PROPOSAL_ID_RE.test(input.proposalId)) return false;
    if (typeof input.key !== 'string' || !PARAM_KEY_RE.test(input.key)) return false;
    if (!isHeight(input.expiresAtHeight)) return false;
    if (typeof signatureHex !== 'string') return false;
    return verify(new TextEncoder().encode(paramApprovalSigningString(input)), signatureHex, publicKeyHex);
  } catch {
    return false;
  }
}

/** The approval input every approval of `change` signs, for a given network and genesis. */
export function paramApprovalInputFor(
  change: Pick<ParamChange, 'proposalId' | 'key' | 'value' | 'previousValue' | 'expiresAtHeight'>,
  networkId: string,
  genesisHash: string,
): ParamApprovalInput {
  return {
    networkId,
    genesisHash,
    proposalId: change.proposalId,
    key: change.key,
    value: change.value,
    previousValue: change.previousValue,
    expiresAtHeight: change.expiresAtHeight,
  };
}

/** This chain's genesis block hash, or null when the database holds no genesis block. */
export function getChainGenesisHash(db: DatabaseSync): string | null {
  const row = db.prepare('SELECT hash FROM blocks WHERE number = 0').get() as { hash: string } | undefined;
  return row?.hash ?? null;
}

function headHeight(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(number) AS n FROM blocks').get() as { n: number | null } | undefined;
  return row?.n ?? 0;
}

/** What a signer needs to know about this chain to approve a change (served by GET /governance/params). */
export interface ParamChangeContext {
  networkId: string;
  genesisHash: string | null;
  headHeight: number;
  /** The height a change submitted now would first apply at. */
  nextHeight: number;
  maxApprovalLifetimeBlocks: number;
}

export function paramChangeContext(db: DatabaseSync): ParamChangeContext {
  const head = headHeight(db);
  return {
    networkId: getNetworkId(db),
    genesisHash: getChainGenesisHash(db),
    headHeight: head,
    nextHeight: head + 1,
    maxApprovalLifetimeBlocks: MAX_PARAM_APPROVAL_LIFETIME_BLOCKS,
  };
}

const CHANGE_FIELDS = new Set(['proposalId', 'key', 'value', 'previousValue', 'expiresAtHeight', 'approvals']);

/**
 * Why `change` is not a well-formed param change, or null. Shape only (no
 * chain state), so it gives the same answer everywhere; a block carrying a
 * malformed change is refused outright.
 */
export function paramChangeShapeProblem(change: unknown): string | null {
  if (change === null || typeof change !== 'object' || Array.isArray(change)) return 'not an object';
  const c = change as Record<string, unknown>;
  for (const k of Object.keys(c)) {
    if (!CHANGE_FIELDS.has(k)) return `unexpected field ${JSON.stringify(k.slice(0, 40))}`;
  }
  if (typeof c.proposalId !== 'string' || !PROPOSAL_ID_RE.test(c.proposalId)) {
    return 'proposalId must be 32 lower-case hex characters';
  }
  if (typeof c.key !== 'string' || !PARAM_KEY_RE.test(c.key)) {
    return 'key must be 1-100 characters of a-z, 0-9, "." and "_"';
  }
  if (!('value' in c)) return 'value is missing';
  try {
    canonicalParamJson(c.value);
  } catch (err) {
    return `value is not plain JSON: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!('previousValue' in c)) return 'previousValue is missing';
  try {
    canonicalParamJson(c.previousValue);
  } catch (err) {
    return `previousValue is not plain JSON: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!isHeight(c.expiresAtHeight)) return 'expiresAtHeight must be a positive whole block height';
  if (!Array.isArray(c.approvals) || c.approvals.length === 0) return 'approvals must be a non-empty array';
  if (c.approvals.length > MAX_APPROVALS_PER_CHANGE) {
    return `at most ${MAX_APPROVALS_PER_CHANGE} approvals, got ${c.approvals.length}`;
  }
  for (let i = 0; i < c.approvals.length; i++) {
    const a = c.approvals[i] as Record<string, unknown> | null;
    if (a === null || typeof a !== 'object' || Array.isArray(a)) return `approvals[${i}] is not an object`;
    for (const k of Object.keys(a)) {
      if (k !== 'validatorAccountId' && k !== 'signature') return `approvals[${i}] has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
    }
    if (typeof a.validatorAccountId !== 'string' || !ACCOUNT_ID_RE.test(a.validatorAccountId)) {
      return `approvals[${i}].validatorAccountId is not an account id`;
    }
    if (typeof a.signature !== 'string' || !SIGNATURE_RE.test(a.signature)) {
      return `approvals[${i}].signature must be lower-case hex`;
    }
  }
  return null;
}

/**
 * Digest of a block's param changes, folded into the block hash. Covers every
 * field apply reads (including each approval's signature) in the order the
 * block ships them, so a proposer cannot show different validators different
 * changes under one hash.
 */
export function computeParamChangesHash(changes: ParamChange[]): string {
  const lines = changes.map((c) =>
    [
      c.proposalId,
      c.key,
      canonicalParamJson(c.value),
      canonicalParamJson(c.previousValue),
      String(c.expiresAtHeight),
      c.approvals.map((a) => `${a.validatorAccountId}:${a.signature}`).join(','),
    ].join('|'),
  );
  return sha256(`ae-param-changes-v2\n${lines.join('\n')}`);
}

export interface ParamChangeCheckOptions {
  /**
   * The block the change would apply in. The apply lane passes the block being
   * applied: approvals are then counted against the validator set recorded for
   * that height (the parent block's set). Left out (the API and gossip asking
   * "would this apply in the next block?"), the next height and the live set,
   * which is the set that will sign the next block.
   */
  blockHeight?: number;
}

/**
 * Why `change` cannot apply against current chain state, or null. Reads only
 * chain state (params, the validator-set record, accounts, applied proposal
 * ids, the network id and genesis hash), so every node gives the same answer
 * at the same point in the chain. Used by the apply lane (skip) and by the API
 * and gossip (refuse to queue).
 */
export function paramChangeProblem(
  db: DatabaseSync,
  change: ParamChange,
  opts: ParamChangeCheckOptions = {},
): string | null {
  const shape = paramChangeShapeProblem(change);
  if (shape) return shape;
  if (isParamProposalApplied(db, change.proposalId)) return `proposal ${change.proposalId} has already been applied`;
  try {
    validateParamChange(change.key, change.value);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const typeProblem = paramValueProblem(change.key, change.value);
  if (typeProblem) return typeProblem;

  const height = opts.blockHeight ?? headHeight(db) + 1;
  if (height > change.expiresAtHeight) {
    return `this change expired at block ${change.expiresAtHeight} (now block ${height}); collect fresh approvals`;
  }
  if (change.expiresAtHeight - height > MAX_PARAM_APPROVAL_LIFETIME_BLOCKS) {
    return (
      `this change expires at block ${change.expiresAtHeight}, more than ${MAX_PARAM_APPROVAL_LIFETIME_BLOCKS} ` +
      `blocks after block ${height}; approvals must expire sooner`
    );
  }
  // getParam never throws for a registered key (validateParamChange checked it).
  const current = canonicalParamJson(getParam<unknown>(db, change.key) ?? null);
  if (current !== canonicalParamJson(change.previousValue)) {
    return (
      `${change.key} is now ${current.slice(0, 80)}, not the ${canonicalParamJson(change.previousValue).slice(0, 80)} ` +
      'these approvals were made against; collect fresh approvals'
    );
  }

  const genesisHash = getChainGenesisHash(db);
  if (!genesisHash) return 'this database has no genesis block, so no approval can verify';

  let voters: ValidatorInfo[];
  if (opts.blockHeight !== undefined) {
    const snapshot = new SqliteBlockStore(db).findValidatorSnapshot(opts.blockHeight);
    if (!snapshot) return `no validator-set record for block ${opts.blockHeight}`;
    voters = snapshot.filter((v) => v.isActive);
  } else {
    voters = new SqliteValidatorSet(db).listActive();
  }
  const votersById = new Map(voters.map((v) => [v.accountId, v]));
  const totalStake = voters.reduce((sum, v) => sum + v.stake, 0n);
  if (voters.length === 0 || totalStake <= 0n) return 'the validators hold no stake, so nothing can approve a change';

  const signed = paramApprovalInputFor(change, getNetworkId(db), genesisHash);
  const seen = new Set<string>();
  let approvedStake = 0n;
  for (const approval of change.approvals) {
    const id = approval.validatorAccountId;
    // A repeated signer is refused outright rather than counted once: a
    // bundle that lists someone twice was built wrong, and accepting it would
    // hide that.
    if (seen.has(id)) return `validator ${id} approves more than once`;
    seen.add(id);
    const validator = votersById.get(id);
    if (!validator) return `${id} is not an active validator (in the set that signs this block)`;
    const account = getAccount(db, id);
    if (!account) return `validator ${id} has no account`;
    if (!verifyParamApproval(signed, approval.signature, account.publicKey)) {
      return `the approval from ${id} does not verify for this network, genesis, proposal, key, values and expiry`;
    }
    approvedStake += validator.stake;
  }
  // Strictly more than two thirds, in whole numbers, by count AND by stake.
  if (seen.size * 3 <= voters.length * 2) {
    return `approvals come from ${seen.size} of ${voters.length} validators; more than two thirds of the validators must approve`;
  }
  if (approvedStake * 3n <= totalStake * 2n) {
    return `approvals hold ${approvedStake} of ${totalStake} validator stake; more than two thirds is needed`;
  }
  return null;
}

/**
 * Apply one change from a committed block. Skips (returns false, never throws)
 * when paramChangeProblem finds a reason, so every node skips it the same way.
 *
 * Never throws its reason: the reason can quote the key, and a thrown message
 * that happened to look like a disk error would be rethrown by applyOrSkip as
 * a local failure and halt the block on every node.
 */
export function applyParamChange(
  db: DatabaseSync,
  change: ParamChange,
  blockNumber: number,
  blockTimestamp: number,
): boolean {
  const problem = paramChangeProblem(db, change, { blockHeight: blockNumber });
  if (problem) {
    const ref = typeof change?.proposalId === 'string' ? change.proposalId.slice(0, 32) : '?';
    logger.warn(
      'governance',
      `Skipped param change ${ref} in block ${blockNumber}: ${problem}. Every node skips it the same way.`,
    );
    return false;
  }
  writeParamFromChain(db, {
    key: change.key,
    value: change.value,
    proposalId: change.proposalId,
    blockNumber,
    blockTimestamp,
  });
  logger.info(
    'governance',
    `Param ${change.key} set to ${canonicalParamJson(change.value).slice(0, 80)} at block ${blockNumber} ` +
      `(proposal ${change.proposalId}, ${change.approvals.length} approval(s))`,
  );
  return true;
}

// ── Local queue ────────────────────────────────────────────────────────
//
// Approved changes waiting for a block this node proposes. Node-local; the
// proposer drains it when building a block and removes what a committed block
// carried (applied or skipped), the same lifecycle as the other lanes.

/** Queue a change. Returns false when a change with this proposal id is already queued. */
export function enqueueParamChange(db: DatabaseSync, change: ParamChange): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO pending_param_changes (proposal_id, change_json, created_at) VALUES (?, ?, ?)`,
    )
    .run(change.proposalId, JSON.stringify(change), Math.floor(Date.now() / 1000));
  return Number(result.changes) > 0;
}

/**
 * Queued changes for the next block, oldest first. Does not remove the ones it
 * returns. Drops from the queue the ones that can never apply again: already
 * applied, expired, or unreadable.
 */
export function drainParamChanges(db: DatabaseSync, limit: number = MAX_PARAM_CHANGES_PER_BLOCK): ParamChange[] {
  const next = headHeight(db) + 1;
  const rows = db
    .prepare('SELECT id, change_json FROM pending_param_changes ORDER BY created_at ASC, id ASC')
    .all() as Array<{ id: number; change_json: string }>;
  const drop = db.prepare('DELETE FROM pending_param_changes WHERE id = ?');
  // Each approval is ~6.6 KB of signature, so a few big bundles could push a
  // block past the block size limit (core/block-size.ts) and validators would refuse it. Keep the
  // lane under a byte budget; the rest waits for the next block.
  const out: ParamChange[] = [];
  let bytes = 0;
  for (const r of rows) {
    if (out.length >= limit) break;
    let change: ParamChange | null = null;
    try {
      change = JSON.parse(r.change_json) as ParamChange;
    } catch {
      change = null;
    }
    if (
      !change ||
      paramChangeShapeProblem(change) !== null ||
      change.expiresAtHeight < next ||
      isParamProposalApplied(db, change.proposalId)
    ) {
      drop.run(r.id);
      continue;
    }
    if (out.length > 0 && bytes + r.change_json.length > MAX_PARAM_LANE_BYTES) break;
    out.push(change);
    bytes += r.change_json.length;
  }
  return out;
}

/** Remove queued changes a committed block carried. Returns how many were removed. */
export function removeAppliedParamChanges(db: DatabaseSync, changes: ParamChange[]): number {
  let removed = 0;
  const del = db.prepare('DELETE FROM pending_param_changes WHERE proposal_id = ?');
  for (const c of changes) {
    if (typeof c?.proposalId !== 'string') continue;
    removed += Number(del.run(c.proposalId).changes);
  }
  return removed;
}
