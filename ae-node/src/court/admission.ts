// Admitting a court operation to this node's queue, and choosing which queued
// operations go into the next block.
//
// Every way in runs the full check: an API route (the signer's own request), a
// peer's gossip, and the proposer's selection. The check is the same one apply
// runs (validateCourtOperationApplicable: shape, signature on this network and
// genesis, freshness, and every chain-state rule), so an operation that would
// only be skipped never fills the queue, and junk from a peer is dropped
// rather than relayed. The queue is capped overall, per account and per peer,
// and peers may fill only part of it.
//
// Choosing for a block scans the whole queue (this node's own users first,
// then the peers in turn), not just its oldest rows, and deletes every
// operation that can no longer apply, so a pile of dead operations at the head
// cannot keep live ones out of blocks. Only an operation signed in the future
// is kept for later: everything else that fails now (a closed window, a used
// filing, a day-old signature) would fail at every later block too, or is
// cheap to send again.

import type { DatabaseSync } from 'node:sqlite';
import {
  type CourtOperation,
  type CourtOpSource,
  courtOperationShapeProblem,
  courtQueueProblem,
  deleteQueuedCourtOperation,
  enqueueCourtOperation,
  pageCourtQueue,
  removeStaleCourtOperations,
  MAX_COURT_LANE_BYTES,
  MAX_COURT_OPS_PER_BLOCK,
  MAX_COURT_POOL_OPS_PER_BLOCK,
  isCourtPoolOperation,
} from './court-operation.js';
import { SIGNED_OP_MAX_FUTURE_SEC } from '../core/consensus/signed-op-sequence.js';
import { validateCourtOperationApplicable } from './case-apply.js';

export type AdmitResult = { ok: true } | { ok: false; error: string; code: 'INVALID' | 'NOT_APPLICABLE' | 'QUEUE' };

export function admitCourtOperation(
  db: DatabaseSync,
  raw: unknown,
  nowSec = Math.floor(Date.now() / 1000),
  source: CourtOpSource = 'local',
): AdmitResult {
  const shape = courtOperationShapeProblem(raw);
  if (shape) return { ok: false, error: shape, code: 'INVALID' };
  const op = raw as CourtOperation;
  // Queue room first: cheap, and a full queue should not cost a signature check.
  const full = courtQueueProblem(db, op, source);
  if (full) return { ok: false, error: full, code: 'QUEUE' };
  const problem = validateCourtOperationApplicable(db, op, nowSec);
  if (problem) return { ok: false, error: problem, code: 'NOT_APPLICABLE' };
  if (!enqueueCourtOperation(db, op, nowSec, source)) {
    return { ok: false, error: 'already queued, or the court queue is full; try again shortly', code: 'QUEUE' };
  }
  return { ok: true };
}

/**
 * Queued operations that fit chain state at the block's timestamp, at most
 * MAX_COURT_OPS_PER_BLOCK and MAX_COURT_LANE_BYTES, local users first then
 * peers in turn. Deletes every queued operation that cannot apply (see the top
 * of this file); keeps the ones signed in the future and the ones that did not
 * fit this block's byte budget.
 */
export function selectCourtOperationsForBlock(db: DatabaseSync, blockTimestampSec: number): CourtOperation[] {
  removeStaleCourtOperations(db, blockTimestampSec);
  const out: CourtOperation[] = [];
  const seen: number[] = [];
  let bytes = 0;
  let poolOps = 0;
  for (;;) {
    const page = pageCourtQueue(db, seen, MAX_COURT_OPS_PER_BLOCK);
    if (page.length === 0) break;
    for (const row of page) {
      seen.push(row.id);
      if (out.length >= MAX_COURT_OPS_PER_BLOCK) continue;
      if (row.op === null || courtOperationShapeProblem(row.op) !== null) {
        deleteQueuedCourtOperation(db, row.id);
        continue;
      }
      if (row.op.timestamp > blockTimestampSec + SIGNED_OP_MAX_FUTURE_SEC) continue; // not yet
      // Past this block's share of pool-reading operations, the rest wait
      // unchecked (checking one reads every miner).
      const poolOp = isCourtPoolOperation(row.op);
      if (poolOp && poolOps >= MAX_COURT_POOL_OPS_PER_BLOCK) continue;
      if (validateCourtOperationApplicable(db, row.op, blockTimestampSec) !== null) {
        deleteQueuedCourtOperation(db, row.id);
        continue;
      }
      if (bytes + row.bytes > MAX_COURT_LANE_BYTES) continue; // next block
      bytes += row.bytes;
      if (poolOp) poolOps++;
      out.push(row.op);
    }
    if (out.length >= MAX_COURT_OPS_PER_BLOCK) break;
  }
  return out;
}

/** Who to tell, live, about court operations a block just committed (WebSocket events, node-local). */
export interface CourtNotice {
  event: 'court:filed-against' | 'court:argument' | 'court:withdrawn' | 'court:trial-demanded' | 'court:appeal' | 'court:verdict';
  accountId: string;
  caseId: string;
}

export function courtNotices(db: DatabaseSync, ops: CourtOperation[]): CourtNotice[] {
  const out: CourtNotice[] = [];
  for (const op of ops) {
    if (op.type === 'court_file') {
      const row = db.prepare('SELECT id FROM court_cases WHERE challenger_id = ? AND defendant_id = ? ORDER BY filed_height DESC LIMIT 1').get(op.accountId, op.defendantId) as
        | { id: string }
        | undefined;
      if (row) out.push({ event: 'court:filed-against', accountId: op.defendantId, caseId: row.id });
      continue;
    }
    const c = db.prepare('SELECT challenger_id, defendant_id FROM court_cases WHERE id = ?').get(op.caseId) as
      | { challenger_id: string; defendant_id: string }
      | undefined;
    if (!c) continue;
    const other = op.accountId === c.challenger_id ? c.defendant_id : c.challenger_id;
    const event =
      op.type === 'court_argue'
        ? 'court:argument'
        : op.type === 'court_withdraw'
          ? 'court:withdrawn'
          : op.type === 'court_demand_trial'
            ? 'court:trial-demanded'
            : op.type === 'court_appeal'
              ? 'court:appeal'
              : null;
    if (event) out.push({ event, accountId: other, caseId: op.caseId });
  }
  return out;
}
