// What the node says and does about its signing record (wave 5 leftovers,
// items 2 and 3).
//
//   2. A record ahead of a reset database made the node refuse to start and
//      advise deleting the record whenever its database showed it as the only
//      validator. That database was reset, so validators added since are not
//      in it: on a real network, deleting the record lets the key sign blocks
//      it already signed differently, and lose its whole stake. Now that
//      advice is given only on a chain the operator declared private
//      (soloNetwork, set for the node's own solo chain and by dev:solo) with
//      no peers configured; anywhere else the node warns, keeps following the
//      chain, and says when deleting is safe.
//   3. When the newest copy of the record did not check out, the node used
//      the older copy without a word beyond "cut off by a crash". A whole copy
//      damaged after it was written may have held the newest vote, so the
//      older copy is one vote behind and the node could sign a different one.
//      Now a damaged copy (not a cut-off write) moves the record past every
//      round the lost vote could have been in (see signer-damaged-copy.test.ts
//      for why it no longer holds whole heights back), and a cut-off first
//      write gets a plain message that deleting it is safe.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  FileSignerStateStore,
  SignerGuard,
  signerRecordAheadOfChain,
  damagedCopyFloor,
  DAMAGED_COPY_ROUND_MARGIN,
  RESUME_MARKER,
  type SignedSlot,
} from '../src/core/consensus/signer-state.js';
import { loadConfig, type AENodeConfig } from '../src/node/config.js';
import {
  applySoloNetworkDefaults,
  declaredSoloNetwork,
  isSoloNetworkId,
  SMALL_NETWORK_PARAMS,
} from '../src/node/solo-network.js';
import { buildGenesisSet, writeGenesisSet } from '../src/node/genesis-init.js';
import { AENodeRunner } from '../src/node/runner.js';
import { getLatestBlock } from '../src/core/block.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-signer-advice-'));
  dirs.push(d);
  return d;
}

const binding = { chainDomain: `ae-test/${'11'.repeat(32)}`, publicKey: 'ab'.repeat(32) };
const X = 'aa'.repeat(32);
const Y = 'bb'.repeat(32);
const files = ['key.last-signed', 'key.last-signed.b'];

function storedCopy(seq: number, last: unknown, lock: unknown, checksum?: string): string {
  const body = { version: 2, seq, chainDomain: binding.chainDomain, publicKey: binding.publicKey, last, lock };
  return JSON.stringify({ ...body, checksum: checksum ?? createHash('sha256').update(JSON.stringify(body)).digest('hex') });
}

describe('a signing record ahead of a reset database (item 2)', () => {
  it('the only validator of a chain not declared private: a warning that says when deleting is safe, no refusal', () => {
    const r = signerRecordAheadOfChain({ lastHeight: 9, headHeight: 0, onlyValidator: true, recordFiles: files });
    assert.equal(r?.refuse, false);
    assert.match(r!.message, /Do NOT delete the record if any other computer has ever run this chain/);
    assert.match(r!.message, /only if this chain is private to this one computer/);
    assert.match(r!.message, /soloNetwork/);
  });

  it('the only validator of a private chain: refused, and told deleting is safe there', () => {
    const r = signerRecordAheadOfChain({ lastHeight: 9, headHeight: 0, onlyValidator: true, soloNetwork: true, recordFiles: files });
    assert.equal(r?.refuse, true);
    assert.match(r!.message, /deleting the record is safe/);
  });

  it("the node's own solo chain is declared private", () => {
    const config = loadConfig('/nonexistent.json');
    config.dbPath = join(tempDir(), 'solo', 'ae-node.db');
    applySoloNetworkDefaults(config);
    assert.equal(config.soloNetwork, true);
    assert.equal(isSoloNetworkId((JSON.parse(readFileSync(config.genesisConfigPath!, 'utf8')) as { networkId: string }).networkId), true);
  });

  it('soloNetwork counts only on a network id only a private chain gets, with no peers (wave 5 leftovers 2, item C)', () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    const declared = { soloNetwork: true, seedNodes: [] };
    assert.equal(declaredSoloNetwork(declared, 'ae-solo-1a2b3c4d', warn), true, "the node's own chain");
    assert.equal(declaredSoloNetwork(declared, 'ae-devnet-solo', warn), true, 'dev:solo');
    assert.deepEqual(warnings, []);
    assert.equal(declaredSoloNetwork({ soloNetwork: true, seedNodes: [{ host: 'h', port: 1 }] }, 'ae-solo-1a2b3c4d', warn), false, 'peers');
    assert.equal(declaredSoloNetwork({ seedNodes: [] }, 'ae-solo-1a2b3c4d', warn), false, 'not set');
    assert.deepEqual(warnings, []);
    // A real network's first node (others dial it, so no seed nodes) with a config copied from dev:solo.
    assert.equal(declaredSoloNetwork(declared, 'ae-mainnet', warn), false);
    assert.equal(declaredSoloNetwork(declared, 'ae-solo-but-not-really', warn), false);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /IGNORING "soloNetwork": true.*ae-mainnet/s);
  });
});

