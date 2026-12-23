// This node's queue of proof-of-human operations waiting for a block
// (pending_human_operations, not consensus), and what a proposer puts in one.
//
// An operation is sent to a node, which keeps it until it is in a block or can
// never be, and passes it to its peers (network/peer.ts 'new_human_op'), so
// whichever computer proposes next can carry it.

import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { runSavepoint, isLocalDatabaseFailure } from '../db/connection.js';
import { humanRulesActive } from './rules.js';
import {
  HUMAN_OP_MAX_AGE_SEC,
  HUMAN_OP_MAX_FUTURE_SEC,
  MAX_HUMAN_OPS_PER_BLOCK,
  humanOpKey,
  humanOperationShapeProblem,
  humanSignatureProblem,
  type HumanOperation,
} from './operations.js';
import { applyHumanOperation, humanOperationProblem } from './apply.js';

export const MAX_PENDING_HUMAN_OPS = 2_000;
export const MAX_PENDING_HUMAN_OPS_PER_ACCOUNT = 20;

const keyOf = (db: DatabaseSync) => (id: string) => getAccount(db, id)?.publicKey ?? null;

export type AdmitResult = { ok: true; fresh: boolean } | { ok: false; error: string };

/** Take an operation in for a later block: well formed, every signature good, and it would apply now. */
export function admitHumanOperation(db: DatabaseSync, raw: unknown, nowSec: number): AdmitResult {
  if (!humanRulesActive(db)) return { ok: false, error: 'the network has not switched to the proof-of-human rules yet' };
  const shape = humanOperationShapeProblem(raw);
  if (shape) return { ok: false, error: shape };
  const op = raw as HumanOperation;
  const sig = humanSignatureProblem(op, chainDomain(db), keyOf(db));
  if (sig) return { ok: false, error: `this operation ${sig}` };
  const problem = humanOperationProblem(db, op, nowSec);
  if (problem) return { ok: false, error: problem };
  const key = humanOpKey(op);
  if (db.prepare('SELECT 1 FROM pending_human_operations WHERE op_key = ?').get(key)) return { ok: true, fresh: false };
  const mine = db.prepare('SELECT COUNT(*) AS c FROM pending_human_operations WHERE account_id = ?').get(op.accountId) as { c: number };
  if (Number(mine.c) >= MAX_PENDING_HUMAN_OPS_PER_ACCOUNT) return { ok: false, error: 'too many of your operations are waiting; try again in a minute' };
  const all = db.prepare('SELECT COUNT(*) AS c FROM pending_human_operations').get() as { c: number };
  if (Number(all.c) >= MAX_PENDING_HUMAN_OPS) return { ok: false, error: 'this node is busy; try again in a minute' };
  db.prepare('INSERT INTO pending_human_operations (account_id, op_key, op_json, op_timestamp, created_at) VALUES (?, ?, ?, ?, ?)').run(
    op.accountId,
    key,
    JSON.stringify(op),
    op.timestamp,
    nowSec,
  );
  return { ok: true, fresh: true };
}

export function pendingHumanOperations(db: DatabaseSync, limit = 500): HumanOperation[] {
  return (db.prepare('SELECT op_json FROM pending_human_operations ORDER BY op_timestamp, id LIMIT ?').all(limit) as Array<{ op_json: string }>).map(
    (r) => JSON.parse(r.op_json) as HumanOperation,
  );
}

class TriedOut extends Error {}

/**
 * What a block at `ts` and `height` should carry: waiting operations that apply,
 * each tried on top of the ones before it (and undone). Signatures are checked
 * against the parent's accounts, as block validation will.
 */
export function humanOperationsForBlock(db: DatabaseSync, ts: number, height: number): HumanOperation[] {
  if (!humanRulesActive(db)) return [];
  const domain = chainDomain(db);
  const out: HumanOperation[] = [];
  try {
    runSavepoint(db, () => {
      for (const op of pendingHumanOperations(db)) {
        if (op.timestamp > ts + HUMAN_OP_MAX_FUTURE_SEC) continue;
        if (humanOperationShapeProblem(op) !== null || humanSignatureProblem(op, domain, keyOf(db)) !== null) continue;
        let applied = false;
        try {
          applied = runSavepoint(db, () => applyHumanOperation(db, op, ts, height).applied);
        } catch (err) {
          if (isLocalDatabaseFailure(err)) throw err;
          applied = false;
        }
        if (!applied) continue;
        if (out.push(op) >= MAX_HUMAN_OPS_PER_BLOCK) break;
      }
      throw new TriedOut();
    });
  } catch (err) {
    if (!(err instanceof TriedOut)) throw err;
  }
  return out;
}

/** After a block: what it carried, what got too old, and what can no longer apply leave the queue. */
export function pruneHumanQueue(db: DatabaseSync, applied: HumanOperation[], nowSec: number): void {
  const del = db.prepare('DELETE FROM pending_human_operations WHERE op_key = ?');
  for (const op of applied) del.run(humanOpKey(op));
  db.prepare('DELETE FROM pending_human_operations WHERE op_timestamp < ?').run(nowSec - HUMAN_OP_MAX_AGE_SEC);
  for (const op of pendingHumanOperations(db, 200)) {
    if (humanOperationProblem(db, op, Math.max(nowSec, op.timestamp)) !== null) del.run(humanOpKey(op));
  }
}
