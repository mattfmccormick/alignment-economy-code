import { describe, it, expect } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  newMnemonic,
  isValidMnemonic,
  mnemonicToKeypair,
  signTransaction,
  transactionSigningString,
  deriveAccountId,
  signTagProductRegister,
  signTagSpaceRegister,
  signTagSupportiveSubmit,
  signTagAmbientSubmit,
  signVouchWithdraw,
  signMinerRegister,
  signPanelScore,
  signSeatEnroll,
  hexToBytes,
} from './crypto';

// Every chain op is signed behind the chain prefix (ae-node core/chain-domain.ts):
// "ae-chain-op-v1\n<networkId>\n<genesisHash>\n<canonical>".
const DOMAIN = { networkId: 'ae-test', genesisHash: 'f'.repeat(64) };
const onChain = (canonical: string, d = DOMAIN) => `ae-chain-op-v1\n${d.networkId}\n${d.genesisHash}\n${canonical}`;

// A fixed valid BIP39 phrase so key derivation is reproducible in the test.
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
    const a = mnemonicToKeypair(PHRASE);
    const b = mnemonicToKeypair(newMnemonic());
    expect(a.privateKey).not.toBe(b.privateKey);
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

// A wallet's recovery story is only as strong as its weakest requirement. The
// app generates twelve words, tells the user to write them down, and calls
// them a recovery phrase. Restoring used to ALSO need a 40-character hex
// account id the app never told anyone to keep — so a user who followed the
// instructions exactly was locked out permanently. handleLogin literally
// derived the keypair, threw it away with `void publicKey`, and told them to
// go find their Account ID.
//
// deriveAccountId closes that: the id is sha256(publicKey).slice(0, 20), and
// the phrase determines the keypair, so the id is a pure offline derivation.
// These tests pin the two properties recovery depends on — determinism, and
// byte-for-byte agreement with ae-node's own deriveAccountId. If those drift,
// recovery silently starts resolving to an account that does not exist.
describe('deriveAccountId', () => {
  it('produces a 40-char lowercase hex id', () => {
    const { publicKey } = mnemonicToKeypair(PHRASE);
    expect(deriveAccountId(publicKey)).toMatch(/^[0-9a-f]{40}$/);
  });

  it('the same phrase always resolves to the same account, with no server', () => {
    const first = deriveAccountId(mnemonicToKeypair(PHRASE).publicKey);
    const second = deriveAccountId(mnemonicToKeypair(PHRASE).publicKey);
    expect(first).toBe(second);
  });

  it('different phrases resolve to different accounts', () => {
    const a = deriveAccountId(mnemonicToKeypair(PHRASE).publicKey);
    const b = deriveAccountId(mnemonicToKeypair(newMnemonic()).publicKey);
    expect(a).not.toBe(b);
  });

  it('matches ae-node byte for byte', () => {
    // Pinned against the server's own derivation, obtained by running
    // ae-node's deriveAccountId on this exact input. The server is what
    // actually assigns ids, so this is the assertion that matters: if the two
    // implementations ever diverge, every recovery resolves to a phantom
    // account and the failure looks like "account not found" rather than
    // "your wallet code is wrong".
    expect(deriveAccountId('ab'.repeat(1952))).toBe(
      'f818b47b772449955fed6b7652624ca7d298d502',
    );
  });
});

