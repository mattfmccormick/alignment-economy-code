// Double-sign evidence as a block lane.
//
// The vote aggregator already noticed when a validator signed two conflicting
// votes, but nothing acted on it: slashing existed and nothing called it. Now:
//
//   1. A node that records equivocation (round controller -> driver -> runner)
//      checks it, queues it and gossips it; peers check and queue it too.
//   2. A proposer puts queued evidence for heights below the new block into
//      the block's `evidence` lane, folded into the block hash.
//   3. Every node applies it at commit: verify the two votes against the
//      validator's key AS OF THE EVIDENCE HEIGHT (the validator-set snapshot
//      the chain recorded for that height, the same record certificate checks
//      use), refuse evidence older than `consensus.evidence_max_age_blocks`,
//      refuse an offense already punished, then slash, remove and jail.
//
// Removal happens inside applyBlockOperations, after the block's validator-set
// snapshot was saved, which is exactly how validator changes from a block are
// applied: the snapshot for this height is the set that signed it, and sync
// replays the removal from the block like any other change.
//
// A malformed entry makes the block invalid (block-validator.ts). Evidence
// that is well formed but fails a check is skipped on every node alike.

import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../crypto.js';
import { canonicalVoteBytes, voteId, type Vote } from './votes.js';
import type { EquivocationEvidence } from './vote-aggregator.js';
import { verifyEquivocationEvidence, slashValidator } from './slashing.js';
import { SqliteBlockStore } from '../stores/SqliteBlockStore.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import { chainDomainFor } from './chain-domain.js';
import { getNumberParam } from '../../config/params.js';
import { unbondingWindowBlocks } from './unbonding.js';
import { jailValidator } from './jail.js';
import { logger } from '../../node/logger.js';

export type { EquivocationEvidence } from './vote-aggregator.js';

/** Most evidence entries one block may carry. */
export const MAX_EVIDENCE_PER_BLOCK = 32;

const VOTE_FIELDS = new Set([
  'kind',
  'height',
  'round',
  'blockHash',
  'validatorAccountId',
  'validatorPublicKey',
  'timestamp',
  'signature',
]);
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function voteShapeProblem(v: unknown, label: string): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return `${label} is not a vote`;
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!VOTE_FIELDS.has(k)) return `${label} has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
  }
  if (o.kind !== 'prevote' && o.kind !== 'precommit') return `${label}.kind must be prevote or precommit`;
  if (typeof o.height !== 'number' || !Number.isSafeInteger(o.height) || o.height < 1) {
    return `${label}.height must be a positive whole number`;
  }
  if (typeof o.round !== 'number' || !Number.isSafeInteger(o.round) || o.round < 0) {
    return `${label}.round must be a whole number`;
  }
  if (o.blockHash !== null && (typeof o.blockHash !== 'string' || !HEX64.test(o.blockHash))) {
    return `${label}.blockHash must be null or 64 lower-case hex characters`;
  }
  if (typeof o.validatorAccountId !== 'string' || !ACCOUNT_ID_RE.test(o.validatorAccountId)) {
    return `${label}.validatorAccountId is not an account id`;
  }
  if (typeof o.validatorPublicKey !== 'string' || !HEX64.test(o.validatorPublicKey)) {
    return `${label}.validatorPublicKey must be 64 lower-case hex characters`;
  }
  if (typeof o.timestamp !== 'number' || !Number.isSafeInteger(o.timestamp) || o.timestamp < 0) {
    return `${label}.timestamp must be a whole number of seconds`;
  }
  if (typeof o.signature !== 'string' || !HEX128.test(o.signature)) {
    return `${label}.signature must be 128 lower-case hex characters`;
  }
  return null;
}

/** Why `ev` is not well-formed evidence, or null. Shape only, no chain state. */
export function evidenceShapeProblem(ev: unknown): string | null {
  if (ev === null || typeof ev !== 'object' || Array.isArray(ev)) return 'evidence is not an object';
  const o = ev as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k !== 'first' && k !== 'second') return `evidence has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
  }
  return voteShapeProblem(o.first, 'first') ?? voteShapeProblem(o.second, 'second');
}

/**
 * Identifies the OFFENSE: one validator, one vote slot (kind, height, round).
 * Two different pairs of conflicting votes for the same slot are the same
 * offense and are punished once.
 */
export function evidenceHash(ev: EquivocationEvidence): string {
  return sha256(`ae-equivocation-v1|${voteId(ev.first)}`);
}

function voteDigestPart(v: Vote): string {
  return `${canonicalVoteBytes(v)}#${v.signature}`;
}

/**
 * Digest of a block's evidence lane, folded into the block hash. Covers both
 * votes in full, signatures included, in the order the block ships them.
 */
export function computeEvidenceListHash(list: EquivocationEvidence[]): string {
  return sha256(
    `ae-evidence-list-v1\n${list.map((e) => `${voteDigestPart(e.first)}~${voteDigestPart(e.second)}`).join('\n')}`,
  );
}

