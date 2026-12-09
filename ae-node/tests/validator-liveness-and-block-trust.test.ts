// Offline validators are removed, and nothing trusts a peer's word about a
// block.
//
// Offline removal: before this there was no way to remove a validator whose
// machine went away for good, because deregistering needs the validator's own
// signature. Now every node reads who signed each block from the certificate
// sealed into the next block, and a validator absent for a full day (and at
// least OFFLINE_REMOVAL_MIN_BLOCKS blocks) leaves the active set with its stake
// unlocked.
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
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { runTransaction } from '../src/db/connection.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { PRECISION } from '../src/core/constants.js';
import { generateNodeIdentity, type NodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import {
  applyValidatorLiveness,
  OFFLINE_REMOVAL_AFTER_SEC,
  OFFLINE_REMOVAL_MIN_BLOCKS,
} from '../src/core/consensus/validator-liveness.js';
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import { signVote } from '../src/core/consensus/votes.js';
import { VoteSet } from '../src/core/consensus/vote-aggregator.js';
import {
  buildCommitCertificate,
  computeCertHash,
  type CommitCertificate,
} from '../src/core/consensus/commit-certificate.js';
import { computeStateRoot } from '../src/core/state-root.js';
import {
  createGenesisBlock,
  createBlock,
  blockStore,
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
      vrfPublicKey: Ed25519VrfProvider.generateKeyPair().publicKey,
      stake: pts(200),
      now: 1_700_000_000,
    });
    out.push({ accountId: a.account.id, identity });
  }
  return out;
}

/** A certificate shape listing who signed; liveness reads only the signers. */
function certSignedBy(height: number, signers: Handle[]): CommitCertificate {
  const blockHash = `block-${height}`;
  return {
    height,
    round: 0,
    blockHash,
    precommits: signers.map((s) => ({
      kind: 'precommit' as const,
      height,
      round: 0,
      blockHash,
      validatorAccountId: s.accountId,
      validatorPublicKey: s.identity.publicKey,
      timestamp: 0,
      signature: 'sig',
    })),
  } as unknown as CommitCertificate;
}

const T0 = 1_700_000_000;

