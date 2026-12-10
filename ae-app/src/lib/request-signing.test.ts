import { describe, it, expect } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { mnemonicToKeypair, hexToBytes } from './crypto';
import {
  canonicalJson,
  requestSigningString,
  subscribeSigningString,
  signRequest,
  randomNonce,
} from './request-signing';

// These exact strings are also pinned in ae-node's
// tests/request-auth-v2.test.ts (and sdk/tests/sdk.test.ts). If either side changes the format, both
// tests must change together, or every signed request starts failing with
// AUTH_INVALID in production.
const VECTOR_PAYLOAD = { b: 1, a: { d: [1, 'x', null], c: 'é' }, skip: undefined };
const VECTOR_INPUT = {
  networkId: 'ae-local',
  genesisHash: 'f'.repeat(64),
  method: 'post',
  path: '/api/v1/contacts?x=1',
  accountId: 'a'.repeat(40),
  timestamp: 1700000000,
  nonce: '0'.repeat(32),
  payload: VECTOR_PAYLOAD,
};

describe('ae-request-v3 signing string', () => {
  it('canonical JSON sorts keys and drops undefined', () => {
    expect(canonicalJson(VECTOR_PAYLOAD)).toBe('{"a":{"c":"é","d":[1,"x",null]},"b":1}');
  });

  it('matches the byte-for-byte format ae-node verifies', () => {
    expect(requestSigningString(VECTOR_INPUT)).toBe(
      'ae-request-v3\nae-local\n' +
        'f'.repeat(64) +
        '\nPOST\n/api/v1/contacts?x=1\n' +
        'a'.repeat(40) +
        '\n1700000000\n' +
        '0'.repeat(32) +
        '\nd3617964674fe7c3c47bdb6e8f5d840201a5a2e0876b052752afd064d5f533ae',
    );
  });

  it('subscribe handshake has its own tag', () => {
    expect(
      subscribeSigningString({
        networkId: 'ae-local',
        genesisHash: 'f'.repeat(64),
        accountId: 'a'.repeat(40),
        role: 'participant',
        timestamp: 1700000000,
        nonce: '0'.repeat(32),
      }),
    ).toBe('ae-ws-subscribe-v3\nae-local\n' + 'f'.repeat(64) + '\n' + 'a'.repeat(40) + '\nparticipant\n1700000000\n' + '0'.repeat(32));
  });

  it('a request signature verifies over that string and nothing else', () => {
    const kp = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
    const sig = signRequest(VECTOR_INPUT, kp.privateKey);
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(ml_dsa65.verify(hexToBytes(sig), enc(requestSigningString(VECTOR_INPUT)), hexToBytes(kp.publicKey))).toBe(true);
    // Same request on a different path: must not verify.
    const otherPath = requestSigningString({ ...VECTOR_INPUT, path: '/api/v1/recurring' });
    expect(ml_dsa65.verify(hexToBytes(sig), enc(otherPath), hexToBytes(kp.publicKey))).toBe(false);
    // Same request on another chain that shares the network id: must not verify.
    const otherChain = requestSigningString({ ...VECTOR_INPUT, genesisHash: 'e'.repeat(64) });
    expect(ml_dsa65.verify(hexToBytes(sig), enc(otherChain), hexToBytes(kp.publicKey))).toBe(false);
  });

  it('nonces are fresh 32-character hex strings', () => {
    const a = randomNonce();
    const b = randomNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});
