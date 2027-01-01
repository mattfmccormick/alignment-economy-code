// Nothing trusts a peer's word about a block. (A computer that goes silent is
// left out of the voting: seats.test.ts.)
//
// Block trust:
//   - a block's contents must match its hash before a validator stashes it or
//     votes for it (otherwise a proposer could hand different validators
//     different contents under one hash);
//   - catch-up sync verifies certificates against the node's own validator
//     record, never a list the peer supplies, and requires proof that each
//     block was finalized before applying it.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { proveTestBlock, testVrfPublicKey } from './helpers/block-vrf.js';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { runTransaction } from '../src/db/connection.js';
import { createAccount } from '../src/core/account.js';
import { PRECISION } from '../src/core/constants.js';
import { generateNodeIdentity, type NodeIdentity } from '../src/network/node-identity.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import { signVote } from '../src/core/consensus/votes.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { VoteSet } from '../src/core/consensus/vote-aggregator.js';
import {
  buildCommitCertificate,
  computeCertHash,
  type CommitCertificate,
} from '../src/core/consensus/commit-certificate.js';
import { lowerRegistrationPow, testRegistration } from './helpers/registration.js';
import {
  createGenesisBlock,
  createBlock,
  computeBlockHash,
  computeMerkleRoot,
} from '../src/core/block.js';
import {
  checkBlockContentIntegrity,
  checkParentCertificateSeal,
  type IncomingBlockPayload,
} from '../src/network/block-validator.js';
import { PeerManager } from '../src/network/peer.js';
import { ChainSync } from '../src/network/sync.js';
import { BFTConsensus } from '../src/core/consensus/BFTConsensus.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

const pts = (n: number) => BigInt(n) * PRECISION;

interface Handle {
  accountId: string;
  identity: NodeIdentity;
}

function seatValidators(db: DatabaseSync, count: number): Handle[] {
  const out: Handle[] = [];
  for (let i = 0; i < count; i++) {
    const a = createAccount(db, 'individual', 1, 100);
    db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(pts(500).toString(), a.account.id);
    const identity = generateNodeIdentity();
    registerValidator(db, {
      accountId: a.account.id,
      nodePublicKey: identity.publicKey,
      vrfPublicKey: testVrfPublicKey(a.account.id),
      now: 1_700_000_000,
    });
    out.push({ accountId: a.account.id, identity });
  }
  return out;
}

const T0 = 1_700_000_000;

describe('block contents must match the hash', () => {
  function emptyBlock(prevHash: string, ts = 1_800_000_000): IncomingBlockPayload {
    const merkleRoot = computeMerkleRoot([]);
    return {
      number: 1,
      day: 1,
      timestamp: ts,
      previousHash: prevHash,
      hash: computeBlockHash(1, prevHash, ts, merkleRoot, 1, null),
      merkleRoot,
      transactionCount: 0,
      rebaseEvent: null,
      txIds: [],
      transactions: [],
    };
  }

  it('accepts an honest block and rejects any edit under the same hash', () => {
    const honest = emptyBlock('00'.repeat(32));
    assert.equal(checkBlockContentIntegrity(honest).valid, true);
    assert.equal(checkBlockContentIntegrity({ ...honest, timestamp: honest.timestamp + 1 }).valid, false);
    const smuggled = {
      ...honest,
      txIds: ['ab'.repeat(32)],
      transactionCount: 1,
      transactions: [{ id: 'ab'.repeat(32) } as never],
    };
    assert.equal(checkBlockContentIntegrity(smuggled).valid, false, 'merkle/hash no longer match');
  });

  it('a parent certificate must be the one the hash seals', () => {
    const db = freshDb();
    const vals = seatValidators(db, 1);
    const set = new SqliteValidatorSet(db);
    createGenesisBlock(db);
    const b1 = createBlock(db, 1, []);
    const vs = new VoteSet('precommit', 1, 0, set);
    vs.addVote(
      signVote({
        kind: 'precommit', height: 1, round: 0, blockHash: b1.hash,
        validatorAccountId: vals[0].accountId,
        validatorPublicKey: vals[0].identity.publicKey,
        validatorSecretKey: vals[0].identity.secretKey,
      }),
    );
    const cert = buildCommitCertificate(vs)!;
    const ts = 1_800_000_000;
    const merkleRoot = computeMerkleRoot([]);
    const sealed = computeCertHash(cert);
    const block2: IncomingBlockPayload = {
      number: 2, day: 1, timestamp: ts, previousHash: b1.hash,
      hash: computeBlockHash(2, b1.hash, ts, merkleRoot, 1, sealed),
      merkleRoot, transactionCount: 0, rebaseEvent: null, txIds: [], transactions: [],
      parentCertificate: cert, prevCommitCertHash: sealed,
    };
    assert.equal(checkParentCertificateSeal(block2).valid, true);
    assert.equal(checkParentCertificateSeal({ ...block2, parentCertificate: undefined }).valid, false);
    const swapped = { ...cert, precommits: [] };
    assert.equal(checkParentCertificateSeal({ ...block2, parentCertificate: swapped }).valid, false);
  });
});

