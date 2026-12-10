// VRF keys are checked where they enter the chain and where a node loads them
// (core/consensus/ecvrf.ts vrfPublicKeyProblem, network/node-identity.ts,
// core/consensus/block-vrf.ts vrfKeyStartProblem). A seat whose key is not a
// usable point, or a node whose key file does not match its seat, could never
// prove a block: every block it proposed would get NIL.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { vrfPublicKeyProblem } from '../src/core/consensus/ecvrf.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { checkValidatorRegistration } from '../src/core/consensus/registration.js';
import { MIN_VALIDATOR_STAKE } from '../src/core/consensus/registration.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { getLatestBlock } from '../src/core/block.js';
import { buildGenesisSet, buildGenesisSpecFromPublicKeys } from '../src/node/genesis-init.js';
import { validateGenesisSpec } from '../src/node/genesis-config.js';
import { buildContinuationSpec, formatContinuationSpec } from '../src/node/continuation.js';
import { generateNodeIdentity, loadOrCreateNodeIdentity } from '../src/network/node-identity.js';
import { makeValidator, freshValidatorDb, asLocalValidator } from './helpers/bft-chain.js';
import { BusPeer, ManualClock } from './helpers/consensus-harness.js';
import { makeCourtNetwork, openCourtNode, commitCourt } from './helpers/court-chain.js';

const Point = ed25519.Point;
const hex = (p: InstanceType<typeof Point>) => bytesToHex(p.toBytes());
/** One of the points of order 8 (RFC 8032 small-order list). */
const ORDER_8 = 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a';

const BAD_KEYS: Record<string, string> = {
  'the identity point': '01' + '00'.repeat(31),
  'the point of order 2': 'ec' + 'ff'.repeat(30) + '7f',
  'a point of order 4': '00'.repeat(32),
  'a point of order 8': ORDER_8,
  'a real key plus a small-order point': hex(
    Point.fromBytes(hexToBytes(Ed25519VrfProvider.generateKeyPair().publicKey)).add(Point.fromBytes(hexToBytes(ORDER_8))),
  ),
  'a y coordinate past the field size': 'ee' + 'ff'.repeat(30) + '7f',
  'a y with no x on the curve': '02' + '00'.repeat(31),
  'upper-case hex': Ed25519VrfProvider.generateKeyPair().publicKey.toUpperCase(),
  'too short': 'ab'.repeat(31),
};

describe('VRF public key check', () => {
  it('takes a key Ed25519 key generation makes', () => {
    for (let i = 0; i < 20; i++) assert.equal(vrfPublicKeyProblem(Ed25519VrfProvider.generateKeyPair().publicKey), null);
  });

  for (const [name, key] of Object.entries(BAD_KEYS)) {
    it(`refuses ${name}`, () => assert.notEqual(vrfPublicKeyProblem(key), null));
  }
  it('refuses what is not a string', () => assert.notEqual(vrfPublicKeyProblem(42), null));
});

describe('every way a VRF key enters the chain refuses a bad one', () => {
  it('a validator registration', () => {
    const v = makeValidator('validator-1');
    const { db } = freshValidatorDb(v);
    const input = { accountId: v.accountId, nodePublicKey: generateNodeIdentity().publicKey, stake: MIN_VALIDATOR_STAKE };
    for (const [name, key] of Object.entries(BAD_KEYS)) {
      assert.match(String(checkValidatorRegistration(db, { ...input, vrfPublicKey: key })), /vrfPublicKey/, name);
    }
  });

  it('a genesis file, and the founder ceremony that builds one from public keys', () => {
    const { spec, keystores } = buildGenesisSet({ networkId: 'ae-test-vrf-keys', validatorCount: 2 });
    assert.doesNotThrow(() => validateGenesisSpec(JSON.parse(JSON.stringify(spec))));
    const accountIndex = spec.accounts.findIndex((a) => a.validator);
    for (const [name, key] of Object.entries(BAD_KEYS)) {
      const bad = JSON.parse(JSON.stringify(spec));
      bad.accounts[accountIndex].validator.vrfPublicKey = key;
      assert.throws(() => validateGenesisSpec(bad), /vrfPublicKey/, name);
    }
    const ceremony = (vrfPublicKey: string) =>
      buildGenesisSpecFromPublicKeys({
        networkId: 'ae-test-vrf-keys',
        validators: [{ name: 'validator-1', accountPublicKey: keystores[0].account.publicKey, nodePublicKey: generateNodeIdentity().publicKey, vrfPublicKey }],
      });
    assert.doesNotThrow(() => ceremony(Ed25519VrfProvider.generateKeyPair().publicKey));
    // Refused by the ceremony itself, naming the founder, before any file is shared.
    assert.throws(() => ceremony(BAD_KEYS['a point of order 8']), /validators\[0\] \(validator-1\): .*small-order/);
    assert.throws(() => ceremony(BAD_KEYS['a real key plus a small-order point']), /validators\[0\] \(validator-1\): .*torsion/);
  });

  it('a continuation file', () => {
    const net = makeCourtNetwork();
    const old = openCourtNode(net);
    commitCourt([old]);
    const head = getLatestBlock(old)!;
    const spec = JSON.parse(
      formatContinuationSpec(buildContinuationSpec(old, { height: head.number, networkId: 'ae-test-vrf-keys-next', genesisTimestamp: head.timestamp + 100 })),
    );
    assert.doesNotThrow(() => validateGenesisSpec(JSON.parse(JSON.stringify(spec))));
    for (const name of ['a point of order 8', 'a real key plus a small-order point', 'a y with no x on the curve']) {
      const bad = JSON.parse(JSON.stringify(spec));
      bad.continuation.validators[0].vrfPublicKey = BAD_KEYS[name];
      assert.throws(() => validateGenesisSpec(bad), /continuation\.validators\[0\]: vrfPublicKey/, name);
    }
  });
});

