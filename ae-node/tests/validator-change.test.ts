// The messages that put a computer on and off duty (core/consensus/
// validator-change.ts): who can make them, that they cannot be replayed or
// tampered with, the queue they wait in, and the API that takes them.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/api/server.js';
import type { SeatHost } from '../src/api/routes/seat.js';
import { computeBlockHash, computeMerkleRoot, getBlock, getLatestBlock } from '../src/core/block.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { DUTY_ANCHOR_MAX_AGE_BLOCKS, DUTY_COOLDOWN_BLOCKS, PRESENT_WINDOW_BLOCKS } from '../src/core/consensus/seats.js';
import {
  MAX_ENROLLMENTS_PER_BLOCK,
  MAX_VALIDATOR_CHANGES_PER_BLOCK,
  applyValidatorChange,
  computeValidatorChangesHash,
  drainValidatorChanges,
  enqueueValidatorChange,
  handoverWaiting,
  pendingValidatorChangeCount,
  removeAppliedValidatorChanges,
  signSeatConsent,
  signValidatorEnroll,
  validateValidatorChangeApplicable,
  validatorChangeShapeProblem,
  verifyValidatorChange,
  type ValidatorChange,
} from '../src/core/consensus/validator-change.js';
import { checkBlockContentIntegrity, checkBlockOperationSignatures } from '../src/network/block-validator.js';
import { PeerManager } from '../src/network/peer.js';
import { SeatNet, newComputer } from './helpers/seats.js';
import { buildPayload } from './helpers/lane-chain.js';

const verifies = (net: SeatNet, c: ValidatorChange, signer = net.nameOf(c.accountId)) =>
  verifyValidatorChange(c, net.person(signer).account.publicKey, chainDomain(net.db));
const problem = (net: SeatNet, c: ValidatorChange) =>
  validateValidatorChangeApplicable(net.db, c, getLatestBlock(net.db)!.timestamp + 10);

