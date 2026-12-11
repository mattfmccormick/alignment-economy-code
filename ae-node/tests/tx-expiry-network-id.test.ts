// Payments are bound to one network and expire after an hour.
//
// Before this:
//   - a payment's signature covered only JSON + timestamp, so the same key's
//     payment signed on a test network was a valid payment on the real one;
//   - a payment never expired, so one that could never apply (the sender spent
//     the points first) sat pending forever, was retried every round, and kept
//     counting against the sender's spendable balance.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount } from '../src/core/account.js';
import { generateKeyPair, sign, signTransactionPayload } from '../src/core/crypto.js';
import { PRECISION } from '../src/core/constants.js';
import { setNetworkId, bindNetworkId, readStoredNetworkId, getNetworkId, DEFAULT_NETWORK_ID } from '../src/core/network-id.js';
import { NO_GENESIS_HASH } from '../src/core/chain-domain.js';
import { processTransaction, transactionStore } from '../src/core/transaction.js';
import {
  TX_MAX_AGE_SEC,
  TX_MAX_FUTURE_SEC,
  dropExpiredPendingTransactions,
  isTxTimestampValidForBlock,
  txTimestampProblem,
} from '../src/core/tx-expiry.js';
import { createGenesisBlock, createBlock, blockStore, computeBlockHash, computeMerkleRoot, getLatestBlock } from '../src/core/block.js';
import { computeCertHash } from '../src/core/consensus/commit-certificate.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { registerValidator } from '../src/core/consensus/registration.js';
import { proveTestBlock, testVrfPublicKey, vrfKeyOf } from './helpers/block-vrf.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { PeerManager } from '../src/network/peer.js';
import type { IncomingBlockPayload } from '../src/network/block-validator.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

interface Party {
  id: string;
  privateKey: string;
}

function party(db: DatabaseSync, earnedPoints = 1000): Party {
  const kp = generateKeyPair();
  const a = createAccount(db, 'individual', 1, 100, kp.publicKey);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(
    (BigInt(earnedPoints) * PRECISION).toString(),
    a.account.id,
  );
  return { id: a.account.id, privateKey: kp.privateKey };
}

function signedPayment(
  from: Party,
  to: Party,
  points: number,
  timestamp: number,
  networkId?: string,
) {
  const amount = BigInt(points) * PRECISION;
  const payload = {
    from: from.id,
    to: to.id,
    amount: amount.toString(),
    pointType: 'earned',
    isInPerson: false,
    recipientIsHuman: false,
    memo: '',
  };
  return {
    from: from.id,
    to: to.id,
    amount,
    pointType: 'earned' as const,
    timestamp,
    signature: signTransactionPayload(payload, timestamp, from.privateKey, { networkId: networkId ?? DEFAULT_NETWORK_ID, genesisHash: NO_GENESIS_HASH }),
  };
}

const now = () => Math.floor(Date.now() / 1000);

describe('payment signatures are bound to the network', () => {
  it('a payment signed for one network is refused on another', () => {
    const db = freshDb();
    setNetworkId(db, 'ae-mainnet');
    const alice = party(db);
    const bob = party(db);

    assert.throws(
      () => processTransaction(db, signedPayment(alice, bob, 5, now(), 'ae-testnet')),
      /Invalid transaction signature/,
    );
    const ok = processTransaction(db, signedPayment(alice, bob, 5, now(), 'ae-mainnet'));
    assert.ok(ok.transaction.id);
  });

  it('the old unprefixed signature format is refused', () => {
    const db = freshDb();
    const alice = party(db);
    const bob = party(db);
    const ts = now();
    const payload = {
      from: alice.id,
      to: bob.id,
      amount: (5n * PRECISION).toString(),
      pointType: 'earned',
      isInPerson: false,
      recipientIsHuman: false,
      memo: '',
    };
    const oldStyle = sign(new TextEncoder().encode(JSON.stringify(payload) + ts.toString()), alice.privateKey);
    assert.throws(
      () =>
        processTransaction(db, {
          from: alice.id,
          to: bob.id,
          amount: 5n * PRECISION,
          pointType: 'earned',
          timestamp: ts,
          signature: oldStyle,
        }),
      /Invalid transaction signature/,
    );
  });
});

describe('a database remembers its network', () => {
  it('binds on first boot and refuses a different network later', () => {
    const db = freshDb();
    bindNetworkId(db, 'ae-home');
    assert.equal(readStoredNetworkId(db), 'ae-home');
    assert.equal(getNetworkId(db), 'ae-home');
    bindNetworkId(db, 'ae-home'); // same network again is fine
    assert.throws(() => bindNetworkId(db, 'ae-other'), /belongs to network "ae-home"/);
  });

  it('refuses to start on a database with history from an older version', () => {
    const db = freshDb();
    createGenesisBlock(db);
    bindNetworkId(db, 'ae-home'); // genesis only: fine, binds
    const old = freshDb();
    createGenesisBlock(old);
    createBlock(old, 1, []);
    assert.throws(() => bindNetworkId(old, 'ae-home'), /older version/);
    assert.equal(readStoredNetworkId(old), null, 'nothing written when refusing');
  });
});