// Payment signatures (ae-tx-v3). The node rebuilds exactly this text in
// core/transaction.ts; if the two ever differ, every payment fails with
// INVALID_SIGNATURE.
describe('signTransaction (ae-tx-v3)', () => {
  const { publicKey, privateKey } = mnemonicToKeypair(PHRASE);
  const payload = {
    from: 'a'.repeat(40),
    to: 'b'.repeat(40),
    amount: '100000000',
    pointType: 'active',
    isInPerson: false,
    recipientIsHuman: true,
    memo: 'lunch',
  };
  const TS = 1_700_000_000;
  const LOCAL = { networkId: 'ae-local', genesisHash: 'f'.repeat(64) };

  it('signs the tag, the network id, the genesis hash, the payload JSON and the timestamp', () => {
    expect(transactionSigningString(payload, TS, LOCAL)).toBe(
      'ae-tx-v3\nae-local\n' +
        'f'.repeat(64) +
        '\n' +
        '{"from":"' + 'a'.repeat(40) + '","to":"' + 'b'.repeat(40) + '","amount":"100000000",' +
        '"pointType":"active","isInPerson":false,"recipientIsHuman":true,"memo":"lunch"}' +
        '\n1700000000',
    );
  });

  it('keeps the node key order even if the caller built the object differently', () => {
    const shuffled = { memo: 'lunch', to: 'b'.repeat(40), from: 'a'.repeat(40), amount: '100000000', pointType: 'active', recipientIsHuman: true, isInPerson: false };
    expect(transactionSigningString(shuffled, TS, LOCAL)).toBe(transactionSigningString(payload, TS, LOCAL));
  });

  it('verifies for its own chain and not for another network or another chain', () => {
    const sig = signTransaction(payload, TS, privateKey, LOCAL);
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(ml_dsa65.verify(hexToBytes(sig), enc(transactionSigningString(payload, TS, LOCAL)), hexToBytes(publicKey))).toBe(true);
    expect(ml_dsa65.verify(hexToBytes(sig), enc(transactionSigningString(payload, TS, { ...LOCAL, networkId: 'ae-mainnet' })), hexToBytes(publicKey))).toBe(false);
    expect(ml_dsa65.verify(hexToBytes(sig), enc(transactionSigningString(payload, TS, { ...LOCAL, genesisHash: 'e'.repeat(64) })), hexToBytes(publicKey))).toBe(false);
    // Nor as the old untagged JSON + timestamp format.
    expect(ml_dsa65.verify(hexToBytes(sig), enc(JSON.stringify(payload) + String(TS)), hexToBytes(publicKey))).toBe(false);
  });
});

// The tagging signers' canonical bytes MUST match ae-node's tagging-operation.ts
// canonicalBytesFor byte-for-byte, or every signature fails verify. The encoding
// is a JSON positional array (NOT a pipe-join) so free-text names and the tag
// array are unambiguous. These reconstruct the exact expected string, confirm
// the op's signature verifies against it, and pin the wire format against drift.
describe('tagging operation signers (audit #16 canonical bytes)', () => {
  const { publicKey, privateKey } = mnemonicToKeypair(PHRASE);
  const accountId = deriveAccountId(publicKey);
  const TS = 1_700_000_000;
  const verifies = (sigHex: string, canonical: string) =>
    ml_dsa65.verify(hexToBytes(sigHex), new TextEncoder().encode(onChain(canonical)), hexToBytes(publicKey));

  it('product_register: signature verifies against the JSON positional-array bytes', () => {
    const op = signTagProductRegister(accountId, 'Oak Chair', 'furniture', null, TS, privateKey, DOMAIN);
    const canonical = JSON.stringify(['product_register', accountId, 'Oak Chair', 'furniture', null, TS]);
    expect(verifies(op.signature, canonical)).toBe(true);
    expect(op.manufacturerId).toBe(null);
  });

  it('product name containing a pipe and quotes is unambiguous (the reason for JSON, not pipe-join)', () => {
    const op = signTagProductRegister(accountId, 'A|B "x"', 'c', 'mfg1', TS, privateKey, DOMAIN);
    const canonical = JSON.stringify(['product_register', accountId, 'A|B "x"', 'c', 'mfg1', TS]);
    expect(verifies(op.signature, canonical)).toBe(true);
  });

  it('space_register: signature verifies against the JSON positional-array bytes', () => {
    const op = signTagSpaceRegister(accountId, 'Room 1', 'room', 'parent1', 'ent1', 5, TS, privateKey, DOMAIN);
    const canonical = JSON.stringify(['space_register', accountId, 'Room 1', 'room', 'parent1', 'ent1', 5, TS]);
    expect(verifies(op.signature, canonical)).toBe(true);
  });

  it('supportive_tag_submit: nested tag array is serialized in signed order', () => {
    const tags = [{ productId: 'p1', minutesUsed: 60 }, { productId: 'p2', minutesUsed: 120 }];
    const op = signTagSupportiveSubmit(accountId, 3, tags, TS, privateKey, DOMAIN);
    const canonical = JSON.stringify(['supportive_tag_submit', accountId, 3, [['p1', 60], ['p2', 120]], TS]);
    expect(verifies(op.signature, canonical)).toBe(true);
  });

  it('ambient_tag_submit: nested tag array is serialized in signed order', () => {
    const tags = [{ spaceId: 's1', minutesOccupied: 200 }];
    const op = signTagAmbientSubmit(accountId, 3, tags, TS, privateKey, DOMAIN);
    const canonical = JSON.stringify(['ambient_tag_submit', accountId, 3, [['s1', 200]], TS]);
    expect(verifies(op.signature, canonical)).toBe(true);
  });
});

