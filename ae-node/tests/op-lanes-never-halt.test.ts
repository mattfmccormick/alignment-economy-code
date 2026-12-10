// A validly signed operation that cannot apply must never halt the chain.
//
// Before this, every operation lane's apply ran inside the committed block's
// database transaction with no per-operation guard. One operation that threw
// (a validator registration from an account with no balance, a miner sign-up
// below the percent-human floor, a former miner signing up again) rolled the
// whole block back on every node, stayed in the proposer's queue, and did the
// same on every retry: the chain stopped for good. One trigger,
// POST /validators/propose-register, needed no login.
//
// These tests feed each known trigger through applyBlockOperations, the one
// function both the live commit path and the catch-up sync path now call, and
// check the bad operation is skipped while the rest of the block applies.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { runTransaction, runSavepoint } from '../src/db/connection.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { PRECISION } from '../src/core/constants.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import {
  MIN_VALIDATOR_STAKE,
  registerValidator,
} from '../src/core/consensus/registration.js';
import {
  signValidatorChangeRegister,
  signValidatorChangeDeregister,
  validateValidatorChangeApplicable,
} from '../src/core/consensus/validator-change.js';
import { applyBlockOperations, applyOrSkip } from '../src/core/consensus/apply-operations.js';
import {
  signMinerRegister,
  signMinerDeregister,
  validateMinerOperationApplicable,
} from '../src/mining/miner-operation.js';
import { getMinerByAccount, registerMiner } from '../src/mining/registration.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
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

function keys() {
  return {
    nodePublicKey: generateNodeIdentity().publicKey,
    vrfPublicKey: Ed25519VrfProvider.generateKeyPair().publicKey,
  };
}

function registerChange(a: Acct, stake: bigint, ts = 1_700_000_000, k = keys()) {
  return signValidatorChangeRegister({
    accountId: a.accountId,
    ...k,
    stake: stake.toString(),
    timestamp: ts,
    accountPrivateKey: a.privateKey,
  });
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
  it('a registration from an account with no balance is skipped and the rest of the block applies', () => {
    const db = freshDb();
    const broke = account(db, 0);
    const funded = account(db, 500);
    const bad = registerChange(broke, MIN_VALIDATOR_STAKE);
    const good = registerChange(funded, MIN_VALIDATOR_STAKE);

    assert.doesNotThrow(() => commitOps(db, { validatorChanges: [bad, good] }));

    const set = new SqliteValidatorSet(db);
    assert.equal(set.findByAccountId(broke.accountId), null);
    assert.equal(set.findByAccountId(funded.accountId)?.isActive, true);
  });

  it('a deregistered validator can register again (row reused, no UNIQUE crash)', () => {
    const db = freshDb();
    const a = account(db, 500);
    const b = account(db, 500);
    const k = keys();
    registerValidator(db, { accountId: b.accountId, ...keys(), stake: MIN_VALIDATOR_STAKE, now: 1 });
    commitOps(db, { validatorChanges: [registerChange(a, MIN_VALIDATOR_STAKE, 1_700_000_000, k)] });
    commitOps(db, {
      validatorChanges: [
        signValidatorChangeDeregister({ accountId: a.accountId, timestamp: 1_700_000_200, accountPrivateKey: a.privateKey }),
      ],
    });
    assert.equal(new SqliteValidatorSet(db).findByAccountId(a.accountId)?.isActive, false);

    // Same account comes back, with its old keys. This used to throw
    // "already a registered validator" at commit and halt the chain.
    commitOps(db, { validatorChanges: [registerChange(a, MIN_VALIDATOR_STAKE, 1_700_000_300, k)] }, 1_700_000_300);
    const v = new SqliteValidatorSet(db).findByAccountId(a.accountId)!;
    assert.equal(v.isActive, true);
    assert.equal(v.registeredAt, 1_700_000_300);
    // Stake locked once per registration. The first seat's stake is still
    // unbonding (locked and slashable for the evidence window), so both are
    // locked now.
    const acct = getAccount(db, a.accountId)!;
    assert.equal(acct.lockedBalance, 2n * MIN_VALIDATOR_STAKE);
    assert.equal(acct.earnedBalance, 500n * PRECISION - 2n * MIN_VALIDATOR_STAKE);
  });

  it('the last active validator cannot deregister (the chain would have nobody to sign)', () => {
    const db = freshDb();
    const solo = account(db, 500);
    registerValidator(db, { accountId: solo.accountId, ...keys(), stake: MIN_VALIDATOR_STAKE, now: 1 });
    const leave = signValidatorChangeDeregister({
      accountId: solo.accountId,
      timestamp: 1_700_000_000,
      accountPrivateKey: solo.privateKey,
    });
    assert.match(validateValidatorChangeApplicable(db, leave, 1_700_000_100) ?? '', /last active validator/);
    commitOps(db, { validatorChanges: [leave] });
    assert.equal(new SqliteValidatorSet(db).findByAccountId(solo.accountId)?.isActive, true);
  });

  it('another account cannot take a key an existing validator already uses', () => {
    const db = freshDb();
    const a = account(db, 500);
    const b = account(db, 500);
    const k = keys();
    registerValidator(db, { accountId: a.accountId, ...k, stake: MIN_VALIDATOR_STAKE, now: 1 });
    const steal = registerChange(b, MIN_VALIDATOR_STAKE, 1_700_000_000, k);
    assert.match(validateValidatorChangeApplicable(db, steal, 1_700_000_100) ?? '', /already used/);
    assert.doesNotThrow(() => commitOps(db, { validatorChanges: [steal] }));
    assert.equal(new SqliteValidatorSet(db).findByAccountId(b.accountId), null);
  });

  it('the minimum stake is 100 points, not 0.0001', () => {
    assert.equal(MIN_VALIDATOR_STAKE, 100n * PRECISION);
    const db = freshDb();
    const a = account(db, 500);
    const dust = registerChange(a, 10_000n);
    assert.match(validateValidatorChangeApplicable(db, dust, 1_700_000_100) ?? '', /below minimum/);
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
    const broke = account(db, 0);
    const m = account(db, 0, 100);
    const badValidator = registerChange(broke, MIN_VALIDATOR_STAKE);
    const goodMiner = signMinerRegister({ domain: chainDomain(db), accountId: m.accountId, timestamp: 1_700_000_000, accountPrivateKey: m.privateKey });
    commitOps(db, { validatorChanges: [badValidator], minerOperations: [goodMiner] });
    assert.equal(getMinerByAccount(db, m.accountId)?.isActive, true);
  });
});

