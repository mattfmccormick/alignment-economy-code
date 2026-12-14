// What computers said about keeping the record (a block's validatorChanges)
// travels and is stored with the block, so that a node that catches up later
// replays it and knows who voted at every height. (A node catching up past such
// blocks, over the network: any-computer-off.e2e.ts.)

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blockStore, createBlock, getLatestBlock } from '../src/core/block.js';
import { signDuty } from '../src/core/consensus/validator-change.js';
import { payloadToBlock, type IncomingBlockPayload } from '../src/network/block-validator.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';

const computer = makeValidator('validator-1');
const change = signDuty({
  type: 'off',
  accountId: 'a'.repeat(40),
  nodePublicKey: computer.identity.publicKey,
  nodeSecretKey: computer.identity.secretKey,
  seq: 1,
  height: 1,
  blockHash: 'ab'.repeat(32),
});

function payload(over: Partial<IncomingBlockPayload>): IncomingBlockPayload {
  return {
    number: 1,
    day: 1,
    timestamp: 1_714_838_500,
    previousHash: '0'.repeat(64),
    hash: 'aa'.repeat(32),
    merkleRoot: 'bb'.repeat(32),
    transactionCount: 0,
    rebaseEvent: null,
    ...over,
  };
}

describe('validator changes are stored with their block', () => {
  it('a block that carries one reads back with it, and one without reads back as null', () => {
    const { db } = freshValidatorDb(computer);
    const store = blockStore(db);
    const block = payloadToBlock(payload({ previousHash: getLatestBlock(db)!.hash, validatorChanges: [change] }));
    store.insert(block, false);
    assert.deepEqual(store.findByNumber(1)!.validatorChanges, [change]);

    const other = freshValidatorDb(computer).db;
    createBlock(other, 1, []);
    assert.equal(blockStore(other).findByNumber(1)!.validatorChanges, null);
  });

  it('an empty or missing list in a payload is null in the block', () => {
    assert.equal(payloadToBlock(payload({})).validatorChanges, null);
    assert.equal(payloadToBlock(payload({ validatorChanges: [] })).validatorChanges, null);
  });
});
