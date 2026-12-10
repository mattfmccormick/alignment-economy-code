// Recovering the validator's signing record when its newest copy cannot be
// trusted (wave 5 signer review). The fix of wave 5 leftovers 2 guessed how
// far the lost save could reach and trusted what the damaged copy still said.
// A review found double-sign and halt paths in that:
//
//   1. The rewrite after a recovery went over the damaged copy and could be
//      cut short (a crash, a full disk). The next start then saw a cut-off
//      copy, which counted as "never sent", and resumed from the older copy:
//      a second vote for the lost slot. Now a cut-off copy is recovered like
//      any other, and a rewrite that fails stops the node at start-up.
//   2. The floor came from the database's head. A database behind the votes
//      (replaced, restored) put the floor a height too low.
//   3. The 10-round margin was not a bound: failed saves let rounds pass
//      unrecorded, and a damaged copy's own round was used as is.
//   2 and 3 are fixed by a rule, not a margin: every message is saved one step
//      past the save before it (a placeholder is saved first when it would
//      not be), so the lost save, if a message, was in the good copy's round
//      or the next one. The floor is exact and needs neither the database
//      nor the damaged copy.
//   4. What the damaged copy said (a height with a flipped bit, an old chain)
//      could hold the node back for good. Nothing is taken from it now.
//   5. A copy deleted, quarantined, or replaced from a backup was ignored, and
//      a whole copy cut short before its checksum looked like a crash. Now a
//      missing copy, sequence numbers not one apart, and a cut-off copy all
//      recover the same way.
//
// A record this cannot bound (the copy left was written by an older version)
// refuses to start with a plain instruction instead.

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
  isNextStep,
  isPlaceholder,
  PLACEHOLDER_MARKER,
  RESUME_MARKER,
  type ISignerStateStore,
  type SignedSlot,
  type SignerState,
} from '../src/core/consensus/signer-state.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function recordPath(): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-signer-recovery-'));
  dirs.push(d);
  return join(d, 'node-key.json.last-signed');
}

const binding = { chainDomain: `ae-test/${'11'.repeat(32)}`, publicKey: 'ab'.repeat(32) };
const oldChain = { ...binding, chainDomain: `ae-test/${'22'.repeat(32)}` };
const X = 'aa'.repeat(32);
const Y = 'bb'.repeat(32);

type Step = SignedSlot['step'];
const slot = (height: number, round: number, step: Step, blockHash: string | null): SignedSlot => ({ height, round, step, blockHash });
const floorAt = (height: number, round: number): SignedSlot => slot(height, round, 'precommit', RESUME_MARKER);

/** A copy as the store writes it (format 3 unless told otherwise), with a correct checksum unless one is given. */
function storedCopy(
  seq: number,
  last: unknown,
  opts: { version?: number; checksum?: string; chainDomain?: string; lock?: unknown } = {},
): string {
  const body = {
    version: opts.version ?? 3,
    seq,
    chainDomain: opts.chainDomain ?? binding.chainDomain,
    publicKey: binding.publicKey,
    last,
    lock: opts.lock ?? null,
  };
  return JSON.stringify({ ...body, checksum: opts.checksum ?? createHash('sha256').update(JSON.stringify(body)).digest('hex') });
}

/** Sign `msgs` in order with a fresh guard over the record at `path`. */
function sign(path: string, msgs: SignedSlot[], b = binding): SignerGuard {
  const g = new SignerGuard(new FileSignerStateStore(path, b));
  for (const m of msgs) assert.equal(g.approve(m), true, `signs ${JSON.stringify(m)}`);
  return g;
}

/** The copy with the highest sequence number that reads. */
function newestCopy(path: string): string {
  const seq = (f: string) => {
    try {
      return (JSON.parse(readFileSync(f, 'utf8')) as { seq: number }).seq;
    } catch {
      return -1;
    }
  };
  const [a, b] = FileSignerStateStore.filesFor(path);
  return seq(a) > seq(b) ? a : b;
}

/** The newest copy damaged as a whole: its last vote no longer reads. */
function garble(path: string): string {
  const file = newestCopy(path);
  const text = readFileSync(file, 'utf8');
  const at = text.indexOf('"last":') + '"last":{'.length;
  writeFileSync(file, text.slice(0, at) + '#'.repeat(20) + text.slice(at + 20));
  return file;
}

