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
//      Now a damaged copy (not a cut-off write) makes the node sign nothing
//      through max(head at boot + 1, last signed + 1), and a cut-off first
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
  signingHoldAfterRecovery,
  type SignedSlot,
} from '../src/core/consensus/signer-state.js';
import { loadConfig, type AENodeConfig } from '../src/node/config.js';
import { applySoloNetworkDefaults } from '../src/node/solo-network.js';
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
  });
});

describe('a damaged copy of the signing record (item 3)', () => {
  const older: SignedSlot = { height: 6, round: 0, step: 'prevote', blockHash: X };

  it('a whole copy that fails its checksum: the older copy is used, and signing holds through max(head + 1, last + 1)', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    writeFileSync(second, storedCopy(5, { height: 6, round: 0, step: 'precommit', blockHash: X }, null, '00'.repeat(32)));
    const store = new FileSignerStateStore(path, binding);
    const guard = new SignerGuard(store);
    assert.deepEqual(guard.lastSignedHeight(), 6);
    const recovery = store.recovery();
    assert.equal(recovery?.file, second);
    assert.equal(recovery?.cutOff, false, 'damaged, not cut off');

    assert.equal(signingHoldAfterRecovery({ recovery, headHeight: 5, lastHeight: 6 }), 7);
    assert.equal(signingHoldAfterRecovery({ recovery, headHeight: 9, lastHeight: 6 }), 10);
    assert.equal(signingHoldAfterRecovery({ recovery, headHeight: 5, lastHeight: 6, soloNetwork: true }), null, 'a private chain signs on');

    guard.holdThrough(7);
    assert.equal(guard.approve({ height: 6, round: 1, step: 'prevote', blockHash: Y }), false);
    assert.equal(guard.approve({ height: 7, round: 0, step: 'prevote', blockHash: Y }), false);
    assert.equal(guard.approve({ height: 8, round: 0, step: 'prevote', blockHash: Y }), true, 'past the hold it signs again');
  });

  it("a damaged copy that still names a higher height makes the hold longer (the database may have lost blocks too)", () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    writeFileSync(second, storedCopy(5, { height: 20, round: 0, step: 'prevote', blockHash: X }, null, '00'.repeat(32)));
    const store = new FileSignerStateStore(path, binding);
    store.load();
    assert.equal(store.recovery()?.claimedHeight, 20);
    assert.equal(signingHoldAfterRecovery({ recovery: store.recovery(), headHeight: 5, lastHeight: 6 }), 20);
  });

  it('a copy cut off mid-write: the older copy is complete, no hold', () => {
    const dir = tempDir();
    const path = join(dir, 'node-key.json.last-signed');
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, older, null));
    const whole = storedCopy(5, { height: 6, round: 0, step: 'precommit', blockHash: X }, null);
    for (const cut of [whole.slice(0, whole.length / 2), '', '\u0000'.repeat(64), whole.slice(0, 40) + '\u0000'.repeat(20)]) {
      writeFileSync(second, cut);
      const store = new FileSignerStateStore(path, binding);
      assert.deepEqual(store.load().last, older);
      assert.equal(store.recovery()?.cutOff, true, JSON.stringify(cut.slice(0, 20)));
      assert.equal(signingHoldAfterRecovery({ recovery: store.recovery(), headHeight: 5, lastHeight: 6 }), null);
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

  it('a damaged newest copy holds signing back on a chain not declared private, not on a private one', async () => {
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

    const held = await runFor(byHand(dbPath, solo, {}), { ms: 1500 });
    assert.equal(held, reached, 'the only validator signs nothing through the next height, so the chain waits');

    // The hold is not remembered: a private chain carries on at once.
    const damagedAgain = JSON.parse(readFileSync(newest, 'utf8')) as Record<string, unknown>;
    if (damagedAgain.checksum !== '00'.repeat(32)) writeFileSync(newest, JSON.stringify({ ...damagedAgain, checksum: '00'.repeat(32) }));
    const after = await runFor(byHand(dbPath, solo, { soloNetwork: true }), { untilHeight: held + 2 });
    assert.ok(after >= held + 2, `a private chain signs on (${after})`);
  });
});
