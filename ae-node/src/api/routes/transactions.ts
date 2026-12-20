import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { processTransaction, TransactionInput, transactionStore } from '../../core/transaction.js';
import { getAccount } from '../../core/account.js';
import { validateBody } from '../middleware/validate.js';
import { createTransaction } from '../schemas.js';
import { eventBus } from '../websocket.js';
import { publicTx } from '../public-tx.js';
import { getStandingPayment } from '../../core/standing-order.js';
import type { PointType } from '../../core/types.js';
import type { WireTransaction } from '../../network/block-validator.js';

/**
 * Optional callback fired AFTER a tx has been successfully committed to the
 * local DB via processTransaction. The runner provides this so tx-gossip
 * kicks in: every validator's findUnblockedTransactions sees the tx, so
 * whichever validator is elected proposer can include it.
 */
export type TxBroadcaster = (tx: WireTransaction) => void;

/**
 * A submitted payment is filed as pending and moves no balance until the block
 * carrying it commits, in the order consensus fixed, identically on every node.
 * (Applying it on receipt let two conflicting spends sent to two validators
 * each be accepted, and the nodes then disagreed; that mode is gone.)
 */
export function transactionRoutes(
  db: DatabaseSync,
  txBroadcaster?: TxBroadcaster,
): Router {
  const router = Router();

  // POST /transactions (processTransaction does its own sig verification)
  router.post('/', validateBody(createTransaction), (req, res, next) => {
    try {
      const { payload, accountId, timestamp, signature } = req.body;
      const { to, amount, pointType, isInPerson, recipientIsHuman, memo, receiverSignature } = payload;

      if (!to || amount == null || !pointType) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_REQUEST', message: 'Missing required fields: to, amount, pointType' },
        });
        return;
      }

      // `amount` is a positive base-unit integer string (validated by
      // createTransaction), so it parses straight to bigint — money never
      // touches a JS float here. It is the same canonical value the client
      // signed, so the signature check downstream matches byte-for-byte.
      const storageAmount = BigInt(amount);
      if (storageAmount <= 0n) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_AMOUNT', message: 'Amount must be positive', details: { amount } },
        });
        return;
      }

      // Re-sign with storage-level payload format (processTransaction verifies this)
      // The API auth middleware already verified the user's identity.
      // processTransaction does its own verification using the internal payload format.
      // We pass the original signature; the caller must sign the internal format.
      // For isInPerson=true the caller must also include receiverSignature
      // (the recipient's signature over the same canonical payload+timestamp);
      // processTransaction enforces this and rejects without it.
      const input: TransactionInput = {
        from: accountId,
        to,
        amount: storageAmount,
        pointType: pointType as PointType,
        isInPerson: isInPerson ?? false,
        recipientIsHuman: recipientIsHuman ?? false,
        memo: memo ?? '',
        timestamp,
        signature,
        receiverSignature: typeof receiverSignature === 'string' ? receiverSignature : undefined,
      };

      const result = processTransaction(db, input, { defer: true });
      const sender = getAccount(db, accountId)!;

      // Gossip the tx so every peer's findUnblockedTransactions sees it.
      // Fire-and-forget — don't block the API response on gossip latency.
      // Errors swallowed (a bad PeerManager broadcast shouldn't fail the
      // user's submission, which has already committed locally).
      if (txBroadcaster) {
        try {
          txBroadcaster({
            id: result.transaction.id,
            from: result.transaction.from,
            to: result.transaction.to,
            amount: result.transaction.amount.toString(),
            fee: result.fee.toString(),
            netAmount: result.netAmount.toString(),
            pointType: result.transaction.pointType,
            isInPerson: result.transaction.isInPerson,
            recipientIsHuman: result.transaction.recipientIsHuman,
            receiverSignature: result.transaction.receiverSignature,
            memo: result.transaction.memo,
            signature: result.transaction.signature,
            timestamp: result.transaction.timestamp,
          });
        } catch {
          // intentionally silent — broadcast is best-effort
        }
      }

      // Notify both parties over WebSocket so their balances refresh live
      eventBus.emit('balance:updated', {
        accountId: input.from,
        reason: 'transaction:sent',
        transactionId: result.transaction.id,
      });
      eventBus.emit('balance:updated', {
        accountId: input.to,
        reason: 'transaction:received',
        transactionId: result.transaction.id,
      });
      eventBus.emit('transaction:sent', {
        accountId: input.from,
        to: input.to,
        amount: result.transaction.amount.toString(),
        pointType: result.transaction.pointType,
        transactionId: result.transaction.id,
      });
      eventBus.emit('transaction:received', {
        accountId: input.to,
        from: input.from,
        amount: result.netAmount.toString(),
        pointType: result.transaction.pointType,
        transactionId: result.transaction.id,
      });

      res.json({
        success: true,
        data: {
          transaction: {
            id: result.transaction.id,
            from: result.transaction.from,
            to: result.transaction.to,
            amount: result.transaction.amount.toString(),
            fee: result.fee.toString(),
            netAmount: result.netAmount.toString(),
            pointType: result.transaction.pointType,
          },
          newBalance: sender.earnedBalance.toString(),
          /**
           * True when the transaction is accepted but its balance effect has
           * not happened yet — it lands when the block carrying it commits.
           *
           * Without this the wallet says "Sent" over a balance that has not
           * moved, which is not true yet, and the user watches their number
           * fail to change. Always true; kept so clients need not assume it.
           */
          pending: true,
        },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // GET /transactions/:id
  router.get('/:id', (req, res, next) => {
    try {
      const tx = transactionStore(db).findTransactionById(req.params.id as string);
      const payment = tx ? null : getStandingPayment(db, req.params.id as string);
      if (payment) {
        res.json({ success: true, data: payment, meta: { timestamp: Math.floor(Date.now() / 1000) } });
        return;
      }
      if (!tx) {
        res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Transaction not found' } });
        return;
      }
      // publicTx: never echo the signatures (see public-tx.ts). The wallet now
      // opens any transaction from the block view, not just the caller's own.
      res.json({ success: true, data: publicTx(tx), meta: { timestamp: Math.floor(Date.now() / 1000) } });
    } catch (e) { next(e); }
  });

  return router;
}
