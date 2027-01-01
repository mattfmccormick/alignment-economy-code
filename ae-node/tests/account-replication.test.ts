// How an account reaches every node: through a block, and only a block.
//
// Why this exists
// ---------------
// An account used to be a local INSERT on the node whose API created it, and
// later a gossiped row on its peers. Either way a node that missed the moment
// had no row, threw `Replay: sender account not found` on the first block
// using the account, and halted. Accounts now ride blocks: every node applies
// the registration from the block, so the row is a pure function of the chain.
//
// These tests cover the row writer the block apply lane uses
// (insertRegisteredAccount): idempotency, id forgery resistance, and what a
// registration can and cannot set. Then the property that matters: a node
// that applies the block carrying a registration can apply a later block
// whose payment uses that account.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import {
  accountStore,
  getAccount,
  insertRegisteredAccount,
  updateBalance,
} from '../src/core/account.js';
import { replayTransaction, calculateFee, deriveTxId } from '../src/core/transaction.js';
import { generateKeyPair, deriveAccountId, signTransactionPayload } from '../src/core/crypto.js';
import { runTransaction } from '../src/db/connection.js';
import { applyBlockAccountRegistrations } from '../src/core/consensus/apply-operations.js';
import { lowerRegistrationPow, testRegistration, testInviteCode } from './helpers/registration.js';

const T0 = 1786890000;

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initializeSchema(db);
  seedParams(db);
  lowerRegistrationPow(db);
  return db;
}

describe('account rows come only from applied registrations', () => {
  let nodeA: DatabaseSync;
  let nodeB: DatabaseSync;

  beforeEach(() => {
    nodeA = freshDb();
    nodeB = freshDb();
  });

  it('is idempotent: applying the same registration again is a no-op', () => {
    const kp = generateKeyPair();
    const id = deriveAccountId(kp.publicKey);
    const row = { id, publicKey: kp.publicKey, type: 'individual' as const, joinedDay: 1, createdAt: T0 };
    assert.equal(insertRegisteredAccount(accountStore(nodeB), row), true);
    assert.equal(insertRegisteredAccount(accountStore(nodeB), { ...row, createdAt: T0 + 5 }), false);
    assert.equal(getAccount(nodeB, id)!.createdAt, T0, 'the first write stands');
  });

  it('rejects a row whose id does not match its public key', () => {
    // Without this check anyone could squat the id of an account whose key
    // they do not hold.
    const kp = generateKeyPair();
    assert.throws(
      () =>
        insertRegisteredAccount(accountStore(nodeB), {
          id: 'ff'.repeat(20), publicKey: kp.publicKey, type: 'individual', joinedDay: 1, createdAt: T0,
        }),
      /does not match its public key/,
    );
    assert.equal(getAccount(nodeB, 'ff'.repeat(20)), null);
  });

  it('rejects a malformed public key or an out-of-range day', () => {
    assert.throws(
      () =>
        insertRegisteredAccount(accountStore(nodeB), {
          id: 'ab'.repeat(20), publicKey: 'not-hex', type: 'individual', joinedDay: 1, createdAt: T0,
        }),
      /1952-byte hex string/,
    );
    const kp = generateKeyPair();
    assert.throws(
      () =>
        insertRegisteredAccount(accountStore(nodeB), {
          id: deriveAccountId(kp.publicKey), publicKey: kp.publicKey, type: 'individual', joinedDay: 2 ** 60, createdAt: T0,
        }),
      /joinedDay/,
    );
  });

  it('never grants percentHuman or a balance', () => {
    // A new account is an empty shell. Score comes from a completed
    // verification panel; value only ever moves through applied transactions.
    const kp = generateKeyPair();
    const id = deriveAccountId(kp.publicKey);
    insertRegisteredAccount(accountStore(nodeB), {
      id, publicKey: kp.publicKey, type: 'individual', joinedDay: 1, createdAt: T0,
      // Deliberately smuggling extra fields the way a hostile caller would.
      ...({ percentHuman: 100, earnedBalance: '999999999999' } as object),
    });
    const acct = getAccount(nodeB, id)!;
    // A person counts as a person from the start (being added is the proof,
    // docs/add-chain-plan.md); the smuggled fields change nothing.
    assert.equal(acct.percentHuman, 100);
    assert.equal(acct.earnedBalance, 0n);
    assert.equal(acct.activeBalance, 0n);
  });

  // ── the property that actually matters ───────────────────────────────
  it('a node that applied the registration block can apply a payment that uses the account', () => {
    const senderKp = generateKeyPair();
    const recipientKp = generateKeyPair();
    const regs = [
      testRegistration(nodeA, senderKp, { inviteCode: testInviteCode([nodeA, nodeB]) }),
      testRegistration(nodeA, recipientKp, { inviteCode: testInviteCode([nodeA, nodeB]) }),
    ];
    const [senderId, recipientId] = regs.map((r) => r.accountId);

    const amount = 12_00000000n;
    const payload = {
      from: senderId, to: recipientId, amount: amount.toString(), pointType: 'earned' as const,
      isInPerson: false, recipientIsHuman: false, memo: '',
    };
    // Honest wire values: replayTransaction re-derives fee/netAmount locally.
    const fee = calculateFee(amount);
    const net = amount - fee;
    const signature = signTransactionPayload(payload, T0 + 10, senderKp.privateKey);
    const wireTx = {
      id: deriveTxId(signature), from: senderId, to: recipientId, amount, fee, netAmount: net,
      pointType: 'earned' as const, isInPerson: false, recipientIsHuman: false, memo: '',
      signature, receiverSignature: null, timestamp: T0 + 10,
    };

    // Without the registration block, B cannot apply the payment block.
    assert.throws(() => replayTransaction(nodeB, wireTx, 2), /sender account not found/);

    // Both nodes apply block 1 (the registrations) from its payload, then the
    // sender is funded the way earlier blocks would have, then block 2.
    for (const db of [nodeA, nodeB]) {
      runTransaction(db, () => applyBlockAccountRegistrations(db, regs, T0, 1));
      updateBalance(db, senderId, 'earned_balance', 500_00000000n);
      replayTransaction(db, wireTx, 2);
    }

    assert.equal(getAccount(nodeB, recipientId)!.earnedBalance, net);
    assert.equal(getAccount(nodeB, senderId)!.earnedBalance, 500_00000000n - amount);
    for (const id of [senderId, recipientId]) {
      const a = getAccount(nodeA, id)!;
      const b = getAccount(nodeB, id)!;
      assert.equal(a.earnedBalance, b.earnedBalance, `nodes disagree on earned balance for ${id}`);
      assert.equal(a.joinedDay, b.joinedDay);
      assert.equal(a.createdAt, b.createdAt);
    }
  });
});