describe('catch-up sync needs proof each block was finalized', () => {
  function setup() {
    const db = freshDb();
    const vals = seatValidators(db, 1);
    const set = new SqliteValidatorSet(db);
    createGenesisBlock(db);
    // A second database plays the peer's chain: same genesis + validator.
    const pm = new PeerManager(vals[0].identity, vals[0].accountId, 'sync-proof-genesis');
    const consensus = new BFTConsensus({
      validatorSet: set,
      localNodePublicKey: vals[0].identity.publicKey,
    });
    const sync = new ChainSync(db, pm, consensus, set);
    const applied: number[] = [];
    sync.setSyncBlockApplyHandler((b) => {
      applied.push(b.number as number);
      return true;
    });
    const bans: string[] = [];
    (pm as unknown as { banPeer: (k: string, r?: string) => void }).banPeer = (_k, r) => {
      bans.push(r ?? '');
    };
    const internal = sync as unknown as { state: { isSyncing: boolean; syncPeer: string | null; targetHeight: number }; syncPeerKey: string | null };
    internal.state.isSyncing = true;
    // The sender has to be an accepted block producer (the validator here).
    internal.state.syncPeer = vals[0].accountId;
    internal.syncPeerKey = vals[0].identity.publicKey;
    internal.state.targetHeight = 5;
    return { db, vals, set, pm, applied, bans };
  }

  function block1(db: DatabaseSync): IncomingBlockPayload {
    const genesis = db.prepare('SELECT hash FROM blocks WHERE number = 0').get() as { hash: string };
    const ts = Math.floor(Date.now() / 1000) - 30;
    const merkleRoot = computeMerkleRoot([]);
    return proveTestBlock(db, {
      number: 1, day: 1, timestamp: ts, previousHash: genesis.hash,
      hash: computeBlockHash(1, genesis.hash, ts, merkleRoot, 1, null),
      merkleRoot, transactionCount: 0, rebaseEvent: null, txIds: [], transactions: [],
    });
  }

  function certFor(env: ReturnType<typeof setup>, b: IncomingBlockPayload): CommitCertificate {
    const chainDomain = chainDomainFor(env.db);
    const vs = new VoteSet('precommit', b.number, 0, env.set, { chainDomain });
    vs.addVote(
      signVote({
        kind: 'precommit', height: b.number, round: 0, blockHash: b.hash,
        validatorAccountId: env.vals[0].accountId,
        validatorPublicKey: env.vals[0].identity.publicKey,
        validatorSecretKey: env.vals[0].identity.secretKey,
        chainDomain,
      }),
    );
    return buildCommitCertificate(vs)!;
  }

  it('a block with no certificate is not applied, and the peer is not blamed', () => {
    const env = setup();
    env.pm.emit('blocks:received', [block1(env.db)], env.vals[0].accountId, env.vals[0].identity.publicKey);
    assert.deepEqual(env.applied, []);
    assert.deepEqual(env.bans, []);
  });

  it('a block with a valid certificate is applied', () => {
    const env = setup();
    const b = block1(env.db);
    env.pm.emit('blocks:received', [{ ...b, commitCertificate: certFor(env, b) }], env.vals[0].accountId, env.vals[0].identity.publicKey);
    assert.deepEqual(env.applied, [1]);
    assert.deepEqual(env.bans, []);
  });

  it('a certificate signed by keys we do not recognise gets the peer banned', () => {
    const env = setup();
    const b = block1(env.db);
    const forger = generateNodeIdentity();
    const fake = certFor(env, b);
    fake.precommits = [
      signVote({
        kind: 'precommit', height: 1, round: 0, blockHash: b.hash,
        validatorAccountId: env.vals[0].accountId,
        validatorPublicKey: forger.publicKey,
        validatorSecretKey: forger.secretKey,
      }),
    ];
    env.pm.emit('blocks:received', [{ ...b, commitCertificate: fake }], env.vals[0].accountId, env.vals[0].identity.publicKey);
    assert.deepEqual(env.applied, []);
    assert.equal(env.bans.length, 1);
    assert.match(env.bans[0], /no valid commit certificate/);
  });
});