describe('a node checks its own VRF key', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });
  const keyFile = (content: unknown): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ae-vrf-keys-'));
    dirs.push(dir);
    const path = join(dir, 'node-key.json');
    writeFileSync(path, JSON.stringify(content));
    return path;
  };

  it('loading a key file refuses a VRF pair that is malformed or does not match', () => {
    const node = generateNodeIdentity();
    const vrf = Ed25519VrfProvider.generateKeyPair();
    assert.deepEqual(loadOrCreateNodeIdentity(keyFile({ ...node, vrf })).vrf, vrf);
    assert.throws(() => loadOrCreateNodeIdentity(keyFile({ ...node, vrf: { publicKey: vrf.publicKey, secretKey: 'zz'.repeat(32) } })), /64 lower-case hex/);
    assert.throws(() => loadOrCreateNodeIdentity(keyFile({ ...node, vrf: { publicKey: vrf.publicKey.toUpperCase(), secretKey: vrf.secretKey } })), /64 lower-case hex/);
    assert.throws(() => loadOrCreateNodeIdentity(keyFile({ ...node, vrf: { secretKey: vrf.secretKey } })), /64 lower-case hex/);
    const other = Ed25519VrfProvider.generateKeyPair();
    assert.throws(() => loadOrCreateNodeIdentity(keyFile({ ...node, vrf: { publicKey: other.publicKey, secretKey: vrf.secretKey } })), /not the key its vrf\.secretKey makes/);
    // A node with no VRF pair (an observer) still loads.
    assert.equal(loadOrCreateNodeIdentity(keyFile(node)).vrf, undefined);
  });

  it('a seated validator whose VRF key is missing or not its registered one refuses to start, saying what to do', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const start = (vrfSecretKey: string | undefined) =>
      new BftBlockProducer({
        db,
        peerManager: new BusPeer().asPeerManager(),
        validatorSet: set,
        localValidator: { ...asLocalValidator(v), vrfSecretKey } as never,
        day: 1,
        clock: new ManualClock(),
        startupDelayMs: 0,
      });
    assert.throws(() => start(undefined), /has no VRF key pair.*Restore the key file/s);
    assert.throws(() => start(Ed25519VrfProvider.generateKeyPair().secretKey), /not the one registered for that seat/);
    const ok = start(v.vrfSecretKey);
    ok.stop();
    // A node running an account with no seat (an observer) needs no VRF key.
    const observer = new BftBlockProducer({
      db,
      peerManager: new BusPeer().asPeerManager(),
      validatorSet: set,
      localValidator: { accountId: 'not-a-validator', publicKey: generateNodeIdentity().publicKey, secretKey: generateNodeIdentity().secretKey } as never,
      day: 1,
      clock: new ManualClock(),
      startupDelayMs: 0,
    });
    observer.stop();
  });

  it('a VRF key that breaks after start makes a block without a proof (it gets NIL), never a crash', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const local = asLocalValidator(v);
    const producer = new BftBlockProducer({
      db,
      peerManager: new BusPeer().asPeerManager(),
      validatorSet: set,
      localValidator: local,
      day: 1,
      clock: new ManualClock(),
      startupDelayMs: 0,
    });
    try {
      const prove = (producer as unknown as { proveCandidate: (h: number, parent: unknown) => unknown }).proveCandidate.bind(producer);
      assert.ok(prove(1, getLatestBlock(db)), 'proves with the right key');
      (producer as unknown as { localValidator: { vrfSecretKey: string } }).localValidator = { ...local, vrfSecretKey: 'not hex at all' };
      assert.equal(prove(1, getLatestBlock(db)), null);
    } finally {
      producer.stop();
    }
  });
});
