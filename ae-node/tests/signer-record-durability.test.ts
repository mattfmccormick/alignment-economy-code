// The validator's signing record survives a power cut, refuses a damaged or
// edited record, and does not stall a one-validator chain that was started
// over (December 2026 recovery review).
//
//   6. The record was one file replaced by a rename. A rename is not durable
//      until its folder is flushed, which Windows cannot do, so a power cut
//      could bring back an older record and let the node sign a second,
//      different vote (slashed at 100%). Now it is two copies written in turn,
//      each flushed before the vote goes out, each with a sequence number and
//      a checksum; a torn write can only damage the copy being written, and
//      the other one still holds the last vote actually sent.
//   7. A record for this chain and key whose "last" or "lock" entry was not a
//      vote or lock read as "nothing signed", so the node would sign anything.
//      Now it stops the node with a plain message.
//   5. A record ahead of the database (the database was deleted or replaced,
//      the record kept) stalled a one-validator chain for good: the guard
//      would not sign below the record's height and nobody else could make
//      those blocks. Now that refuses to start with what to do, and a solo
//      development chain whose database is gone forgets the record with it.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  FileSignerStateStore,
  SignerGuard,
  signerRecordAheadOfChain,
  type SignedSlot,
} from '../src/core/consensus/signer-state.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function recordPath(): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-signer-durable-'));
  dirs.push(d);
  return join(d, 'node-key.json.last-signed');
}

const binding = { chainDomain: `ae-test/${'11'.repeat(32)}`, publicKey: 'ab'.repeat(32) };
const X = 'aa'.repeat(32);
const Y = 'bb'.repeat(32);
const Z = 'cc'.repeat(32);

/** Run `fn` while every fs.writeSync writes only the first half of its text and then fails, like a power cut mid-write. */
function withTornWrites<T>(fn: () => T): T {
  const real = fs.writeSync;
  (fs as { writeSync: unknown }).writeSync = (fd: number, data: string | Uint8Array) => {
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    real(fd, text.slice(0, Math.floor(text.length / 2)));
    throw new Error('power cut');
  };
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    (fs as { writeSync: unknown }).writeSync = real;
    syncBuiltinESMExports();
  }
}

/** A copy as the store writes it (format 3), with a correct checksum over whatever fields it is given. */
function storedCopy(seq: number, last: unknown, lock: unknown): string {
  const body = { version: 3, seq, chainDomain: binding.chainDomain, publicKey: binding.publicKey, last, lock };
  const checksum = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return JSON.stringify({ ...body, checksum });
}