// The same window unbonding.ts keeps a departed validator's stake locked for;
// both read it through unbondingWindowBlocks so they can never disagree.
function maxEvidenceAge(db: DatabaseSync): number {
  return unbondingWindowBlocks(db);
}

export function isEvidenceApplied(db: DatabaseSync, hash: string): boolean {
  return db.prepare('SELECT 1 AS x FROM applied_evidence WHERE evidence_hash = ?').get(hash) !== undefined;
}

interface EvidenceVerdict {
  problem: string | null;
  /** The validator's node key at the evidence height, when the votes check out. */
  keyAtHeight?: string;
}

/**
 * A vote signed before this chain's genesis is not about this chain.
 *
 * Votes do not name the chain they were cast on. A chain restarted from a
 * stopped one's state (node/continuation.ts) keeps the same validators and
 * starts its heights again at 0, so every honest validator's old precommit at
 * height h would pair with its new precommit at height h into what looks like
 * a double-sign, and anyone holding the old chain's certificates could slash
 * the whole new validator set. The old chain's votes were all signed before
 * the new genesis time (chain:export refuses a genesis time earlier than the
 * stopped chain's last block), so refusing them here closes that. On any chain
 * an honest vote is signed after genesis anyway. Both inputs are chain data
 * (the genesis block and the signed vote timestamps), so every node agrees.
 */
function preGenesisVoteProblem(db: DatabaseSync, ev: EquivocationEvidence): string | null {
  const genesis = new SqliteBlockStore(db).findByNumber(0);
  if (!genesis) return null;
  for (const v of [ev.first, ev.second]) {
    if (v.timestamp < genesis.timestamp) {
      return `a vote in the evidence was signed at ${v.timestamp}, before this chain's genesis (${genesis.timestamp})`;
    }
  }
  return null;
}

function checkEvidence(db: DatabaseSync, ev: EquivocationEvidence, blockHeight: number): EvidenceVerdict {
  const shape = evidenceShapeProblem(ev);
  if (shape) return { problem: shape };
  const preGenesis = preGenesisVoteProblem(db, ev);
  if (preGenesis) return { problem: preGenesis };
  const height = ev.first.height;
  if (height >= blockHeight) {
    return { problem: `evidence is for height ${height}, which is not before block ${blockHeight}` };
  }
  const maxAge = maxEvidenceAge(db);
  if (blockHeight - height > maxAge) {
    return { problem: `evidence from height ${height} is more than ${maxAge} blocks old at block ${blockHeight}` };
  }
  const verdict = verifyEquivocationEvidence(ev, chainDomainFor(db));
  if (!verdict.valid) return { problem: verdict.reason ?? 'evidence does not verify' };
  // The set that voted at `height` is the snapshot recorded for that height
  // (saved before that block's own changes applied).
  const snapshot = new SqliteBlockStore(db).findValidatorSnapshot(height);
  if (!snapshot || snapshot.length === 0) return { problem: `no validator record for height ${height}` };
  const accountId = ev.first.validatorAccountId;
  const v = snapshot.find((x) => x.accountId === accountId);
  if (!v || !v.isActive) return { problem: `${accountId} was not an active validator at height ${height}` };
  if (v.nodePublicKey !== ev.first.validatorPublicKey) {
    return { problem: `the votes are not signed with ${accountId}'s key at height ${height}` };
  }
  if (isEvidenceApplied(db, evidenceHash(ev))) return { problem: 'this offense has already been punished' };
  return { problem: null, keyAtHeight: v.nodePublicKey };
}

/**
 * Why `ev` cannot apply in a block at `blockHeight`, or null. Chain state only
 * (validator snapshots, applied evidence, params), so every node agrees.
 */
export function evidenceProblem(db: DatabaseSync, ev: EquivocationEvidence, blockHeight: number): string | null {
  return checkEvidence(db, ev, blockHeight).problem;
}

function headHeight(db: DatabaseSync): number {
  return new SqliteBlockStore(db).findLatest()?.number ?? 0;
}

/**
 * Should this node queue `ev` (from its own consensus or from a peer)? Like
 * evidenceProblem for the next block, except that votes for the height still
 * being decided are checked against the live validator set (the set voting on
 * it), since no snapshot exists for that height yet.
 */
export function evidenceAdmissionProblem(db: DatabaseSync, ev: EquivocationEvidence): string | null {
  const shape = evidenceShapeProblem(ev);
  if (shape) return shape;
  const preGenesis = preGenesisVoteProblem(db, ev);
  if (preGenesis) return preGenesis;
  const next = headHeight(db) + 1;
  const height = ev.first.height;
  if (height < next) return evidenceProblem(db, ev, next);
  if (height > next) return `evidence is for height ${height}, beyond the next block ${next}`;
  const verdict = verifyEquivocationEvidence(ev, chainDomainFor(db));
  if (!verdict.valid) return verdict.reason ?? 'evidence does not verify';
  const v = new SqliteValidatorSet(db).findByAccountId(ev.first.validatorAccountId);
  if (!v || !v.isActive) return `${ev.first.validatorAccountId} is not an active validator`;
  if (v.nodePublicKey !== ev.first.validatorPublicKey) return 'the votes are not signed with the validator key';
  if (isEvidenceApplied(db, evidenceHash(ev))) return 'this offense has already been punished';
  return null;
}

