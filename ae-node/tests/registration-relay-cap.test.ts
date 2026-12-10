// Fresh registrations for an account already waiting are capped before any
// expensive check (wave 5 leftovers, item 1).
//
// A gossiped registration for an account this node already holds was checked
// in full (proof of work, then an ML-DSA signature) and passed on to every
// peer, with no limit. An attacker queues an account once, then streams new
// registrations for it (it holds the key, so it can sign as many as it
// likes): every node pays a signature check for each and relays it on.
//
// Now gossip passes on at most one fresh registration per account per
// REGISTRATION_RELAY_WINDOW_SEC, and only once the held one has waited that
// long (the wallet makes a fresh one only after a minute), decided before any
// proof-of-work or signature work. A peer replacing a stale entry has its
// share checked first, like a new entry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { UnavailableError, ValidationError } from '../src/core/errors.js';
import {
  ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC,
  MAX_PENDING_REGISTRATIONS_PER_PEER,
  REGISTRATION_RELAY_WINDOW_SEC,
  submitAccountRegistration,
  type AccountRegistration,
} from '../src/core/account-registration.js';
import { lowerRegistrationPow, testRegistration } from './helpers/registration.js';

const T0 = 1_786_890_000;
const PEER_A = `peer:${'a1'.repeat(32)}` as const;
const PEER_B = `peer:${'b2'.repeat(32)}` as const;

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initializeSchema(db);
  seedParams(db);
  lowerRegistrationPow(db);
  return db;
}

function held(db: DatabaseSync, accountId: string): { signature: string; source: string } {
  const row = db
    .prepare('SELECT registration_json, source FROM pending_account_registrations WHERE account_id = ?')
    .get(accountId) as { registration_json: string; source: string };
  return { signature: (JSON.parse(row.registration_json) as AccountRegistration).signature, source: row.source };
}

/** Same account and shape, but a signature that is not its own: fails proof of work and the signature check. */
function forged(db: DatabaseSync, reg: AccountRegistration): AccountRegistration {
  return { ...reg, signature: testRegistration(db).signature };
}

describe('fresh registrations for a held account are capped before any expensive check', () => {
  it('passed on at most once per window, once ours has waited that long; the rest are not even checked', () => {
    const db = freshDb();
    const kp = generateKeyPair();
    const first = testRegistration(db, kp);
    assert.equal(submitAccountRegistration(db, first, 'local', T0), 'queued');

    // Ours is young: a fresh one from gossip is not passed on, and a forged
    // one is not checked at all (it would throw if it were).
    assert.equal(submitAccountRegistration(db, testRegistration(db, kp), PEER_A, T0 + 5), 'already_queued');
    assert.equal(submitAccountRegistration(db, forged(db, testRegistration(db, kp)), PEER_A, T0 + 6), 'already_queued');

    // Once ours has waited the window: one passes...
    const w = REGISTRATION_RELAY_WINDOW_SEC;
    assert.equal(submitAccountRegistration(db, testRegistration(db, kp), PEER_B, T0 + w), 'relayed');
    // ...and the next ones in the same window do not, checked or not.
    assert.equal(submitAccountRegistration(db, testRegistration(db, kp), PEER_A, T0 + w + 1), 'already_queued');
    assert.equal(submitAccountRegistration(db, forged(db, testRegistration(db, kp)), PEER_A, T0 + w + 2), 'already_queued');
    // A window later, one more passes.
    assert.equal(submitAccountRegistration(db, testRegistration(db, kp), PEER_A, T0 + 2 * w), 'relayed');

    assert.equal(held(db, first.accountId).signature, first.signature, 'ours stays');
  });

  it("the wallet's own fresh registration still replaces ours at once", () => {
    const db = freshDb();
    const kp = generateKeyPair();
    const first = testRegistration(db, kp);
    const second = testRegistration(db, kp);
    submitAccountRegistration(db, first, 'local', T0);
    assert.equal(submitAccountRegistration(db, second, 'local', T0 + 5), 'queued');
    assert.equal(held(db, first.accountId).signature, second.signature);
  });

  it('a forged one is still refused once it is due to be checked', () => {
    const db = freshDb();
    const kp = generateKeyPair();
    submitAccountRegistration(db, testRegistration(db, kp), 'local', T0);
    assert.throws(
      () => submitAccountRegistration(db, forged(db, testRegistration(db, kp)), PEER_A, T0 + REGISTRATION_RELAY_WINDOW_SEC),
      ValidationError,
    );
  });

  it("a peer replacing a stale entry counts against that peer's share, checked before any work", () => {
    const db = freshDb();
    const kp = generateKeyPair();
    const first = testRegistration(db, kp);
    submitAccountRegistration(db, first, PEER_B, T0);
    // PEER_A already has its full share waiting.
    const insert = db.prepare(
      'INSERT INTO pending_account_registrations (account_id, registration_json, created_at, source) VALUES (?, ?, ?, ?)',
    );
    for (let i = 0; i < MAX_PENDING_REGISTRATIONS_PER_PEER; i++) insert.run(`filler-${i}`, '{}', T0, PEER_A);

    const stale = T0 + ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC + 1;
    // Refused for the share before proof of work or signature: a forged one
    // gets the same answer as a real one.
    for (const reg of [testRegistration(db, kp), forged(db, testRegistration(db, kp))]) {
      assert.throws(
        () => submitAccountRegistration(db, reg, PEER_A, stale),
        (e: unknown) => e instanceof UnavailableError && /registrations waiting here/.test((e as Error).message),
      );
    }
    assert.equal(held(db, first.accountId).source, PEER_B, 'the entry did not move into the full share');

    // Another peer with room replaces it.
    const fresh = testRegistration(db, kp);
    assert.equal(submitAccountRegistration(db, fresh, `peer:${'c3'.repeat(32)}`, stale), 'queued');
    assert.equal(held(db, first.accountId).signature, fresh.signature);
  });
});
