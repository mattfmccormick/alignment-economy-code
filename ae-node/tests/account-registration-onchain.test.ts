// Account registrations: the only way an account comes to exist.
//
// An account used to appear the moment POST /accounts inserted a local row,
// and gossip made the same row on peers. A node that missed the gossip then
// refused blocks using the account, a new node could not sync past them, and
// creating accounts was free, so a loop could shift everyone's rebase.
//
// Now a registration carries proof of work and the account key's own
// signature, rides a block (at most accounts.max_registrations_per_block of
// them), and the block apply lane is the only writer of the row. These tests
// pin the primitives: hashing, the proofs, the per-block cap, block
// validation, the apply lane and the proposer queue. The API and gossip paths
// are in account-registration-api.test.ts; a fresh node syncing a chain that
// uses a registered account is account-registration-sync.e2e.ts.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams, setParam } from '../src/config/params.js';
import { computeBlockHash, blockStore } from '../src/core/block.js';
import { getAccount, countActiveParticipants } from '../src/core/account.js';
import {
  accountRegistrationProblem,
  accountRegistrationShapeProblem,
  applyAccountRegistration,
  computeAccountRegistrationsHash,
  drainAccountRegistrations,
  findRegistrationNonce,
  isAccountRegistrationPending,
  leadingZeroBits,
  MAX_PENDING_ACCOUNT_REGISTRATIONS,
  MAX_REGISTRATIONS_PER_BLOCK_PARAM,
  queueAccountRegistration,
  registrationPowBits,
  registrationPowZeroBits,
  removeAppliedAccountRegistrations,
  submitAccountRegistration,
} from '../src/core/account-registration.js';
import { applyBlockAccountRegistrations } from '../src/core/consensus/apply-operations.js';
import { checkBlockOperationSignatures, type IncomingBlockPayload } from '../src/network/block-validator.js';
import { generateKeyPair, sign } from '../src/core/crypto.js';
import { DEFAULT_NETWORK_ID } from '../src/core/network-id.js';
import { chainDomain, getGenesisHash } from '../src/core/chain-domain.js';
import { runTransaction } from '../src/db/connection.js';
import { UnavailableError, ValidationError } from '../src/core/errors.js';
import type { Block } from '../src/core/types.js';
import { lowerRegistrationPow, testInviteCode, testRegistration, TEST_POW_BITS } from './helpers/registration.js';

const T0 = 1_786_890_000;

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initializeSchema(db);
  seedParams(db);
  lowerRegistrationPow(db);
  return db;
}

/** A block payload shell for the validation checks (hash fields unused there). */
function blockWith(regs: unknown): IncomingBlockPayload {
  return {
    number: 1, day: 1, timestamp: T0, previousHash: 'x', hash: 'y', merkleRoot: 'z',
    transactionCount: 0, rebaseEvent: null, txIds: [], transactions: [],
    accountRegistrations: regs,
  } as unknown as IncomingBlockPayload;
}

