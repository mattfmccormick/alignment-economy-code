// Chain-linkage assertion for tests that build blocks with createBlock.
//
// The old core/block.ts validateChain was never used in production (incoming
// blocks go through network/block-validator.ts) and only understood the
// first six hash fields, so it was deleted. Tests that build a local chain
// with createGenesisBlock / createBlock still want to know the result is a
// linked chain whose stored hashes match their contents; this checks that.
//
// createBlock builds blocks with no operation lanes, so the six header fields
// plus the parent state root (core/state-root.ts) are the full hash for every
// block it makes.

import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { getBlock, getLatestBlock, computeBlockHash } from '../../src/core/block.js';

export function assertChainLinked(db: DatabaseSync): void {
  const latest = getLatestBlock(db);
  assert.ok(latest, 'chain has no blocks');
  let prev = getBlock(db, 0);
  assert.ok(prev, 'chain has no genesis block');
  for (let n = 1; n <= latest.number; n++) {
    const block = getBlock(db, n);
    assert.ok(block, `block ${n} is missing`);
    assert.equal(block.previousHash, prev.hash, `block ${n} does not link to block ${n - 1}`);
    assert.equal(
      block.hash,
      computeBlockHash(
        block.number, block.previousHash, block.timestamp, block.merkleRoot, block.day, block.prevCommitCertHash,
        null, null, null, null, null, null, null, null, block.parentStateRoot ?? null,
      ),
      `block ${n} hash does not match its contents`,
    );
    prev = block;
  }
}
