// On-chain protocol-param changes.
//
// Params used to be a table each node seeded from its own defaults and could
// rewrite locally, so two nodes could quietly run different rules. Now a
// network's starting values come from its genesis file and every later change
// is an operation in a block, applied identically on every node.
//
// A change names a key, a new value, and a random proposal id, and carries
// approvals: ML-DSA-65 signatures by validators' ACCOUNT keys over
//
//   ae-param-change-v1
//   <networkId>        the network the change is for
//   <proposalId>       32 lower-case hex characters, chosen by the proposer
//   <key>              the param
//   <canonical JSON>   the value, object keys sorted at every level
//
// joined with "\n". The first line is a fixed tag, so an approval can never
// verify as a payment, a signed request, a chain operation or an inheritance
// claim. The network id stops an approval made on a test network from being
// replayed on the real one; the proposal id stops one approval being reused
// for a second change of the same key to the same value later.
//
// A change applies, as the very last step of its block (after every other
// lane and the fee distribution; see applyBlockParamChanges), only when:
//   - the key may be governed and the value is inside its bounds
//     (validateParamChange) and of the type the code reads (paramValueProblem);
//   - every approval is from a different validator that is active when the
//     lane applies (after the block's validator changes, evidence and offline
//     removals), and its signature verifies;
//   - the approvers' combined stake is more than two thirds of the total
//     active stake;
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
import { isParamProposalApplied, writeParamFromChain } from '../../config/params.js';
import { getAccount } from '../account.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import { logger } from '../../node/logger.js';

export const PARAM_CHANGE_PREFIX = 'ae-param-change-v1';

/** Most param changes one block may carry. */
export const MAX_PARAM_CHANGES_PER_BLOCK = 16;

/** Most approvals one change may carry (more than any validator set we expect). */
export const MAX_APPROVALS_PER_CHANGE = 256;

/** Rough byte budget for one block's parameter-change lane (see drainParamChanges). */
const MAX_PARAM_LANE_BYTES = 1024 * 1024;

const PROPOSAL_ID_RE = /^[0-9a-f]{32}$/;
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
  approvals: ParamApproval[];
}

export interface ParamApprovalInput {
  networkId: string;
  proposalId: string;
  key: string;
  value: unknown;
}

/** A fresh proposal id: 16 random bytes as hex. */
export function newProposalId(): string {
  return randomBytes(16).toString('hex');
}

/** The exact string an approval signs. See the header comment. */
export function paramApprovalSigningString(input: ParamApprovalInput): string {
  return [PARAM_CHANGE_PREFIX, input.networkId, input.proposalId, input.key, canonicalParamJson(input.value)].join('\n');
}

export function signParamApproval(input: ParamApprovalInput, accountPrivateKeyHex: string): string {
  return sign(new TextEncoder().encode(paramApprovalSigningString(input)), accountPrivateKeyHex);
}

export function verifyParamApproval(input: ParamApprovalInput, signatureHex: string, publicKeyHex: string): boolean {
  try {
    if (typeof input.networkId !== 'string' || /[\r\n]/.test(input.networkId)) return false;
    if (typeof input.proposalId !== 'string' || !PROPOSAL_ID_RE.test(input.proposalId)) return false;
    if (typeof input.key !== 'string' || !PARAM_KEY_RE.test(input.key)) return false;
    if (typeof signatureHex !== 'string') return false;
    return verify(new TextEncoder().encode(paramApprovalSigningString(input)), signatureHex, publicKeyHex);
  } catch {
    return false;
  }
}

/**
 * Why `change` is not a well-formed param change, or null. Shape only (no
 * chain state), so it gives the same answer everywhere; a block carrying a
 * malformed change is refused outright.
 */
export function paramChangeShapeProblem(change: unknown): string | null {
  if (change === null || typeof change !== 'object' || Array.isArray(change)) return 'not an object';
  const c = change as Record<string, unknown>;
  for (const k of Object.keys(c)) {
    if (k !== 'proposalId' && k !== 'key' && k !== 'value' && k !== 'approvals') {
      return `unexpected field ${JSON.stringify(k.slice(0, 40))}`;
    }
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
      c.approvals.map((a) => `${a.validatorAccountId}:${a.signature}`).join(','),
    ].join('|'),
  );
  return sha256(`ae-param-changes-v1\n${lines.join('\n')}`);
}

/**
 * Why `change` cannot apply against current chain state, or null. Reads only
 * chain state (params, validators, accounts, applied proposal ids, the network
 * id), so every node gives the same answer at the same point in the chain.
 * Used by the apply lane (skip) and by the API and gossip (refuse to queue).
 */
export function paramChangeProblem(db: DatabaseSync, change: ParamChange): string | null {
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

  const active = new SqliteValidatorSet(db).listActive();
  const activeById = new Map(active.map((v) => [v.accountId, v]));
  const totalStake = active.reduce((sum, v) => sum + v.stake, 0n);
  if (totalStake <= 0n) return 'the active validators hold no stake, so nothing can approve a change';

  const networkId = getNetworkId(db);
  const signed = { networkId, proposalId: change.proposalId, key: change.key, value: change.value };
  const seen = new Set<string>();
  let approvedStake = 0n;
  for (const approval of change.approvals) {
    const id = approval.validatorAccountId;
    // A repeated signer is refused outright rather than counted once: a
    // bundle that lists someone twice was built wrong, and accepting it would
    // hide that.
    if (seen.has(id)) return `validator ${id} approves more than once`;
    seen.add(id);
    const validator = activeById.get(id);
    if (!validator) return `${id} is not an active validator`;
    const account = getAccount(db, id);
    if (!account) return `validator ${id} has no account`;
    if (!verifyParamApproval(signed, approval.signature, account.publicKey)) {
      return `the approval from ${id} does not verify for this network, proposal, key and value`;
    }
    approvedStake += validator.stake;
  }
  // Strictly more than two thirds, in whole numbers.
  if (approvedStake * 3n <= totalStake * 2n) {
    return `approvals hold ${approvedStake} of ${totalStake} active stake; more than two thirds is needed`;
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
  const problem = paramChangeProblem(db, change);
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

/** Queued changes, oldest first. Does not remove them. */
export function drainParamChanges(db: DatabaseSync, limit: number = MAX_PARAM_CHANGES_PER_BLOCK): ParamChange[] {
  const rows = db
    .prepare('SELECT change_json FROM pending_param_changes ORDER BY created_at ASC, id ASC LIMIT ?')
    .all(limit) as Array<{ change_json: string }>;
  // Each approval is ~6.6 KB of signature, so a few big bundles could push a
  // block past the 8 MiB P2P frame limit and it would never gossip. Keep the
  // lane under a byte budget; the rest waits for the next block.
  const out: ParamChange[] = [];
  let bytes = 0;
  for (const r of rows) {
    if (out.length > 0 && bytes + r.change_json.length > MAX_PARAM_LANE_BYTES) break;
    out.push(JSON.parse(r.change_json) as ParamChange);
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