describe('signatures', () => {
  const net = new SeatNet({ people: ['bob', 'mallory'] });
  const enroll = net.enroll('bob');
  const on = net.duty('on', 'bob');

  it('what a computer and its owner sign verifies, also after a round trip through JSON', () => {
    assert.equal(verifies(net, enroll), true);
    assert.equal(verifies(net, on), true);
    assert.equal(verifies(net, net.duty('off', 'bob')), true);
    assert.equal(verifies(net, JSON.parse(JSON.stringify(enroll))), true);
  });

  it('any edit breaks it', () => {
    const other = newComputer();
    for (const [field, value] of Object.entries({
      accountId: net.person('mallory').accountId,
      nodePublicKey: other.publicKey,
      vrfPublicKey: other.vrf!.publicKey,
      timestamp: enroll.timestamp + 1,
      nodeSignature: enroll.nodeSignature.replace(/^../, (x) => (x === '00' ? '01' : '00')),
      vrfProof: net.enroll('mallory').vrfProof,
      signature: net.enroll('mallory').signature,
    })) {
      assert.equal(verifies(net, { ...enroll, [field]: value } as ValidatorChange, 'bob'), false, `enroll.${field}`);
    }
    for (const [field, value] of Object.entries({
      type: 'off',
      accountId: net.person('mallory').accountId,
      nodePublicKey: other.publicKey,
      seq: on.seq + 1,
      height: on.height + 1,
      blockHash: 'ab'.repeat(32),
      signature: net.duty('off', 'bob').signature,
    })) {
      assert.equal(verifies(net, { ...on, [field]: value } as ValidatorChange, 'bob'), false, `on.${field}`);
    }
  });

  it("nobody can enroll somebody else's computer, or put a computer on somebody else's account", () => {
    const bob = net.person('bob');
    const mallory = net.person('mallory');
    const domain = chainDomain(net.db);
    // The consent bob's computer gave is for bob's account alone.
    const { type: _t, accountId: _a, signature: _s, ...consent } = enroll;
    const stolen = signValidatorEnroll({ accountId: mallory.accountId, accountPrivateKey: mallory.account.privateKey, consent, domain });
    assert.equal(verifies(net, stolen, 'mallory'), false);
    // Mallory's computer agrees to be bob's, and Mallory signs: bob did not.
    const planted = net.enroll('bob', { computer: mallory.computer, accountOf: 'mallory' });
    assert.equal(verifies(net, planted, 'bob'), false);
    // Bob's public VRF key, seen on the chain, claimed with another node key: no proof without its secret.
    const claimed = signSeatConsent({
      accountId: mallory.accountId,
      node: mallory.computer,
      vrf: { publicKey: bob.computer.vrf!.publicKey, secretKey: mallory.computer.vrf!.secretKey },
      timestamp: 1,
      domain,
    });
    assert.equal(
      verifies(net, signValidatorEnroll({ accountId: mallory.accountId, accountPrivateKey: mallory.account.privateKey, consent: claimed, domain }), 'mallory'),
      false,
    );
  });

  it('a message for another network does not verify here', () => {
    const elsewhere = new SeatNet({ people: ['bob'] });
    assert.equal(verifyValidatorChange(enroll, net.person('bob').account.publicKey, chainDomain(elsewhere.db)), false);
    assert.equal(verifyValidatorChange(on, '', chainDomain(elsewhere.db)), false);
  });

  it('malformed input is refused with a reason, and never throws', () => {
    const bad: unknown[] = [
      null, undefined, 7, 'on', [], {},
      { ...on, type: 'register' },
      { ...on, extra: 1 },
      { ...enroll, stake: '5' },
      { ...on, seq: 1.5 }, { ...on, seq: 0 }, { ...on, seq: 2 ** 60 }, { ...on, height: -1 }, { ...on, height: '3' },
      { ...on, blockHash: 'AB'.repeat(32) },
      { ...on, nodePublicKey: on.nodePublicKey.toUpperCase() },
      { ...on, accountId: 'bob' },
      { ...on, signature: 'x'.repeat(9000) },
      { ...enroll, vrfPublicKey: '00'.repeat(32) },
      { ...enroll, vrfProof: 'ab' },
      { ...enroll, timestamp: -1 },
      { ...enroll, nodeSignature: undefined },
    ];
    for (const c of bad) {
      assert.equal(typeof validatorChangeShapeProblem(c), 'string', JSON.stringify(c)?.slice(0, 80));
      assert.equal(verifyValidatorChange(c as ValidatorChange, net.person('bob').account.publicKey, chainDomain(net.db)), false);
    }
  });
});