// ── Review fixes ───────────────────────────────────────────────────────

import { generateKeyPair } from '../src/core/crypto.js';
import { computeValidatorChangesHash, signDuty } from '../src/core/consensus/validator-change.js';
import { signMinerRegister, signMinerDeregister } from '../src/mining/miner-operation.js';
import { getMinerByAccount } from '../src/mining/registration.js';
import { checkBlockOperationSignatures } from '../src/network/block-validator.js';

function signer(db: DatabaseSync, earnedPoints = 500) {
  const kp = generateKeyPair();
  const a = createAccount(db, 'individual', 1, 100, kp.publicKey);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(pts(earnedPoints).toString(), a.account.id);
  return { id: a.account.id, priv: kp.privateKey, pub: kp.publicKey };
}

function commit(db: DatabaseSync, ops: Parameters<typeof applyBlockOperations>[1], ts: number, h = 5) {
  runTransaction(db, () => applyBlockOperations(db, ops, ts, h));
}

describe('old signed miner changes cannot be replayed', () => {
  it('a miner sign-up replayed after signing off is skipped', () => {
    const db = freshDb();
    const s = signer(db);
    const reg = signMinerRegister({ domain: chainDomain(db), accountId: s.id, timestamp: T0, accountPrivateKey: s.priv });
    const dereg = signMinerDeregister({ domain: chainDomain(db), accountId: s.id, timestamp: T0 + 10, accountPrivateKey: s.priv });
    commit(db, { minerOperations: [reg] }, T0 + 5);
    assert.ok(getMinerByAccount(db, s.id));
    commit(db, { minerOperations: [dereg] }, T0 + 15);
    assert.equal(getMinerByAccount(db, s.id), null);
    commit(db, { minerOperations: [reg] }, T0 + 20);
    assert.equal(getMinerByAccount(db, s.id), null, 'old sign-up must not re-register it');
  });
});

describe('block hashes commit to signatures and order', () => {
  it('a different signature or a different order changes the hash', () => {
    const db = freshDb();
    const a = signer(db);
    const b = signer(db);
    const mk = (s: ReturnType<typeof signer>) => {
      const node = generateNodeIdentity();
      return signDuty({ type: 'off', accountId: s.id, nodePublicKey: node.publicKey, nodeSecretKey: node.secretKey, seq: 1, height: 1, blockHash: 'ab'.repeat(32) });
    };
    const ca = mk(a);
    const cb = mk(b);
    const otherSig = { ...ca, signature: (ca.signature[0] === 'a' ? 'b' : 'a') + ca.signature.slice(1) };
    assert.notEqual(computeValidatorChangesHash([ca]), computeValidatorChangesHash([otherSig]));
    assert.notEqual(computeValidatorChangesHash([ca, cb]), computeValidatorChangesHash([cb, ca]));
  });

  it('an operation from an account registered in the same block verifies', () => {
    const db = freshDb();
    lowerRegistrationPow(db);
    const kp = generateKeyPair();
    const id = deriveAccountIdFor(kp.publicKey);
    const op = signMinerRegister({ domain: chainDomain(db), accountId: id, timestamp: T0, accountPrivateKey: kp.privateKey });
    const base = { number: 1, day: 1, timestamp: T0, previousHash: 'x', hash: 'y', merkleRoot: 'z', transactionCount: 0, rebaseEvent: null } as unknown as IncomingBlockPayload;
    assert.equal(checkBlockOperationSignatures(db, { ...base, minerOperations: [op] }).valid, false, 'unknown signer');
    const withReg = {
      ...base,
      minerOperations: [op],
      accountRegistrations: [testRegistration(db, kp)],
    };
    assert.equal(checkBlockOperationSignatures(db, withReg).valid, true);
    const forged = { ...withReg, minerOperations: [{ ...op, timestamp: T0 + 1 }] };
    assert.equal(checkBlockOperationSignatures(db, forged).valid, false, 'tampered op');
  });
});

