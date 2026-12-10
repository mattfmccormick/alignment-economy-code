// Verification-panel operations that ride a block.
//
// Why this exists
// ---------------
// Panel completion is the last writer of percentHuman that ran node-locally.
// A miner submitted a score to ONE node, that node recomputed the median and
// wrote the applicant's percentHuman, and no other node saw any of it. Two
// nodes could therefore hold different percentHuman for the same account, which
// is the determinism gap behind audit #4: a transaction's spend value is
// `amount * percentHuman / 100`, so if percentHuman forks, the value a spend
// moves forks with it, and a malicious node can hand a follower a block whose
// netAmount was computed against a percentHuman that follower never agreed to.
//
// Vouch withdraw (lower) and, once wired, decay are the other writers; both are
// already chain-driven. This module puts the raise path on the chain too, so
// percentHuman becomes a pure function of the applied blocks — the prerequisite
// for re-deriving spend value locally and rejecting a wire mismatch.
//
// It mirrors exactly what vouch-operation / miner-operation / validator-change
// already do: a signed operation, queued locally, gossiped so any proposer
// includes it, folded into the block hash, and applied deterministically at
// commit on every node.
//
// Evidence (December 2026)
// ------------------------
// Miners used to score a fingerprint and nothing else: there was no file to
// look at. Now panel_create commits to the evidence the applicant uploaded:
// the sha256 of each file and the public API base URL of the node holding them
// (verification/evidence-files.ts, evidence-host.ts). The files stay off chain
// on that node, which serves them only to the applicant and to miners allowed to
// score the panel while it is open. Both fields are signed by the applicant and
// shape-checked in the block lane (panelOperationShapeProblem), so a proposer
// cannot swap a file or park junk on chain.
//
// Lifecycle on chain: pending -> in_progress -> complete (median written), or
// withdrawn (panel_withdraw by the applicant), or expired (no score counts after
// the deadline; expireOverduePanels marks it at the first block past it). The
// host node deletes the files when it applies the block that closes the panel.
//
// Determinism
// -----------
// Three node-local inputs had to go:
//   - the panel id (was uuid(), now derived from the create op's signature)
//   - the review id and every timestamp (was Date.now(), now the block
//     timestamp)
//   - the completion THRESHOLD. Completion used to depend on node-local
//     FIFO assignment rows (which miners a node happened to assign, gated by
//     node-local heartbeat state and a module-level round-robin counter), so
//     the count that triggers "panel done, write the median" differed per node.
//     Now the target is snapshotted at panel creation from chain state
//     (`min(panel_size, active miner count)`, both consensus state once the
//     miner set is chain-ordered) and stored on the panel row, so every node
//     completes the panel at the same score, over the same review set, and
//     writes the same median.
//
// What is NOT here yet (documented, follow-up)
// --------------------------------------------
// If fewer than `target` miners submit before the deadline, the panel expires
// with no score; a short-staffed panel does not yet finish with whoever showed
// up. There is no per-panel miner assignment on chain either: any active miner
// other than the applicant may score an open panel, so "assigned" means exactly
// that. The FIFO conflict-of-interest filter remains a node-local hint; it no
// longer feeds the consensus threshold. (Heartbeat liveness is gone entirely.)

import { DatabaseSync } from 'node:sqlite';
import { sha256, sign, verify } from '../core/crypto.js';
import { getAccount, updatePercentHuman } from '../core/account.js';
import { getActiveMiners, getMinerByAccount } from '../mining/registration.js';
import { getNumberParam } from '../config/params.js';
import { verificationStore } from './panel.js';
import { isValidEvidenceHostUrl } from './evidence-host.js';
import { EVIDENCE_MAX_FILES } from './evidence-files.js';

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

/** Panels in these states still accept scores (until their deadline). */
export const OPEN_PANEL_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress']);