describe('payments expire', () => {
  it('the window: an hour back, five minutes ahead', () => {
    const ref = 1_800_000_000;
    assert.equal(txTimestampProblem(ref, ref), null);
    assert.equal(txTimestampProblem(ref - TX_MAX_AGE_SEC, ref), null);
    assert.match(txTimestampProblem(ref - TX_MAX_AGE_SEC - 1, ref) ?? '', /expired/);
    assert.equal(txTimestampProblem(ref + TX_MAX_FUTURE_SEC, ref), null);
    assert.match(txTimestampProblem(ref + TX_MAX_FUTURE_SEC + 1, ref) ?? '', /future/);
    assert.equal(isTxTimestampValidForBlock(ref - 10, ref), true);
  });

  it('a node refuses an expired or future-dated payment into its pending pool', () => {
    const db = freshDb();
    const alice = party(db);
    const bob = party(db);
    assert.throws(
      () => processTransaction(db, signedPayment(alice, bob, 5, now() - TX_MAX_AGE_SEC - 60), { defer: true }),
      /expired/,
    );
    assert.throws(
      () => processTransaction(db, signedPayment(alice, bob, 5, now() + TX_MAX_FUTURE_SEC + 60), { defer: true }),
      /future/,
    );
    processTransaction(db, signedPayment(alice, bob, 5, now()), { defer: true });
  });

  it('an expired pending payment is dropped and stops holding the sender\'s points', () => {
    const db = freshDb();
    const alice = party(db, 100);
    const bob = party(db);
    const ts = now() - 60;
    processTransaction(db, signedPayment(alice, bob, 90, ts), { defer: true });
    const store = transactionStore(db);
    assert.equal(store.pendingOutgoingTotal(alice.id, 'earned'), 90n * PRECISION);

    // While it is pending, Alice cannot promise the same points again.
    assert.throws(
      () => processTransaction(db, signedPayment(alice, bob, 50, now()), { defer: true }),
      /Insufficient/,
    );

    // An hour later it can never go into a block; the sweep clears it.
    assert.equal(dropExpiredPendingTransactions(db, ts + TX_MAX_AGE_SEC - 1), 0, 'still valid, kept');
    assert.equal(dropExpiredPendingTransactions(db, ts + TX_MAX_AGE_SEC + 1), 1);
    assert.equal(store.pendingOutgoingTotal(alice.id, 'earned'), 0n);
    assert.equal(store.findUnblockedTransactions().length, 0);
  });

  it('validators vote NIL on a block carrying an expired payment', () => {
    const db = freshDb();
    const v = party(db, 500);
    const identity = generateNodeIdentity();
    registerValidator(db, {
      accountId: v.id,
      nodePublicKey: identity.publicKey,
      vrfPublicKey: testVrfPublicKey(v.id),
      stake: 200n * PRECISION,
    });
    createGenesisBlock(db);
    const pm = new PeerManager(identity, v.id, 'tx-expiry-genesis');
    const producer = new BftBlockProducer({
      db,
      peerManager: pm,
      validatorSet: new SqliteValidatorSet(db),
      localValidator: { accountId: v.id, publicKey: identity.publicKey, secretKey: identity.secretKey, vrfSecretKey: vrfKeyOf(v.id) },
      day: 1,
    });
    producer.start();
    try {
      const ts = now() - 1;
      const prev = getLatestBlock(db)!;
      const staleTx = {
        id: 'ab'.repeat(32),
        from: v.id,
        to: v.id,
        amount: '1',
        fee: '0',
        netAmount: '1',
        pointType: 'earned' as const,
        isInPerson: false,
        memo: '',
        signature: 'cd'.repeat(32),
        timestamp: ts - TX_MAX_AGE_SEC - 5,
      };
      const merkleRoot = computeMerkleRoot([staleTx.id]);
      // Build on the current head (a one-validator runtime may already have
      // committed its own block during start()), sealing the head's
      // certificate the way an honest proposer would.
      const parentCert = prev.number >= 1 ? blockStore(db).findCommitCertificate(prev.number) : null;
      const sealed = parentCert ? computeCertHash(parentCert) : null;
      const payload: IncomingBlockPayload = proveTestBlock(db, {
        number: prev.number + 1,
        day: 1,
        timestamp: ts,
        previousHash: prev.hash,
        hash: computeBlockHash(prev.number + 1, prev.hash, ts, merkleRoot, 1, sealed),
        ...(parentCert ? { parentCertificate: parentCert, prevCommitCertHash: sealed } : {}),
        merkleRoot,
        transactionCount: 1,
        rebaseEvent: null,
        txIds: [staleTx.id],
        transactions: [staleTx],
      });
      pm.emit('block:received', payload);
      const verdict = (producer as unknown as {
        validateStashedBlock: (h: string) => { valid: boolean; error?: string };
      }).validateStashedBlock(payload.hash);
      assert.equal(verdict.valid, false);
      assert.match(verdict.error ?? '', /expired/);
    } finally {
      producer.stop();
    }
  });
});
