// Life-fingerprint reports for miners (src/insights/): public reads of chain
// data, under the app-wide rate limit like every other read.
//
//   GET /insights/accounts/:id     one account's pattern of life
//   GET /insights/pairs/:a/:b      everything two accounts have in common
//   GET /insights/rings/:id        the accounts that feed one account
//   GET /insights/leads            pairs and rings worth a look
//
// Query: days = 30, 90 or 180 (default 90), the window ending at the newest
// block. Every answer is computed from the chain on demand and carries asOf
// (the block it was computed at), so two nodes at the same block give the same
// data. Nothing here writes anything.

import { Router, type Request, type Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_WINDOW_DAYS, WINDOW_DAYS, ensureInsightsIndexes, type WindowDays } from '../../insights/common.js';
import { accountReport } from '../../insights/account-report.js';
import { pairReport } from '../../insights/pair-report.js';
import { ringReport } from '../../insights/ring-report.js';
import { leads } from '../../insights/leads.js';
import { logger } from '../../node/logger.js';

const ACCOUNT_ID = /^[0-9a-fA-F]{40}$/;

export function insightsRoutes(db: DatabaseSync): Router {
  // The reports read faster with these, and answer the same without them, so a
  // database that will not take them (read only, say) must not stop the node.
  try {
    ensureInsightsIndexes(db);
  } catch (e) {
    logger.warn('api', 'Could not add the indexes the miner reports read through; reports will be slower', {
      error: e instanceof Error ? e.message : String(e),
    });
  }
  const router = Router();

  const fail = (res: Response, status: number, code: string, message: string): void => {
    res.status(status).json({ success: false, error: { code, message } });
  };

  const ok = (res: Response, data: unknown): void => {
    res.json({ success: true, data, meta: { timestamp: Math.floor(Date.now() / 1000) } });
  };

  /** The window asked for, or null after answering 400. */
  function daysOf(req: Request, res: Response): WindowDays | null {
    const raw = req.query.days;
    if (raw === undefined || raw === '') return DEFAULT_WINDOW_DAYS;
    const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!(WINDOW_DAYS as readonly number[]).includes(n)) {
      fail(res, 400, 'INVALID_QUERY', `days must be one of: ${WINDOW_DAYS.join(', ')}`);
      return null;
    }
    return n as WindowDays;
  }

  /** A full account number, lower case, or null after answering 400. */
  function idOf(raw: unknown, res: Response): string | null {
    if (typeof raw !== 'string' || !ACCOUNT_ID.test(raw)) {
      fail(res, 400, 'INVALID_ACCOUNT_ID', `Not a full account number: ${String(raw)}. It has 40 characters, 0-9 and a-f.`);
      return null;
    }
    return raw.toLowerCase();
  }

  router.get('/accounts/:id', (req, res, next) => {
    try {
      const id = idOf(req.params.id, res);
      if (id === null) return;
      const days = daysOf(req, res);
      if (days === null) return;
      const report = accountReport(db, id, days);
      if (!report) return fail(res, 404, 'NOT_FOUND', `Account not found: ${id}`);
      ok(res, report);
    } catch (e) { next(e); }
  });

  router.get('/pairs/:a/:b', (req, res, next) => {
    try {
      const a = idOf(req.params.a, res);
      if (a === null) return;
      const b = idOf(req.params.b, res);
      if (b === null) return;
      if (a === b) return fail(res, 400, 'SAME_ACCOUNT', 'Pick two different accounts to compare.');
      const days = daysOf(req, res);
      if (days === null) return;
      const report = pairReport(db, a, b, days);
      if (!report) {
        const missing = db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(a) ? b : a;
        return fail(res, 404, 'NOT_FOUND', `Account not found: ${missing}`);
      }
      ok(res, report);
    } catch (e) { next(e); }
  });

  router.get('/rings/:id', (req, res, next) => {
    try {
      const id = idOf(req.params.id, res);
      if (id === null) return;
      const days = daysOf(req, res);
      if (days === null) return;
      const report = ringReport(db, id, days);
      if (!report) return fail(res, 404, 'NOT_FOUND', `Account not found: ${id}`);
      ok(res, report);
    } catch (e) { next(e); }
  });

  router.get('/leads', (req, res, next) => {
    try {
      const days = daysOf(req, res);
      if (days === null) return;
      ok(res, leads(db, days));
    } catch (e) { next(e); }
  });

  return router;
}