describe('a damaged copy of the signing record (item 3)', () => {
  const older: SignedSlot = { height: 6, round: 0, step: 'prevote', blockHash: X };

  it('a whole copy that fails its checksum: the older copy is used, and the record moves past the vote the damaged copy held', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    writeFileSync(second, storedCopy(5, { height: 6, round: 0, step: 'precommit', blockHash: X }, null, '00'.repeat(32)));
    const store = new FileSignerStateStore(path, binding);
    const guard = new SignerGuard(store);
    assert.deepEqual(guard.lastSigned(), older);
    const recovery = store.recovery();
    assert.equal(recovery?.file, second);
    assert.equal(recovery?.cutOff, false, 'damaged, not cut off');
    assert.deepEqual(recovery?.claimed?.last, { height: 6, round: 0, step: 'precommit', blockHash: X }, 'it still reads');

    // It still reads: its own last vote, (6, 0), or one round past the older copy's, whichever is later.
    assert.deepEqual(damagedCopyFloor({ recovery, headHeight: 5, last: older }), { height: 6, round: 1, fromClaim: true });
    // The chain is already past that height: the next one, from round 0.
    assert.deepEqual(damagedCopyFloor({ recovery, headHeight: 9, last: older }), { height: 10, round: 0, fromClaim: true });

    guard.resumeAbove({ height: 6, round: 1 });
    assert.equal(guard.startRoundFor(6), 2, 'that height starts one round past the floor');
    assert.equal(guard.approve({ height: 6, round: 0, step: 'precommit', blockHash: Y }), false, 'the slot the damaged copy held');
    assert.equal(guard.approve({ height: 6, round: 1, step: 'precommit', blockHash: null }), false, 'the floor itself');
    assert.equal(guard.approve({ height: 6, round: 2, step: 'prevote', blockHash: Y }), true, 'one round later it signs');

    // The damaged copy was written over: the next start is clean and keeps the floor.
    const again = new FileSignerStateStore(path, binding);
    const reloaded = new SignerGuard(again);
    assert.equal(again.recovery(), null);
    assert.deepEqual(reloaded.lastSigned(), { height: 6, round: 2, step: 'prevote', blockHash: Y });
  });

  it('the floor is written to the record at once, and holds across a restart before anything is signed', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    writeFileSync(second, '{"version":2,"seq":5,"chainDomain":"' + '#'.repeat(40) + '"}');
    const store = new FileSignerStateStore(path, binding);
    const guard = new SignerGuard(store);
    assert.equal(store.recovery()?.cutOff, false);
    assert.equal(store.recovery()?.claimed, null, 'nothing of its last vote reads');
    const floor = damagedCopyFloor({ recovery: store.recovery(), headHeight: 5, last: guard.lastSigned() });
    assert.deepEqual(floor, { height: 6, round: 1 + DAMAGED_COPY_ROUND_MARGIN, fromClaim: false });
    guard.resumeAbove(floor!);

    const after = new FileSignerStateStore(path, binding);
    const restarted = new SignerGuard(after);
    assert.equal(after.recovery(), null, 'no damaged copy left');
    assert.deepEqual(restarted.lastSigned(), { height: 6, round: floor!.round, step: 'precommit', blockHash: RESUME_MARKER });
    assert.equal(restarted.startRoundFor(6), floor!.round + 1);
    assert.equal(damagedCopyFloor({ recovery: after.recovery(), headHeight: 5, last: restarted.lastSigned() }), null);
  });

  it("a damaged copy that still names a later height moves the floor there (the database may have lost blocks too)", () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    writeFileSync(second, storedCopy(5, { height: 20, round: 3, step: 'prevote', blockHash: X }, null, '00'.repeat(32)));
    const store = new FileSignerStateStore(path, binding);
    store.load();
    assert.deepEqual(damagedCopyFloor({ recovery: store.recovery(), headHeight: 5, last: older }), { height: 20, round: 3, fromClaim: true });
  });

  it('a damaged copy whose last vote is not after the older copy is not believed: the margin applies', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    writeFileSync(second, storedCopy(5, { height: 2, round: 0, step: 'prevote', blockHash: X }, null, '00'.repeat(32)));
    const store = new FileSignerStateStore(path, binding);
    store.load();
    assert.deepEqual(damagedCopyFloor({ recovery: store.recovery(), headHeight: 5, last: older }), {
      height: 6,
      round: 1 + DAMAGED_COPY_ROUND_MARGIN,
      fromClaim: false,
    });
  });

  it('a copy cut off mid-write: the older copy is complete, no floor', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    const whole = storedCopy(5, { height: 6, round: 0, step: 'precommit', blockHash: X }, { height: 6, round: 0, blockHash: X });
    const afterLast = whole.slice(0, whole.indexOf('},"lock"') + 1); // ends in '}', and is still a cut-off write
    const cuts = [whole.slice(0, whole.length / 2), '', '\u0000'.repeat(64), whole.slice(0, 40) + '\u0000'.repeat(20), whole.slice(0, 5), afterLast];
    for (const cut of cuts) {
      writeFileSync(second, cut);
      const store = new FileSignerStateStore(path, binding);
      assert.deepEqual(store.load().last, older);
      assert.equal(store.recovery()?.cutOff, true, JSON.stringify(cut.slice(-20)));
      assert.equal(damagedCopyFloor({ recovery: store.recovery(), headHeight: 5, last: older }), null);
    }
  });

  it('a whole copy with a character wrong in the middle is damaged, not cut off', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    const whole = storedCopy(5, { height: 6, round: 0, step: 'precommit', blockHash: X }, null);
    const at = whole.indexOf('"round"') + 1;
    const damaged = [
      whole.slice(0, at - 1) + '#' + whole.slice(at), // a broken key: not valid JSON before its end
      whole.slice(0, at - 1) + '#' + whole.slice(at, whole.indexOf('"checksum"')), // the same, and shorter: not a cut-off write either
      whole.slice(0, whole.length - 2) + ' }', // the checksum's closing quote gone: a complete checksum, so whole
      whole.slice(0, whole.length - 1), // even its last '}' gone: the same
    ];
    for (const text of damaged) {
      writeFileSync(second, text);
      const store = new FileSignerStateStore(path, binding);
      store.load();
      assert.equal(store.recovery()?.cutOff, false, JSON.stringify(text.slice(-20)));
    }
  });

  it('the first save cut off: a plain message that deleting it is safe', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const whole = storedCopy(1, older, null);
    writeFileSync(path, whole.slice(0, 30));
    assert.throws(
      () => new FileSignerStateStore(path, binding).load(),
      /cut off the first time.*never sent.*safe to delete/s,
    );
  });

  it('the only copy damaged (not cut off): the careful message, not "safe to delete"', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    writeFileSync(path, storedCopy(3, older, null, '00'.repeat(32)));
    assert.throws(
      () => new FileSignerStateStore(path, binding).load(),
      (e: unknown) => /cannot be read/.test((e as Error).message) && !/safe to delete/.test((e as Error).message),
    );
  });
});