// Taking a stake back is a chain operation. The node's
// POST /miners/vouches/:id/withdraw verifies payload.op against
// vouch-operation.ts canonicalBytesFor, which for a withdrawal is
// `vouch_withdraw|<voucherId>|<vouchId>|<timestamp>`. A wallet that sent only
// {vouchId} got 400 INVALID_OP; these pin the bytes the wallet now signs.
describe('signVouchWithdraw (vouch_withdraw canonical bytes)', () => {
  const { publicKey, privateKey } = mnemonicToKeypair(PHRASE);
  const voucherId = deriveAccountId(publicKey);
  const TS = 1_700_000_000;
  const verifies = (sigHex: string, canonical: string) =>
    ml_dsa65.verify(hexToBytes(sigHex), new TextEncoder().encode(onChain(canonical)), hexToBytes(publicKey));

  it('builds the op shape the route expects and signs the pipe-joined bytes', () => {
    const op = signVouchWithdraw(voucherId, 'vouch-1', TS, privateKey, DOMAIN);
    expect(op).toMatchObject({ type: 'vouch_withdraw', voucherId, vouchId: 'vouch-1', timestamp: TS });
    expect(verifies(op.signature, `vouch_withdraw|${voucherId}|vouch-1|${TS}`)).toBe(true);
  });

  it('does not verify for a different vouch or a different time', () => {
    const op = signVouchWithdraw(voucherId, 'vouch-1', TS, privateKey, DOMAIN);
    expect(verifies(op.signature, `vouch_withdraw|${voucherId}|vouch-2|${TS}`)).toBe(false);
    expect(verifies(op.signature, `vouch_withdraw|${voucherId}|vouch-1|${TS + 1}`)).toBe(false);
  });

  it('does not verify on another chain, even one with the same network id', () => {
    const op = signVouchWithdraw(voucherId, 'vouch-1', TS, privateKey, DOMAIN);
    const canonical = `vouch_withdraw|${voucherId}|vouch-1|${TS}`;
    const check = (text: string) =>
      ml_dsa65.verify(hexToBytes(op.signature), new TextEncoder().encode(text), hexToBytes(publicKey));
    expect(check(onChain(canonical))).toBe(true);
    expect(check(canonical)).toBe(false);
    expect(check(onChain(canonical, { networkId: 'ae-test', genesisHash: 'e'.repeat(64) }))).toBe(false);
    expect(check(onChain(canonical, { networkId: 'ae-mainnet', genesisHash: DOMAIN.genesisHash }))).toBe(false);
  });
});

// From the miner app's tests (Mining now lives in the wallet).
describe('signMinerRegister and signPanelScore', () => {
  it('signs the canonical miner_register bytes behind the chain prefix the node verifies', () => {
    const { publicKey, privateKey } = mnemonicToKeypair(PHRASE);
    const op = signMinerRegister('acct-1', 1_700_000_000, privateKey, DOMAIN);
    expect(op.signature).toMatch(/^[0-9a-f]+$/);
    const bytes = new TextEncoder().encode(onChain('miner_register|acct-1|1700000000'));
    expect(ml_dsa65.verify(hexToBytes(op.signature), bytes, hexToBytes(publicKey))).toBe(true);
  });

  it('a panel score for one chain does not verify on another with the same network id', () => {
    const { publicKey, privateKey } = mnemonicToKeypair(PHRASE);
    const op = signPanelScore('acct-1', 'p'.repeat(40), 80, 1_700_000_000, privateKey, DOMAIN);
    const canonical = `panel_score|acct-1|${'p'.repeat(40)}|80|1700000000`;
    const check = (text: string) =>
      ml_dsa65.verify(hexToBytes(op.signature), new TextEncoder().encode(text), hexToBytes(publicKey));
    expect(check(onChain(canonical))).toBe(true);
    expect(check(canonical)).toBe(false);
    expect(check(onChain(canonical, { networkId: 'ae-test', genesisHash: 'e'.repeat(64) }))).toBe(false);
  });

  it('signs the seat-enroll bytes and keeps the computer\'s own half as it came', () => {
    const { publicKey, privateKey } = mnemonicToKeypair(PHRASE);
    const consent = { nodePublicKey: 'n'.repeat(64), vrfPublicKey: 'v'.repeat(64), timestamp: 1_700_000_000, nodeSignature: 's', vrfProof: 'p' };
    const change = signSeatEnroll('acct-1', consent, privateKey, DOMAIN);
    expect(change).toMatchObject({ type: 'enroll', accountId: 'acct-1', ...consent });
    const bytes = new TextEncoder().encode(onChain(`seat-enroll|acct-1|${'n'.repeat(64)}|${'v'.repeat(64)}|1700000000`));
    expect(ml_dsa65.verify(hexToBytes(change.signature), bytes, hexToBytes(publicKey))).toBe(true);
  });
});