// ── API: reject up front what the chain would only skip ─────────────────

function post(app: ReturnType<typeof createApp>, path: string, body: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const { port } = server.address() as { port: number };
      const payload = JSON.stringify(body);
      const req = http.request(
        `http://127.0.0.1:${port}${path}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' } },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode!, data: JSON.parse(data) });
          });
        },
      );
      req.on('error', (e) => {
        server.close();
        reject(e);
      });
      req.write(payload);
      req.end();
    });
  });
}

describe('validator routes', () => {
  it('propose-register refuses a zero-balance account instead of queueing a block-breaker', async () => {
    resetRateLimits();
    const db = freshDb();
    const broke = account(db, 0);
    const app = createApp(db);
    const res = await post(app, '/api/v1/validators/propose-register', {
      change: registerChange(broke, MIN_VALIDATOR_STAKE),
    });
    assert.equal(res.status, 400);
    assert.equal(res.data.error.code, 'CHANGE_NOT_APPLICABLE');
    const queued = db.prepare('SELECT COUNT(*) AS c FROM pending_validator_changes').get() as { c: number };
    assert.equal(queued.c, 0);
  });

  it('propose-deregister refuses the last validator', async () => {
    resetRateLimits();
    const db = freshDb();
    const solo = account(db, 500);
    registerValidator(db, { accountId: solo.accountId, ...keys(), stake: MIN_VALIDATOR_STAKE, now: 1 });
    const app = createApp(db);
    const res = await post(app, '/api/v1/validators/propose-deregister', {
      change: signValidatorChangeDeregister({ accountId: solo.accountId, timestamp: Math.floor(Date.now() / 1000), accountPrivateKey: solo.privateKey }),
    });
    assert.equal(res.status, 400);
    assert.equal(res.data.error.code, 'CHANGE_NOT_APPLICABLE');
  });

  it('on a BFT node the legacy direct-write routes are closed', async () => {
    resetRateLimits();
    const db = freshDb();
    const app = createApp(db, { validatorDirectWrites: false });
    for (const path of ['/api/v1/validators/register', '/api/v1/validators/deregister']) {
      const res = await post(app, path, {});
      assert.equal(res.status, 410, path);
      assert.equal(res.data.error.code, 'USE_PROPOSE_ROUTE');
    }
  });
});
