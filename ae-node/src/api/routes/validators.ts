// The computers that keep the record (core/consensus/seats.ts).
//
//   GET  /api/v1/validators            every computer on duty: voting or standing by
//   GET  /api/v1/validators/:accountId one person's computer
//   POST /api/v1/validators/enroll     enroll a computer for an account
//
// Enrolling needs no login: the message carries the account's own signature and
// the computer's (validator-change.ts). It is queued, passed on to every node
// and takes effect in a block, the same way everywhere. Going on and off duty is
// between the computer and the chain; there is no route for it.

import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../../core/account.js';
import { chainDomain } from '../../core/chain-domain.js';
import { dutyState, getSeat, seatsOnDuty, type Seat } from '../../core/consensus/seats.js';
import { quorumOf } from '../../core/consensus/quorum.js';
import {
  enqueueValidatorChange,
  validateValidatorChangeApplicable,
  validatorChangeShapeProblem,
  verifyValidatorChange,
  type ValidatorChange,
} from '../../core/consensus/validator-change.js';

function publicSeat(s: Seat): Record<string, unknown> {
  return {
    accountId: s.accountId,
    nodePublicKey: s.nodePublicKey,
    vrfPublicKey: s.vrfPublicKey,
    /** 'voting', 'standby' or 'off'. */
    duty: dutyState(s),
    leaving: s.leaving,
    enrolledAt: s.enrolledAt,
    onDutySinceBlock: s.presentSince,
    lastSignedBlock: s.lastSignedHeight,
  };
}

const now = () => Math.floor(Date.now() / 1000);

export function validatorRoutes(db: DatabaseSync, broadcast?: (change: ValidatorChange) => void): Router {
  const router = Router();

  router.post('/enroll', (req, res, next) => {
    const refuse = (status: number, code: string, message: string) =>
      res.status(status).json({ success: false, error: { code, message } });
    try {
      const change = (req.body as { change?: unknown } | undefined)?.change;
      const shape = validatorChangeShapeProblem(change);
      if (shape || (change as ValidatorChange).type !== 'enroll') {
        return refuse(400, 'INVALID_CHANGE', shape ? `change: ${shape}` : 'change.type must be "enroll"');
      }
      const enroll = change as ValidatorChange;
      const account = getAccount(db, enroll.accountId);
      if (!account) return refuse(404, 'ACCOUNT_NOT_FOUND', `Account not found: ${enroll.accountId}`);
      if (!verifyValidatorChange(enroll, account.publicKey, chainDomain(db))) {
        return refuse(401, 'INVALID_SIGNATURE', "The message is not signed by this account and by the computer it enrolls, for this network");
      }
      const problem = validateValidatorChangeApplicable(db, enroll);
      if (problem) return refuse(409, 'CHANGE_NOT_APPLICABLE', problem);
      // A repeat of one that waits already is as good as a new one.
      if (enqueueValidatorChange(db, enroll)) broadcast?.(enroll);
      return res.json({ success: true, data: { status: 'pending' }, meta: { timestamp: now() } });
    } catch (e) {
      return next(e);
    }
  });

  router.get('/', (_req, res, next) => {
    try {
      const all = seatsOnDuty(db);
      const voting = all.filter((s) => s.voting).length;
      res.json({
        success: true,
        data: all.map(publicSeat),
        meta: { timestamp: now(), count: all.length, voting, needed: quorumOf(voting) },
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/:accountId', (req, res, next) => {
    try {
      const seat = getSeat(db, req.params.accountId);
      if (!seat) {
        res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `No computer is enrolled for ${req.params.accountId}` } });
        return;
      }
      res.json({ success: true, data: publicSeat(seat), meta: { timestamp: now() } });
    } catch (e) {
      next(e);
    }
  });

  return router;
}