describe('malformed blocks and operations cannot stop the chain', () => {
  it('a vouch carrying an extra non-string accountId is skipped, not fatal', () => {
    // Vouches are closed (closed-lanes.ts): apply skips every one, and the
    // log label it writes for the skip must survive odd fields.
    const db = freshDb();
    const voucher = signer(db);
    const vouched = signer(db);
    const op = signVouchCreate({ domain: chainDomain(db),
      voucherId: voucher.id,
      vouchedId: vouched.id,
      stakePercent: 5,
      timestamp: T0,
      voucherPrivateKey: voucher.priv,
    });
    const odd = { ...op, accountId: 0 } as unknown as typeof op;
    const accounts = () => db.prepare('SELECT id, earned_balance, locked_balance, percent_human FROM accounts ORDER BY id').all();
    const before = accounts();
    assert.doesNotThrow(() => commit(db, { vouchOperations: [odd, op] }, T0 + 5));
    assert.deepEqual(accounts(), before, 'a skipped vouch moves no points');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM vouches').get() as { n: number }).n, 0);
  });

  it('a lane that is not a list, or a bad registration, makes the block invalid instead of throwing', () => {
    const base = { number: 1, day: 1, timestamp: T0, previousHash: 'x', hash: 'y', merkleRoot: 'z', transactionCount: 0, rebaseEvent: null, txIds: [], transactions: [] } as unknown as IncomingBlockPayload;
    for (const bad of [
      { validatorChanges: {} },
      { minerOperations: 5 },
      { vouchOperations: [null] },
      { accountRegistrations: {} },
      { accountRegistrations: [{ accountId: 0, publicKey: 'aa', type: 'individual', joinedDay: 1 }] },
    ]) {
      const r = checkBlockContentIntegrity({ ...base, ...bad } as unknown as IncomingBlockPayload);
      assert.equal(r.valid, false, JSON.stringify(bad));
    }
    // joinedDay comes from the chain; a registration that names one is malformed.
    const kp = generateKeyPair();
    const huge = {
      ...base,
      accountRegistrations: [{ accountId: deriveAccountIdFor(kp.publicKey), publicKey: kp.publicKey, type: 'individual', nonce: 0, signature: 'ab'.repeat(3309), joinedDay: 2 ** 60 }],
    } as unknown as IncomingBlockPayload;
    assert.match(checkBlockContentIntegrity(huge).error ?? '', /joinedDay/);
    assert.equal(checkBlockOperationSignatures(freshDb(), { ...base, accountRegistrations: {} } as unknown as IncomingBlockPayload).valid, false);
  });

  it('a disk or lock failure halts the block; an ordinary error is skipped', () => {
    const db = freshDb();
    const diskFull = Object.assign(new Error('database or disk is full'), { errcode: 13 });
    assert.throws(() => runTransaction(db, () => applyOrSkip(db, 'miner', 'x', 1, () => { throw diskFull; })), /disk is full/);
    assert.equal(runTransaction(db, () => applyOrSkip(db, 'miner', 'x', 1, () => { throw new RangeError('out of range'); })), false);
  });
});

describe('tag submissions cannot be replayed', () => {
  it('an older submission arriving after a newer one is skipped', () => {
    const db = freshDb();
    const t = signer(db);
    const maker = signer(db);
    const product = signProductRegister({ domain: chainDomain(db), accountId: maker.id, name: 'chair', category: 'furniture', timestamp: T0, accountPrivateKey: maker.priv });
    commit(db, { taggingOperations: [product] }, T0 + 1);
    const productId = deriveProductId(product, chainDomain(db));
    const older = signSupportiveSubmit({ domain: chainDomain(db), accountId: t.id, day: 1, tags: [{ productId, minutesUsed: 60 }], timestamp: T0 + 10, accountPrivateKey: t.priv });
    const newer = signSupportiveSubmit({ domain: chainDomain(db), accountId: t.id, day: 1, tags: [{ productId, minutesUsed: 120 }], timestamp: T0 + 20, accountPrivateKey: t.priv });
    commit(db, { taggingOperations: [newer] }, T0 + 21);
    commit(db, { taggingOperations: [older] }, T0 + 30);
    const rows = db.prepare('SELECT minutes_used FROM supportive_tags WHERE account_id = ? AND day = 1').all(t.id) as Array<{ minutes_used: number }>;
    assert.deepEqual(rows.map((r) => r.minutes_used), [120]);
  });
});

describe('old databases are refused even with a network id', () => {
  it('a database without this rules version and with blocks is refused', () => {
    const db = freshDb();
    createGenesisBlock(db);
    createBlock(db, 1, []);
    db.prepare("INSERT INTO chain_meta (key, value) VALUES ('network_id', 'ae-local')").run();
    assert.throws(() => bindNetworkId(db, 'ae-local'), /older version/);
  });
});

import { signVouchCreate } from '../src/core/consensus/closed-lanes.js';
import { checkBlockContentIntegrity } from '../src/network/block-validator.js';
import { applyOrSkip } from '../src/core/consensus/apply-operations.js';
import {
  signProductRegister,
  signSupportiveSubmit,
  deriveProductId,
} from '../src/tagging/tagging-operation.js';
import { createBlock } from '../src/core/block.js';
import { bindNetworkId } from '../src/core/network-id.js';
import { deriveAccountId as deriveAccountIdFor } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