/** A height crossed: two messages at height 5, then the first at height 6 (prevote for Y), which is the save that gets lost. */
const UP_TO_6_0: SignedSlot[] = [slot(5, 0, 'prevote', X), slot(5, 0, 'precommit', X), slot(6, 0, 'prevote', Y)];

/** Run `fn` with fs.writeSync replaced (the store's import sees the replacement). */
function withWriteSync<T>(fake: (real: typeof fs.writeSync, fd: number, data: string | Uint8Array, offset?: number) => number, fn: () => T): T {
  const real = fs.writeSync;
  (fs as { writeSync: unknown }).writeSync = (fd: number, data: string | Uint8Array, offset?: number) => fake(real, fd, data, offset);
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    (fs as { writeSync: unknown }).writeSync = real;
    syncBuiltinESMExports();
  }
}
const bytesOf = (data: string | Uint8Array, offset?: number) =>
  (typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength)).subarray(
    typeof data === 'string' ? 0 : (offset ?? 0),
  );

describe('item 1: the rewrite after a recovery can be cut short or fail', () => {
  it('a rewrite cut short (empty, or part of it) leaves the good copy, and the next start resumes at the same place', () => {
    const path = recordPath();
    sign(path, UP_TO_6_0);
    garble(path);
    const first = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.deepEqual(first.recoveredFloor(), floorAt(6, 0));
    const rewritten = FileSignerStateStore.filesFor(path).find((f) => readFileSync(f, 'utf8').includes(RESUME_MARKER))!;
    assert.ok(rewritten, 'the rewrite went over the copy that failed');
    const whole = readFileSync(rewritten, 'utf8');

    for (const cut of ['', whole.slice(0, 25), whole.slice(0, whole.indexOf(',"checksum"'))]) {
      writeFileSync(rewritten, cut);
      const again = new SignerGuard(new FileSignerStateStore(path, binding));
      assert.deepEqual(again.recoveredFloor(), floorAt(6, 0), JSON.stringify(cut.slice(-20)));
      assert.equal(again.approve(slot(6, 0, 'prevote', null)), false, 'never a second prevote at (6, 0)');
      assert.equal(again.startRoundFor(6), 1);
      writeFileSync(rewritten, cut); // undo the recovery's own rewrite for the next case
    }
  });

  it('a disk error part-way through the rewrite stops the node at start-up, and the next start is still safe', () => {
    const path = recordPath();
    sign(path, UP_TO_6_0);
    garble(path);
    withWriteSync(
      (real, fd, data, offset) => {
        const bytes = bytesOf(data, offset);
        real(fd, bytes.subarray(0, Math.floor(bytes.length / 2)));
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      },
      () =>
        assert.throws(
          () => new SignerGuard(new FileSignerStateStore(path, binding)),
          /could not be rewritten.*no space left.*does not start until it can write its signing record.*Do not delete/s,
        ),
    );
    const after = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.deepEqual(after.recoveredFloor(), floorAt(6, 0));
    assert.equal(after.approve(slot(6, 0, 'prevote', null)), false);
    assert.equal(after.approve(slot(6, 1, 'prevote', null)), true);
  });

  it('a store that cannot save at all: the node does not start (it does not go on with the floor in memory only)', () => {
    const path = recordPath();
    sign(path, UP_TO_6_0);
    garble(path);
    const store = new FileSignerStateStore(path, binding);
    const failing: ISignerStateStore = {
      load: () => store.load(),
      save: () => {
        throw new Error('read-only file system');
      },
      recovery: () => store.recovery(),
    };
    assert.throws(() => new SignerGuard(failing), /could not be rewritten.*read-only file system/s);
  });

  it('a write that takes several calls is finished before the vote is signed', () => {
    const path = recordPath();
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    // The system writes at most 16 bytes per call (a full disk, a signal): the rest must still be written.
    const ok = withWriteSync(
      (real, fd, data, offset) => real(fd, bytesOf(data, offset).subarray(0, 16)),
      () => g.approve(slot(3, 0, 'prevote', X)),
    );
    assert.equal(ok, true);
    for (const f of FileSignerStateStore.filesFor(path)) JSON.parse(readFileSync(f, 'utf8'));
    assert.deepEqual(new FileSignerStateStore(path, binding).load().last, slot(3, 0, 'prevote', X));
  });
});

