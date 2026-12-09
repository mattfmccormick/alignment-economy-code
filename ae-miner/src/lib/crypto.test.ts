import { describe, it, expect } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { newMnemonic, isValidMnemonic, mnemonicToKeypair, signMinerRegister, hexToBytes } from './crypto';

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

describe('mnemonic key derivation', () => {
  it('is deterministic: the same phrase always yields the same keypair', () => {
    const a = mnemonicToKeypair(PHRASE);
    const b = mnemonicToKeypair(PHRASE);
    expect(a.publicKey).toBe(b.publicKey);
    expect(a.privateKey).toBe(b.privateKey);
    expect(a.publicKey.length).toBeGreaterThan(0);
  });

  it('different phrases yield different keys', () => {
    expect(mnemonicToKeypair(PHRASE).privateKey).not.toBe(mnemonicToKeypair(newMnemonic()).privateKey);
  });
});

describe('mnemonic validation', () => {
  it('accepts a freshly generated 12-word mnemonic', () => {
    const m = newMnemonic();
    expect(m.split(' ')).toHaveLength(12);
    expect(isValidMnemonic(m)).toBe(true);
  });

  it('rejects garbage and tolerates surrounding whitespace', () => {
    expect(isValidMnemonic('not a real mnemonic phrase at all here now')).toBe(false);
    expect(isValidMnemonic(`  ${PHRASE}  `)).toBe(true);
  });
});

describe('signMinerRegister', () => {
  it('signs the canonical miner_register bytes the node verifies', () => {
    const { publicKey, privateKey } = mnemonicToKeypair(PHRASE);
    const op = signMinerRegister('acct-1', 1_700_000_000, privateKey);
    expect(op.signature).toMatch(/^[0-9a-f]+$/);
    const bytes = new TextEncoder().encode('miner_register|acct-1|1700000000');
    expect(ml_dsa65.verify(hexToBytes(op.signature), bytes, hexToBytes(publicKey))).toBe(true);
  });
});
