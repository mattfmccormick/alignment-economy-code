// The node puts its computer on duty and takes it off without anyone typing a
// thing (node/seat-duty.ts). The rules it follows are tested in seats.test.ts,
// and whole nodes in any-computer-off.e2e.ts; here is what it says, and when.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CHECK_IN_EVERY_BLOCKS, IGNORED_AFTER_BLOCKS, SeatBusyError, SeatDuty, fallenBehind, type SeatDutyHost } from '../src/node/seat-duty.js';
import { getLatestBlock } from '../src/core/block.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { DUTY_COOLDOWN_BLOCKS, PRESENT_WINDOW_BLOCKS } from '../src/core/consensus/seats.js';
import { signValidatorEnroll, type ValidatorChange } from '../src/core/consensus/validator-change.js';
import { SeatNet, newComputer } from './helpers/seats.js';

/** Someone's computer, with the connections the test gives it. */
class Computer {
  peers = 1;
  behind = false;
  halted = false;
  /** Node key to the newest block that connected computer has. */
  heights = new Map<string, number>();
  said: ValidatorChange[] = [];
  hurried = 0;
  readonly duty: SeatDuty;

  constructor(
    readonly net: SeatNet,
    readonly name: string,
    identity = net.person(name).computer,
  ) {
    const host: SeatDutyHost = {
      peers: () => this.peers,
      behind: () => this.behind,
      hasBlock: (keys, height) => keys.some((k) => (this.heights.get(k) ?? 0) >= height),
      halted: () => this.halted,
      broadcast: (c) => this.said.push(c),
      hurry: () => this.hurried++,
    };
    this.duty = new SeatDuty(net.db, identity, host);
  }

  /** What it says now, taken out of its mouth. */
  says(): ValidatorChange[] {
    this.duty.tick();
    return this.said.splice(0);
  }

  get activity(): string {
    return this.duty.status().activity;
  }
}

describe('a computer goes on duty by itself', () => {
  it('not enrolled: says nothing; enrolled: goes on duty with the next block, and checks in from then on', () => {
    const net = new SeatNet({ people: ['bob'] });
    const bob = new Computer(net, 'bob');
    assert.equal(bob.activity, 'not-enrolled');
    assert.deepEqual(bob.says(), []);

    net.block({ changes: [net.enroll('bob')] });
    assert.equal(bob.activity, 'joining');
    const on = bob.says();
    assert.deepEqual(on.map((c) => c.type), ['on']);
    assert.equal(bob.hurried, 1, 'the pause between blocks is not waited out when someone waits for it');
    assert.deepEqual(bob.says(), [], 'said once, not every two seconds');

    net.block({ changes: on });
    assert.equal(bob.activity, 'standby');
    assert.deepEqual(net.standby(), ['bob']);
    net.blocks(CHECK_IN_EVERY_BLOCKS - 1);
    assert.deepEqual(bob.says(), [], 'no check-in before it is due');
    net.block();
    const checkIn = bob.says();
    assert.deepEqual(checkIn.map((c) => c.type), ['on']);
    net.block({ changes: checkIn });
    assert.equal(net.seat('bob').readyHeight, net.height);
  });

  it('waits while it catches up, while it is connected to nobody, and once it has stopped', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ changes: [net.enroll('bob')] });
    const bob = new Computer(net, 'bob');
    bob.behind = true;
    assert.equal(bob.activity, 'catching-up');
    assert.deepEqual(bob.says(), []);
    bob.behind = false;
    bob.peers = 0;
    assert.equal(bob.activity, 'alone');
    assert.deepEqual(bob.says(), []);
    bob.peers = 1;
    bob.halted = true;
    assert.equal(bob.activity, 'stopped');
    assert.deepEqual(bob.says(), []);
    bob.halted = false;
    assert.equal(bob.says().length, 1);
  });

  it('a clock that was ahead and is put back: its next message still counts', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ changes: [net.enroll('bob')] });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 3_600_000;
      assert.equal(new Computer(net, 'bob').says().length, 1); // waits here, and never gets into a block
    } finally {
      Date.now = realNow;
    }
    const on = new Computer(net, 'bob').says(); // started again, with the right time
    assert.equal(on.length, 1, 'a message numbered below the waiting one would be dropped everywhere');
    net.block({ changes: on });
    assert.deepEqual(net.standby(), ['bob']);
  });

  it('is behind only when its newest block is old: a stranger that claims a height cannot keep it off duty', () => {
    const at = { height: 100, blockIntervalMs: 10_000, syncing: false, claimed: [100, 1_000_000_000] };
    assert.equal(fallenBehind({ ...at, headAgeMs: 9_000 }), false);
    assert.equal(fallenBehind({ ...at, headAgeMs: 9_000, syncing: true }), false, 'nor by keeping it busy fetching');
    assert.equal(fallenBehind({ ...at, headAgeMs: 31_000 }), true);
    assert.equal(fallenBehind({ ...at, headAgeMs: 31_000, claimed: [100, 99] }), false, 'the whole network has paused');
    assert.equal(fallenBehind({ ...at, headAgeMs: 31_000, claimed: [], syncing: true }), true);
  });

  it('says why it may not: its owner is not verified, or no miner; and goes on duty once that is mended', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ changes: [net.enroll('bob')] });
    const bob = new Computer(net, 'bob');
    const id = net.person('bob').accountId;
    const score = (n: number) => net.dbs.forEach((db) => db.prepare('UPDATE accounts SET percent_human = ? WHERE id = ?').run(n, id));
    score(40);
    assert.equal(bob.activity, 'waiting');
    assert.match(bob.duty.status().reason!, /percent-human score is 40, and keeping the record takes 90/);
    assert.deepEqual(bob.says(), []);
    score(100);
    net.dbs.forEach((db) => db.prepare('UPDATE miners SET is_active = 0 WHERE account_id = ?').run(id));
    assert.match(bob.duty.status().reason!, /register as a miner first/);
    net.dbs.forEach((db) => db.prepare('UPDATE miners SET is_active = 1 WHERE account_id = ?').run(id));
    assert.equal(bob.says().length, 1);
  });

  it('asks and asks and is not let in, while blocks keep coming: says that something is wrong', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ changes: [net.enroll('bob')] });
    const bob = new Computer(net, 'bob');
    assert.equal(bob.says().length, 1);
    assert.equal(bob.activity, 'joining');
    net.blocks(IGNORED_AFTER_BLOCKS); // whoever keeps the record leaves it out
    assert.equal(bob.activity, 'waiting');
    assert.match(bob.duty.status().reason!, /has not let it/);
    net.block({ on: ['bob'] });
    bob.says();
    assert.equal(bob.activity, 'standby');
  });

  it('a key file with another VRF key than it was enrolled with: says so, and does not go on duty', () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ changes: [net.enroll('bob')] });
    const bob = new Computer(net, 'bob', { ...net.person('bob').computer, vrf: newComputer().vrf });
    assert.equal(bob.activity, 'stopped');
    assert.match(bob.duty.status().reason!, /not the one it was enrolled with/);
    assert.deepEqual(bob.says(), []);
  });
});