describe('items 2 and 3: every message is saved one step past the save before it', () => {
  function recordingStore(): ISignerStateStore & { saves: SignedSlot[] } {
    let state: SignerState = { last: null, lock: null };
    const saves: SignedSlot[] = [];
    return {
      saves,
      load: () => state,
      save: (s) => {
        state = s;
        saves.push(s.last!);
      },
    };
  }

  it('the first message at a height, and one after skipped rounds, get a placeholder saved first', () => {
    const store = recordingStore();
    const g = new SignerGuard(store);
    for (const m of [
      slot(5, 0, 'prevote', X),
      slot(5, 0, 'precommit', X),
      slot(5, 4, 'prevote', null), // rounds 1 to 3 skipped
      slot(5, 5, 'proposal', Y),
      slot(6, 0, 'proposal', Y),
    ]) {
      assert.equal(g.approve(m), true);
    }
    assert.deepEqual(store.saves, [
      slot(5, -1, 'precommit', PLACEHOLDER_MARKER),
      slot(5, 0, 'prevote', X),
      slot(5, 0, 'precommit', X),
      slot(5, 3, 'precommit', PLACEHOLDER_MARKER),
      slot(5, 4, 'prevote', null),
      slot(5, 5, 'proposal', Y),
      slot(6, -1, 'precommit', PLACEHOLDER_MARKER),
      slot(6, 0, 'proposal', Y),
    ]);
    store.saves.forEach((s, i) => {
      if (!isPlaceholder(s)) assert.ok(i > 0 && isNextStep(store.saves[i - 1], s), `message ${i} is one step past the save before it`);
    });
    assert.equal(g.approve(slot(5, 3, 'precommit', null)), false, 'nothing is signed at a placeholder');
    assert.equal(g.startRoundFor(6), 1);
  });

  it('a placeholder that cannot be saved means the message is not signed', () => {
    let failPlaceholders = true;
    let state: SignerState = { last: null, lock: null };
    const g = new SignerGuard({
      load: () => state,
      save: (s) => {
        if (failPlaceholders && s.last && isPlaceholder(s.last)) throw new Error('disk full');
        state = s;
      },
    });
    assert.equal(g.approve(slot(5, 0, 'prevote', X)), false);
    assert.equal(g.lastSigned(), null, 'nothing recorded, nothing signed');
    failPlaceholders = false;
    assert.equal(g.approve(slot(5, 0, 'prevote', X)), true);
  });

  it('item 2: a database behind the votes does not matter; the floor comes from the record alone', () => {
    // The lost save was the first prevote at height 6. The database may have
    // been replaced and start at 0, or have lost blocks: the guard never asks
    // it. The good copy holds the placeholder saved on entering height 6.
    const path = recordPath();
    sign(path, UP_TO_6_0);
    garble(path);
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.deepEqual(g.recoveredFloor(), floorAt(6, 0));
    assert.equal(g.approve(slot(6, 0, 'prevote', null)), false, 'no second prevote at (6, 0) (the old floor from head + 1 was too low)');
    assert.equal(g.startRoundFor(6), 1);
    assert.equal(g.approve(slot(7, 0, 'prevote', X)), true, 'once the chain is past height 6 it signs as usual');
  });

  it('item 3: rounds passed while saves failed, then the copy holding the vote was damaged with its round reading lower', () => {
    const path = recordPath();
    const store = new FileSignerStateStore(path, binding);
    let failing = false;
    const g = new SignerGuard({
      load: () => store.load(),
      save: (s) => {
        if (failing) throw new Error('disk full');
        store.save(s);
      },
    });
    assert.equal(g.approve(slot(6, 0, 'prevote', null)), true);
    assert.equal(g.approve(slot(6, 0, 'precommit', null)), true);
    failing = true;
    for (let r = 1; r <= 8; r++) {
      assert.equal(g.approve(slot(6, r, 'prevote', null)), false);
      assert.equal(g.approve(slot(6, r, 'precommit', null)), false);
    }
    failing = false;
    assert.equal(g.approve(slot(6, 9, 'prevote', X)), true);
    // A bit flips in the copy holding that prevote: round 9 now reads as 1.
    const file = newestCopy(path);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"round":9', '"round":1'));

    const after = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.deepEqual(after.recoveredFloor(), floorAt(6, 9), 'one round past the placeholder before round 9, not past round 1 or 0 + 10');
    assert.equal(after.approve(slot(6, 9, 'prevote', null)), false, 'no second prevote at (6, 9)');
    assert.equal(after.startRoundFor(6), 10);
  });
});