describe('end to end on a one-validator chain', () => {
  function soloConfig(dbPath: string): AENodeConfig {
    const config = loadConfig('/nonexistent.json');
    Object.assign(config, { dbPath, apiPort: 0, p2pPort: 0, logLevel: 'error', blockIntervalMs: 50, bftStartupDelayMs: 0 });
    return config;
  }
  async function runFor(config: AENodeConfig, opts: { untilHeight?: number; ms?: number }): Promise<number> {
    const runner = new AENodeRunner(config);
    try {
      runner.start();
      const db = runner.getDb();
      const deadline = Date.now() + (opts.ms ?? 20_000);
      while (Date.now() < deadline) {
        if (opts.untilHeight !== undefined && (getLatestBlock(db)?.number ?? 0) >= opts.untilHeight) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return getLatestBlock(db)?.number ?? 0;
    } finally {
      runner.stop();
    }
  }
  /** The same chain, pointed at by hand (as an operator's config would), so nothing cleans the record up. */
  function byHand(dbPath: string, solo: { genesisPath: string; keystorePath: string; accountId: string }, extra: Partial<AENodeConfig>) {
    const c = soloConfig(dbPath);
    Object.assign(c, {
      genesisConfigPath: solo.genesisPath,
      nodeKeyPath: solo.keystorePath,
      bftLocalAccountId: solo.accountId,
      nodeId: solo.accountId,
      seedNodes: [],
      ...extra,
    });
    return c;
  }

  it("a real network's first node with soloNetwork copied into its config: ignored, so no refusal and no 'safe to delete' (item C)", async () => {
    const dir = tempDir();
    const set = buildGenesisSet({
      networkId: 'ae-test-founder',
      validatorCount: 1,
      names: ['validator-1'],
      initialEarnedDisplay: 5000,
      stakeDisplay: 1000,
      protocolParams: { ...SMALL_NETWORK_PARAMS },
    });
    const { specPath, keystorePaths } = writeGenesisSet(join(dir, 'network'), set);
    const founder = { genesisPath: specPath, keystorePath: keystorePaths[0], accountId: set.keystores[0].accountId };
    const dbPath = join(dir, 'node', 'ae-node.db');
    assert.ok((await runFor(byHand(dbPath, founder, {}), { untilHeight: 3 })) >= 3);
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });

    // Its only validator, no seed nodes (the others dial it), and "soloNetwork": true from a dev config.
    const head = await runFor(byHand(dbPath, founder, { soloNetwork: true }), { ms: 1500 });
    assert.equal(head, 0, 'started, and signed nothing below the record');
    assert.ok(
      FileSignerStateStore.filesFor(`${founder.keystorePath}.last-signed`).some((f) => existsSync(f)),
      'the record is still there',
    );
  });

  it('a reset database on a chain not declared private: the node starts, warns, and does not sign', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'solo', 'ae-node.db');
    const first = soloConfig(dbPath);
    const solo = applySoloNetworkDefaults(first)!;
    assert.ok((await runFor(first, { untilHeight: 3 })) >= 3);
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });

    for (const extra of [{}, { soloNetwork: true, seedNodes: [{ host: '127.0.0.1', port: 1 }] }]) {
      const head = await runFor(byHand(dbPath, solo, extra), { ms: 1500 });
      assert.equal(head, 0, `no block signed below the record (${JSON.stringify(extra)})`);
      for (const f of [`${solo.keystorePath}.last-signed`, `${solo.keystorePath}.last-signed.b`]) {
        if (existsSync(f)) readFileSync(f); // still there: nothing deleted it
      }
    }
  });

  it('a damaged newest copy on a one-validator chain not declared private: it keeps committing, and starts clean next time', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'solo', 'ae-node.db');
    const first = soloConfig(dbPath);
    const solo = applySoloNetworkDefaults(first)!;
    const reached = await runFor(first, { untilHeight: 3 });
    assert.ok(reached >= 3);

    // Damage the newest copy as a whole (its checksum no longer matches).
    const copies = FileSignerStateStore.filesFor(`${solo.keystorePath}.last-signed`);
    const seqOf = (f: string) => (existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as { seq: number }).seq : 0);
    const newest = seqOf(copies[0]) > seqOf(copies[1]) ? copies[0] : copies[1];
    const parsed = JSON.parse(readFileSync(newest, 'utf8')) as Record<string, unknown>;
    writeFileSync(newest, JSON.stringify({ ...parsed, checksum: '00'.repeat(32) }));

    // Not declared private: the old height hold stopped this chain for good (quorum is this one validator).
    const after = await runFor(byHand(dbPath, solo, {}), { untilHeight: reached + 3 });
    assert.ok(after >= reached + 3, `the only validator signs on (${after})`);

    // The damaged copy was written over: nothing to recover from on the next start.
    const store = new FileSignerStateStore(`${solo.keystorePath}.last-signed`, {
      chainDomain: JSON.parse(readFileSync(newest, 'utf8')).chainDomain,
      publicKey: JSON.parse(readFileSync(newest, 'utf8')).publicKey,
    });
    store.load();
    assert.equal(store.recovery(), null);
  });
});