describe('the signing record survives a power cut mid-write', () => {
  it('a torn write damages only the copy being written; the last vote actually sent is still there', () => {
    const path = recordPath();
    const [first, second] = FileSignerStateStore.filesFor(path);
    const a: SignedSlot = { height: 4, round: 0, step: 'prevote', blockHash: X };
    const b: SignedSlot = { height: 4, round: 0, step: 'precommit', blockHash: X };
    const c: SignedSlot = { height: 5, round: 0, step: 'prevote', blockHash: Y };

    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(g.approve(a), true);
    assert.equal(g.approve(b), true);
    assert.ok(existsSync(first) && existsSync(second), 'two copies, written in turn');

    // The power goes while C is being written: C is never released.
    assert.equal(withTornWrites(() => g.approve(c)), false, 'a vote whose record was not written is not signed');
    const torn = [first, second].filter((f) => {
      try {
        JSON.parse(readFileSync(f, 'utf8'));
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(torn.length, 1, 'exactly one copy was torn');

    // On restart the intact copy wins, and it holds B, the last vote sent.
    const store = new FileSignerStateStore(path, binding);
    assert.deepEqual(store.load().last, b);
    const after = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(after.approve({ ...b, blockHash: Z }), false, 'still refuses a second, different precommit at B');
    assert.equal(after.approve(c), true, 'and goes on from there');
    // The torn copy is overwritten by the next write; both copies read again.
    for (const f of [first, second]) JSON.parse(readFileSync(f, 'utf8'));
    assert.deepEqual(new FileSignerStateStore(path, binding).load().last, c);
  });

  it('a record with both copies damaged stops the node', () => {
    const path = recordPath();
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, '{"version":2,"seq":3,');
    writeFileSync(second, '{"version":2,"seq":4,');
    assert.throws(() => new FileSignerStateStore(path, binding).load(), /signing record .* cannot be read/);
  });

  it('an old single-file record (format 1): set aside when it is for another chain, refused when it is for this one', () => {
    // This release needs a new genesis, so a format-1 record belongs to an
    // older chain. One for this chain means the genesis was reused, and the
    // old format cannot bound a lost save: refuse, with what to do.
    const path = recordPath();
    const last: SignedSlot = { height: 9, round: 1, step: 'precommit', blockHash: X };
    const legacy = (chainDomain: string) =>
      JSON.stringify({ version: 1, chainDomain, publicKey: binding.publicKey, last, lock: { height: 9, round: 1, blockHash: X } });
    writeFileSync(path, legacy(binding.chainDomain));
    assert.throws(
      () => new SignerGuard(new FileSignerStateStore(path, binding)),
      /older version of the node for this same chain.*new genesis.*past height 10/s,
    );
    writeFileSync(path, legacy(`ae-test/${'22'.repeat(32)}`));
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(g.lastSigned(), null, 'a fresh record for this chain');
    assert.equal(g.approve({ height: 1, round: 0, step: 'prevote', blockHash: Y }), true);
    assert.deepEqual(new FileSignerStateStore(path, binding).load().last, { height: 1, round: 0, step: 'prevote', blockHash: Y });
  });
});

describe('a record whose entries are not what the node writes stops it (it does not read as "nothing signed")', () => {
  const badLast = { height: '12', round: 0, step: 'precommit', blockHash: X };
  const badLock = { height: 12, round: 'zero', blockHash: X };

  it('an old single-file record for this chain, malformed or not, is refused (see above)', () => {
    const path = recordPath();
    writeFileSync(path, JSON.stringify({ version: 1, ...binding, last: badLast, lock: null }));
    assert.throws(() => new FileSignerStateStore(path, binding).load(), /older version of the node for this same chain/);
  });

  it('a new-format record with a correct checksum but a malformed last vote', () => {
    const path = recordPath();
    writeFileSync(path, storedCopy(1, badLast, null));
    assert.throws(() => new FileSignerStateStore(path, binding).load(), /"last" entry is not a signed vote/);
  });

  it('a new-format record with a correct checksum but a malformed lock', () => {
    const path = recordPath();
    writeFileSync(path, storedCopy(1, null, badLock));
    assert.throws(() => new FileSignerStateStore(path, binding).load(), /"lock" entry is not a lock/);
  });

  it('a well-formed record with nothing signed yet still loads', () => {
    const path = recordPath();
    writeFileSync(path, storedCopy(1, null, null));
    assert.deepEqual(new FileSignerStateStore(path, binding).load(), { last: null, lock: null });
  });
});

describe('a signing record ahead of the database', () => {
  const files = ['key.last-signed', 'key.last-signed.b'];

  it('is not "ahead" when nothing was signed or the record is at most one height past the head', () => {
    assert.equal(signerRecordAheadOfChain({ lastHeight: null, headHeight: 0, onlyValidator: true, recordFiles: files }), null);
    assert.equal(signerRecordAheadOfChain({ lastHeight: 8, headHeight: 7, onlyValidator: true, recordFiles: files }), null);
    assert.equal(signerRecordAheadOfChain({ lastHeight: 7, headHeight: 7, onlyValidator: true, recordFiles: files }), null);
  });

  it('refuses to start the only validator of a private chain, naming the files to delete', () => {
    // signer-record-advice.test.ts covers a chain not declared private.
    const r = signerRecordAheadOfChain({ lastHeight: 9, headHeight: 7, onlyValidator: true, soloNetwork: true, recordFiles: files });
    assert.equal(r?.refuse, true);
    assert.match(r!.message, /only validator/);
    assert.match(r!.message, /key\.last-signed and key\.last-signed\.b/);
  });

  it('only warns on a network with other validators (it syncs past the record)', () => {
    const r = signerRecordAheadOfChain({ lastHeight: 9, headHeight: 0, onlyValidator: false, recordFiles: files });
    assert.equal(r?.refuse, false);
    assert.match(r!.message, /synced past height 9/);
  });
});