describe('item 4: nothing is taken from the copy that failed', () => {
  it('a height that reads far higher (a flipped bit) does not hold the node back', () => {
    const path = recordPath();
    sign(path, [slot(15, 0, 'prevote', X), slot(15, 0, 'precommit', X), slot(16, 0, 'prevote', Y)]);
    const file = newestCopy(path);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"height":16', '"height":96'));
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.deepEqual(g.recoveredFloor(), floorAt(16, 0), 'not height 96');
    assert.equal(g.approve(slot(16, 1, 'prevote', X)), true);
    assert.equal(g.approve(slot(17, 0, 'prevote', X)), true);
  });

  it('a damaged copy from an old chain the key was used on does not hold the new chain back', () => {
    const path = recordPath();
    const [first, second] = FileSignerStateStore.filesFor(path);
    // The old chain's copy now claims a higher sequence number and height 50000, and its checksum fails.
    writeFileSync(first, storedCopy(3, slot(50000, 0, 'precommit', X), { chainDomain: oldChain.chainDomain, checksum: '00'.repeat(32) }));
    writeFileSync(second, storedCopy(4, slot(1, 0, 'prevote', X)));
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.deepEqual(g.recoveredFloor(), floorAt(1, 1), 'one round past the good copy, not height 50000');
    assert.equal(g.approve(slot(1, 2, 'prevote', Y)), true);
    assert.equal(g.approve(slot(2, 0, 'prevote', Y)), true);
  });

  it('the copy left is for an old chain: the lost save was this chain\'s first, a placeholder, so it starts clean', () => {
    const path = recordPath();
    sign(path, [slot(50000, 0, 'prevote', X), slot(50000, 0, 'precommit', X)], oldChain);
    garble(path); // the newest copy (the old chain's) fails; the copy left is the old chain's too
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(g.lastSigned(), null);
    assert.equal(g.approve(slot(1, 0, 'proposal', X)), true);
  });
});

describe('item 5: copies replaced, removed or cut short', () => {
  it('5a: the newest copy deleted (or quarantined): resume one round past the copy left', () => {
    const path = recordPath();
    sign(path, UP_TO_6_0);
    rmSync(newestCopy(path));
    const store = new FileSignerStateStore(path, binding);
    const g = new SignerGuard(store);
    assert.equal(store.recovery()?.kind, 'missing');
    assert.deepEqual(g.recoveredFloor(), floorAt(6, 0));
    assert.equal(g.approve(slot(6, 0, 'prevote', null)), false);
    assert.ok(FileSignerStateStore.filesFor(path).every((f) => existsSync(f)), 'both copies written again');
  });

  it('5a: a lone copy after the first save (the second copy, with the first message, gone)', () => {
    const path = recordPath();
    sign(path, [slot(1, 0, 'prevote', X)]);
    const [first, second] = FileSignerStateStore.filesFor(path);
    assert.ok(readFileSync(first, 'utf8').includes(PLACEHOLDER_MARKER), 'the first save is the placeholder');
    rmSync(second);
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.deepEqual(g.recoveredFloor(), floorAt(1, 0));
    assert.equal(g.approve(slot(1, 0, 'prevote', null)), false);
  });

  it('5a: the newest copy replaced by an older backup (sequence numbers not one apart)', () => {
    const path = recordPath();
    const [first] = FileSignerStateStore.filesFor(path);
    const g0 = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(g0.approve(UP_TO_6_0[0]), true);
    const backup = readFileSync(first, 'utf8'); // sequence 1
    for (const m of UP_TO_6_0.slice(1)) assert.equal(g0.approve(m), true); // sequences 3 to 5; 5 is the first copy again
    writeFileSync(first, backup);
    const store = new FileSignerStateStore(path, binding);
    const g = new SignerGuard(store);
    assert.equal(store.recovery()?.kind, 'out-of-sequence');
    assert.deepEqual(g.recoveredFloor(), floorAt(6, 0));
    assert.equal(g.approve(slot(6, 0, 'prevote', null)), false);
  });

  it('5a, the limit: both copies restored together from one backup read as an ordinary record (never restore it)', () => {
    const path = recordPath();
    const files = FileSignerStateStore.filesFor(path);
    const g0 = new SignerGuard(new FileSignerStateStore(path, binding));
    for (const m of UP_TO_6_0.slice(0, 2)) assert.equal(g0.approve(m), true);
    const backup = files.map((f) => readFileSync(f, 'utf8'));
    assert.equal(g0.approve(UP_TO_6_0[2]), true); // the prevote for Y at (6, 0)
    files.forEach((f, i) => writeFileSync(f, backup[i]));
    const store = new FileSignerStateStore(path, binding);
    const g = new SignerGuard(store);
    assert.equal(store.recovery(), null, 'not detectable');
    assert.deepEqual(g.recoveredFloor(), floorAt(5, 1), 'only the usual one round past the last save it can see');
    assert.equal(g.approve(slot(6, 0, 'prevote', null)), true, 'so a second prevote at (6, 0) goes out');
  });

  it('5b: a whole copy cut short before its checksum is recovered like any other', () => {
    const path = recordPath();
    sign(path, UP_TO_6_0);
    const file = newestCopy(path);
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.slice(0, text.indexOf(',"checksum"')));
    const store = new FileSignerStateStore(path, binding);
    const g = new SignerGuard(store);
    assert.equal(store.recovery()?.kind, 'cut-off');
    assert.deepEqual(g.recoveredFloor(), floorAt(6, 0));
    assert.equal(g.approve(slot(6, 0, 'prevote', null)), false);
  });
});

