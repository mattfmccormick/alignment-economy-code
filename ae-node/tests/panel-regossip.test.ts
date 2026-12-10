// Review (panel) operations a validator refused while a relay's share was
// full are offered again (wave 5 leftovers, item 8).
//
// A validator takes at most MAX_PENDING_PANEL_CREATES_PER_PEER requests from
// any one neighbour. A busy honest relay's requests past that were refused
// there and nothing ever offered them again: unlike account registrations,
// queued panel ops had no re-check. Now a once-a-minute re-check
// (maintainPanelOperationQueue, wired into the runner's queue timer) drops
// ops that can no longer apply and sends the quiet ones to peers again, this
// node's own users' first, a few dozen at a time. The share itself stays
// keyed on the neighbour (panelQueueProblem says why).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { createAccount } from '../src/core/account.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import {
  enqueuePanelOperation,
  maintainPanelOperationQueue,
  removeAppliedPanelOperations,
  signPanelCreate,
  MAX_PENDING_PANEL_CREATES_PER_PEER,
  PANEL_REGOSSIP_EVERY_SEC,
  PANEL_REGOSSIP_PER_CHECK,
  type PanelOperation,
} from '../src/verification/panel-operation.js';
import { PANEL_OP_MAX_AGE_SEC } from '../src/verification/evidence-files.js';
import { AENode } from '../src/network/node.js';
import { AENodeRunner } from '../src/node/runner.js';
import { loadConfig } from '../src/node/config.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';

interface Person {
  id: string;
  pub: string;
  priv: string;
}

function person(...dbs: DatabaseSync[]): Person {
  const kp = generateKeyPair();
  for (const db of dbs) createAccount(db, 'individual', 1, 0, kp.publicKey);
  return { id: deriveAccountId(kp.publicKey), pub: kp.publicKey, priv: kp.privateKey };
}

function request(db: DatabaseSync, p: Person, timestamp: number): PanelOperation {
  return signPanelCreate({ domain: chainDomain(db), accountId: p.id, timestamp, accountPrivateKey: p.priv });
}

function queued(db: DatabaseSync, accountId?: string): number {
  const row = (
    accountId === undefined
      ? db.prepare('SELECT COUNT(*) AS n FROM pending_panel_operations').get()
      : db.prepare('SELECT COUNT(*) AS n FROM pending_panel_operations WHERE account_id = ?').get(accountId)
  ) as { n: number };
  return Number(row.n);
}

describe('the panel queue re-check', () => {
  it("sends quiet ops again, this node's own users' first, a limited number at a time", () => {
    const { db } = freshValidatorDb(makeValidator('validator-1'));
    const now = Math.floor(Date.now() / 1000);
    const [fromPeerOld, own, fromPeerNew] = [person(db), person(db), person(db)];
    enqueuePanelOperation(db, request(db, fromPeerOld, now), `peer:${'aa'.repeat(32)}`);
    enqueuePanelOperation(db, request(db, own, now), 'local');
    enqueuePanelOperation(db, request(db, fromPeerNew, now), `peer:${'bb'.repeat(32)}`);

    assert.deepEqual(maintainPanelOperationQueue(db, now), { dropped: 0, resend: [] }, 'just queued (and sent): nothing to do');

    const later = now + PANEL_REGOSSIP_EVERY_SEC + 5;
    const first = maintainPanelOperationQueue(db, later, 2);
    assert.deepEqual(
      first.resend.map((op) => op.accountId),
      [own.id, fromPeerOld.id],
      'own users first, then the oldest',
    );
    assert.deepEqual(
      maintainPanelOperationQueue(db, later + 1, 2).resend.map((op) => op.accountId),
      [fromPeerNew.id],
      'the ones just sent wait their turn',
    );
    assert.equal(maintainPanelOperationQueue(db, later + PANEL_REGOSSIP_EVERY_SEC + 1).resend.length, 3, 'a minute on, all again');
    assert.ok(PANEL_REGOSSIP_PER_CHECK > 0 && PANEL_REGOSSIP_PER_CHECK <= 200, 'paced well under the gossip rate limit');
  });

  it('drops ops that can no longer apply, and rows it cannot read', () => {
    const { db } = freshValidatorDb(makeValidator('validator-1'));
    const now = Math.floor(Date.now() / 1000);
    const a = person(db);
    const b = person(db);
    enqueuePanelOperation(db, request(db, a, now));
    enqueuePanelOperation(db, request(db, b, now));
    db.prepare("INSERT INTO pending_panel_operations (account_id, op_json, created_at) VALUES ('x', '{', 0)").run();

    // b's review opens on chain: its queued request can never apply now.
    applyBlockOperations(db, { panelOperations: [request(db, b, now - 10)] }, now, 2);
    const r = maintainPanelOperationQueue(db, now);
    assert.equal(r.dropped, 2, "b's request and the unreadable row");
    assert.equal(queued(db), 1);
    assert.equal(queued(db, a.id), 1);

    assert.equal(maintainPanelOperationQueue(db, now + PANEL_OP_MAX_AGE_SEC + 1).dropped, 1, 'signed more than a day ago');
    assert.equal(queued(db), 0);
  });
});

