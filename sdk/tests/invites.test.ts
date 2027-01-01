// The SDK's invite codes must match the node byte for byte (ae-node
// src/people/invites.ts), or every account it makes on the add chain is
// refused. The expected values were computed by the node's own functions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inviteIdOf, inviteIdOfCode, inviteKeyOf, normalizeInviteCode, signAccountRegistration, signInviteCreate, signInviteUse, generateKeyPair } from '../src/index.js';

const domain = { networkId: 'ae-test-people', genesisHash: 'ab'.repeat(32) };
const CODE = '7K3M9QXR2HTV8WNB4CDF';

test('an invite code gives the same key, id and use signature as the node', () => {
  assert.equal(normalizeInviteCode('7k3m-9qxr 2htv-8wnb-4cdf'), CODE);
  const key = inviteKeyOf(CODE);
  assert.equal(key, '6cef0aeaf2cf3f7c87006db2a3f3c0541e5520c8437ce777ae1e3e56a6e70767');
  assert.equal(inviteIdOf(key), '964d7abff55cd25e9d993dcbe162bc3ca48dd3ef');
  assert.equal(inviteIdOfCode(CODE), '964d7abff55cd25e9d993dcbe162bc3ca48dd3ef');
  assert.equal(
    signInviteUse(CODE, domain, '3'.repeat(40), 'individual'),
    '03d323b36a1f62d7ec89f4d1f318cb4b002befa42780bcc7f60158467b0e1801afbf37943f5e2b673ef9bf36d4c00a9325b48e9626b808e06881967fabd48c0f',
  );
  assert.equal(
    signInviteCreate(CODE, domain, '1'.repeat(40)),
    'dc70e02f723225be0f58a146fa1e755c53299be9e37acfe469d671019e23921890e5056a79ae584e217b5cc2738a338e1c23a39d6d07f4375075b686284c6602',
  );
});

test('a code of the wrong length, or with letters it never uses, is refused', () => {
  assert.equal(normalizeInviteCode('7K3M9QXR2HTV8WNB4CD'), null);
  assert.equal(normalizeInviteCode('UUUUUUUUUUUUUUUUUUUU'), null);
  assert.throws(() => inviteKeyOf('short'), /20 letters and numbers/);
});

test('a registration carries the invite fields when given a code, and nulls without one', async () => {
  const kp = generateKeyPair();
  const withCode = await signAccountRegistration({ domain, publicKey: kp.publicKey, privateKey: kp.privateKey, powBits: 1, inviteCode: CODE });
  assert.equal(withCode.inviteId, inviteIdOfCode(CODE));
  assert.equal(withCode.inviteSignature, signInviteUse(CODE, domain, withCode.accountId, 'individual'));
  const without = await signAccountRegistration({ domain, publicKey: kp.publicKey, privateKey: kp.privateKey, powBits: 1 });
  assert.equal(without.inviteId, null);
  assert.equal(without.inviteSignature, null);
});