// Defensive about types: this also runs on ops straight off the wire (hashing,
// queue cleanup) before or without a shape check, and must never throw there.
function canonicalBytesFor(op: PanelOperation): string {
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
 * Deterministic panel id for a create op: a hash of the signature, so every
 * node stores the panel under the same id and score ops can address it before
 * any node has "assigned" anything.
 */
export function derivePanelId(op: PanelOpCreate): string {
  return sha256(`panel.id.v1\n${op.signature}`).slice(0, 40);
}

/** Deterministic review id for a score op. */
export function deriveReviewId(op: PanelOpScore): string {
  return sha256(`panel.review.v1\n${op.signature}`).slice(0, 40);
}

export type SignPanelCreateInput = {
  accountId: string;
  timestamp: number;
  accountPrivateKey: string;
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
};
export type SignPanelWithdrawInput = {
  accountId: string;
  panelId: string;
  timestamp: number;
  accountPrivateKey: string;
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
  const bytes = new TextEncoder().encode(canonicalBytesFor(unsigned as PanelOperation));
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
  const bytes = new TextEncoder().encode(canonicalBytesFor(unsigned as PanelOperation));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

export function signPanelWithdraw(input: SignPanelWithdrawInput): PanelOpWithdraw {
  const unsigned: Omit<PanelOpWithdraw, 'signature'> = {
    type: 'panel_withdraw',
    accountId: input.accountId,
    panelId: input.panelId,
    timestamp: input.timestamp,
  };
  const bytes = new TextEncoder().encode(canonicalBytesFor(unsigned as PanelOperation));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

export function verifyPanelOperation(op: PanelOperation, accountPublicKey: string): boolean {
  try {
    if (panelOperationShapeProblem(op) !== null) return false;
    const bytes = new TextEncoder().encode(canonicalBytesFor(op));
    return verify(bytes, op.signature, accountPublicKey);
  } catch {
    return false;
  }
}

/** Order-independent hash of the operation set, folded into the block hash. */
export function computePanelOperationsHash(ops: PanelOperation[]): string {
  // Signatures included: apply derives panel/review ids from them.
  if (ops.length === 0) return sha256('no-panel-operations');
  // In shipped (= apply) order; see validator-change.ts computeValidatorChangesHash.
  return sha256(ops.map((o) => `${canonicalBytesFor(o)}#${o.signature}`).join('|'));
}

/**
 * The completion threshold for a panel, snapshotted at creation from chain
 * state so it is identical on every node.
 *
 * `min(panel_size, active miner count)` — a full panel where enough miners
 * exist, or "everyone available" on a network too small to fill one. Guarded so
 * a network with zero miners at creation asks for a full panel (it simply waits
 * until miners exist) rather than a target of zero, which would "complete" a
 * panel with no scores and write a NaN median.
 */
function completionTarget(db: DatabaseSync): number {
  const panelSize = getNumberParam(db, 'mining.panel_size');
  const activeCount = getActiveMiners(db).length;
  const effective = activeCount === 0 ? panelSize : Math.min(panelSize, activeCount);
  return Math.max(1, effective);
}

/** Open and not past its deadline at `nowSec`. */
function isPanelOpenAt(panel: { status: string; deadline: number | null }, nowSec: number): boolean {
  if (!OPEN_PANEL_STATUSES.has(panel.status)) return false;
  return panel.deadline === null || nowSec <= panel.deadline;
}

/**
 * Apply one panel operation deterministically at commit. Idempotent: a
 * re-delivered create (same panel id already present) or a re-delivered score
 * (same review id already present, or this miner already reviewed this panel) is
 * a no-op, so a replayed block reaches identical state.
 *
 * Uses the block timestamp for every write. When a score brings the panel to
 * its snapshotted target, the median is computed and the applicant's
 * percentHuman is written here — the same code path on every node.
 */
export function applyPanelOperation(
  db: DatabaseSync,
  op: PanelOperation,
  blockTimestampSec: number,
): void {
  // Block validation already refused a malformed op; this keeps apply safe if
  // a caller skips that (tests, a future path) and is a pure function of the op.
  if (panelOperationShapeProblem(op) !== null) return;
  const verif = verificationStore(db);

  if (op.type === 'panel_create') {
    const id = derivePanelId(op);
    if (verif.findPanelById(id)) return; // already applied
    const target = completionTarget(db);
    const deadlineHours = getNumberParam(db, 'mining.verification_deadline_hours');
    const deadline = blockTimestampSec + deadlineHours * 3600;
    db.prepare(
      `INSERT INTO verification_panels
         (id, account_id, status, created_at, completed_at, median_score, target_reviews, deadline,
          evidence_hashes, evidence_host)
       VALUES (?, ?, 'pending', ?, NULL, NULL, ?, ?, ?, ?)`,
    ).run(
      id,
      op.accountId,
      blockTimestampSec,
      target,
      deadline,
      op.evidenceHashes.length > 0 ? JSON.stringify(op.evidenceHashes) : null,
      op.evidenceHashes.length > 0 ? op.evidenceHost : null,
    );
    return;
  }

  if (op.type === 'panel_withdraw') {
    const panel = verif.findPanelById(op.panelId);
    if (!panel) return;
    if (panel.accountId !== op.accountId) return; // only the applicant may withdraw
    if (!OPEN_PANEL_STATUSES.has(panel.status)) return; // already over
    verif.withdrawPanel(op.panelId, blockTimestampSec);
    return;
  }

  // panel_score
  const panel = verif.findPanelById(op.panelId);
  if (!panel) return; // create not yet applied on this node, or unknown panel
  // A finished, withdrawn or expired panel takes no more scores, and nothing
  // counts after the deadline (judged by this block's timestamp, so every node
  // draws the line at the same block).
  if (!isPanelOpenAt(panel, blockTimestampSec)) return;
  // Nobody scores their own panel. The API refuses this, but a block can carry
  // an op that never went through this node's API, so apply checks it too.
  if (panel.accountId === op.accountId) return;

  const miner = getMinerByAccount(db, op.accountId);
  if (!miner) return; // signer is not an active miner

  const reviewId = deriveReviewId(op);
  // Idempotent on re-delivery, and one score per miner per panel: a miner
  // cannot inflate the review count (and drag the median) with a second op.
  const dup = db
    .prepare(
      `SELECT 1 FROM panel_reviews WHERE id = ? OR (panel_id = ? AND miner_id = ?) LIMIT 1`,
    )
    .get(reviewId, op.panelId, miner.id);
  if (dup) return;

  verif.insertReview({
    id: reviewId,
    panelId: op.panelId,
    minerId: miner.id,
    score: op.score,
    evidenceHashOfReview: sha256(`panel.review.v1\n${op.signature}`),
    submittedAt: blockTimestampSec,
  });
  verif.setPanelInProgressIfPending(op.panelId);

  // Complete when the snapshotted target is met. target_reviews is a fixed,
  // chain-derived number stored at creation, so this fires at the same score
  // on every node, over the same review set.
  const targetRow = db
    .prepare('SELECT target_reviews FROM verification_panels WHERE id = ?')
    .get(op.panelId) as { target_reviews: number | null } | undefined;
  const target = targetRow?.target_reviews ?? 3;
  const scores = verif.findScoresByPanel(op.panelId);
  if (scores.length >= target) {
    const sorted = [...scores].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = Math.round(
      sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid],
    );
    verif.completePanel(op.panelId, blockTimestampSec, median);
    updatePercentHuman(db, panel.accountId, median);
  }
}

/**
 * Close every open panel whose deadline passed before this block. Runs once per
 * block after the panel lane, keyed on the block timestamp, so every node (and a
 * node replaying the block later) closes the same panels.
 */
export function expireOverduePanels(db: DatabaseSync, blockTimestampSec: number): number {
  return verificationStore(db).expireOverduePanels(blockTimestampSec);
}

/**
 * Can this node apply the op? Used by the API before queueing so a proposer
 * never ships an operation no honest node can apply. Returns an error string or
 * null. `nowSec` is this node's clock: admission only, never consensus.
 */
export function validatePanelOperationApplicable(
  db: DatabaseSync,
  op: PanelOperation,
  nowSec: number = Math.floor(Date.now() / 1000),
): string | null {
  const shape = panelOperationShapeProblem(op);
  if (shape) return shape;
  const acct = getAccount(db, op.accountId);
  if (!acct) return `account not found: ${op.accountId}`;
  const verif = verificationStore(db);
  if (op.type === 'panel_create') {
    if (acct.type !== 'individual') return 'only individual accounts can be verified';
    const open = verif.findPanelsByAccount(op.accountId).find((p) => isPanelOpenAt(p, nowSec));
    if (open) return 'you already have a review open; withdraw it first to start a new one';
    return null;
  }
  const panel = verif.findPanelById(op.panelId);
  if (!panel) return `panel not found: ${op.panelId}`;
  if (op.type === 'panel_withdraw') {
    if (panel.accountId !== op.accountId) return 'only the applicant can withdraw this review';
    if (!OPEN_PANEL_STATUSES.has(panel.status)) return 'this review is already closed';
    return null;
  }
  // panel_score
  const miner = getMinerByAccount(db, op.accountId);
  if (!miner) return 'signer is not an active miner';
  if (panel.status === 'complete') return 'panel already complete';
  if (!isPanelOpenAt(panel, nowSec)) return 'this review is closed';
  if (panel.accountId === op.accountId) return 'cannot score your own verification panel';
  const already = db
    .prepare('SELECT 1 FROM panel_reviews WHERE panel_id = ? AND miner_id = ? LIMIT 1')
    .get(op.panelId, miner.id);
  if (already) return 'miner already scored this panel';
  return null;
}

/**
 * Who may open a panel's evidence files on the host node: the applicant, or an
 * active miner (any active miner other than the applicant may score an open
 * panel on chain, so that is the set) while the panel is open. `nowSec` is the
 * host's clock; this is access control, not consensus.
 */
export function panelEvidenceAccess(
  db: DatabaseSync,
  panelId: string,
  accountId: string,
  nowSec: number,
): { ok: true; role: 'applicant' | 'miner' } | { ok: false; status: number; code: string; message: string } {
  const panel = verificationStore(db).findPanelById(panelId);
  if (!panel) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'No such review on this chain.' };
  if (panel.accountId === accountId) return { ok: true, role: 'applicant' };
  if (!isPanelOpenAt(panel, nowSec)) {
    return {
      ok: false,
      status: 410,
      code: 'PANEL_CLOSED',
      message: 'This review is closed, so its files are no longer shared.',
    };
  }
  if (!getMinerByAccount(db, accountId)) {
    return {
      ok: false,
      status: 403,
      code: 'NOT_ASSIGNED',
      message: 'Only miners reviewing this request can open its files.',
    };
  }
  return { ok: true, role: 'miner' };
}

// ─── Persisted queue (mirror of pending_miner_operations) ──────────────────

export function enqueuePanelOperation(db: DatabaseSync, op: PanelOperation): number {
  const result = db
    .prepare(
      `INSERT INTO pending_panel_operations (account_id, op_json, created_at)
       VALUES (?, ?, ?)`,
    )
    .run(op.accountId, JSON.stringify(op), Math.floor(Date.now() / 1000));
  return Number(result.lastInsertRowid);
}

export function drainPanelOperations(db: DatabaseSync, limit = 100): PanelOperation[] {
  const rows = db
    .prepare(
      `SELECT op_json FROM pending_panel_operations ORDER BY created_at ASC, id ASC LIMIT ?`,
    )
    .all(limit) as Array<{ op_json: string }>;
  return rows.map((r) => JSON.parse(r.op_json) as PanelOperation);
}

export function removeAppliedPanelOperations(db: DatabaseSync, applied: PanelOperation[]): number {
  if (applied.length === 0) return 0;
  let removed = 0;
  const byAccount = new Map<string, Set<string>>();
  for (const op of applied) {
    const set = byAccount.get(op.accountId) ?? new Set<string>();
    set.add(canonicalBytesFor(op));
    byAccount.set(op.accountId, set);
  }
  for (const [accountId, canonicals] of byAccount) {
    const rows = db
      .prepare('SELECT id, op_json FROM pending_panel_operations WHERE account_id = ?')
      .all(accountId) as Array<{ id: number; op_json: string }>;
    for (const row of rows) {
      try {
        const op = JSON.parse(row.op_json) as PanelOperation;
        if (canonicals.has(canonicalBytesFor(op))) {
          db.prepare('DELETE FROM pending_panel_operations WHERE id = ?').run(row.id);
          removed++;
        }
      } catch {
        /* skip malformed */
      }
    }
  }
  return removed;
}

export function pendingPanelOperationCount(db: DatabaseSync): number {
  const r = db.prepare('SELECT COUNT(*) AS c FROM pending_panel_operations').get() as { c: number };
  return r.c;
}
