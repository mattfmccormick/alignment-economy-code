import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { getMinerByAccount } from '../../mining/registration.js';
import { getAccount } from '../../core/account.js';
import { chainDomain } from '../../core/chain-domain.js';
import {
  enqueueMinerOperation,
  verifyMinerOperation,
  validateMinerOperationApplicable,
  deriveMinerId,
  type MinerOperation,
} from '../../mining/miner-operation.js';
import { authMiddleware } from '../middleware/auth.js';

export function minerRoutes(db: DatabaseSync, minerOpBroadcaster?: (op: unknown) => void) {
  const router = Router();

  // POST /miners/register - register as a miner. Auth-required: only the
  // account owner can claim themselves as a miner. The signed accountId
  // is taken to be the registrant; a top-level body accountId is back-compat
  // and rejected if it disagrees with the signature.
  router.post('/register', authMiddleware(db), (req, res) => {
    const accountId = req.accountId!;
    const claimedAccountId = (req.body.payload && req.body.payload.accountId) ?? req.body.accountId;
    if (claimedAccountId && claimedAccountId !== accountId) {
      return res.status(403).json({
        success: false,
        error: { code: 'ACCOUNT_MISMATCH', message: 'accountId does not match the authenticated account' },
      });
    }

    const account = getAccount(db, accountId);
    if (!account) return res.status(404).json({ error: 'Account not found' });

    const existing = getMinerByAccount(db, accountId);
    if (existing) return res.status(409).json({ error: 'Already registered as miner', miner: existing });

    // Miner registration rides the chain now (audit #5/#6/#7): who is a miner is
    // consensus state (fee split, lottery, panel assignment), so applying it
    // node-locally forked the set. The client signs a MinerOperation; this route
    // verifies + queues + gossips it, and it applies at commit on every node.
    const op = (req.body.payload?.op ?? req.body.op) as MinerOperation | undefined;
    if (!op || op.type !== 'miner_register') {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_OP', message: 'payload.op must be a signed miner_register operation' },
      });
    }
    if (op.accountId !== accountId) {
      return res.status(403).json({
        success: false,
        error: { code: 'ACCOUNT_MISMATCH', message: 'op.accountId does not match the authenticated account' },
      });
    }
    if (!verifyMinerOperation(op, account.publicKey, chainDomain(db))) {
      return res.status(401).json({
        success: false,
        error: { code: 'INVALID_OP_SIGNATURE', message: 'miner operation signature does not verify' },
      });
    }
    const problem = validateMinerOperationApplicable(db, op);
    if (problem) {
      return res.status(400).json({ success: false, error: { code: 'OP_NOT_APPLICABLE', message: problem } });
    }
    enqueueMinerOperation(db, op);
    minerOpBroadcaster?.(op);
    return res.json({
      success: true,
      data: { status: 'pending', minerId: deriveMinerId(op, chainDomain(db)) },
      meta: { timestamp: Math.floor(Date.now() / 1000) },
    });
  });

  // GET /miners/status/:accountId - get miner status
  router.get('/status/:accountId', (req, res) => {
    const miner = getMinerByAccount(db, req.params.accountId);
    if (!miner) return res.json({ isMiner: false });
    res.json({ isMiner: true, miner });
  });

  return router;
}
