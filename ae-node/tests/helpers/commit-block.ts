// Settle pending payments the way a committed block does.
//
// createApp runs commit-time execution by default, the same as every real
// node: POST /transactions only files the payment, and no balance moves until
// a block carrying it commits. An HTTP test that needs settled balances calls
// commitPendingTransactions(db) where a real network would commit a block.
//
// It does what BftBlockProducer does for the transaction lane, using the same
// functions: drop expired pending payments, keep the ones still valid for a
// block at `blockTimestamp`, pick them in the proposer's deterministic order
// (selectApplicableTransactions, so a payment that no longer fits stays
// pending), then apply them with replayTransaction at the next height inside
// one database transaction.
//
// It does not build or store a block row, run the operation lanes, or cross a
// day boundary. Tests that need those drive a real BftBlockProducer instead.

import type { DatabaseSync } from 'node:sqlite';
import { transactionStore, replayTransaction } from '../../src/core/transaction.js';
import { selectApplicableTransactions } from '../../src/core/consensus/BftBlockProducer.js';
import { dropExpiredPendingTransactions, isTxTimestampValidForBlock } from '../../src/core/tx-expiry.js';
import { getLatestBlock } from '../../src/core/block.js';
import { runTransaction } from '../../src/db/connection.js';
import type { WireTransaction } from '../../src/network/block-validator.js';

export interface CommitResult {
  /** Height the payments were applied at. */
  height: number;
  /** Ids of the payments this "block" applied, in apply order. */
  applied: string[];
}

export function commitPendingTransactions(
  db: DatabaseSync,
  blockTimestamp: number = Math.floor(Date.now() / 1000),
): CommitResult {
  const height = (getLatestBlock(db)?.number ?? 0) + 1;
  const store = transactionStore(db);
  dropExpiredPendingTransactions(db, blockTimestamp);

  // Pending means filed and not yet applied. Under receipt-time execution a
  // row is applied the moment it is accepted, so it is skipped here.
  const pending: WireTransaction[] = store
    .findUnblockedTransactions()
    .filter((t) => !store.isApplied(t.id))
    .filter((t) => isTxTimestampValidForBlock(t.timestamp, blockTimestamp))
    .map((t) => ({
      id: t.id,
      from: t.from,
      to: t.to,
      amount: t.amount,
      fee: t.fee,
      netAmount: t.netAmount,
      pointType: t.pointType,
      isInPerson: t.isInPerson,
      recipientIsHuman: t.recipientIsHuman,
      receiverSignature: t.receiverSignature,
      memo: t.memo,
      signature: t.signature,
      timestamp: t.timestamp,
    }));

  const chosen = selectApplicableTransactions(db, pending, height);
  runTransaction(db, () => {
    for (const tx of chosen) {
      replayTransaction(
        db,
        {
          id: tx.id,
          from: tx.from,
          to: tx.to,
          amount: BigInt(tx.amount),
          fee: BigInt(tx.fee),
          netAmount: BigInt(tx.netAmount),
          pointType: tx.pointType,
          isInPerson: tx.isInPerson,
          recipientIsHuman: tx.recipientIsHuman ?? false,
          memo: tx.memo,
          signature: tx.signature,
          receiverSignature: tx.receiverSignature ?? null,
          timestamp: tx.timestamp,
        },
        height,
      );
    }
  });
  return { height, applied: chosen.map((t) => t.id) };
}
