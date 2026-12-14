// A validly signed operation that cannot apply must never halt the chain.
//
// Before this, every operation lane's apply ran inside the committed block's
// database transaction with no per-operation guard. One operation that threw
// (a computer enrolled for a closed account, a miner sign-up
// below the percent-human floor, a former miner signing up again) rolled the
// whole block back on every node, stayed in the proposer's queue, and did the
// same on every retry: the chain stopped for good.
//
// These tests feed each known trigger through applyBlockOperations, the one
// function both the live commit path and the catch-up sync path now call, and
// check the bad operation is skipped while the rest of the block applies.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { runTransaction, runSavepoint } from '../src/db/connection.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { PRECISION } from '../src/core/constants.js';
import { generateNodeIdentity, generateVrfKeyPair } from '../src/network/node-identity.js';
import { getSeat } from '../src/core/consensus/seats.js';
import { signSeatConsent, signValidatorEnroll } from '../src/core/consensus/validator-change.js';
import { applyBlockOperations, applyOrSkip } from '../src/core/consensus/apply-operations.js';
import {
  signMinerRegister,
  signMinerDeregister,
  validateMinerOperationApplicable,
} from '../src/mining/miner-operation.js';
import { getMinerByAccount, registerMiner } from '../src/mining/registration.js';
import { chainDomain } from '../src/core/chain-domain.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

interface Acct {
  accountId: string;
  privateKey: string;
}

function account(db: DatabaseSync, earnedPoints: number, percentHuman = 100): Acct {
  const kp = generateKeyPair();
  const a = createAccount(db, 'individual', 1, percentHuman, kp.publicKey);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(
    (BigInt(earnedPoints) * PRECISION).toString(),
    a.account.id,
  );
  return { accountId: a.account.id, privateKey: kp.privateKey };
}

/** A computer enrolled for this account. */
function enrollChange(db: DatabaseSync, a: Acct, timestamp = 1_700_000_000) {
  const domain = chainDomain(db);
  const consent = signSeatConsent({ accountId: a.accountId, node: generateNodeIdentity(), vrf: generateVrfKeyPair(), timestamp, domain });
  return signValidatorEnroll({ accountId: a.accountId, accountPrivateKey: a.privateKey, consent, domain });
}

/** An account that was closed, so that nothing can be enrolled for it. */
function closedAccount(db: DatabaseSync): Acct {
  const a = account(db, 0);
  db.prepare('UPDATE accounts SET is_active = 0 WHERE id = ?').run(a.accountId);
  return a;
}

// Apply as the commit path does: inside one outer transaction for the block.
function commitOps(db: DatabaseSync, ops: Parameters<typeof applyBlockOperations>[1], ts = 1_700_000_100) {
  runTransaction(db, () => applyBlockOperations(db, ops, ts, 1));
}

describe('runSavepoint', () => {
  it('a throw undoes only the inner writes, the outer transaction keeps its own', () => {
    const db = freshDb();
    const a = account(db, 10);
    runTransaction(db, () => {
      db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run('111', a.accountId);
      assert.throws(() =>
        runSavepoint(db, () => {
          db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run('222', a.accountId);
          throw new Error('boom');
        }),
      );
      // Still inside the outer transaction; it can keep writing and commit.
      db.prepare('UPDATE accounts SET locked_balance = ? WHERE id = ?').run('5', a.accountId);
    });
    const row = getAccount(db, a.accountId)!;
    assert.equal(row.earnedBalance, 111n);
    assert.equal(row.lockedBalance, 5n);
  });

  it('applyOrSkip reports a throw as a skip instead of propagating it', () => {
    const db = freshDb();
    let applied = true;
    runTransaction(db, () => {
      applied = applyOrSkip(db, 'miner', 'test', 1, () => {
        throw new Error('cannot apply');
      });
    });
    assert.equal(applied, false);
  });
});

describe('validator changes that cannot apply are skipped, not fatal', () => {
  it('one for a closed account is skipped and the rest of the block applies', () => {
    const db = freshDb();
    const closed = closedAccount(db);
    const open = account(db, 0);
    registerMiner(db, open.accountId);
    assert.doesNotThrow(() => commitOps(db, { validatorChanges: [enrollChange(db, closed), enrollChange(db, open)] }));
    assert.equal(getSeat(db, closed.accountId), null);
    assert.notEqual(getSeat(db, open.accountId), null);
  });
});

describe('miner operations that cannot apply are skipped, not fatal', () => {
  it('a sign-up below the percent-human floor after the bootstrap window is skipped', () => {
    const db = freshDb();
    // Fill the bootstrap window (3 by default) with verified miners.
    for (let i = 0; i < 3; i++) registerMiner(db, account(db, 0, 100).accountId);
    const newbie = account(db, 0, 10);
    const op = signMinerRegister({ domain: chainDomain(db), accountId: newbie.accountId, timestamp: 1_700_000_000, accountPrivateKey: newbie.privateKey });

    // The API now refuses it up front with the real reason...
    assert.match(validateMinerOperationApplicable(db, op, 1_700_000_100) ?? '', /percentHuman 10 is below/);
    // ...and if a block carries it anyway, the block still applies.
    assert.doesNotThrow(() => commitOps(db, { minerOperations: [op] }));
    assert.equal(getMinerByAccount(db, newbie.accountId), null);
  });

  it('a former miner can sign up again and keeps its original miner id', () => {
    const db = freshDb();
    const m = account(db, 0, 100);
    const reg1 = signMinerRegister({ domain: chainDomain(db), accountId: m.accountId, timestamp: 1_700_000_000, accountPrivateKey: m.privateKey });
    commitOps(db, { minerOperations: [reg1] });
    const firstId = getMinerByAccount(db, m.accountId)!.id;

    const leave = signMinerDeregister({ domain: chainDomain(db), accountId: m.accountId, timestamp: 1_700_000_100, accountPrivateKey: m.privateKey });
    commitOps(db, { minerOperations: [leave] });
    assert.equal(getMinerByAccount(db, m.accountId), null);

    // This used to hit the UNIQUE account_id constraint at commit and halt.
    const reg2 = signMinerRegister({ domain: chainDomain(db), accountId: m.accountId, timestamp: 1_700_000_200, accountPrivateKey: m.privateKey });
    assert.equal(validateMinerOperationApplicable(db, reg2, 1_700_000_200), null);
    assert.doesNotThrow(() => commitOps(db, { minerOperations: [reg2] }, 1_700_000_200));
    const back = getMinerByAccount(db, m.accountId)!;
    assert.equal(back.id, firstId);
    assert.equal(back.isActive, true);
    assert.equal(back.registeredAt, 1_700_000_200);
  });

  it('one bad operation does not stop the good ones in other lanes of the same block', () => {
    const db = freshDb();
    const m = account(db, 0, 100);
    const badValidator = enrollChange(db, closedAccount(db));
    const goodMiner = signMinerRegister({ domain: chainDomain(db), accountId: m.accountId, timestamp: 1_700_000_000, accountPrivateKey: m.privateKey });
    commitOps(db, { validatorChanges: [badValidator], minerOperations: [goodMiner] });
    assert.equal(getMinerByAccount(db, m.accountId)?.isActive, true);
  });
});
