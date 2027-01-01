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
import { registerValidator } from '../src/core/consensus/registration.js';
import { validatorChangeShapeProblem } from '../src/core/consensus/validator-change.js';
import { BftBlockProducer } from '../src/core/consensus/BftBlockProducer.js';
import { createBlock, getLatestBlock } from '../src/core/block.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { buildGenesisSet, buildGenesisSpecFromPublicKeys } from '../src/node/genesis-init.js';
import { validateGenesisSpec } from '../src/node/genesis-config.js';
import { buildContinuationSpec, formatContinuationSpec } from '../src/node/continuation.js';
import { generateNodeIdentity, loadOrCreateNodeIdentity } from '../src/network/node-identity.js';
import { makeValidator, freshValidatorDb, asLocalValidator } from './helpers/bft-chain.js';
import { BusPeer, ManualClock, addValidator, nextBlockOn, proposalFrom, splitProposer, voteFrom } from './helpers/consensus-harness.js';
import { RoundController } from '../src/core/consensus/round-controller.js';
import type { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import type { DatabaseSync } from 'node:sqlite';
import { SeatNet } from './helpers/seats.js';
import { makeNetwork, openNode, commitOnAll } from './helpers/lane-chain.js';
import { recordStateRoot } from '../src/core/state-root.js';

/** Collect console.error lines (the logger writes errors there) until restore(). */
function captureErrors() {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  return {
    count: (re: RegExp) => lines.filter((l) => re.test(l)).length,
    restore: () => {
      console.error = orig;
    },
  };
}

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
  it('enrolling a computer, and seating one directly', () => {
    const net = new SeatNet({ people: ['bob'] });
    const enroll = net.enroll('bob');
    const input = { accountId: enroll.accountId, nodePublicKey: enroll.nodePublicKey };
    for (const [name, key] of Object.entries(BAD_KEYS)) {
      assert.match(String(validatorChangeShapeProblem({ ...enroll, vrfPublicKey: key })), /vrfPublicKey/, name);
      assert.throws(() => registerValidator(net.db, { ...input, vrfPublicKey: key }), /vrfPublicKey/, name);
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
    const old = openNode(makeNetwork({ validators: 3, networkId: 'ae-test-vrf-keys-old' }));
    const block = commitOnAll([old]);
    recordStateRoot(old, block.number); // as the commit path does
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

  it('loading a key file drops a VRF pair that is malformed or does not match (logged), and still loads the node key', () => {
    // Refusing the whole file stopped observers too, which never use the pair.
    // A validator without a usable pair is handled where consensus starts.
    const node = generateNodeIdentity();
    const vrf = Ed25519VrfProvider.generateKeyPair();
    assert.deepEqual(loadOrCreateNodeIdentity(keyFile({ ...node, vrf })).vrf, vrf);
    const other = Ed25519VrfProvider.generateKeyPair();
    for (const bad of [
      { publicKey: vrf.publicKey, secretKey: 'zz'.repeat(32) },
      { publicKey: vrf.publicKey.toUpperCase(), secretKey: vrf.secretKey },
      { secretKey: vrf.secretKey },
      null,
      { publicKey: other.publicKey, secretKey: vrf.secretKey },
    ]) {
      const loaded = loadOrCreateNodeIdentity(keyFile({ ...node, vrf: bad }));
      assert.equal(loaded.vrf, undefined, JSON.stringify(bad));
      assert.equal(loaded.publicKey, node.publicKey);
      assert.equal(loaded.secretKey, node.secretKey);
    }
    // A file from before every computer had a VRF pair gets one, and keeps it.
    const old = keyFile({ ...node, name: 'validator-1' });
    const upgraded = loadOrCreateNodeIdentity(old);
    assert.equal(upgraded.secretKey, node.secretKey);
    assert.equal(vrfPublicKeyProblem(upgraded.vrf!.publicKey), null);
    assert.deepEqual(loadOrCreateNodeIdentity(old), { ...upgraded, name: 'validator-1' });
  });

  const producerFor = (db: DatabaseSync, set: SqliteValidatorSet, local: object) =>
    new BftBlockProducer({
      db,
      peerManager: new BusPeer().asPeerManager(),
      validatorSet: set,
      localValidator: local as never,
      day: 1,
      clock: new ManualClock(),
      startupDelayMs: 0,
    });
  const provide = (p: BftBlockProducer, h: number) =>
    (p as unknown as { provideBlock: (h: number, r: number) => string | null }).provideBlock(h, 0);

  it('the only active validator without its VRF key starts (its database may be behind) and stops consensus at the head when drawn, saying what to do', async () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    const errors = captureErrors();
    try {
      for (const [key, what] of [[undefined, /no usable VRF key pair/], [Ed25519VrfProvider.generateKeyPair().secretKey, /not the one registered for that seat/]] as const) {
        const p = producerFor(db, set, { ...asLocalValidator(v), vrfSecretKey: key });
        try {
          assert.equal(p.proposingStatus()!.stopped, false, 'it starts');
          assert.equal(provide(p, 1), null, 'drawn, it has nothing to offer');
          await new Promise((r) => setImmediate(r));
          const s = p.proposingStatus()!;
          assert.deepEqual([s.canPropose, s.stopped], [false, true], 'no peer is ahead: it stops');
          assert.match(String(s.problem), what);
          assert.match(String(s.problem), /only active validator.*caught up.*Restore the key file/s);
        } finally {
          p.stop();
        }
      }
      assert.equal(errors.count(/STOPPING CONSENSUS/), 2);
    } finally {
      errors.restore();
    }
    const ok = producerFor(db, set, asLocalValidator(v));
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

  it('with other validators, a validator without its VRF key starts, votes, and never proposes', () => {
    // Refusing to start took its vote away too: on a 2-validator network the
    // 2-of-2 quorum then failed and the chain stopped.
    const v1 = makeValidator('validator-1');
    const v2 = makeValidator('validator-2');
    const { db, set } = freshValidatorDb(v1);
    addValidator(db, v2);
    for (const vrfSecretKey of [undefined, Ed25519VrfProvider.generateKeyPair().secretKey]) {
      const p = producerFor(db, set, { ...asLocalValidator(v1), vrfSecretKey });
      try {
        assert.equal(provide(p, 1), null, 'proposes nothing');
      } finally {
        p.stop();
      }
    }
    const ok = producerFor(db, set, asLocalValidator(v1));
    try {
      assert.match(provide(ok, 1)!, /^[0-9a-f]{64}$/, 'with its key it proposes');
    } finally {
      ok.stop();
    }
  });

  it('a validator drawn to propose without a block to offer prevotes NIL at once', () => {
    const v1 = makeValidator('validator-1');
    const v2 = makeValidator('validator-2');
    const { db, set } = freshValidatorDb(v1);
    addValidator(db, v2);
    const ctrl = new RoundController({
      validatorSet: set,
      height: 1,
      round: 0,
      proposerSeed: 'seed',
      proposerFor: () => set.findByAccountId('validator-1'),
      localValidator: { accountId: v1.accountId, publicKey: v1.identity.publicKey, secretKey: v1.identity.secretKey },
      blockProvider: () => null,
    });
    const actions = ctrl.handle({ type: 'start' });
    assert.ok(!actions.some((a) => a.type === 'set-timeout' && a.phase === 'propose'), 'does not wait for its own proposal');
    assert.ok(!actions.some((a) => a.type === 'broadcast-proposal'));
    const prevote = actions.find((a) => a.type === 'broadcast-vote');
    assert.ok(prevote && prevote.type === 'broadcast-vote' && prevote.vote.kind === 'prevote' && prevote.vote.blockHash === null);
  });

  it('a seat registered with another node key is not this node\'s to check: a restored old database or a standby machine starts', () => {
    // The seat in this database was registered with other keys (the
    // validator registered again later with this key file's keys, and this
    // database predates that; or another machine holds the seat). Refusing
    // pointed the wrong way: this node will learn the seat's keys as it syncs.
    const seat = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(seat);
    const elsewhere = makeValidator('validator-1');
    const p = producerFor(db, set, asLocalValidator(elsewhere));
    p.stop();
  });

  it('a validator says whether it can propose (GET /status), and repeats that it cannot once an epoch', () => {
    const v1 = makeValidator('validator-1');
    const v2 = makeValidator('validator-2');
    const { db, set } = freshValidatorDb(v1);
    addValidator(db, v2);
    const errors = captureErrors();
    const p = producerFor(db, set, { ...asLocalValidator(v1), vrfSecretKey: undefined });
    try {
      const s = p.proposingStatus()!;
      assert.equal(s.canPropose, false);
      assert.match(String(s.problem), /no usable VRF key pair.*will vote but never propose/s);
      assert.equal(s.stopped, false);
      assert.equal(errors.count(/no usable VRF key pair/), 1, 'said once at start');
      const check = (h: number) => (p as unknown as { checkProposing: (h: number) => void }).checkProposing(h);
      for (let h = 1; h <= 40; h++) check(h);
      assert.equal(errors.count(/Still unable to propose/), 2, 'again at blocks 16 and 32, not every block');
    } finally {
      errors.restore();
      p.stop();
    }
    const ok = producerFor(db, set, asLocalValidator(v1));
    assert.deepEqual(ok.proposingStatus(), { canPropose: true, problem: null, stopped: false });
    ok.stop();
    const observer = producerFor(db, set, { accountId: 'not-a-validator', ...generateNodeIdentity() });
    assert.equal(observer.proposingStatus(), null, 'nothing to say on an observer');
    observer.stop();
  });

  it('a block the node commits re-checks it: a seat re-keyed elsewhere is reported at once', () => {
    const v1 = makeValidator('validator-1');
    const v2 = makeValidator('validator-2');
    const { db, set } = freshValidatorDb(v1);
    addValidator(db, v2);
    const { local, remote } = splitProposer(set, db, v1, v2);
    const peer = new BusPeer();
    const producer = new BftBlockProducer({
      db,
      peerManager: peer.asPeerManager(),
      validatorSet: set,
      localValidator: asLocalValidator(local),
      day: 1,
      clock: new ManualClock(),
      startupDelayMs: 0,
    });
    const errors = captureErrors();
    try {
      producer.start();
      assert.equal(producer.proposingStatus()!.canPropose, true);
      const dom = chainDomainFor(db);
      // Another machine registered this validator again with a new VRF key (same node key).
      db.prepare('UPDATE validators SET vrf_public_key = ? WHERE account_id = ?').run(Ed25519VrfProvider.generateKeyPair().publicKey, local.accountId);
      const block = nextBlockOn(db);
      peer.deliverBlock(block, remote.accountId, remote.identity.publicKey);
      peer.deliverProposal(proposalFrom(remote, 1, 0, block.hash, dom));
      for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'prevote', 1, 0, block.hash, dom));
      for (const v of [local, remote]) peer.deliverVote(voteFrom(v, 'precommit', 1, 0, block.hash, dom));
      assert.equal(getLatestBlock(db)!.number, 1, 'committed');
      assert.equal(errors.count(/Still unable to propose at block 1.*not the one registered for that seat/s), 1);
      assert.equal(producer.proposingStatus()!.canPropose, false);
    } finally {
      errors.restore();
      producer.stop();
    }
  });

  it('a validator without its key that becomes the only active one stops consensus, saying what to do', () => {
    const v1 = makeValidator('validator-1');
    const v2 = makeValidator('validator-2');
    const { db, set } = freshValidatorDb(v1);
    addValidator(db, v2);
    const p = producerFor(db, set, { ...asLocalValidator(v1), vrfSecretKey: undefined });
    const errors = captureErrors();
    try {
      p.start();
      // The other validator leaves; this node catches up to the block after it.
      db.prepare('UPDATE validators SET is_active = 0 WHERE account_id = ?').run(v2.accountId);
      createBlock(db, 1, [], null, null, { accountId: v2.accountId, vrfSecretKey: v2.vrfSecretKey });
      p.syncToChainHead();
      const s = p.proposingStatus()!;
      assert.equal(s.stopped, true);
      assert.match(String(s.problem), /only active validator.*Restore the key file/s);
      assert.equal(errors.count(/STOPPING CONSENSUS after block 1/), 1);
      p.syncToChainHead();
      assert.equal(errors.count(/STOPPING CONSENSUS/), 1, 'said once');
      // The other validator comes back: consensus runs again.
      db.prepare('UPDATE validators SET is_active = 1 WHERE account_id = ?').run(v2.accountId);
      createBlock(db, 1, [], null, null, { accountId: v2.accountId, vrfSecretKey: v2.vrfSecretKey });
      p.syncToChainHead();
      assert.deepEqual(p.proposingStatus(), { canPropose: false, problem: p.proposingStatus()!.problem, stopped: false });
      assert.equal((p as unknown as { runtime: { driver: { running: boolean } } }).runtime.driver.running, true, 'consensus runs again');
      assert.equal(errors.count(/Resuming consensus after block 2/), 1);
    } finally {
      errors.restore();
      p.stop();
    }
  });

  it('replaying an old state where it was the only validator, with the key file it registered later: warns while a peer is ahead, never stops, and proposes once synced (fifth review D3)', () => {
    // Before, a database rebuilt from genesis refused to start, and one behind
    // stopped consensus for good during catch-up.
    const v1 = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v1);
    const newKey = Ed25519VrfProvider.generateKeyPair();
    const peer = new BusPeer();
    let peerHeight = 5;
    (peer as unknown as { getConnectedPeers: () => Array<{ blockHeight: number }> }).getConnectedPeers = () => [{ blockHeight: peerHeight }];
    const errors = captureErrors();
    const p = new BftBlockProducer({
      db,
      peerManager: peer.asPeerManager(),
      validatorSet: set,
      localValidator: { ...asLocalValidator(v1), vrfSecretKey: newKey.secretKey },
      day: 1,
      clock: new ManualClock(),
      startupDelayMs: 0,
    });
    try {
      p.start();
      // Sync: block 1 as the old chain made it (the old key), then block 2, which registered the new key.
      createBlock(db, 1, [], null, null, { accountId: v1.accountId, vrfSecretKey: v1.vrfSecretKey });
      p.syncToChainHead();
      assert.deepEqual([p.proposingStatus()!.canPropose, p.proposingStatus()!.stopped], [false, false], 'behind: it only warns');
      assert.ok(errors.count(/only active validator.*once it has caught up/s) >= 1, 'it says so');
      db.prepare('UPDATE validators SET vrf_public_key = ? WHERE account_id = ?').run(newKey.publicKey, v1.accountId);
      createBlock(db, 1, [], null, null, { accountId: v1.accountId, vrfSecretKey: v1.vrfSecretKey });
      peerHeight = 2;
      p.syncToChainHead();
      assert.deepEqual(p.proposingStatus(), { canPropose: true, problem: null, stopped: false });
      assert.equal(errors.count(/STOPPING CONSENSUS/), 0);
    } finally {
      errors.restore();
      p.stop();
    }
  });

  it('a VRF key that breaks after start makes a block without a proof (it gets NIL), never a crash', () => {
    const v = makeValidator('validator-1');
    const { db, set } = freshValidatorDb(v);
    let local = asLocalValidator(v);
    const producer = new BftBlockProducer({
      db,
      peerManager: new BusPeer().asPeerManager(),
      validatorSet: set,
      localValidator: () => local,
      day: 1,
      clock: new ManualClock(),
      startupDelayMs: 0,
    });
    try {
      const prove = (producer as unknown as { proveCandidate: (h: number, parent: unknown, round: number) => unknown }).proveCandidate.bind(producer);
      assert.ok(prove(1, getLatestBlock(db), 0), 'proves with the right key');
      local = { ...local, vrfSecretKey: 'not hex at all' };
      assert.equal(prove(1, getLatestBlock(db), 0), null);
    } finally {
      producer.stop();
    }
  });
});
