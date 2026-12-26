// This computer's own part in keeping the record (node/seat-duty.ts), for the
// wallet running on it (its Mining pages).
//
//   GET  /api/v1/node/seat          what the computer is doing, and why
//                                   (thisComputer: is whoever asks on it?)
//   POST /api/v1/node/seat/consent  the computer's agreement to be enrolled for
//                                   an account: { accountId }
//
// The agreement is what stops anyone else from enrolling this computer, so it is
// given only to a program on this computer (api/server.ts). The account then
// signs it too and sends both to POST /api/v1/validators/enroll.

import { Router, type Request } from 'express';
import type { SeatConsent } from '../../core/consensus/validator-change.js';
import { SeatBusyError, type SeatStatus } from '../../node/seat-duty.js';

/** How the routes ask the running node. */
export interface SeatHost {
  status(): SeatStatus | null;
  consent(accountId: string): SeatConsent;
}

const STARTING = { code: 'NODE_STARTING', message: 'This node is still starting. Try again in a moment.' };

export function seatRoutes(host: SeatHost | undefined, isThisComputer: (req: Request) => boolean): Router {
  const router = Router();

  router.get('/seat', (req, res, next) => {
    try {
      const status = host?.status();
      if (!status) {
        res.status(503).json({ success: false, error: STARTING });
        return;
      }
      res.json({ success: true, data: { ...status, thisComputer: isThisComputer(req) }, meta: { timestamp: Math.floor(Date.now() / 1000) } });
    } catch (e) {
      next(e);
    }
  });

  router.post('/seat/consent', (req, res) => {
    const accountId = (req.body as { accountId?: unknown } | undefined)?.accountId;
    if (typeof accountId !== 'string' || !/^[0-9a-f]{40}$/.test(accountId)) {
      res.status(400).json({ success: false, error: { code: 'INVALID_ACCOUNT', message: 'accountId must be 40 lower-case hex characters' } });
      return;
    }
    if (!host) {
      res.status(503).json({ success: false, error: STARTING });
      return;
    }
    try {
      res.json({ success: true, data: host.consent(accountId), meta: { timestamp: Math.floor(Date.now() / 1000) } });
    } catch (e) {
      // SEAT_BUSY: it goes off duty for its old account first; ask again in a few seconds.
      const code = e instanceof SeatBusyError && e.soon ? 'SEAT_BUSY' : 'NO_CONSENT';
      res.status(409).json({ success: false, error: { code, message: e instanceof Error ? e.message : String(e) } });
    }
  });

  return router;
}
