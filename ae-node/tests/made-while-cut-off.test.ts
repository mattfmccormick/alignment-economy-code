// A payment made while the node had no connection. It was sent to peers once,
// when it was made: there were none, so nobody else ever had it, and it was
// dropped after an hour although the connection was back in a minute. Now what
// waits for a block is sent again once a minute (AENode.resendWaiting).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { AENode } from '../src/network/node.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { createAccount, updateBalance } from '../src/core/account.js';
import { generateKeyPair, signTransactionPayload } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { processTransaction } from '../src/core/transaction.js';
import { TX_MAX_AGE_SEC } from '../src/core/tx-expiry.js';
import { PRECISION } from '../src/core/constants.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';

const nodes: AENode[] = [];
afterEach(() => {
  for (const n of nodes.splice(0)) n.stop();
});

async function until(what: string, ok: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`never: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function node(nodeId: string, seedNodes: Array<{ host: string; port: number }> = []): { node: AENode; db: DatabaseSync } {
  const { db, set } = freshValidatorDb(makeValidator('validator-1'));
  const n = new AENode(db, {
    nodeId, genesisHash: 'g', networkId: 'ae-test', p2pPort: 0, p2pHost: '127.0.0.1', seedNodes,
    identity: generateNodeIdentity(), validatorSet: set,
  });
  nodes.push(n);
  n.start();
  return { node: n, db };
}

describe('a payment made while the node was cut off', () => {
  it('reaches the others after the connection is back, unless it is too old by then', async () => {
    const a = node('a');
    const kp = generateKeyPair();
    const alice = createAccount(a.db, 'individual', 1, 100, kp.publicKey).account.id;
    const bob = createAccount(a.db, 'individual', 1, 100).account.id;
    updateBalance(a.db, alice, 'earned_balance', 1000n * PRECISION);
    const pay = (memo: string, timestamp: number) => {
      const body = { from: alice, to: bob, amount: PRECISION.toString(), pointType: 'earned' as const, isInPerson: false, recipientIsHuman: false, memo };
      const signature = signTransactionPayload(body, timestamp, kp.privateKey, chainDomain(a.db));
      processTransaction(a.db, { ...body, amount: PRECISION, timestamp, signature }, { defer: true });
    };
    const now = Math.floor(Date.now() / 1000);
    pay('lunch', now);
    pay('from yesterday', now - 10);
    a.db.prepare("UPDATE transactions SET timestamp = ? WHERE memo = 'from yesterday'").run(now - TX_MAX_AGE_SEC - 60);
    a.node.resendWaiting(); // nobody there: nothing happens, and it counts as sent nowhere

    await until('a listens', () => a.node.getP2PPort() > 0);
    const b = node('b', [{ host: '127.0.0.1', port: a.node.getP2PPort() }]);
    const got: string[] = [];
    b.node.peerManager.on('transaction:received', (t: { memo: string }, _from: string, _key: string, relay?: () => void) => {
      got.push(t.memo);
      relay?.();
    });
    await until('they are connected', () => a.node.peerManager.getPeerCount() === 1 && b.node.peerManager.getPeerCount() === 1);
    a.node.resendWaiting();
    await until('the payment arrives', () => got.length > 0);
    a.node.resendWaiting(); // and again a minute later: the other node has it
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(got, ['lunch']);
  });
});
