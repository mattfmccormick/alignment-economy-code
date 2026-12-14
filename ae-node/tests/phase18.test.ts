// The set of computers that vote (SqliteValidatorSet), and seating one directly
// as genesis and the tests do (registration.ts).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { getMinerByAccount } from '../src/mining/registration.js';
import { generateNodeIdentity, generateVrfKeyPair } from '../src/network/node-identity.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { registerValidator } from '../src/core/consensus/registration.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

const keys = () => ({ nodePublicKey: generateNodeIdentity().publicKey, vrfPublicKey: generateVrfKeyPair().publicKey });
const person = (db: DatabaseSync, percentHuman = 100) => createAccount(db, 'individual', 1, percentHuman).account.id;

describe('seating a computer directly', () => {
  it('makes it a voter and its owner a miner, and takes no points', () => {
    const db = freshDb();
    const accountId = person(db);
    const k = keys();
    const v = registerValidator(db, { accountId, ...k, now: 1_000 });
    assert.deepEqual(
      { ...v },
      { accountId, ...k, isActive: true, registeredAt: 1_000, deregisteredAt: null },
    );
    assert.equal(getMinerByAccount(db, accountId)?.isActive, true);
    const a = getAccount(db, accountId)!;
    assert.deepEqual([a.earnedBalance, a.lockedBalance], [0n, 0n]);
  });

  it('refuses what cannot vote, changing nothing', () => {
    const db = freshDb();
    const accountId = person(db);
    const k = keys();
    registerValidator(db, { accountId, ...k });
    const other = person(db);
    const unverified = person(db, 50);
    const rows = () => JSON.stringify([db.prepare('SELECT * FROM validators').all(), db.prepare('SELECT * FROM miners').all()]);
    const before = rows();
    const refuse = (input: Parameters<typeof registerValidator>[1], why: RegExp) => assert.throws(() => registerValidator(db, input), why);
    refuse({ accountId, ...keys() }, /already a registered validator/);
    refuse({ accountId: other, ...keys(), nodePublicKey: k.nodePublicKey }, /nodePublicKey already used/);
    refuse({ accountId: other, ...keys(), vrfPublicKey: k.vrfPublicKey }, /vrfPublicKey already used/);
    refuse({ accountId: other, ...keys(), nodePublicKey: 'not-hex' }, /nodePublicKey/);
    refuse({ accountId: other, ...keys(), vrfPublicKey: 'ab' }, /vrfPublicKey|VRF/);
    refuse({ accountId: 'nobody', ...keys() }, /Account not found/);
    refuse({ accountId: unverified, ...keys() }, /percent-human score is 50/);
    assert.equal(rows(), before);
  });
});

describe('SqliteValidatorSet', () => {
  it('finds a computer by its owner and by its key, and nothing for strangers', () => {
    const db = freshDb();
    const accountId = person(db);
    const k = keys();
    registerValidator(db, { accountId, ...k });
    const set = new SqliteValidatorSet(db);
    assert.ok(set.findByAccountId(accountId));
    assert.deepEqual(set.findByAccountId(accountId), set.findByNodePublicKey(k.nodePublicKey));
    assert.equal(set.findByAccountId('nope'), null);
    assert.equal(set.findByNodePublicKey('00'.repeat(32)), null);
  });

  it('lists the voters in order, counts them, and says how many must sign', () => {
    const db = freshDb();
    const set = new SqliteValidatorSet(db);
    assert.equal(set.quorumCount(), 0);
    const ids: string[] = [];
    for (const needed of [1, 2, 2, 3, 4, 4, 5]) {
      const accountId = person(db);
      registerValidator(db, { accountId, ...keys() });
      ids.push(accountId);
      assert.equal(set.quorumCount(), needed, `${ids.length} voters`);
    }
    set.markInactive(ids[1], 5);
    assert.equal(set.listAll().length, 7);
    assert.deepEqual(set.listActive().map((v) => v.accountId), ids.filter((_, i) => i !== 1).sort());
    assert.equal(set.quorumCount(), 4);
    assert.ok(set.listActive().every((v) => v.proposerWeight === 100n));
  });
});