describe('applying', () => {
  it('an enrollment changes no points and puts nobody on duty', () => {
    const net = new SeatNet({ people: ['bob'] });
    const accounts = () => net.db.prepare('SELECT id, earned_balance, locked_balance FROM accounts ORDER BY id').all();
    const before = accounts();
    net.block({ changes: [net.enroll('bob')] });
    assert.deepEqual(accounts(), before);
    assert.deepEqual([net.voters(), net.standby()], [['founder'], []]);
    assert.equal(net.seat('bob').nodePublicKey, net.person('bob').computer.publicKey);
  });

  it('an on or off message works once: not again, not out of order, not from another computer, not on another chain of blocks', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    net.block({ changes: [net.enroll('bob')] });
    const on = net.duty('on', 'bob');
    const older = net.duty('off', 'bob', { seq: on.seq - 1 || 1 });
    assert.equal(problem(net, on), null);
    net.block({ changes: [on] });
    assert.match(problem(net, on)!, /newer message/);
    assert.match(problem(net, { ...older, seq: 1 })!, /newer message/);
    assert.match(problem(net, net.duty('off', 'bob', { computer: newComputer() }))!, /Another computer/);
    assert.match(problem(net, net.duty('on', 'carol'))!, /No computer is enrolled/);
    assert.match(problem(net, net.duty('off', 'bob', { blockHash: 'ab'.repeat(32) }))!, /another hash/);
    // Skipped in a block, the same on every node (net.block compares them).
    const before = net.seat('bob');
    net.block({ changes: [on, net.duty('off', 'bob', { blockHash: 'ab'.repeat(32) })] });
    assert.deepEqual({ ...net.seat('bob') }, { ...before });
  });

  it('a message that names a block too old, or one not there yet, does nothing', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ changes: [net.enroll('bob')] });
    const on = net.duty('on', 'bob');
    net.blocks(DUTY_ANCHOR_MAX_AGE_BLOCKS - 1);
    assert.equal(problem(net, on), null);
    net.block();
    assert.match(problem(net, on)!, /not one of the last/);
    const anchor = getBlock(net.db, net.height)!;
    assert.match(problem(net, { ...net.duty('on', 'bob'), height: anchor.number + 1 })!, /not one of the last/);
  });

  it('after going off a computer stays off for a few blocks', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    net.block({ off: ['bob'] });
    for (let i = 1; i < DUTY_COOLDOWN_BLOCKS; i++) {
      assert.match(problem(net, net.duty('on', 'bob'))!, /can come back from block/);
      net.block();
    }
    assert.equal(problem(net, net.duty('on', 'bob')), null);
  });

  it('moving to a new computer: at once while the old one is off, and not under a running vote', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    const laptop = newComputer();
    assert.match(problem(net, net.enroll('bob', { computer: laptop }))!, /Shut that one down first/);
    net.block({ off: ['bob'] });
    net.block({ changes: [net.enroll('bob', { computer: laptop })] });
    assert.equal(net.seat('bob').nodePublicKey, laptop.publicKey);
    net.blocks(DUTY_COOLDOWN_BLOCKS);
    assert.match(problem(net, net.duty('on', 'bob'))!, /Another computer/, 'the old computer no longer speaks for bob');
    assert.equal(problem(net, net.duty('on', 'bob', { computer: laptop })), null);
  });

  it('a computer handed to somebody else leaves its old owner; one that votes has to go off first', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    net.bringOn('bob');
    net.block({ off: ['founder'] }); // bob votes now
    const bobs = net.person('bob').computer;
    assert.match(problem(net, net.enroll('carol', { computer: bobs }))!, /keeping the record for another account/);
    net.bringOn('carol');
    net.block({ off: ['bob'] });
    net.blocks(1);
    const founders = net.person('founder').computer;
    net.block({ changes: [net.enroll('bob', { computer: founders, timestamp: getLatestBlock(net.db)!.timestamp + 5 })] });
    assert.equal(net.seat('founder'), null, 'the founder no longer has a computer');
    assert.equal(net.seat('bob').nodePublicKey, founders.publicKey);
  });

  it('an old enrollment cannot be replayed over a newer one', () => {
    const net = new SeatNet({ people: ['bob'] });
    const first = net.enroll('bob');
    net.block({ changes: [first] });
    net.block({ changes: [net.enroll('bob', { computer: newComputer() })] });
    const now = net.seat('bob').nodePublicKey;
    assert.equal(typeof problem(net, first), 'string');
    net.block({ changes: [first] });
    assert.equal(net.seat('bob').nodePublicKey, now);
  });

  it('enroll and on in one block work together', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ changes: [net.enroll('bob'), net.duty('on', 'bob')] });
    assert.deepEqual(net.standby(), ['bob']);
  });
});

