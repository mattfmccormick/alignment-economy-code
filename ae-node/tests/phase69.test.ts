// Phase 69: an account's last sign of life.
//
// Phase 69 brought inheritance and a dead-man switch (white paper §10). That
// is gone with the add chain (core/inheritance.ts was removed). What is left
// is the clock it ran on: accounts.last_activity_at, stamped by the sender's
// own signed payment (core/transaction.ts) and shown in the account report.
// It is in the state root, so every node must stamp it the same way.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, getAccount, updateBalance } from '../src/core/account.js';
import { signTransactionPayload } from '../src/core/crypto.js';
import { processTransaction } from '../src/core/transaction.js';
import { PRECISION } from '../src/core/constants.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

function pts(n: number): bigint {
  return BigInt(Math.round(n * Number(PRECISION)));
}

interface Party {
  accountId: string;
  publicKey: string;
  privateKey: string;
}

function makeParty(db: DatabaseSync, earnedDisplay: number = 0): Party {
  const r = createAccount(db, 'individual', 1, 100);
  if (earnedDisplay > 0) updateBalance(db, r.account.id, 'earned_balance', pts(earnedDisplay));
  return { accountId: r.account.id, publicKey: r.publicKey, privateKey: r.privateKey };
}

describe('Phase 69: last activity', () => {
  it('processTransaction stamps lastActivityAt on the sender', () => {
    const db = freshDb();
    const sender = makeParty(db, 1000);
    const recipient = makeParty(db);
    const ts = 1_700_000_000;
    const payload = { from: sender.accountId, to: recipient.accountId, amount: pts(50).toString(), pointType: 'earned', isInPerson: false, recipientIsHuman: false, memo: '' };
    const sig = signTransactionPayload(payload, ts, sender.privateKey);
    processTransaction(db, {
      from: sender.accountId,
      to: recipient.accountId,
      amount: pts(50),
      pointType: 'earned',
      isInPerson: false,
      recipientIsHuman: false,
      memo: '',
      timestamp: ts,
      signature: sig,
    });
    const senderAcct = getAccount(db, sender.accountId)!;
    assert.equal(senderAcct.lastActivityAt, ts);
    // Recipient's clock should NOT advance — receiving doesn't prove key
    // possession.
    const recipientAcct = getAccount(db, recipient.accountId)!;
    assert.equal(recipientAcct.lastActivityAt, null);
    db.close();
  });
});