/** Change one hex digit of a signature, keeping its shape. */
function tamper(sig: string): string {
  return (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
}

/**
 * The signature changed in one place, where the old proof of work no longer
 * covers it. A plain tamper passes the work check by luck 1 time in
 * 2^TEST_POW_BITS, and then fails on the signature instead.
 */
function tamperPastWork(reg: { publicKey: string; signature: string; nonce: number }): string {
  for (const c of '0123456789abcdef') {
    if (c === reg.signature[0]) continue;
    const sig = c + reg.signature.slice(1);
    if (registrationPowZeroBits(DEFAULT_NETWORK_ID, reg.publicKey, sig, reg.nonce) < TEST_POW_BITS) return sig;
  }
  throw new Error('no tamper fails the proof of work');
}

/** A nonce whose proof-of-work hash has fewer than 4 leading zero bits. */
function weakNonce(reg: { publicKey: string; signature: string }): number {
  let n = 0;
  while (registrationPowZeroBits(DEFAULT_NETWORK_ID, reg.publicKey, reg.signature, n) >= 4) n++;
  return n;
}

/**
 * The registration with another signature and a fresh proof of work over it.
 * The proof covers the signature, so swapping one alone fails the cheap
 * proof-of-work check before the signature is ever looked at.
 */
function withSignature<T extends { publicKey: string }>(reg: T, signature: string): T {
  return { ...reg, signature, nonce: findRegistrationNonce(DEFAULT_NETWORK_ID, reg.publicKey, signature, TEST_POW_BITS) };
}

describe('on-chain account registrations', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = freshDb();
  });

  // ── hashing ──────────────────────────────────────────────────────────

  it('the block hash commits to order, every field and the signature', () => {
    const a = testRegistration(db);
    const b = testRegistration(db);
    const both = computeAccountRegistrationsHash([a, b]);
    assert.notEqual(both, computeAccountRegistrationsHash([b, a]), 'order');
    assert.notEqual(both, computeAccountRegistrationsHash([a]), 'dropped entry');
    assert.notEqual(both, computeAccountRegistrationsHash([a, { ...b, type: 'company' }]), 'type');
    assert.notEqual(both, computeAccountRegistrationsHash([a, { ...b, nonce: b.nonce + 1 }]), 'nonce');
    assert.notEqual(both, computeAccountRegistrationsHash([a, { ...b, signature: tamper(b.signature) }]), 'signature');
  });

  it('a block carrying no registrations hashes exactly as before', () => {
    const args = [7, 'a'.repeat(64), T0, 'b'.repeat(64), 3] as const;
    const legacy = computeBlockHash(...args);
    assert.equal(computeBlockHash(...args, null, null, null), legacy);
    assert.notEqual(
      computeBlockHash(...args, null, null, computeAccountRegistrationsHash([testRegistration(db)])),
      legacy,
    );
  });

  // ── what a registration proves ───────────────────────────────────────

  it('a well-formed registration passes every check', () => {
    const reg = testRegistration(db);
    assert.equal(accountRegistrationProblem(reg, chainDomain(db), TEST_POW_BITS), null);
    assert.ok(registrationPowZeroBits(DEFAULT_NETWORK_ID, reg.publicKey, reg.signature, reg.nonce) >= TEST_POW_BITS);
  });

  it('counts leading zero bits from the most significant bit of the first byte', () => {
    assert.equal(leadingZeroBits(Uint8Array.from([0x80])), 0);
    assert.equal(leadingZeroBits(Uint8Array.from([0x00, 0x01])), 15);
    assert.equal(leadingZeroBits(Uint8Array.from([0x0f, 0xff])), 4);
    assert.equal(leadingZeroBits(new Uint8Array(4)), 32);
  });

  it('refuses missing or too little proof of work', () => {
    const reg = testRegistration(db);
    // A nonce that clears 8 bits almost never clears 24 as well.
    assert.equal(accountRegistrationProblem(reg, chainDomain(db), 24)?.code, 'INVALID_POW');
    assert.equal(
      accountRegistrationProblem({ ...reg, nonce: weakNonce(reg) }, chainDomain(db), TEST_POW_BITS)?.code,
      'INVALID_POW',
    );
    const noNonce: Record<string, unknown> = { ...reg };
    delete noNonce.nonce;
    assert.equal(accountRegistrationProblem(noNonce, chainDomain(db), TEST_POW_BITS)?.code, 'INVALID_REGISTRATION');
  });

  it('proof of work made for another network does not count here', () => {
    const reg = testRegistration(db, generateKeyPair(), { networkId: 'ae-testnet', powBits: 16 });
    // 16 bits on ae-testnet says nothing about the same nonce on ae-local.
    assert.ok(registrationPowZeroBits(DEFAULT_NETWORK_ID, reg.publicKey, reg.signature, reg.nonce) < 16);
  });

  it('refuses a signature by another key, over another type, or for another network', () => {
    const kp = generateKeyPair();
    const reg = testRegistration(db, kp);
    const stranger = generateKeyPair();
    const signedBy = (privateKey: string, text: string) => sign(new TextEncoder().encode(text), privateKey);
    const genesis = getGenesisHash(db);
    const line = (net: string, type: string, gen = genesis) =>
      `ae-account-register-v2\n${net}\n${gen}\n${reg.accountId}\n${type}`;
    const problem = (r: unknown) => accountRegistrationProblem(r, chainDomain(db), TEST_POW_BITS)?.code;

    assert.equal(problem(reg), undefined, 'the real one passes');
    assert.equal(
      problem(withSignature(reg, signedBy(stranger.privateKey, line(DEFAULT_NETWORK_ID, 'individual')))),
      'INVALID_SIGNATURE',
      'someone registering a key they do not hold',
    );
    assert.equal(problem({ ...reg, type: 'company' }), 'INVALID_SIGNATURE', 'a relay switching the account type');
    assert.equal(
      problem(withSignature(reg, signedBy(kp.privateKey, line('ae-testnet', 'individual')))),
      'INVALID_SIGNATURE',
      'a registration replayed from a test network',
    );
    assert.equal(
      problem(withSignature(reg, signedBy(kp.privateKey, line(DEFAULT_NETWORK_ID, 'individual', 'f'.repeat(64))))),
      'INVALID_SIGNATURE',
      'a registration replayed from another chain with the same network name',
    );
    assert.equal(problem(withSignature(reg, tamper(reg.signature))), 'INVALID_SIGNATURE');
    assert.equal(
      problem({ ...reg, signature: tamper(reg.signature) }),
      'INVALID_POW',
      'a swapped signature without fresh work is refused before any signature check',
    );
  });

  it('refuses malformed shapes, including a submitter-chosen joinedDay', () => {
    const reg = testRegistration(db);
    assert.match(accountRegistrationShapeProblem({ ...reg, joinedDay: 1 }) ?? '', /unexpected field "joinedDay"/);
    assert.match(accountRegistrationShapeProblem({ ...reg, publicKey: reg.publicKey.toUpperCase() }) ?? '', /lowercase/);
    assert.match(accountRegistrationShapeProblem({ ...reg, nonce: -1 }) ?? '', /nonce/);
    assert.match(accountRegistrationShapeProblem({ ...reg, nonce: 2 ** 60 }) ?? '', /nonce/);
    assert.match(accountRegistrationShapeProblem({ ...reg, signature: 'ab' }) ?? '', /signature/);
    assert.match(accountRegistrationShapeProblem({ ...reg, type: 'robot' }) ?? '', /type/);
    assert.equal(accountRegistrationShapeProblem([reg]), 'registration is not an object');
    assert.equal(
      accountRegistrationProblem({ ...reg, accountId: 'ab'.repeat(20) }, chainDomain(db), TEST_POW_BITS)?.code,
      'ACCOUNT_ID_MISMATCH',
    );
  });

  // ── the apply lane ───────────────────────────────────────────────────

  it('applies a registration with createdAt from the block and joinedDay from the chain', () => {
    db.prepare('UPDATE day_cycle_state SET current_day = 42 WHERE id = 1').run();
    const reg = testRegistration(db);
    assert.equal(applyAccountRegistration(db, reg, T0), true);
    const acct = getAccount(db, reg.accountId)!;
    assert.equal(acct.createdAt, T0);
    assert.equal(acct.joinedDay, 42, 'the chain day, not anything the submitter sent');
    assert.equal(acct.percentHuman, 100, 'a person added by someone counts as a person (docs/add-chain-plan.md)');
    assert.equal(acct.earnedBalance, 0n);
  });

  it('is idempotent, so replaying a block twice is safe', () => {
    const reg = testRegistration(db);
    assert.equal(applyAccountRegistration(db, reg, T0), true);
    assert.equal(applyAccountRegistration(db, reg, T0 + 99), false);
    assert.equal(getAccount(db, reg.accountId)!.createdAt, T0);
  });

  it('the apply lane skips a bad signature or weak work instead of halting', () => {
    const good = testRegistration(db);
    const f = testRegistration(db);
    const forged = withSignature(f, tamper(f.signature));
    const weak = testRegistration(db);
    setParam(db, 'accounts.registration_pow_bits', 28);
    assert.throws(() => applyAccountRegistration(db, weak, T0), ValidationError);
    lowerRegistrationPow(db);
    runTransaction(db, () => applyBlockAccountRegistrations(db, [forged, good], T0, 1));
    assert.equal(getAccount(db, forged.accountId), null, 'forged registration skipped');
    assert.ok(getAccount(db, good.accountId), 'the rest of the block applies');
  });

  it('the apply lane skips anything past the per-block cap', () => {
    setParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 2);
    const regs = [testRegistration(db), testRegistration(db), testRegistration(db)];
    runTransaction(db, () => applyBlockAccountRegistrations(db, regs, T0, 1));
    assert.ok(getAccount(db, regs[0].accountId));
    assert.ok(getAccount(db, regs[1].accountId));
    assert.equal(getAccount(db, regs[2].accountId), null);
  });

  // ── block validation ─────────────────────────────────────────────────

  it('a block with valid registrations under the cap validates', () => {
    const r = checkBlockOperationSignatures(db, blockWith([testRegistration(db), testRegistration(db)]));
    assert.equal(r.valid, true, r.error);
  });

  it('a block carrying a bad signature, weak work, a bad shape or a duplicate is invalid', () => {
    const reg = testRegistration(db);
    const cases: Array<[unknown, RegExp]> = [
      [[withSignature(reg, tamper(reg.signature))], /signature does not verify/],
      [[{ ...reg, signature: tamperPastWork(reg) }], /proof of work too weak/],
      [[{ ...reg, nonce: weakNonce(reg) }], /proof of work too weak/],
      [[{ ...reg, joinedDay: 1 }], /unexpected field/],
      [[reg, reg], /registered twice/],
      [{}, /must be an array/],
    ];
    for (const [regs, why] of cases) {
      const r = checkBlockOperationSignatures(db, blockWith(regs));
      assert.equal(r.valid, false, String(why));
      assert.match(r.error ?? '', why);
    }
  });

  it('a block over the per-block cap is invalid', () => {
    setParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 2);
    const r = checkBlockOperationSignatures(
      db,
      blockWith([testRegistration(db), testRegistration(db), testRegistration(db)]),
    );
    assert.equal(r.valid, false);
    assert.match(r.error ?? '', /at most 2/);
  });

  // ── the proposer queue ───────────────────────────────────────────────

  it('submitting queues without writing a row, and is idempotent', () => {
    const reg = testRegistration(db);
    assert.equal(submitAccountRegistration(db, reg), 'queued');
    assert.equal(getAccount(db, reg.accountId), null, 'no row until a block carries it');
    assert.equal(isAccountRegistrationPending(db, reg.accountId), true);
    assert.equal(submitAccountRegistration(db, reg), 'already_queued');
    applyAccountRegistration(db, reg, T0);
    assert.equal(submitAccountRegistration(db, reg), 'exists');
  });

  it('submitting refuses a bad registration and a full queue', () => {
    assert.throws(() => submitAccountRegistration(db, { ...testRegistration(db), signature: 'ab' }), ValidationError);
    const insert = db.prepare(
      'INSERT INTO pending_account_registrations (account_id, registration_json, created_at) VALUES (?, ?, ?)',
    );
    runTransaction(db, () => {
      for (let i = 0; i < MAX_PENDING_ACCOUNT_REGISTRATIONS; i++) insert.run(`filler-${i}`, '{}', T0);
    });
    assert.throws(() => submitAccountRegistration(db, testRegistration(db)), UnavailableError);
  });

  it('drains oldest first, at most the per-block cap, and removes what landed', () => {
    setParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 2);
    const regs = [testRegistration(db), testRegistration(db), testRegistration(db)];
    for (const r of regs) queueAccountRegistration(db, r);
    const first = drainAccountRegistrations(db);
    assert.deepEqual(first.map((r) => r.accountId), [regs[0].accountId, regs[1].accountId]);
    assert.equal(removeAppliedAccountRegistrations(db, first), 2);
    assert.deepEqual(drainAccountRegistrations(db).map((r) => r.accountId), [regs[2].accountId]);
    assert.equal(removeAppliedAccountRegistrations(db, [testRegistration(db)]), 0, 'unknown entries are a no-op');
  });

  it('drain drops entries that can no longer go in a block', () => {
    const landed = testRegistration(db);
    const broken = testRegistration(db);
    const good = testRegistration(db);
    queueAccountRegistration(db, landed);
    queueAccountRegistration(db, withSignature(broken, tamper(broken.signature)));
    db.prepare(
      `INSERT INTO pending_account_registrations (account_id, registration_json, created_at)
       VALUES ('old', '{"accountId":"old","joinedDay":1}', 1)`,
    ).run();
    queueAccountRegistration(db, good);
    applyAccountRegistration(db, landed, T0); // learned from another node's block

    assert.deepEqual(drainAccountRegistrations(db).map((r) => r.accountId), [good.accountId]);
    const left = db.prepare('SELECT account_id FROM pending_account_registrations').all() as Array<{ account_id: string }>;
    assert.deepEqual(left.map((r) => r.account_id), [good.accountId], 'stale, broken and old-format rows are gone');
  });

  // ── persistence and the property that matters ────────────────────────

  it('round-trips registrations through block storage', () => {
    const store = blockStore(db);
    const genesis = {
      number: 0, day: 0, timestamp: T0, previousHash: '0'.repeat(64),
      hash: 'g'.repeat(64), merkleRoot: 'm'.repeat(64), transactionCount: 0,
      rebaseEvent: null, prevCommitCertHash: null, validatorChanges: null,
      accountRegistrations: null,
    } as Block;
    store.insert(genesis, true);
    const regs = [testRegistration(db), testRegistration(db)];
    store.insert({ ...genesis, number: 1, previousHash: genesis.hash, hash: 'h'.repeat(64), accountRegistrations: regs }, false);
    assert.deepEqual(store.findByNumber(1)!.accountRegistrations, regs);
    assert.equal(store.findByNumber(0)!.accountRegistrations, null);
  });

  it('a node that never saw the submission learns the account purely from the block', () => {
    const nodeA = freshDb();
    const nodeB = freshDb();
    const reg = testRegistration(nodeA, undefined, { inviteCode: testInviteCode([nodeA, nodeB]) });
    submitAccountRegistration(nodeA, reg);
    assert.equal(getAccount(nodeB, reg.accountId), null);
    const before = countActiveParticipants(nodeB);
    runTransaction(nodeB, () => applyBlockAccountRegistrations(nodeB, [reg], T0, 1));
    assert.equal(getAccount(nodeB, reg.accountId)!.publicKey, reg.publicKey);
    assert.equal(countActiveParticipants(nodeB), before + 1);
  });

  it('the default difficulty is the protocol param, and the nonce search meets it', () => {
    const plain = new DatabaseSync(':memory:');
    initializeSchema(plain);
    seedParams(plain);
    assert.equal(registrationPowBits(plain), 20);
    const kp = generateKeyPair();
    const sig = 'ab'.repeat(3309);
    const nonce = findRegistrationNonce(DEFAULT_NETWORK_ID, kp.publicKey, sig, 12);
    assert.ok(registrationPowZeroBits(DEFAULT_NETWORK_ID, kp.publicKey, sig, nonce) >= 12);
  });
});
