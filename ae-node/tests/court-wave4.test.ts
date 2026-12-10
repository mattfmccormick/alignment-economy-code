// Wave 4 court fixes, from two adversarial reviews of the on-chain court.
// Each describe block is one finding; each test fails without its fix.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import {
  computeCourtOperationsHash,
  courtOpContentKey,
  courtQueueProblem,
  enqueueCourtOperation,
  pageCourtQueue,
  pendingCourtOperationCount,
  removeStaleCourtOperations,
  MAX_PENDING_COURT_OPS_PER_PEER,
  type CourtOperation,
  type CourtOpFile,
} from '../src/court/court-operation.js';
import { selectCourtOperationsForBlock } from '../src/court/admission.js';
import { getLatestBlock } from '../src/core/block.js';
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

describe('2. the court queue cannot be blocked at its head', () => {
  function junkArgue(net: CourtNetwork, db: DatabaseSync, who: string, i: number, timestamp?: number): CourtOperation {
    return net.sign(db, who, {
      type: 'court_argue', caseId: 'f'.repeat(39) + (i % 10).toString(), text: `post ${i}`, attachments: [], offers: [],
      ...(timestamp !== undefined ? { timestamp } : {}),
    } as never);
  }

  it('a live filing behind 250 dead operations still makes the next block, and the dead ones are deleted', () => {
    const net = makeCourtNetwork({ jurors: 13 });
    const db = openCourtNode(net);
    const ts = getLatestBlock(db)!.timestamp + 10;
    // 13 accounts x 20 (the per-account cap) dead operations, queued first.
    let queued = 0;
    for (let j = 1; j <= 13; j++) {
      for (let k = 0; k < 20 && queued < 250; k++, queued++) {
        assert.equal(enqueueCourtOperation(db, junkArgue(net, db, `juror-${j}`, queued), ts - 100), true);
      }
    }
    const live = fileWithFiles(net, db);
    assert.equal(enqueueCourtOperation(db, live, ts), true);
    const picked = selectCourtOperationsForBlock(db, ts);
    assert.deepEqual(picked.map((o) => o.signature), [live.signature]);
    assert.equal(pendingCourtOperationCount(db), 1, 'the dead operations are gone; the live one waits for its block');
  });

  it('staleness is judged by when an operation was signed, not when this node queued it', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const now = getLatestBlock(db)!.timestamp + 10;
    const old = junkArgue(net, db, 'juror-1', 1, now - 2 * 86_400);
    enqueueCourtOperation(db, old, now); // queued just now, signed two days ago
    removeStaleCourtOperations(db, now);
    assert.equal(pendingCourtOperationCount(db), 0);
  });

  it('peers get a capped share: per peer, and never the part of the queue kept for local users', () => {
    const net = makeCourtNetwork({ jurors: 11 });
    const db = openCourtNode(net);
    const now = getLatestBlock(db)!.timestamp + 10;
    let n = 0;
    for (let j = 1; j <= 10; j++) for (let k = 0; k < 20; k++) enqueueCourtOperation(db, junkArgue(net, db, `juror-${j}`, n++), now, 'peer:aa');
    assert.equal(pendingCourtOperationCount(db), MAX_PENDING_COURT_OPS_PER_PEER);
    const next = junkArgue(net, db, 'juror-11', n++);
    assert.match(String(courtQueueProblem(db, next, 'peer:aa')), /this peer already has/);
    assert.equal(courtQueueProblem(db, next, 'peer:bb'), null);
    assert.equal(courtQueueProblem(db, next, 'local'), null);
    // Local users first, then each peer in turn.
    enqueueCourtOperation(db, next, now, 'local');
    const order = pageCourtQueue(db, [], 3).map((r) => r.op!.signature);
    assert.equal(order[0], next.signature);
  });

  it('one operation is one queue row however its signature is written', () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const now = getLatestBlock(db)!.timestamp + 10;
    const op = junkArgue(net, db, 'juror-1', 1);
    assert.equal(enqueueCourtOperation(db, op, now), true);
    assert.equal(enqueueCourtOperation(db, { ...op, signature: op.signature + '00' }, now), false);
    assert.equal(courtOpContentKey(op), courtOpContentKey({ ...op, signature: 'ab' }));
  });
});