describe('offline validator removal', () => {
  it('removes a validator unseen for a day and 500+ blocks, unlocking its stake', () => {
    const db = freshDb();
    const vals = seatValidators(db, 4);
    const [a, b, c, gone] = vals;
    const set = new SqliteValidatorSet(db);

    // First block: everyone gets a starting record, nobody is removed.
    assert.deepEqual(applyValidatorLiveness(db, certSignedBy(1, vals), 2, T0), []);

    // A long stretch where `gone` never signs.
    const height = 2 + OFFLINE_REMOVAL_MIN_BLOCKS + 10;
    const early = applyValidatorLiveness(db, certSignedBy(height - 1, [a, b, c]), height, T0 + 3600);
    assert.deepEqual(early, [], 'one hour is not long enough');

    const removed = applyValidatorLiveness(
      db,
      certSignedBy(height, [a, b, c]),
      height + 1,
      T0 + OFFLINE_REMOVAL_AFTER_SEC + 60,
    );
    assert.deepEqual(removed, [gone.accountId]);
    assert.equal(set.findByAccountId(gone.accountId)!.isActive, false);
    assert.equal(set.activeCount(), 3);
    const acct = getAccount(db, gone.accountId)!;
    assert.equal(acct.lockedBalance, 0n, 'stake unlocked');
    assert.equal(acct.earnedBalance, pts(500), 'no penalty');
  });

  it('a day of silence over only a few blocks is not enough evidence', () => {
    const db = freshDb();
    const vals = seatValidators(db, 4);
    applyValidatorLiveness(db, certSignedBy(1, vals), 2, T0);
    const removed = applyValidatorLiveness(
      db,
      certSignedBy(10, vals.slice(0, 3)),
      11,
      T0 + OFFLINE_REMOVAL_AFTER_SEC * 3,
    );
    assert.deepEqual(removed, []);
  });

  it('never shrinks the active set below three', () => {
    const db = freshDb();
    const vals = seatValidators(db, 3);
    applyValidatorLiveness(db, certSignedBy(1, vals), 2, T0);
    const h = 2 + OFFLINE_REMOVAL_MIN_BLOCKS * 4;
    const removed = applyValidatorLiveness(db, certSignedBy(h, vals.slice(0, 2)), h + 1, T0 + OFFLINE_REMOVAL_AFTER_SEC * 5);
    assert.deepEqual(removed, []);
    assert.equal(new SqliteValidatorSet(db).activeCount(), 3);
  });

  it('a removed validator that registers again starts with a clean record', () => {
    const db = freshDb();
    const vals = seatValidators(db, 4);
    const [a, b, c, gone] = vals;
    applyValidatorLiveness(db, certSignedBy(1, vals), 2, T0);
    const h = 2 + OFFLINE_REMOVAL_MIN_BLOCKS + 5;
    const tRemove = T0 + OFFLINE_REMOVAL_AFTER_SEC + 1;
    assert.deepEqual(applyValidatorLiveness(db, certSignedBy(h, [a, b, c]), h + 1, tRemove), [gone.accountId]);

    const v = new SqliteValidatorSet(db).findByAccountId(gone.accountId)!;
    registerValidator(db, {
      accountId: gone.accountId,
      nodePublicKey: v.nodePublicKey,
      vrfPublicKey: v.vrfPublicKey,
      stake: pts(200),
      now: tRemove + 10,
    });
    // Next block: it has not signed yet (it just rejoined), but it is not
    // removed again on its stale record.
    assert.deepEqual(applyValidatorLiveness(db, certSignedBy(h + 1, [a, b, c]), h + 2, tRemove + 20), []);
    assert.equal(new SqliteValidatorSet(db).findByAccountId(gone.accountId)!.isActive, true);
  });

  it('two nodes applying the same blocks reach the same state, through applyBlockOperations', () => {
    const run = () => {
      const db = freshDb();
      return { db, vals: seatValidators(db, 4) };
    };
    // Same accounts on both nodes: copy the first node's rows to the second.
    const n1 = run();
    const db2 = new DatabaseSync(':memory:');
    db2.exec('PRAGMA foreign_keys = OFF');
    initializeSchema(db2);
    for (const table of ['accounts', 'validators', 'protocol_params', 'fee_pool', 'day_cycle_state']) {
      db2.prepare(`DELETE FROM ${table}`).run();
      const rows = n1.db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
      for (const r of rows) {
        const cols = Object.keys(r);
        db2
          .prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
          .run(...(cols.map((k) => r[k]) as never[]));
      }
    }
    const [a, b, c] = n1.vals;
    const blocks: Array<[CommitCertificate, number, number]> = [
      [certSignedBy(1, n1.vals), 2, T0],
      [certSignedBy(600, [a, b, c]), 601, T0 + OFFLINE_REMOVAL_AFTER_SEC + 5],
    ];
    for (const db of [n1.db, db2]) {
      for (const [cert, h, ts] of blocks) {
        runTransaction(db, () => applyBlockOperations(db, { parentCertificate: cert }, ts, h));
      }
    }
    assert.equal(new SqliteValidatorSet(n1.db).activeCount(), 3);
    assert.equal(computeStateRoot(n1.db), computeStateRoot(db2));
    const live = (db: DatabaseSync) => db.prepare('SELECT * FROM validator_liveness ORDER BY account_id').all();
    assert.deepEqual(live(n1.db), live(db2));
  });
});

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
      localAccountId: vals[0].accountId,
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
    const internal = sync as unknown as { state: { isSyncing: boolean; syncPeer: string | null; targetHeight: number } };
    internal.state.isSyncing = true;
    // The sender has to be an accepted block producer (the validator here).
    internal.state.syncPeer = vals[0].accountId;
    internal.state.targetHeight = 5;
    return { db, vals, set, pm, applied, bans };
  }

  function block1(db: DatabaseSync): IncomingBlockPayload {
    const genesis = db.prepare('SELECT hash FROM blocks WHERE number = 0').get() as { hash: string };
    const ts = Math.floor(Date.now() / 1000) - 30;
    const merkleRoot = computeMerkleRoot([]);
    return {
      number: 1, day: 1, timestamp: ts, previousHash: genesis.hash,
      hash: computeBlockHash(1, genesis.hash, ts, merkleRoot, 1, null),
      merkleRoot, transactionCount: 0, rebaseEvent: null, txIds: [], transactions: [],
    };
  }

  function certFor(env: ReturnType<typeof setup>, b: IncomingBlockPayload): CommitCertificate {
    const vs = new VoteSet('precommit', b.number, 0, env.set);
    vs.addVote(
      signVote({
        kind: 'precommit', height: b.number, round: 0, blockHash: b.hash,
        validatorAccountId: env.vals[0].accountId,
        validatorPublicKey: env.vals[0].identity.publicKey,
        validatorSecretKey: env.vals[0].identity.secretKey,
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
import {
  signValidatorChangeRegister,
  signValidatorChangeDeregister,
  computeValidatorChangesHash,
} from '../src/core/consensus/validator-change.js';
import { signMinerRegister, signMinerDeregister } from '../src/mining/miner-operation.js';
import { getMinerByAccount } from '../src/mining/registration.js';
import { rebaseValidatorStakes, deregisterValidator } from '../src/core/consensus/registration.js';
import { checkBlockOperationSignatures } from '../src/network/block-validator.js';
import { OFFLINE_REMOVAL_EXPECTED_TURNS } from '../src/core/consensus/validator-liveness.js';

function signer(db: DatabaseSync, earnedPoints = 500) {
  const kp = generateKeyPair();
  const a = createAccount(db, 'individual', 1, 100, kp.publicKey);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(pts(earnedPoints).toString(), a.account.id);
  return { id: a.account.id, priv: kp.privateKey, pub: kp.publicKey };
}

function commit(db: DatabaseSync, ops: Parameters<typeof applyBlockOperations>[1], ts: number, h = 5) {
  runTransaction(db, () => applyBlockOperations(db, ops, ts, h));
}

describe('old signed validator and miner changes cannot be replayed', () => {
  it('a register replayed after a deregister is skipped', () => {
    const db = freshDb();
    seatValidators(db, 2); // others, so deregistering is allowed
    const s = signer(db);
    const keys = {
      nodePublicKey: generateNodeIdentity().publicKey,
      vrfPublicKey: Ed25519VrfProvider.generateKeyPair().publicKey,
    };
    const reg = signValidatorChangeRegister({
      accountId: s.id, ...keys, stake: pts(200).toString(), timestamp: T0, accountPrivateKey: s.priv,
    });
    const dereg = signValidatorChangeDeregister({ accountId: s.id, timestamp: T0 + 10, accountPrivateKey: s.priv });
    const set = new SqliteValidatorSet(db);
    commit(db, { validatorChanges: [reg] }, T0 + 5);
    assert.equal(set.findByAccountId(s.id)!.isActive, true);
    commit(db, { validatorChanges: [dereg] }, T0 + 15);
    assert.equal(set.findByAccountId(s.id)!.isActive, false);
    commit(db, { validatorChanges: [reg] }, T0 + 20); // the replay
    assert.equal(set.findByAccountId(s.id)!.isActive, false, 'old register must not re-seat it');
    assert.equal(getAccount(db, s.id)!.lockedBalance, 0n, 'and must not lock its funds');
  });

  it('a change signed more than an hour before the block is skipped', () => {
    const db = freshDb();
    const s = signer(db);
    const reg = signValidatorChangeRegister({
      accountId: s.id,
      nodePublicKey: generateNodeIdentity().publicKey,
      vrfPublicKey: Ed25519VrfProvider.generateKeyPair().publicKey,
      stake: pts(200).toString(),
      timestamp: T0,
      accountPrivateKey: s.priv,
    });
    commit(db, { validatorChanges: [reg] }, T0 + 2 * 3600);
    assert.equal(new SqliteValidatorSet(db).findByAccountId(s.id), null);
  });

  it('a miner sign-up replayed after signing off is skipped', () => {
    const db = freshDb();
    const s = signer(db);
    const reg = signMinerRegister({ accountId: s.id, timestamp: T0, accountPrivateKey: s.priv });
    const dereg = signMinerDeregister({ accountId: s.id, timestamp: T0 + 10, accountPrivateKey: s.priv });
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
    const mk = (s: ReturnType<typeof signer>) =>
      signValidatorChangeDeregister({ accountId: s.id, timestamp: T0, accountPrivateKey: s.priv });
    const ca = mk(a);
    const cb = mk(b);
    const otherSig = { ...ca, signature: (ca.signature[0] === 'a' ? 'b' : 'a') + ca.signature.slice(1) };
    assert.notEqual(computeValidatorChangesHash([ca]), computeValidatorChangesHash([otherSig]));
    assert.notEqual(computeValidatorChangesHash([ca, cb]), computeValidatorChangesHash([cb, ca]));
  });

  it('an operation from an account registered in the same block verifies', () => {
    const db = freshDb();
    const kp = generateKeyPair();
    const id = deriveAccountIdFor(kp.publicKey);
    const op = signMinerRegister({ accountId: id, timestamp: T0, accountPrivateKey: kp.privateKey });
    const base = { number: 1, day: 1, timestamp: T0, previousHash: 'x', hash: 'y', merkleRoot: 'z', transactionCount: 0, rebaseEvent: null } as unknown as IncomingBlockPayload;
    assert.equal(checkBlockOperationSignatures(db, { ...base, minerOperations: [op] }).valid, false, 'unknown signer');
    const withReg = {
      ...base,
      minerOperations: [op],
      accountRegistrations: [{ accountId: id, publicKey: kp.publicKey, type: 'individual' as const, joinedDay: 1 }],
    };
    assert.equal(checkBlockOperationSignatures(db, withReg).valid, true);
    const forged = { ...withReg, minerOperations: [{ ...op, timestamp: T0 + 1 }] };
    assert.equal(checkBlockOperationSignatures(db, forged).valid, false, 'tampered op');
  });
});

describe('validator stakes follow the rebase', () => {
  it('a validator can still deregister after a rebase below 1', () => {
    const db = freshDb();
    const vals = seatValidators(db, 2);
    const v = vals[0];
    // Simulate a rebase halving every locked balance and stake.
    const acct = getAccount(db, v.accountId)!;
    db.prepare('UPDATE accounts SET locked_balance = ? WHERE id = ?').run((acct.lockedBalance / 2n).toString(), v.accountId);
    rebaseValidatorStakes(db, 1n, 2n);
    assert.equal(new SqliteValidatorSet(db).findByAccountId(v.accountId)!.stake, pts(100));
    deregisterValidator(db, { accountId: v.accountId, now: T0 });
    assert.equal(new SqliteValidatorSet(db).findByAccountId(v.accountId)!.isActive, false);
  });
});

describe('small-stake validators get more time before removal', () => {
  it('needs enough blocks for its expected proposing turns', () => {
    const db = freshDb();
    const vals = seatValidators(db, 4);
    const small = vals[3];
    // Make the fourth validator's stake 1/100 of each other's.
    db.prepare('UPDATE validators SET stake = ? WHERE account_id = ?').run((pts(200) / 100n).toString(), small.accountId);
    applyValidatorLiveness(db, certSignedBy(1, vals), 2, T0);
    const others = vals.slice(0, 3);
    // 600 blocks and a full day: enough for a normal stake, not for this one
    // (it would expect about 20 turns only after ~6000 blocks).
    const h = 602;
    assert.deepEqual(applyValidatorLiveness(db, certSignedBy(h, others), h + 1, T0 + OFFLINE_REMOVAL_AFTER_SEC + 1), []);
    const needed = Number((OFFLINE_REMOVAL_EXPECTED_TURNS * 301n + 0n));
    const h2 = 2 + needed + 5;
    assert.deepEqual(
      applyValidatorLiveness(db, certSignedBy(h2, others), h2 + 1, T0 + OFFLINE_REMOVAL_AFTER_SEC + 2),
      [small.accountId],
    );
  });
});

import { deriveAccountId as deriveAccountIdFor } from '../src/core/crypto.js';