describe('the block commits to the messages it carries', () => {
  const net = new SeatNet({ people: ['bob', 'carol'] });
  const changes = [net.enroll('bob'), net.enroll('carol')];

  it('content, signatures and order are all in the hash', () => {
    const hash = computeValidatorChangesHash(changes);
    assert.notEqual(computeValidatorChangesHash([changes[1], changes[0]]), hash);
    assert.notEqual(computeValidatorChangesHash([changes[0]]), hash);
    assert.notEqual(computeValidatorChangesHash([changes[0], { ...changes[1], signature: changes[0].signature }]), hash);
    assert.notEqual(computeValidatorChangesHash([changes[0], { ...changes[1], vrfProof: changes[0].vrfProof }]), hash);
    assert.equal(computeValidatorChangesHash(JSON.parse(JSON.stringify(changes))), hash);
    const block = (h: string | null) => computeBlockHash(1, '0'.repeat(64), 1, computeMerkleRoot([]), 1, null, h);
    assert.notEqual(block(hash), block(null));
  });

  it('a block whose messages were swapped, dropped or reordered is refused', () => {
    const payload = buildPayload(net.db, { validatorChanges: changes });
    assert.equal(checkBlockContentIntegrity(payload).valid, true);
    assert.equal(checkBlockOperationSignatures(net.db, payload).valid, true);
    for (const edited of [[changes[1], changes[0]], [changes[0]], [], [changes[0], net.enroll('carol', { timestamp: 5 })]]) {
      assert.equal(checkBlockContentIntegrity({ ...payload, validatorChanges: edited }).valid, false);
    }
  });

  it('a block with a forged or malformed message, or too many, is refused', () => {
    const check = (list: unknown) => checkBlockOperationSignatures(net.db, { ...buildPayload(net.db), validatorChanges: list } as never);
    assert.equal(check(changes).valid, true);
    assert.match(check([{ ...changes[0], timestamp: 3 }]).error!, /signature/);
    assert.match(check([{ ...net.duty('on', 'bob'), extra: 1 }]).error!, /malformed/);
    assert.match(check([net.duty('on', 'bob', { accountId: 'ab'.repeat(20) })]).error!, /not a known account/);
    assert.match(check('nothing').error!, /must be an array/);
    assert.match(check([null]).error!, /not a signed operation/);
    const many = (n: number, c: ValidatorChange) => Array.from({ length: n + 1 }, () => c);
    assert.match(check(many(MAX_VALIDATOR_CHANGES_PER_BLOCK, net.duty('on', 'bob'))).error!, /more than 100/);
    assert.match(check(many(MAX_ENROLLMENTS_PER_BLOCK, net.enroll('bob'))).error!, /enrollments, more than 10/);
  });
});

describe('moving to another computer', () => {
  it('the new one counts its messages from the start, and the old one is off', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    net.blocks(PRESENT_WINDOW_BLOCKS);
    net.block({ changes: [net.duty('on', 'bob', { seq: Number.MAX_SAFE_INTEGER })] });
    assert.equal(net.seat('bob').dutySeq, Number.MAX_SAFE_INTEGER);
    const computer = newComputer();
    net.block({ changes: [net.enroll('bob', { computer })] });
    assert.deepEqual([net.seat('bob').dutySeq, net.seat('bob').offHeight], [0, net.height]);
    net.blocks(DUTY_COOLDOWN_BLOCKS);
    net.block({ changes: [net.duty('on', 'bob', { computer, seq: 1 })] });
    assert.deepEqual(net.standby(), ['bob']);
  });
});