describe('records the recovery cannot bound refuse to start, with what to do', () => {
  it('a copy an older version wrote for this chain (format 2), whatever is next to it', () => {
    const path = recordPath();
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, slot(6, 0, 'prevote', X), { version: 2 }));
    for (const other of [storedCopy(5, slot(6, 0, 'precommit', X), { checksum: '00'.repeat(32) }), storedCopy(5, slot(6, 0, 'precommit', X), { version: 2 })]) {
      writeFileSync(second, other);
      assert.throws(
        () => new SignerGuard(new FileSignerStateStore(path, binding)),
        /older version of the node for this same chain.*start the network from a new genesis.*past height 7/s,
      );
    }
  });

  it('a failed copy next to a copy for this chain with nothing signed in it', () => {
    const path = recordPath();
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, null));
    writeFileSync(second, '');
    assert.throws(() => new SignerGuard(new FileSignerStateStore(path, binding)), /holds nothing signed on this chain.*delete both copies/s);
  });

  it('a slot at round -2 is not a vote (only placeholders use -1)', () => {
    const path = recordPath();
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(4, slot(6, -1, 'precommit', PLACEHOLDER_MARKER)));
    writeFileSync(second, storedCopy(5, slot(6, -2, 'precommit', PLACEHOLDER_MARKER)));
    assert.throws(() => new FileSignerStateStore(path, binding).load(), /"last" entry is not a signed vote/);
    writeFileSync(second, storedCopy(5, slot(6, 0, 'prevote', X)));
    assert.deepEqual(new FileSignerStateStore(path, binding).load().last, slot(6, 0, 'prevote', X));
  });

  it('"safe to delete" only when what is left of a lone cut-off copy shows it was the first save', () => {
    const path = recordPath();
    const safe = /cut off the first time.*safe to delete/s;
    for (const [text, isSafe] of [
      ['{"version":3,"seq":1,"chainDo', true],
      ['{"version":2,"seq":1,', true],
      ['', false], // an empty file could be a later copy cut short, the other one gone
      ['{"version":3,"se', false],
      ['{"version":3,"seq":7,"chainDo', false],
    ] as const) {
      writeFileSync(path, text);
      assert.throws(
        () => new FileSignerStateStore(path, binding).load(),
        (e: unknown) => safe.test((e as Error).message) === isSafe && /signing record/.test((e as Error).message),
        JSON.stringify(text),
      );
    }
  });
});

// Review round 4 (R1 to R5): faults a single copy can have that the record
// could not see, or that stopped a node a small network needs.

