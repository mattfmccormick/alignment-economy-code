// Admitting a court operation to this node's queue, and choosing which queued
// operations go into the next block.
//
// Every way in runs the full check: an API route (the signer's own request), a
// peer's gossip, and the proposer's selection. The check is the same one apply
// runs (validateCourtOperationApplicable: shape, signature on this network and
// genesis, freshness, and every chain-state rule), so an operation that would
// only be skipped never fills the queue, and junk from a peer is dropped
// rather than relayed. The queue is capped overall and per account.

import type { DatabaseSync } from 'node:sqlite';
import {
  type CourtOperation,
  courtOperationShapeProblem,
  drainCourtOperations,
  enqueueCourtOperation,
  removeStaleCourtOperations,
  MAX_COURT_OPS_PER_BLOCK,
} from './court-operation.js';
import { validateCourtOperationApplicable } from './case-apply.js';

export type AdmitResult = { ok: true } | { ok: false; error: string; code: 'INVALID' | 'NOT_APPLICABLE' | 'QUEUE' };

export function admitCourtOperation(db: DatabaseSync, raw: unknown, nowSec = Math.floor(Date.now() / 1000)): AdmitResult {
  const shape = courtOperationShapeProblem(raw);
  if (shape) return { ok: false, error: shape, code: 'INVALID' };
  const op = raw as CourtOperation;
  const problem = validateCourtOperationApplicable(db, op, nowSec);
  if (problem) return { ok: false, error: problem, code: 'NOT_APPLICABLE' };
  if (!enqueueCourtOperation(db, op, nowSec)) {
    return { ok: false, error: 'already queued, or the court queue is full; try again shortly', code: 'QUEUE' };
  }
  return { ok: true };
}

/** Queued operations that fit chain state at the block's timestamp, oldest first. */
export function selectCourtOperationsForBlock(db: DatabaseSync, blockTimestampSec: number): CourtOperation[] {
  removeStaleCourtOperations(db, blockTimestampSec);
  const out: CourtOperation[] = [];
  for (const op of drainCourtOperations(db, MAX_COURT_OPS_PER_BLOCK)) {
    if (validateCourtOperationApplicable(db, op, blockTimestampSec) === null) out.push(op);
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