describe('the queue', () => {
  it('holds one enrollment per account, whichever computers it names', () => {
    const net = new SeatNet({ people: ['bob'] });
    const at = getLatestBlock(net.db)!.timestamp;
    const first = net.enroll('bob', { computer: newComputer(), timestamp: at + 5 });
    assert.equal(enqueueValidatorChange(net.db, first), true);
    assert.equal(enqueueValidatorChange(net.db, net.enroll('bob', { computer: newComputer(), timestamp: at + 5 })), false);
    assert.equal(enqueueValidatorChange(net.db, net.enroll('bob', { computer: newComputer(), timestamp: at + 6 })), true);
    assert.equal(pendingValidatorChangeCount(net.db), 1);
  });

  it('holds one enrollment and one on/off message per computer; a newer one replaces the older', () => {
    const net = new SeatNet({ people: ['bob'] });
    const enroll = net.enroll('bob');
    assert.equal(enqueueValidatorChange(net.db, enroll), true);
    assert.equal(enqueueValidatorChange(net.db, enroll), false, 'a repeat is not passed on again');
    const on = net.duty('on', 'bob');
    const off = net.duty('off', 'bob');
    assert.equal(enqueueValidatorChange(net.db, on), true);
    assert.equal(enqueueValidatorChange(net.db, off), true);
    assert.equal(enqueueValidatorChange(net.db, on), false, 'the older one after the newer');
    assert.equal(pendingValidatorChangeCount(net.db), 2);
  });

  it('a block takes what applies now; the rest waits or is dropped', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave'] });
    const now = Math.floor(Date.now() / 1000);
    const on = net.duty('on', 'bob');
    const enroll = net.enroll('bob', { timestamp: now });
    const early = net.duty('on', 'carol'); // carol's enrollment has not come yet
    for (const c of [on, early, enroll]) enqueueValidatorChange(net.db, c, 'peer');
    assert.deepEqual(drainValidatorChanges(net.db), [enroll], 'bob can come on once the chain knows his computer');
    assert.equal(pendingValidatorChangeCount(net.db), 3, 'looking does not take them out');
    net.block({ changes: [enroll], timestamp: now });
    assert.equal(removeAppliedValidatorChanges(net.db, [enroll]), 1);
    assert.deepEqual(drainValidatorChanges(net.db), [on]);
    net.block({ changes: [on], timestamp: now + 1 });
    net.blocks(DUTY_ANCHOR_MAX_AGE_BLOCKS + 1);
    drainValidatorChanges(net.db);
    assert.equal(pendingValidatorChangeCount(net.db), 0, 'too old now');
  });

  it('a flood of enrollments does not keep anyone from going off or coming on', () => {
    const many = Array.from({ length: MAX_ENROLLMENTS_PER_BLOCK + 5 }, (_, i) => `miner-${i}`);
    const net = new SeatNet({ people: ['bob', ...many], nodes: 1 });
    const now = Math.floor(Date.now() / 1000);
    net.block({ changes: [net.enroll('bob', { timestamp: now })], timestamp: now });
    for (const name of many) enqueueValidatorChange(net.db, net.enroll(name, { timestamp: now }), 'peer');
    const on = net.duty('on', 'bob');
    const off = net.duty('off', 'founder');
    enqueueValidatorChange(net.db, on, 'peer');
    enqueueValidatorChange(net.db, off, 'peer');
    const taken = drainValidatorChanges(net.db);
    assert.deepEqual(taken.slice(0, 2), [off, on]);
    assert.equal(taken.length, 2 + MAX_ENROLLMENTS_PER_BLOCK);
    assert.equal(pendingValidatorChangeCount(net.db), many.length + 2, 'the rest waits for the next block');
    net.block({ changes: taken, timestamp: now + 10 });
    assert.deepEqual(net.voters(), ['bob']);
  });

  it('checking in every block is refused: nobody can fill the lane with it', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    const problem = () => validateValidatorChangeApplicable(net.db, net.duty('on', 'bob'));
    assert.match(problem()!, /checked in just now/);
    net.blocks(PRESENT_WINDOW_BLOCKS - 2);
    assert.equal(problem(), null);
  });

  it('what a committed block carried leaves the queue, whatever the order of its JSON', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    const a = net.enroll('bob');
    const b = net.enroll('carol');
    enqueueValidatorChange(net.db, a);
    enqueueValidatorChange(net.db, b);
    const shuffled = Object.fromEntries(Object.entries(a).reverse()) as unknown as ValidatorChange;
    assert.equal(removeAppliedValidatorChanges(net.db, [shuffled]), 1);
    assert.equal(removeAppliedValidatorChanges(net.db, [shuffled]), 0);
    assert.equal(pendingValidatorChangeCount(net.db), 1);
  });

  it('one peer cannot fill it, and this computer\'s own message always gets in', () => {
    const net = new SeatNet({ people: ['bob'], nodes: 1 });
    const enroll = net.enroll('bob', { timestamp: Math.floor(Date.now() / 1000) });
    const insert = net.db.prepare('INSERT INTO pending_validator_changes (account_id, change_json, created_at, source) VALUES (?, ?, 0, ?)');
    for (let i = 0; i < 500; i++) insert.run(`x${i}`, '{}', 'peer-1');
    assert.equal(enqueueValidatorChange(net.db, enroll, 'peer-1'), false);
    assert.equal(enqueueValidatorChange(net.db, enroll, 'peer-2'), true);
    for (let i = 0; i < 1500; i++) insert.run(`y${i}`, '{}', `peer-${3 + (i % 4)}`);
    assert.equal(enqueueValidatorChange(net.db, net.duty('on', 'bob'), 'peer-9'), false);
    assert.equal(enqueueValidatorChange(net.db, net.duty('on', 'bob')), true);
    const off = net.duty('off', 'founder');
    assert.equal(enqueueValidatorChange(net.db, off), true);
    assert.deepEqual(drainValidatorChanges(net.db), [off, enroll]);
  });

  it('a running node takes them from the queue into a block', async () => {
    const net = new SeatNet({ people: ['bob'], nodes: 1 });
    const founder = net.person('founder');
    const now = Math.floor(Date.now() / 1000);
    enqueueValidatorChange(net.db, net.enroll('bob', { timestamp: now }));
    const producer = new BftBlockProducer({
      db: net.db,
      peerManager: new PeerManager(founder.computer, founder.accountId, 'test'),
      validatorSet: new SqliteValidatorSet(net.db),
      localValidator: {
        accountId: founder.accountId,
        publicKey: founder.computer.publicKey,
        secretKey: founder.computer.secretKey,
        vrfSecretKey: founder.computer.vrf!.secretKey,
      },
      day: 1,
      pendingValidatorChanges: () => drainValidatorChanges(net.db),
      onValidatorChangesApplied: (changes) => void removeAppliedValidatorChanges(net.db, changes),
    });
    producer.start();
    try {
      const until = Date.now() + 5000;
      while (net.seat('bob') === null && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      assert.equal(net.seat('bob')?.nodePublicKey, net.person('bob').computer.publicKey);
      assert.equal(pendingValidatorChangeCount(net.db), 0);
    } finally {
      producer.stop();
    }
  });
});