describe('R1: every start moves one round past the last save', () => {
  it('a copy that silently went back to its previous contents (the pair looks ordinary, one save behind) is covered', () => {
    const path = recordPath();
    const [first] = FileSignerStateStore.filesFor(path);
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    for (const m of UP_TO_6_0.slice(0, 2)) assert.equal(g.approve(m), true);
    const before = readFileSync(first, 'utf8'); // sequence 3
    assert.equal(g.approve(UP_TO_6_0[2]), true); // placeholder (6, -1) as 4, the prevote for Y at (6, 0) as 5, in the first copy
    writeFileSync(first, before); // a write the drive acknowledged and lost, or a sync tool putting the old file back
    const store = new FileSignerStateStore(path, binding);
    const after = new SignerGuard(store);
    assert.equal(store.recovery(), null, 'sequence numbers 3 and 4: nothing looks wrong');
    assert.deepEqual(after.recoveredFloor(), floorAt(6, 0));
    assert.equal(after.approve(slot(6, 0, 'prevote', null)), false, 'no second prevote at (6, 0)');
    assert.equal(after.startRoundFor(6), 1);
  });

  it('a plain restart costs one round in the middle of a height and nothing between heights; each start moves one more', () => {
    const path = recordPath();
    const open = () => new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(open().approve(slot(6, 0, 'prevote', X)), true);
    const first = open();
    assert.deepEqual(first.recoveredFloor(), floorAt(6, 1));
    assert.equal(first.startRoundFor(6), 2);
    const second = open(); // the save after the first start's floor could have been in round 2
    assert.equal(second.startRoundFor(6), 3);
    assert.equal(second.approve(slot(6, 3, 'prevote', X)), true);
    assert.equal(second.approve(slot(6, 3, 'precommit', X)), true);
    const third = open(); // height 6 is committed: height 7 starts at round 0, still locked on X at 6
    assert.equal(third.startRoundFor(7), 0);
    assert.deepEqual(third.lockFor(6), { blockHash: X, round: 3 });
  });
});

/** Run `fn` with fs.readFileSync failing (EIO) for the files `fails` says. */
function withReadFailures<T>(fails: (file: string) => boolean, fn: () => T): T {
  const real = fs.readFileSync;
  (fs as { readFileSync: unknown }).readFileSync = (p: unknown, ...rest: unknown[]) => {
    if (typeof p === 'string' && fails(p)) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
    return (real as (...a: unknown[]) => unknown)(p, ...rest);
  };
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    (fs as { readFileSync: unknown }).readFileSync = real;
    syncBuiltinESMExports();
  }
}

describe('R2: one bad copy never stops the node when the other is good', () => {
  function twoSaves(): { path: string; files: [string, string] } {
    const path = recordPath();
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(g.approve(slot(5, 0, 'prevote', X)), true); // placeholder (5, -1) in the first copy, the prevote in the second
    assert.equal(g.approve(slot(5, 0, 'precommit', X)), true); // the first copy again
    return { path, files: FileSignerStateStore.filesFor(path) };
  }

  it('a format digit flipped in either copy (3 to 7, or 3 to 1), or a copy replaced by other JSON, counts as damaged', () => {
    const edits: Array<[number, (t: string) => string, string]> = [
      [0, (t) => t.replace('"version":3', '"version":7'), '3 to 7 in the first copy'],
      [1, (t) => t.replace('"version":3', '"version":7'), '3 to 7 in the second copy'],
      [1, (t) => t.replace('"version":3', '"version":1'), '3 to 1 in the second copy'],
      [0, () => '{"hello":1}', 'the first copy replaced by JSON without a version'],
      [1, (t) => JSON.stringify({ ...(JSON.parse(t) as object), version: undefined }), 'the version removed from the second copy'],
    ];
    for (const [which, edit, what] of edits) {
      const { path, files } = twoSaves();
      writeFileSync(files[which], edit(readFileSync(files[which], 'utf8')));
      const store = new FileSignerStateStore(path, binding);
      const g = new SignerGuard(store);
      assert.equal(store.recovery()?.kind, 'damaged', what);
      assert.deepEqual(g.recoveredFloor(), floorAt(5, 1), what);
      assert.equal(g.approve(slot(5, 0, 'precommit', Y)), false, what);
    }
  });

  it('a copy that checks out in a format this version does not know was written by a newer version: refuse', () => {
    const path = recordPath();
    const [first, second] = FileSignerStateStore.filesFor(path);
    writeFileSync(first, storedCopy(6, slot(5, 1, 'prevote', X), { version: 4 }));
    writeFileSync(second, storedCopy(5, slot(5, 0, 'precommit', X)));
    assert.throws(() => new SignerGuard(new FileSignerStateStore(path, binding)), /format 4.*written by a newer version of the node; run that version/s);
  });

  it('a copy that cannot be read is retried, and counts as damaged while it stays unreadable', () => {
    const { path, files } = twoSaves();
    let failures = 2;
    const transient = withReadFailures(
      (f) => f === files[0] && failures-- > 0,
      () => {
        const store = new FileSignerStateStore(path, binding);
        return { g: new SignerGuard(store), recovery: store.recovery() };
      },
    );
    assert.equal(transient.recovery, null, 'read on the third try');
    assert.deepEqual(transient.g.recoveredFloor(), floorAt(5, 1));

    const { path: path2, files: files2 } = twoSaves();
    const persistent = withReadFailures(
      (f) => f === files2[0],
      () => {
        const store = new FileSignerStateStore(path2, binding);
        return { g: new SignerGuard(store), recovery: store.recovery() };
      },
    );
    assert.equal(persistent.recovery?.kind, 'damaged');
    assert.match(persistent.recovery!.detail, /could not be read.*i\/o error/);
    assert.deepEqual(persistent.g.recoveredFloor(), floorAt(5, 1), 'one round past the prevote in the copy that reads');

    const { path: path3 } = twoSaves();
    assert.throws(
      () => withReadFailures((f) => f.includes('last-signed'), () => new SignerGuard(new FileSignerStateStore(path3, binding))),
      /cannot be read.*could not be read/s,
    );
  });

  it('R3: after an old chain\'s single-file record, a format-3 copy whose digit flipped to 1 is damaged, not an old record', () => {
    const path = recordPath();
    const [first] = FileSignerStateStore.filesFor(path);
    writeFileSync(
      first,
      JSON.stringify({ version: 1, chainDomain: oldChain.chainDomain, publicKey: binding.publicKey, last: slot(5, 0, 'precommit', X), lock: null }),
    );
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(g.lastSigned(), null, 'the old chain\'s record is set aside');
    // A placeholder (sequence 1) goes to the second copy, the prevote (sequence 2) over the old record.
    assert.equal(g.approve(slot(5, 1, 'prevote', Y)), true);
    writeFileSync(first, readFileSync(first, 'utf8').replace('"version":3', '"version":1'));
    const after = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.deepEqual(after.recoveredFloor(), floorAt(5, 1), 'one round past the placeholder, not read as an old record at sequence 0');
    assert.equal(after.approve(slot(5, 1, 'prevote', null)), false);
  });
});

