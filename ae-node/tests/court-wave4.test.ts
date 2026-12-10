// Wave 4 court fixes, from two adversarial reviews of the on-chain court.
// Each describe block is one finding; each test fails without its fix.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { computeCourtOperationsHash, type CourtOpFile } from '../src/court/court-operation.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { makeCourtNetwork, openCourtNode, buildCourtPayload, applyCourtPayload, commitCourt, type CourtNetwork } from './helpers/court-chain.js';

function fileWithFiles(net: CourtNetwork, db: DatabaseSync): CourtOpFile {
  return net.sign(db, 'alice', {
    type: 'court_file',
    defendantId: net.actor('bob').accountId,
    caseType: 'not_human',
    counterpartId: '',
    stakePercent: 10,
    text: 'Two files attached.',
    attachments: [
      { name: 'photo.jpg', hash: 'ab'.repeat(32) },
      { name: 'call.txt', hash: 'cd'.repeat(32) },
    ],
  } as never) as CourtOpFile;
}

describe('1. stored court JSON is canonical (no state-root split on key order)', () => {
  it('two copies of a block whose file objects list keys in a different order leave the same state', () => {
    const net = makeCourtNetwork();
    const a = openCourtNode(net);
    const b = openCourtNode(net);
    const op = fileWithFiles(net, a);
    const payload = buildCourtPayload(a, { court: [op] });

    // The same block with each file written {hash, name}: same signature bytes,
    // same lane hash, same block hash, so both copies pass every check.
    const swapped = structuredClone(payload);
    const swappedOp = swapped.courtOperations![0] as CourtOpFile;
    swappedOp.attachments = swappedOp.attachments.map((f) => ({ hash: f.hash, name: f.name }) as never);
    assert.deepEqual(Object.keys(swappedOp.attachments[0]), ['hash', 'name']);
    assert.equal(computeCourtOperationsHash(swapped.courtOperations!), computeCourtOperationsHash(payload.courtOperations!));
    assert.equal(swapped.hash, payload.hash);

    applyCourtPayload(a, payload);
    applyCourtPayload(b, swapped);
    const stored = (db: DatabaseSync) => (db.prepare('SELECT attachments FROM court_arguments').get() as { attachments: string }).attachments;
    assert.equal(stored(a), stored(b));
    assert.equal(stored(a), JSON.stringify([{ name: 'photo.jpg', hash: 'ab'.repeat(32) }, { name: 'call.txt', hash: 'cd'.repeat(32) }]));
    assert.equal(computeStateRoot(a), computeStateRoot(b));
    // And the chain goes on: the next block (carrying A's root) applies on B.
    commitCourt([a, b]);
  });
});