describe('a computer that is being shut down does not wait out the pause between blocks', () => {
  it('hurries for a voter that asks to go, for the one that can take over, and for the block after', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    net.blocks(PRESENT_WINDOW_BLOCKS + 1);
    assert.equal(handoverWaiting(net.db), false);
    enqueueValidatorChange(net.db, net.duty('on', 'bob'));
    assert.equal(handoverWaiting(net.db), false, 'an ordinary check-in hurries nobody');
    const off = net.duty('off', 'founder');
    enqueueValidatorChange(net.db, off);
    assert.equal(handoverWaiting(net.db), true);
    net.block({ changes: [off] }); // bob was not heard from just now, so the founder stays for the moment
    removeAppliedValidatorChanges(net.db, [off]);
    assert.deepEqual(net.voters(), ['founder']);
    assert.equal(handoverWaiting(net.db), true, "bob's check-in is what it waits for");
    const on = drainValidatorChanges(net.db);
    net.block({ changes: on });
    removeAppliedValidatorChanges(net.db, on);
    assert.deepEqual(net.voters(), ['bob']);
    assert.equal(handoverWaiting(net.db), true, 'one more, to show the founder that bob carries on');
    net.block();
    assert.equal(handoverWaiting(net.db), false);
  });

  it('a message nobody can use does not hurry anybody', () => {
    const net = new SeatNet({ people: ['bob'] });
    enqueueValidatorChange(net.db, net.duty('off', 'founder', { blockHash: 'ab'.repeat(32) }));
    enqueueValidatorChange(net.db, net.duty('off', 'bob'));
    assert.equal(handoverWaiting(net.db), false);
  });
});

// ─── The API ──────────────────────────────────────────────────────────────

const servers: Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

async function serve(db: DatabaseSync, opts: { seat?: SeatHost; corsOrigins?: string[]; broadcast?: (c: ValidatorChange) => void } = {}) {
  const app = createApp(db, { validatorChangeBroadcaster: opts.broadcast, seat: opts.seat, corsOrigins: opts.corsOrigins });
  const server = await new Promise<Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  return async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? { headers } : { headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as { data?: any; meta?: any; error?: { code: string; message: string } };
    return { status: res.status, ...json };
  };
}

