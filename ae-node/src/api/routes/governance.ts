// Protocol settings: read them, and submit an approved change.
//
// Settings are chain state. A network starts from its genesis file and every
// later change rides a block as an approved bundle: more than 2/3 of the
// people whose computers keep the record (on duty now or within the last 30
// days, core/consensus/seats.ts rulesElectorate) each sign the same change (network, genesis hash, proposal id, key, new value, the value it
// replaces, and an expiry height) with their account key
// (core/consensus/param-change.ts). This route takes a bundle someone has
// already collected approvals for, checks it against this node's chain state,
// queues it for the next block and gossips it so every node queues it too. It
// needs no login: the approvals are the authorization.
//
// GET /params also returns what a signer needs to build an approval: the
// network id, the genesis hash and the current block height.
//
// The operator tooling that produces approvals and bundles is
// `npm run param:approve` and `npm run param:bundle`.
//
// This is the stand-in for the white paper's citizen referendum (10% quorum,
// 2/3 supermajority), which is not built: today validators decide.

import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { listEffectiveParams, listParamChanges } from '../../config/params.js';
import {
  paramChangeProblem,
  paramChangeContext,
  enqueueParamChange,
  type ParamChange,
} from '../../core/consensus/param-change.js';

export type ParamChangeBroadcaster = (change: ParamChange) => void;

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function parseLimit(raw: unknown, fallback: number): number {
  const n = typeof raw === 'string' ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) ? Math.max(1, Math.min(500, n)) : fallback;
}

export function governanceRoutes(db: DatabaseSync, broadcaster?: ParamChangeBroadcaster): Router {
  const router = Router();

  // GET /params: every setting in force (with where its value came from and
  // its governance bounds), the most recent changes, and the chain facts an
  // approval signs (network id, genesis hash, block height).
  router.get('/params', (req, res, next) => {
    try {
      res.json({
        success: true,
        data: {
          params: listEffectiveParams(db),
          changes: listParamChanges(db, { limit: parseLimit(req.query.limit, 50) }),
          chain: paramChangeContext(db),
        },
        meta: { timestamp: now() },
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /params/history?key=...&limit=...: recorded changes, newest first.
  // Changes that rode a block carry the block number and proposal id.
  router.get('/params/history', (req, res, next) => {
    try {
      const key = typeof req.query.key === 'string' && req.query.key.length > 0 ? req.query.key : undefined;
      res.json({
        success: true,
        data: { changes: listParamChanges(db, { key, limit: parseLimit(req.query.limit, 100) }) },
        meta: { timestamp: now() },
      });
    } catch (e) {
      next(e);
    }
  });

  // POST /param-changes  body: { change: ParamChange } (or the bundle itself)
  router.post('/param-changes', (req, res, next) => {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      const change = (body && typeof body === 'object' && 'change' in body ? body.change : body) as ParamChange;
      const problem = paramChangeProblem(db, change);
      if (problem) {
        res.status(400).json({ success: false, error: { code: 'PARAM_CHANGE_REJECTED', message: problem } });
        return;
      }
      const queued = enqueueParamChange(db, change);
      if (queued) {
        try {
          broadcaster?.(change);
        } catch {
          /* gossip is best effort; the change is queued here either way */
        }
      }
      res.json({
        success: true,
        data: { status: queued ? 'pending' : 'already_queued', proposalId: change.proposalId, key: change.key },
        meta: { timestamp: now() },
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /param-changes/pending: bundles this node has queued for a block.
  router.get('/param-changes/pending', (_req, res, next) => {
    try {
      const rows = db
        .prepare('SELECT change_json, created_at FROM pending_param_changes ORDER BY created_at ASC, id ASC')
        .all() as Array<{ change_json: string; created_at: number }>;
      res.json({
        success: true,
        data: {
          pending: rows.map((r) => ({ change: JSON.parse(r.change_json) as ParamChange, queuedAt: r.created_at })),
        },
        meta: { timestamp: now() },
      });
    } catch (e) {
      next(e);
    }
  });

  return router;
}