/**
 * Apply one piece of evidence from a committed block: slash a share of the
 * validator's stake into the fee pool, remove it from the active set (never
 * the last one), jail it, and record the offense so it is never punished
 * twice. A validator that already left the set is slashed from the stake it
 * still has unbonding from the offense height (unbonding.ts), and is jailed
 * either way so it cannot come straight back.
 *
 * Skips (returns false, never throws) when the evidence fails a check, so
 * every node skips it the same way.
 */
export function applyEquivocationEvidence(
  db: DatabaseSync,
  ev: EquivocationEvidence,
  blockHeight: number,
  blockTimestamp: number,
): boolean {
  const { problem, keyAtHeight } = checkEvidence(db, ev, blockHeight);
  if (problem) {
    logger.warn('bft', `Skipped double-sign evidence in block ${blockHeight}: ${problem}. Every node skips it the same way.`);
    return false;
  }
  const accountId = ev.first.validatorAccountId;
  const result = slashValidator(db, accountId, ev, {
    now: blockTimestamp,
    height: blockHeight,
    slashPercent: getNumberParam(db, 'consensus.double_sign_slash_percent'),
    keyAtEvidenceHeight: keyAtHeight,
  });
  const releasedAt = jailValidator(db, accountId, blockHeight, 'double_sign');
  db.prepare(
    `INSERT INTO applied_evidence (evidence_hash, validator_account_id, evidence_height, block_number, slashed_amount, removed)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    evidenceHash(ev),
    accountId,
    ev.first.height,
    blockHeight,
    (result.slashed ? (result.burnedAmount ?? 0n) : 0n).toString(),
    result.slashed && result.removed ? 1 : 0,
  );
  logger.warn(
    'bft',
    `Validator ${accountId.slice(0, 12)}… double-signed at height ${ev.first.height} (${ev.first.kind}, round ${ev.first.round}). ` +
      (result.slashed
        ? `Slashed ${result.burnedAmount} into the fee pool${result.removed ? ' and removed from the active set' : ''}. `
        : `Not slashed (${result.reason}). `) +
      `Jailed until block ${releasedAt}.`,
  );
  return true;
}

// ── Local queue ────────────────────────────────────────────────────────

/** Queue evidence for a future block. Returns false when this offense is already queued. */
export function enqueueEvidence(db: DatabaseSync, ev: EquivocationEvidence): boolean {
  const result = db
    .prepare(
      'INSERT OR IGNORE INTO pending_evidence (evidence_hash, height, evidence_json, created_at) VALUES (?, ?, ?, ?)',
    )
    .run(evidenceHash(ev), ev.first.height, JSON.stringify(ev), Math.floor(Date.now() / 1000));
  return Number(result.changes) > 0;
}

/**
 * Evidence a block at `blockHeight` can carry, oldest first. Entries for that
 * height or later stay queued for a later block. Entries that can never apply
 * (already punished, too old, invalid; none of those can change for a past
 * height) are dropped from the queue.
 */
export function drainEvidence(
  db: DatabaseSync,
  blockHeight: number,
  limit: number = MAX_EVIDENCE_PER_BLOCK,
): EquivocationEvidence[] {
  const rows = db
    .prepare('SELECT id, evidence_json FROM pending_evidence WHERE height < ? ORDER BY created_at ASC, id ASC')
    .all(blockHeight) as Array<{ id: number; evidence_json: string }>;
  const out: EquivocationEvidence[] = [];
  const drop = db.prepare('DELETE FROM pending_evidence WHERE id = ?');
  for (const row of rows) {
    if (out.length >= limit) break;
    let ev: EquivocationEvidence | null = null;
    try {
      ev = JSON.parse(row.evidence_json) as EquivocationEvidence;
    } catch {
      ev = null;
    }
    if (ev && evidenceProblem(db, ev, blockHeight) === null) out.push(ev);
    else drop.run(row.id);
  }
  return out;
}

/** Remove queued evidence a committed block carried. */
export function removeAppliedEvidence(db: DatabaseSync, list: EquivocationEvidence[]): number {
  let removed = 0;
  const del = db.prepare('DELETE FROM pending_evidence WHERE evidence_hash = ?');
  for (const ev of list) {
    if (evidenceShapeProblem(ev)) continue;
    removed += Number(del.run(evidenceHash(ev)).changes);
  }
  return removed;
}