describe('the API', () => {
  it('takes an enrollment, queues it and passes it on once', async () => {
    const net = new SeatNet({ people: ['bob'] });
    const sent: ValidatorChange[] = [];
    const call = await serve(net.db, { broadcast: (c) => sent.push(c) });
    const now = Math.floor(Date.now() / 1000);
    const change = net.enroll('bob', { timestamp: now });
    for (let i = 0; i < 2; i++) assert.equal((await call('/validators/enroll', { change })).status, 200);
    assert.equal(sent.length, 1);
    assert.equal(pendingValidatorChangeCount(net.db), 1);
    assert.equal(net.seat('bob'), null, 'nothing changes before a block carries it');
  });

  it('refuses what is malformed, unsigned, unknown or pointless, with a reason', async () => {
    const net = new SeatNet({ people: ['bob'] });
    const call = await serve(net.db);
    const now = Math.floor(Date.now() / 1000);
    const change = net.enroll('bob', { timestamp: now });
    const expect = async (body: unknown, status: number, code: string) => {
      const r = await call('/validators/enroll', body);
      assert.deepEqual([r.status, r.error?.code], [status, code]);
    };
    await expect({}, 400, 'INVALID_CHANGE');
    await expect({ change: 5 }, 400, 'INVALID_CHANGE');
    await expect({ change: net.duty('on', 'founder') }, 400, 'INVALID_CHANGE');
    await expect({ change: { ...change, timestamp: now - 1 } }, 401, 'INVALID_SIGNATURE');
    await expect({ change: { ...change, accountId: 'ab'.repeat(20) } }, 404, 'ACCOUNT_NOT_FOUND');
    const founderAgain = net.enroll('founder', { timestamp: now });
    await expect({ change: founderAgain }, 409, 'CHANGE_NOT_APPLICABLE');
    assert.equal(pendingValidatorChangeCount(net.db), 0);
  });

  it('lists the computers on duty, and one person\'s', async () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    net.bringOn('bob');
    net.block({ changes: [net.enroll('carol')] });
    const call = await serve(net.db);
    const all = await call('/validators');
    assert.deepEqual(all.data.map((s: { accountId: string; duty: string }) => [net.nameOf(s.accountId), s.duty]).sort(), [['bob', 'standby'], ['founder', 'voting']]);
    assert.deepEqual([all.meta.voting, all.meta.needed], [1, 1]);
    assert.equal((await call(`/validators/${net.person('carol').accountId}`)).data.duty, 'off');
    assert.equal((await call('/validators/nobody')).status, 404);
  });

  it("gives this computer's agreement to a program on this computer only", async () => {
    const net = new SeatNet({ people: ['bob'] });
    const bob = net.person('bob');
    const host: SeatHost = {
      status: () => null,
      consent: (accountId) =>
        signSeatConsent({ accountId, node: bob.computer, vrf: bob.computer.vrf!, timestamp: Math.floor(Date.now() / 1000), domain: chainDomain(net.db) }),
    };
    const call = await serve(net.db, { seat: host });
    const r = await call('/node/seat/consent', { accountId: bob.accountId });
    assert.equal(r.status, 200);
    const change = signValidatorEnroll({ accountId: bob.accountId, accountPrivateKey: bob.account.privateKey, consent: r.data, domain: chainDomain(net.db) });
    assert.equal((await call('/validators/enroll', { change })).status, 200);
    // Through a proxy or a tunnel it is somebody else asking.
    // So is a web page, even on a node that lets every page read.
    const page = (origin: string) => call('/node/seat/consent', { accountId: bob.accountId }, { Origin: origin });
    assert.equal((await page('http://localhost:5174')).status, 200);
    assert.equal((await page('https://evil.example')).status, 403);
    const open = await serve(net.db, { seat: host, corsOrigins: ['*'] });
    const fromPage = await open('/node/seat/consent', { accountId: bob.accountId }, { Origin: 'https://evil.example' });
    assert.deepEqual([fromPage.status, fromPage.error?.code], [403, 'SEAT_LOCAL_ONLY']);
    const far = await call('/node/seat/consent', { accountId: bob.accountId }, { 'X-Forwarded-For': '203.0.113.9' });
    assert.deepEqual([far.status, far.error?.code], [403, 'SEAT_LOCAL_ONLY']);
    assert.equal((await call('/node/seat/consent', { accountId: 'bob' })).status, 400);
    assert.equal((await call('/node/seat')).status, 503, 'still starting');
  });
});

describe('determinism', () => {
  it('applying the same message on two copies gives the same rows', () => {
    const net = new SeatNet({ people: ['bob'], nodes: 3 });
    const change = net.enroll('bob');
    const ts = getLatestBlock(net.db)!.timestamp + 10;
    for (const db of net.dbs) assert.equal(applyValidatorChange(db, change, ts, 1), true);
    const rows = net.dbs.map((db) => JSON.stringify(db.prepare('SELECT * FROM validators ORDER BY account_id').all()));
    assert.equal(new Set(rows).size, 1);
  });
});