describe('records older versions wrote (R4, R5): this release starts from a new genesis', () => {
  it('R4: a lone format-2 copy is refused for this chain, and set aside for another', () => {
    const path = recordPath();
    writeFileSync(path, storedCopy(1, slot(5, 0, 'prevote', X), { version: 2 }));
    assert.throws(() => new SignerGuard(new FileSignerStateStore(path, binding)), /older version of the node for this same chain.*past height 6/s);
    writeFileSync(path, storedCopy(1, slot(5, 0, 'prevote', X), { version: 2, chainDomain: oldChain.chainDomain }));
    const g = new SignerGuard(new FileSignerStateStore(path, binding));
    assert.equal(g.lastSigned(), null);
    assert.equal(g.approve(slot(1, 0, 'prevote', X)), true);
  });

  it("R5: upgrading over an old chain's format-2 pair, a first save cut short still starts fresh (nothing was signed here)", () => {
    for (const cut of ['torn', 'empty'] as const) {
      const path = recordPath();
      const [first, second] = FileSignerStateStore.filesFor(path);
      writeFileSync(first, storedCopy(9, slot(800, 0, 'precommit', X), { version: 2, chainDomain: oldChain.chainDomain }));
      writeFileSync(second, storedCopy(10, slot(801, 0, 'prevote', X), { version: 2, chainDomain: oldChain.chainDomain }));
      const g = new SignerGuard(new FileSignerStateStore(path, binding));
      // The first save for this chain (a placeholder, over the older copy) is cut short by a crash.
      const signed = withWriteSync(
        (real, fd, data, offset) => {
          const bytes = bytesOf(data, offset);
          real(fd, bytes.subarray(0, cut === 'torn' ? 30 : 0));
          throw new Error('power cut');
        },
        () => g.approve(slot(1, 0, 'prevote', X)),
      );
      assert.equal(signed, false);
      if (cut === 'empty') writeFileSync(first, '');
      const store = new FileSignerStateStore(path, binding);
      const after = new SignerGuard(store);
      assert.ok(store.recovery() === null, 'nothing to recover for this chain');
      assert.equal(after.lastSigned(), null, `${cut}: a fresh record`);
      assert.equal(after.approve(slot(1, 0, 'prevote', X)), true);
      assert.ok(readFileSync(second, 'utf8').includes('"version":3'), 'the message went over the other old copy');
    }
  });
});
