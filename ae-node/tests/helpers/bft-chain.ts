// Test helper: build small certified BFT chains without running consensus.
//
// Every node runs BFT, so a block a test hands to ChainSync or
// validateIncomingBlock must look like a committed BFT block: block N >= 2
// seals the parent's commit certificate in its hash (prevCommitCertHash) and
// the parent certificate itself must verify against the validator set. This
// helper makes those blocks with a single validator (quorum of one), the
// same shape phase39 builds by hand.
//
//   const v = makeValidator('validator-1');
//   const source = freshValidatorDb(v);              // genesis + v registered
//   const follower = freshValidatorDb(v, source.db); // SAME genesis block
//   appendCertifiedBlock(source, v, []);             // block 1, certified
//   appendCertifiedBlock(source, v, [txId]);         // block 2, seals cert 1

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../../src/db/schema.js';
import { seedParams } from '../../src/config/params.js';
import { createAccount } from '../../src/core/account.js';
import {
  createGenesisBlock,
  createBlock,
  blockStore,
  getBlock,
  getLatestBlock,
} from '../../src/core/block.js';
import type { Block } from '../../src/core/types.js';
import { generateNodeIdentity, type NodeIdentity } from '../../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../../src/core/consensus/Ed25519VrfProvider.js';
import { SqliteValidatorSet } from '../../src/core/consensus/SqliteValidatorSet.js';
import { registerValidator } from '../../src/core/consensus/registration.js';
import { signVote } from '../../src/core/consensus/votes.js';
import {
  buildCommitCertificate,
  computeCertHash,
  type CommitCertificate,
} from '../../src/core/consensus/commit-certificate.js';
import { VoteSet } from '../../src/core/consensus/vote-aggregator.js';
import { PRECISION } from '../../src/core/constants.js';
import { chainDomainFor } from '../../src/core/consensus/chain-domain.js';
import { rememberVrfKey } from './block-vrf.js';

export interface TestValidator {
  accountId: string;
  /** Node key pair, plus the VRF key pair (as a key file holds it). */
  identity: NodeIdentity;
  vrfPublicKey: string;
  /** Proves the blocks this validator proposes (core/consensus/block-vrf.ts). */
  vrfSecretKey: string;
}

export interface ValidatorDb {
  db: DatabaseSync;
  set: SqliteValidatorSet;
}

const pts = (n: number): bigint => BigInt(n) * PRECISION;

export function makeValidator(accountId = 'validator-1'): TestValidator {
  const vrf = Ed25519VrfProvider.generateKeyPair();
  rememberVrfKey(accountId, vrf.secretKey);
  return {
    accountId,
    identity: { ...generateNodeIdentity(), vrf },
    vrfPublicKey: vrf.publicKey,
    vrfSecretKey: vrf.secretKey,
  };
}

/** A TestValidator as a producer's localValidator (node keys and the VRF secret). */
export function asLocalValidator(v: TestValidator): { accountId: string; publicKey: string; secretKey: string; vrfSecretKey: string } {
  return { accountId: v.accountId, publicKey: v.identity.publicKey, secretKey: v.identity.secretKey, vrfSecretKey: v.vrfSecretKey };
}

export function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

/**
 * A database holding `v` as the only validator (account funded and 100%
 * human) and a genesis block. Pass `genesisFrom` to copy that database's
 * block 0 byte for byte, so two nodes share a chain (createGenesisBlock
 * stamps the wall clock, so two calls a second apart differ).
 */
export function freshValidatorDb(v: TestValidator, genesisFrom?: DatabaseSync): ValidatorDb {
  const db = freshDb();
  const acct = createAccount(db, 'individual', 1, 100);
  db.prepare('UPDATE accounts SET id = ? WHERE id = ?').run(v.accountId, acct.account.id);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(pts(500).toString(), v.accountId);
  registerValidator(db, {
    accountId: v.accountId,
    nodePublicKey: v.identity.publicKey,
    vrfPublicKey: v.vrfPublicKey,
    now: 1_000, // the same on every node
  });
  if (genesisFrom) {
    const g = getBlock(genesisFrom, 0);
    assert.ok(g, 'source database has no genesis block');
    blockStore(db).insert(g, /* isGenesis */ true);
  } else {
    createGenesisBlock(db);
  }
  return { db, set: new SqliteValidatorSet(db) };
}

/**
 * A one-precommit certificate from `v` for the block with this hash, signed
 * for `chainDomain` (pass chainDomainFor(db) for a certificate a node built on
 * that database must accept).
 */
export function certificateFor(
  set: SqliteValidatorSet,
  v: TestValidator,
  height: number,
  blockHash: string,
  chainDomain?: string,
): CommitCertificate {
  const precommits = new VoteSet('precommit', height, 0, set, { chainDomain });
  precommits.addVote(
    signVote({
      kind: 'precommit',
      height,
      round: 0,
      blockHash,
      validatorAccountId: v.accountId,
      validatorPublicKey: v.identity.publicKey,
      validatorSecretKey: v.identity.secretKey,
      chainDomain,
    }),
  );
  const cert = buildCommitCertificate(precommits);
  assert.ok(cert, 'a single validator must be a quorum');
  return cert;
}

/**
 * Append the next block (sealing the parent's certificate when there is
 * one), certify it, and record the certificate and the validator snapshot
 * the way a committing node does.
 */
export function appendCertifiedBlock(chain: ValidatorDb, v: TestValidator, txIds: string[] = [], day = 1): Block {
  const store = blockStore(chain.db);
  const head = getLatestBlock(chain.db)!;
  const parentCert = head.number >= 1 ? store.findCommitCertificate(head.number) : null;
  const block = createBlock(chain.db, day, txIds, null, parentCert ? computeCertHash(parentCert) : null, {
    accountId: v.accountId,
    vrfSecretKey: v.vrfSecretKey,
  });
  store.saveValidatorSnapshot(block.number, chain.set.listActive());
  store.saveCommitCertificate(
    block.number,
    certificateFor(chain.set, v, block.number, block.hash, chainDomainFor(chain.db)),
  );
  return block;
}
