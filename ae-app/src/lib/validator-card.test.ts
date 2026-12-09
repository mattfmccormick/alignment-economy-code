import { describe, it, expect, beforeEach } from 'vitest';
import { mnemonicToKeypair } from './crypto';
import {
  makeValidatorCard,
  parseValidatorCard,
  cardToGenesisKeys,
  saveOwnValidatorKeys,
  loadOwnValidatorKeys,
  specListsOwnValidator,
} from './validator-card';

// A validator card carries a founding validator's public keys to the founder.
// It must never carry a private key, and a damaged or swapped card must be
// caught before it lands in a genesis spec.

const kp = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const keys = { name: 'bob', accountPublicKey: kp.publicKey, nodePublicKey: 'ab'.repeat(32), vrfPublicKey: 'cd'.repeat(32) };

describe('validator cards', () => {
  it('round-trips, and hands the node only the four public fields', () => {
    const card = makeValidatorCard(keys);
    expect(parseValidatorCard(JSON.stringify(card))).toEqual(card);
    expect(cardToGenesisKeys(card)).toEqual(keys);
  });

  it('refuses keystores, damaged cards, and things that are not cards', () => {
    const card = makeValidatorCard(keys);
    const cases: Array<[string, RegExp]> = [
      ['not json', /isn't a validator card/],
      [JSON.stringify({ ...card, account: { privateKey: kp.privateKey } }), /holds private keys/],
      [JSON.stringify({ ...card, vrf: { secretKey: 'ef'.repeat(32) } }), /holds private keys/],
      [JSON.stringify({ ...card, mnemonic: 'legal winner' }), /holds private keys/],
      [JSON.stringify({ ...card, type: 'something-else' }), /isn't a validator card/],
      [JSON.stringify({ ...card, name: '' }), /no name/],
      [JSON.stringify({ ...card, nodePublicKey: 'ab' }), /wrong length/],
      [JSON.stringify({ ...card, accountId: '0'.repeat(40) }), /does not match its key/],
    ];
    for (const [text, reason] of cases) expect(() => parseValidatorCard(text)).toThrow(reason);
  });
});

describe('this computer\'s own validator keys', () => {
  beforeEach(() => localStorage.clear());

  it('are remembered (public halves only) and found in a spec that lists them', () => {
    expect(loadOwnValidatorKeys()).toBeNull();
    const card = makeValidatorCard(keys);
    const own = { accountId: card.accountId, nodePublicKey: keys.nodePublicKey, vrfPublicKey: keys.vrfPublicKey };
    saveOwnValidatorKeys(own);
    expect(loadOwnValidatorKeys()).toEqual(own);

    const listed = { accounts: [{ publicKey: kp.publicKey, validator: { nodePublicKey: keys.nodePublicKey, vrfPublicKey: keys.vrfPublicKey } }] };
    expect(specListsOwnValidator(listed, kp.publicKey, own)).toBe(true);
  });

  it('are not found when the spec has another node key for this account (a swapped card)', () => {
    const own = { accountId: 'x', nodePublicKey: keys.nodePublicKey, vrfPublicKey: keys.vrfPublicKey };
    const swapped = { accounts: [{ publicKey: kp.publicKey, validator: { nodePublicKey: 'ee'.repeat(32), vrfPublicKey: keys.vrfPublicKey } }] };
    expect(specListsOwnValidator(swapped, kp.publicKey, own)).toBe(false);
    expect(specListsOwnValidator(null, kp.publicKey, own)).toBe(false);
    expect(specListsOwnValidator({ accounts: [{ publicKey: kp.publicKey }] }, kp.publicKey, own)).toBe(false);
  });
});