describe('a computer signs off before it stops', () => {
  it('the only voter hands over to the one standing by, and stops once that one carries on', async () => {
    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    net.blocks(3);
    const founder = new Computer(net, 'founder');
    const bob = new Computer(net, 'bob');
    const bobsKey = net.person('bob').computer.publicKey;
    founder.heights.set(bobsKey, net.height);
    assert.equal(founder.activity, 'voting');

    let done: string | null = null;
    const left = founder.duty.signOff(20_000).then((r) => (done = r));
    assert.equal(founder.activity, 'leaving');
    const off = founder.said.splice(0);
    assert.deepEqual(off.map((c) => c.type), ['off']);
    net.block({ changes: off });
    // Its message is in; the one standing by says it is there, and takes over.
    for (let i = 0; i < 4 && net.voters()[0] !== 'bob'; i++) net.block({ changes: bob.says() });
    assert.deepEqual(net.voters(), ['bob']);
    founder.heights.set('a stranger', 1_000_000_000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(done, null, 'it waits until the one that votes now has that block, whatever a stranger claims');
    founder.heights.set(bobsKey, net.height);
    await left;
    assert.equal(done, 'off');
    assert.deepEqual(net.standby(), [], 'nobody is asked to wait for it');
  });

  it('says at once when nobody can take over, and gives up in time when nobody does', async () => {
    const alone = new SeatNet({ people: ['bob'] });
    alone.blocks(2);
    assert.equal(await new Computer(alone, 'founder').duty.signOff(5_000), 'only-one');
    assert.equal(await new Computer(alone, 'bob').duty.signOff(5_000), 'not-on-duty');

    const net = new SeatNet({ people: ['bob'] });
    net.bringOn('bob');
    net.blocks(3);
    const cutOff = new Computer(net, 'founder');
    cutOff.peers = 0;
    assert.equal(await cutOff.duty.signOff(5_000), 'alone');
    const t0 = performance.now();
    assert.equal(await new Computer(net, 'founder').duty.signOff(400), 'timeout');
    assert.ok(performance.now() - t0 < 3_000);
  });

  it('shut down with its "on" still on the way: waits for it and takes it back', async () => {
    const net = new SeatNet({ people: ['bob'] });
    net.block({ changes: [net.enroll('bob')] });
    const bob = new Computer(net, 'bob');
    const on = bob.says();
    assert.deepEqual(on.map((c) => c.type), ['on']);
    const left = bob.duty.signOff(10_000);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(bob.said, [], 'it cannot be taken back before it has landed');
    net.block({ changes: on });
    assert.deepEqual(net.standby(), ['bob']);
    assert.equal(await left, 'off');
    net.block({ changes: bob.said.splice(0) });
    assert.deepEqual(net.standby(), [], 'nobody counts on a computer that has gone');
  });

  it('has one deadline, also when its "on" is still on the way', async () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    net.bringOn('carol');
    net.block({ changes: [net.enroll('bob')] });
    const bob = new Computer(net, 'bob');
    const on = bob.says();
    const started = performance.now();
    const gone = bob.duty.signOff(1_000);
    setTimeout(() => net.block({ changes: on }), 700);
    assert.equal(await gone, 'timeout');
    assert.ok(performance.now() - started < 1_400, 'not a second each');
  });

  it('asked to work for another account while it votes: hands over first, then agrees, and goes back on duty for the new one', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave'] });
    for (const p of ['bob', 'carol']) net.bringOn(p);
    net.blocks(PRESENT_WINDOW_BLOCKS);
    const bob = new Computer(net, 'bob');
    const dave = net.person('dave');
    assert.equal(bob.activity, 'voting');
    const busy = (e: unknown) => e instanceof SeatBusyError && e.soon;
    assert.throws(() => bob.duty.consent(dave.accountId), busy);
    const off = bob.said.splice(0);
    assert.deepEqual(off.map((c) => c.type), ['off']);
    net.block({ changes: off });
    assert.ok(!net.voters().includes('bob'));
    net.blocks(DUTY_COOLDOWN_BLOCKS + 1);
    assert.deepEqual(bob.says(), [], 'it does not go back on duty for the old one');
    const consent = bob.duty.consent(dave.accountId);
    const domain = chainDomain(net.db);
    net.block({
      changes: [signValidatorEnroll({ accountId: dave.accountId, accountPrivateKey: dave.account.privateKey, consent, domain })],
      timestamp: Math.max(consent.timestamp, getLatestBlock(net.db)!.timestamp + 1),
    });
    assert.equal(net.seat('bob'), null);
    const on = bob.says();
    assert.deepEqual(on.map((c) => [c.type, c.accountId]), [['on', dave.accountId]]);
    net.block({ changes: on });
    assert.ok(net.voters().includes('dave'));
  });

  it('stays on duty when asked for an account that cannot have it', () => {
    const net = new SeatNet({ people: ['bob', 'carol', 'dave'] });
    for (const p of ['bob', 'carol', 'dave']) net.bringOn(p);
    net.blocks(PRESENT_WINDOW_BLOCKS);
    const bob = new Computer(net, 'bob');
    assert.equal(bob.activity, 'voting');
    const refused = (e: unknown) => e instanceof SeatBusyError && !e.soon && /Another computer of this account/.test(e.message);
    assert.throws(() => bob.duty.consent(net.person('dave').accountId), refused);
    assert.throws(() => bob.duty.consent('0'.repeat(40)), /Account not found/);
    assert.deepEqual(bob.says(), []);
    assert.equal(bob.activity, 'voting');
  });

  it('the only one that keeps the record cannot change hands, and says why', () => {
    const net = new SeatNet({ people: ['bob'] });
    const founder = new Computer(net, 'founder');
    assert.throws(() => founder.duty.consent(net.person('bob').accountId), /has to be on first/);
    assert.deepEqual(founder.says(), []);
    assert.equal(founder.activity, 'voting');
  });

  it('started again right after signing off: comes back once the cooldown is over', () => {
    const net = new SeatNet({ people: ['bob', 'carol'] });
    net.bringOn('bob');
    net.bringOn('carol');
    net.blocks(3);
    assert.deepEqual(net.voters(), ['bob', 'carol', 'founder']);
    net.block({ off: ['bob'] });
    net.block();
    assert.ok(!net.voters().includes('bob'));
    const bob = new Computer(net, 'bob');
    assert.equal(bob.activity, 'waiting');
    assert.match(bob.duty.status().reason!, /it can come back from block/);
    assert.deepEqual(bob.says(), []);
    net.blocks(DUTY_COOLDOWN_BLOCKS);
    const on = bob.says();
    assert.equal(on.length, 1);
    net.block({ changes: on });
    net.block();
    assert.ok([...net.voters(), ...net.standby()].includes('bob'));
  });
});
