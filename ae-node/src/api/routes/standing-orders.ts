// Standing orders: payments the network makes by itself (core/standing-order.ts).
//
//   GET  /standing-orders/:accountId   what is set up, what waits for a block,
//                                      and what the next change must be signed after
//   POST /standing-orders              a signed operation: set up, change or stop
//
// The POST needs no signed envelope of its own. The operation inside carries the
// account's signature and nothing else in the request counts, the same as a
// payment. The GET is public because the chain is: an order and every payment
// it makes are in blocks anyone can read.

import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import {
  admitStandingOperation,
  lastStandingChange,
  pendingStandingOperations,
  standingOrdersOf,
  waitingOrderId,
  type StandingOperation,
  type StandingReadiness,
} from '../../core/standing-order.js';
import { getCycleState } from '../../core/day-cycle.js';
import { getAccount } from '../../core/account.js';

export interface StandingOrderHost {
  /** Gossip an operation this node checked and queued. */
  broadcast: (op: StandingOperation) => void;
  /** Whether blocks carry standing orders yet, and how many computers still run an older version. */
  readiness: () => StandingReadiness;
}

export function standingOrderRoutes(db: DatabaseSync, host?: StandingOrderHost): Router {
  const router = Router();
  const meta = () => ({ timestamp: Math.floor(Date.now() / 1000) });

  router.get('/:accountId', (req, res, next) => {
    try {
      const accountId = req.params.accountId as string;
      if (!getAccount(db, accountId)) {
        res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Account not found' } });
        return;
      }
      res.json({
        success: true,
        data: {
          orders: standingOrdersOf(db, accountId),
          // newId: what a new order will be called, so it can be stopped before it starts.
          pending: pendingStandingOperations(db, accountId).map(({ signature: _, ...op }) => {
            const newId = waitingOrderId(db, op);
            return newId === null ? op : { ...op, newId };
          }),
          lastChangeAt: lastStandingChange(db, accountId),
          currentDay: getCycleState(db).currentDay,
          network: host?.readiness() ?? { state: 'open', computers: 1, outdated: 0 },
        },
        meta: meta(),
      });
    } catch (e) { next(e); }
  });

  router.post('/', (req, res, next) => {
    try {
      const op = (req.body as { op?: unknown } | undefined)?.op;
      const result = admitStandingOperation(db, op);
      if (!result.ok) {
        res.status(400).json({ success: false, error: { code: 'STANDING_ORDER_REFUSED', message: result.error } });
        return;
      }
      if (result.fresh) host?.broadcast(op as StandingOperation);
      // It counts once a block carries it, like every change on the chain.
      res.status(202).json({ success: true, data: { status: 'pending' }, meta: meta() });
    } catch (e) { next(e); }
  });

  return router;
}