describe("a busy relay's requests past its share at a validator", () => {
  it('are offered again by the relay and taken once the validator has room', () => {
    const v = makeValidator('validator-1');
    const validatorChain = freshValidatorDb(v);
    const relay = freshValidatorDb(v, validatorChain.db); // the same chain, the relay's own copy
    const validatorNode = new AENode(validatorChain.db, {
      nodeId: 'validator-1',
      genesisHash: 'g',
      networkId: 'ae-test',
      p2pPort: 0,
      identity: makeValidator('observer').identity,
      validatorSet: validatorChain.set,
    });
    const relayKey = 'cd'.repeat(32);
    const fromRelay = (op: PanelOperation) =>
      validatorNode.peerManager.emit('panel_op:received', op, 'relay', relayKey, () => {});

    const now = Math.floor(Date.now() / 1000);
    const people = Array.from({ length: MAX_PENDING_PANEL_CREATES_PER_PEER + 1 }, () =>
      person(validatorChain.db, relay.db),
    );
    const ops = people.map((p) => request(relay.db, p, now));
    for (const op of ops) enqueuePanelOperation(relay.db, op, 'local'); // the relay's own users
    for (const op of ops) fromRelay(op); // sent when they were queued
    const last = people[people.length - 1];
    assert.equal(queued(validatorChain.db), MAX_PENDING_PANEL_CREATES_PER_PEER);
    assert.equal(queued(validatorChain.db, last.id), 0, 'the one past the share was refused');

    // Ten go into a block; both copies of the chain apply it.
    const block = ops.slice(0, 10);
    applyBlockOperations(validatorChain.db, { panelOperations: block }, now + 1, 2);
    applyBlockOperations(relay.db, { panelOperations: block }, now + 1, 2);
    removeAppliedPanelOperations(validatorChain.db, block);

    // The relay's re-checks, a minute apart, offer the rest again.
    let dropped = 0;
    for (let i = 1; i <= 6 && queued(validatorChain.db, last.id) === 0; i++) {
      const r = maintainPanelOperationQueue(relay.db, now + i * (PANEL_REGOSSIP_EVERY_SEC + 1));
      dropped += r.dropped;
      for (const op of r.resend) fromRelay(op);
    }
    assert.equal(dropped, 10, 'the relay dropped the ten now open on chain');
    assert.equal(queued(validatorChain.db, last.id), 1, 'the refused request reached the validator');
    assert.equal(queued(validatorChain.db), MAX_PENDING_PANEL_CREATES_PER_PEER - 10 + 1);
  });
});

describe('the runner', () => {
  it("the once-a-minute queue timer also re-sends the panel queue's quiet ops", () => {
    const { db } = freshValidatorDb(makeValidator('validator-1'));
    const now = Math.floor(Date.now() / 1000);
    const a = person(db);
    const op = request(db, a, now);
    enqueuePanelOperation(db, op);
    db.prepare('UPDATE pending_panel_operations SET created_at = ?').run(now - PANEL_REGOSSIP_EVERY_SEC - 5);

    const sent: PanelOperation[] = [];
    const runner = new AENodeRunner(loadConfig('/nonexistent.json'));
    Object.assign(runner, {
      db,
      p2pNode: { broadcastPanelOp: (o: PanelOperation) => sent.push(o), broadcastAccount: () => {} },
    });
    (runner as unknown as { checkLocalQueues(): void }).checkLocalQueues();
    assert.deepEqual(sent, [op]);
  });
});
