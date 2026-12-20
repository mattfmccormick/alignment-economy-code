// Any computer may be switched off, the first one included, and the network
// carries on (December 2026, the seats rules). Real nodes over real sockets.
//
// Before this, only the computer the network was started on kept the record:
// with it off, everything stopped. Now every miner's computer keeps it.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { blockStore } from '../src/core/block.js';
import { lanAddress, RealNet } from './helpers/real-net.js';

let net: RealNet | null = null;
afterEach(async () => {
  await net?.close();
  net = null;
});

const say = (text: string) => console.log(`    ${text}`);

/** Every computer on, each of its owners registered as a miner on it, all voting. */
async function everyoneOn(people: string[], home?: string): Promise<RealNet> {
  const n = (net = new RealNet(people, undefined, home));
  await n.get('founder').start();
  for (const name of people) await n.get(name).start();
  await n.moreBlocks(2, 60, 'the founder alone makes blocks');
  for (const name of people) await n.get(name).registerAsMiner();
  return n;
}

describe('any computer may be switched off', () => {
  it('three: whichever one loses power, the others carry on, and it comes back by itself', async () => {
    const n = await everyoneOn(['bob', 'carol']);
    const all = ['founder', 'bob', 'carol'];
    for (const name of all) await n.untilActivity(name, 'voting', 60);
    assert.deepEqual(await n.voters(n.get('bob')), ['bob', 'carol', 'founder']);
    // Two that joined late, caught up by sync, and now sign: none is taken for an intruder.
    await n.moreBlocks(3, 60, 'all three');
    const signers = new Set<string>();
    for (let h = n.get('founder').height; h > n.get('founder').height - 3; h--) {
      for (const p of blockStore(n.get('founder').runner!.getDb()).findCommitCertificate(h)!.precommits) signers.add(p.validatorAccountId);
    }
    assert.equal(signers.size, 3, 'every one of them signs blocks');
    assert.deepEqual(n.bans, [], 'nobody is banned for passing on blocks');
    for (const name of all) {
      n.get(name).cutPower();
      say(`${name} off without a word: 5 blocks in ${(await n.moreBlocks(5, 90, `without ${name}`)).toFixed(1)} s`);
      await n.get(name).start();
      say(`${name} back: voting after ${(await n.untilActivity(name, 'voting', 90)).toFixed(1)} s`);
      await n.moreBlocks(2, 60, `with ${name} back`);
    }
    n.assertOneChain();
  });

  // Every test above tells each computer where all the others are. At home each
  // one is given the first one's address, and has to find the rest by itself:
  // when they did not, the network depended on the first one after all.
  it('three in one house, each given only the first one\'s address: whichever one goes off, also the first', { skip: lanAddress ? false : 'no network' }, async () => {
    const n = await everyoneOn(['bob', 'carol'], lanAddress);
    const all = ['founder', 'bob', 'carol'];
    const peers = (name: string) => n.get(name).runner!.getP2PNode().peerManager.getPeerCount();
    for (const name of all) await n.untilActivity(name, 'voting', 60);
    say(`each connected to both others after ${(await n.until(() => all.every((c) => peers(c) === 2), 30, 'each connected to both others')).toFixed(1)} s`);
    for (const name of all) {
      n.get(name).cutPower();
      say(`${name} off without a word: 5 blocks in ${(await n.moreBlocks(5, 90, `without ${name}`)).toFixed(1)} s`);
      await n.get(name).start();
      await n.untilActivity(name, 'voting', 90);
      say(`${name} back: each connected to both others after ${(await n.until(() => all.every((c) => peers(c) === 2), 60, 'all connected again')).toFixed(1)} s`);
    }
    // Shut down properly, the first one too: the two left find each other without it.
    assert.equal(await n.get('founder').shutDown(), 'off');
    await n.until(() => peers('bob') === 1 && peers('carol') === 1, 10, 'bob and carol connected to each other only');
    say(`the first one shut down: 5 blocks in ${(await n.moreBlocks(5, 60, 'bob and carol')).toFixed(1)} s`);
    n.assertOneChain();
    assert.deepEqual(n.bans, []);
  });

  it('shut down one after another: the last one left carries on alone, and the others come back on duty', async () => {
    const n = await everyoneOn(['bob', 'carol']);
    for (const name of ['founder', 'bob', 'carol']) await n.untilActivity(name, 'voting', 60);
    assert.equal(await n.get('founder').shutDown(), 'off');
    say(`the founder shut down: 5 blocks in ${(await n.moreBlocks(5, 60, 'bob and carol')).toFixed(1)} s`);
    const [keeper] = await n.voters(n.get('bob'));
    assert.equal((await n.voters(n.get('bob'))).length, 1, 'two left: one keeps the record, one stands by');
    const other = keeper === 'bob' ? 'carol' : 'bob';
    await n.untilActivity(other, 'standby', 30);
    assert.equal(await n.get(keeper).shutDown(), 'off');
    say(`${keeper}, who kept the record, shut down: 5 blocks in ${(await n.moreBlocks(5, 60, other)).toFixed(1)} s`);
    assert.deepEqual(await n.voters(n.get(other)), [other]);

    // The founder comes back after all that, and follows who kept the record when.
    await n.get('founder').start();
    say(`the founder back: standing by after ${(await n.untilActivity('founder', 'standby', 90)).toFixed(1)} s`);
    await n.get(keeper).start();
    for (const name of ['founder', 'bob', 'carol']) await n.untilActivity(name, 'voting', 90);
    await n.moreBlocks(3, 60, 'all three again');
    n.assertOneChain();
    assert.equal((await n.get('founder').seat()).onDuty.needed, 2);
  });

  it('the only one keeping the record: says so when it is shut down, and everything goes on when it is back', async () => {
    const n = await everyoneOn(['bob']);
    await n.untilActivity('bob', 'standby', 60);
    const keeper = n.get('founder');
    // Nobody is left to take over.
    n.get('bob').cutPower();
    const at = keeper.height;
    await n.moreBlocks(3, 60, 'the founder');
    assert.ok(keeper.height > at);
    assert.equal(await keeper.shutDown(), 'alone');
    await n.get('bob').start();
    await keeper.start();
    await n.moreBlocks(3, 60, 'both back');
    n.assertOneChain();
  });
});
