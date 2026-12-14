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
import { proveTestBlock, testVrfPublicKey } from './helpers/block-vrf.js';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { runTransaction } from '../src/db/connection.js';
import { createAccount, getAccount } from '../src/core/account.js';
import { PRECISION } from '../src/core/constants.js';
import { generateNodeIdentity, type NodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import { getJail } from '../src/core/consensus/jail.js';
import { listUnbonding, releaseMaturedUnbonding, unbondingWindowBlocks } from '../src/core/consensus/unbonding.js';
import {
  applyValidatorLiveness,
  OFFLINE_REMOVAL_AFTER_SEC,
  OFFLINE_REMOVAL_MIN_BLOCKS,
} from '../src/core/consensus/validator-liveness.js';
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import { signVote } from '../src/core/consensus/votes.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { VoteSet } from '../src/core/consensus/vote-aggregator.js';
import {
  buildCommitCertificate,
  computeCertHash,
  type CommitCertificate,
} from '../src/core/consensus/commit-certificate.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { lowerRegistrationPow, testRegistration } from './helpers/registration.js';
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
      vrfPublicKey: testVrfPublicKey(a.account.id),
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
  it('removes a validator unseen for a day and 500+ blocks; its stake unbonds, with no penalty', () => {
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
    // Going quiet is not a way to get the stake back early: it stays locked,
    // and slashable, for the evidence window.
    let acct = getAccount(db, gone.accountId)!;
    assert.equal(acct.lockedBalance, pts(200), 'stake still locked while it unbonds');
    assert.equal(acct.earnedBalance, pts(300));
    assert.deepEqual(
      listUnbonding(db, gone.accountId).map((u) => [u.amount, u.startedHeight, u.reason]),
      [[pts(200), height + 1, 'offline']],
    );
    releaseMaturedUnbonding(db, height + 1 + unbondingWindowBlocks(db) + 1, T0 + 999_999);
    acct = getAccount(db, gone.accountId)!;
    assert.equal(acct.lockedBalance, 0n, 'unlocked after the window');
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
    // Removal for downtime jails it (consensus.jail_blocks): it cannot come
    // straight back, only from the release height on.
    const jail = getJail(db, gone.accountId)!;
    assert.equal(jail.reason, 'downtime');
    assert.equal(jail.jailedAtHeight, h + 1);
    const rejoin = {
      accountId: gone.accountId,
      nodePublicKey: v.nodePublicKey,
      vrfPublicKey: v.vrfPublicKey,
      stake: pts(200),
      now: tRemove + 10,
    };
    assert.throws(
      () => registerValidator(db, { ...rejoin, atHeight: jail.jailedUntilHeight - 1 }),
      /may not register again until block/,
    );
    registerValidator(db, { ...rejoin, atHeight: jail.jailedUntilHeight });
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
import {
  signValidatorChangeRegister,
  signValidatorChangeDeregister,
  computeValidatorChangesHash,
} from '../src/core/consensus/validator-change.js';
import { signMinerRegister, signMinerDeregister } from '../src/mining/miner-operation.js';
import { getMinerByAccount } from '../src/mining/registration.js';
import { rebaseValidatorStakes, deregisterValidator } from '../src/core/consensus/registration.js';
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
    // Only the first seat's stake is locked (still unbonding); the replay
    // locked nothing more.
    assert.equal(getAccount(db, s.id)!.lockedBalance, pts(200), 'and must not lock more of its funds');
    assert.equal(getAccount(db, s.id)!.earnedBalance, pts(300));
  });

  it('a change signed more than a day before the block is skipped', () => {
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
    commit(db, { validatorChanges: [reg] }, T0 + 2 * 86_400);
    assert.equal(new SqliteValidatorSet(db).findByAccountId(s.id), null);
  });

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

describe('validators with a small proposing share get more time before removal', () => {
  it('the block requirement follows the proposer weight share, within bounds', () => {
    // Equal shares on a small network: the 500-block floor.
    assert.equal(offlineRemovalRequiredBlocks(100n, 400n), OFFLINE_REMOVAL_MIN_BLOCKS);
    // A 1-in-1,000 share: about 20 expected turns needs 20,000 blocks.
    assert.equal(offlineRemovalRequiredBlocks(1n, 1000n), 20_000);
    // A tiny share is capped, so a dark validator cannot linger for weeks.
    assert.equal(offlineRemovalRequiredBlocks(1n, 1_000_000n), OFFLINE_REMOVAL_MAX_BLOCKS);
    assert.equal(offlineRemovalRequiredBlocks(0n, 100n), OFFLINE_REMOVAL_MAX_BLOCKS);
  });

  it('uses the proposer weight the chain picks proposers by, not stake', () => {
    const db = freshDb();
    const vals = seatValidators(db, 4);
    const small = vals[3];
    // A tiny stake does not shrink its proposing share (that comes from miner
    // accuracy, 100 for everyone here), so the normal threshold applies.
    db.prepare('UPDATE validators SET stake = ? WHERE account_id = ?').run('1', small.accountId);
    applyValidatorLiveness(db, certSignedBy(1, vals), 2, T0);
    const others = vals.slice(0, 3);
    const h = 2 + OFFLINE_REMOVAL_MIN_BLOCKS + 5;
    assert.deepEqual(
      applyValidatorLiveness(db, certSignedBy(h, others), h + 1, T0 + OFFLINE_REMOVAL_AFTER_SEC + 1),
      [small.accountId],
    );
  });
});

describe('malformed blocks and operations cannot stop the chain', () => {
  it('a vouch carrying an extra non-string accountId is skipped, not fatal', () => {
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
    assert.doesNotThrow(() => commit(db, { vouchOperations: [odd] }, T0 + 5));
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

import { signVouchCreate } from '../src/verification/vouch-operation.js';
import { checkBlockContentIntegrity } from '../src/network/block-validator.js';
import { applyOrSkip } from '../src/core/consensus/apply-operations.js';
import {
  signProductRegister,
  signSupportiveSubmit,
  deriveProductId,
} from '../src/tagging/tagging-operation.js';
import { createBlock } from '../src/core/block.js';
import { bindNetworkId } from '../src/core/network-id.js';
import {
  offlineRemovalRequiredBlocks,
  OFFLINE_REMOVAL_MAX_BLOCKS,
} from '../src/core/consensus/validator-liveness.js';
import { deriveAccountId as deriveAccountIdFor } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
