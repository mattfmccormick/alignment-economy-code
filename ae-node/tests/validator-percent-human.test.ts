// A computer keeps the record only for a verified human.
//
// consensus.validator_min_percent_human (default 90) is the lowest score its
// owner may have. Anyone may enroll a computer before that; it comes on duty by
// itself once they are verified (seats.test.ts covers coming and going).
//
// What this does NOT give: one computer per human. A verified person can still
// hold several accounts that each reach the floor only if each passes
// verification; nothing on chain links two accounts to one person.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { validateValidatorChangeApplicable } from '../src/core/consensus/validator-change.js';
import { validateGenesisSpec } from '../src/node/genesis-config.js';
import { makeNetwork } from './helpers/lane-chain.js';
import { SeatNet } from './helpers/seats.js';

const score = (net: SeatNet, name: string, percent: number) => {
  for (const db of net.dbs) db.prepare('UPDATE accounts SET percent_human = ? WHERE id = ?').run(percent, net.person(name).accountId);
};

describe('a computer on duty needs an owner with consensus.validator_min_percent_human', () => {
  it('enrolling works below the floor; coming on duty does not, and says why', () => {
    const net = new SeatNet({ people: ['bob'] });
    score(net, 'bob', 89);
    net.block({ changes: [net.enroll('bob')] });
    const on = net.duty('on', 'bob');
    assert.match(validateValidatorChangeApplicable(net.db, on) ?? '', /score is 89, and keeping the record takes 90/);
    net.block({ changes: [on] });
    assert.deepEqual(net.standby(), []);
    score(net, 'bob', 90);
    net.block({ on: ['bob'] });
    assert.deepEqual(net.standby(), ['bob']);
  });

  it('the floor is a network setting: a genesis may lower it, and it is read from the chain', () => {
    const net = new SeatNet({ people: ['bob'], protocolParams: { 'consensus.validator_min_percent_human': 40 } });
    score(net, 'bob', 50);
    net.bringOn('bob');
    assert.deepEqual(net.standby(), ['bob']);
  });

  it('a genesis file refuses a founding validator below the floor; genesis:init seats them at 100', () => {
    const net = makeNetwork({ validators: 2 });
    for (const acct of net.spec.accounts.filter((x) => x.validator)) assert.equal(acct.percentHuman, 100);
    const raw = JSON.parse(JSON.stringify(net.spec));
    raw.accounts[0].percentHuman = 80;
    assert.throws(() => validateGenesisSpec(raw), /percentHuman 80, below consensus\.validator_min_percent_human \(90\)/);
    // A genesis that lowers the floor may seat it.
    raw.protocolParams['consensus.validator_min_percent_human'] = 80;
    assert.doesNotThrow(() => validateGenesisSpec(raw));
  });
});
