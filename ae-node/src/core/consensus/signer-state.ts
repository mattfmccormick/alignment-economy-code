// Double-sign protection: what this validator last signed, kept on disk.
//
// Signing two different votes for the same (height, round, step) is slashable
// (consensus.double_sign_slash_percent, 100% by default), and an honest node
// can do it by accident: it prevotes block X, crashes, restarts, enters the
// same round fresh, and prevotes block Y. Nothing used to remember the first
// vote across the restart.
//
// The guard keeps the last message signed (height, round, step, block hash)
// and the lock (the last non-NIL precommit), and is asked before every
// proposal, prevote and precommit:
//
//   - an earlier slot than the last one signed: refuse (we have moved past it)
//   - the same slot: allow only the same block hash (re-signing the same vote
//     is not equivocation, see slashing.ts), refuse anything else
//   - a later slot: write it durably first, then allow
//
// The write happens before the message is returned to be broadcast, so a crash
// can lose a signed message that never left the node but never the record of
// one that did. After a restart the consensus loop starts the height at one
// round past the last one recorded there (every start first records one more
// round, see below), carrying the lock, so it does not even try to sign into
// a round it already spoke in (BftDriver).
//
// Node-local, never part of consensus state. The record lives next to the node
// key (it belongs to the key, not the chain database: wiping the database to
// resync must not forget what the key signed) and is bound to the chain
// (network id and genesis hash) and the key. A record for another chain or
// another key is ignored, so reusing a key on a fresh genesis starts clean.
//
// Durability. The record is two files, written in turn, each overwritten in
// place and flushed to disk (fsync) before the message is released, each
// carrying a sequence number and a checksum. A crash can tear only the copy
// being written; the other copy still holds the record before it.
//
// Every message is saved exactly one step past the save before it: the same
// round at a later step, or the next round at the same height (isNextStep). A
// message that is not (the first one at a new height, or one that skips
// rounds) gets a placeholder saved first, the slot just before it, which
// marks the slots in between as never to be signed; nothing is signed at a
// placeholder, and a failed placeholder save means the message is not signed
// either (SignerGuard.approve). So whatever the save after a copy held, if it
// was a message, it was one step past that copy's last slot.
//
// That save may be gone without a trace: a copy can silently go back to its
// previous contents (a write the drive acknowledged but lost, a sync tool or
// "previous versions" restoring it), and then the two copies look like an
// ordinary pair one save behind. So on every start the node treats every slot
// the save after its newest good copy could have been as signed: it moves the
// record one round past that copy's last slot (resumeFloorAfter) and rewrites
// it before it signs anything. That bound is exact whatever the database
// holds and takes nothing from a copy that failed; it costs one round when the
// node restarts in the middle of a height, and nothing between heights. When
// the other copy is damaged, cut off, missing, or out of sequence, the start
// is the same and the node also says what it found (SignerRecordRecovery).
//
// Not detectable: both copies restored together from one backup. Never
// restore the record from a backup. (The old single file was replaced by a
// rename, and a rename is not durable until its folder is flushed, which
// Windows offers no way to do: a crash could bring back an older record and
// let the node sign a second, different vote, slashed at 100%.)

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { logger } from '../../node/logger.js';
import type { LockState } from './round-controller.js';

export type SignStep = 'proposal' | 'prevote' | 'precommit';

const STEP_ORDER: Record<SignStep, number> = { proposal: 1, prevote: 2, precommit: 3 };

/** One message this validator signed. */
export interface SignedSlot {
  height: number;
  round: number;
  step: SignStep;
  /** null for a NIL vote. */
  blockHash: string | null;
}

export interface SignerState {
  /** The last message signed, or null if none on this chain with this key. */
  last: SignedSlot | null;
  /** The last non-NIL precommit: the Tendermint lock, restored after a restart. */
  lock: { height: number; round: number; blockHash: string } | null;
}

/** Where the signer state lives. save() must be durable (or throw) when it returns. */
export interface ISignerStateStore {
  load(): SignerState;
  save(state: SignerState): void;
  /**
   * After load(): set when the newest copy cannot be trusted to be the last
   * save, so the save after it may have been lost (FileSignerStateStore).
   */
  recovery?(): SignerRecordRecovery | null;
}

/** What the consensus loop asks before signing, and when entering a height. */
export interface ISignerGuard {
  /** May this node sign `msg`? When true, the message is already recorded durably. */
  approve(msg: SignedSlot): boolean;
  /** Round to start `height` at: one past the last round signed there, else 0. */
  startRoundFor(height: number): number;
  /** The lock to carry into `height`, if this node precommitted a block there. */
  lockFor(height: number): LockState | undefined;
}

const emptyState = (): SignerState => ({ last: null, lock: null });

/** In-memory store: protects within one process only. Tests and observers. */
export class MemorySignerStateStore implements ISignerStateStore {
  private state: SignerState = emptyState();
  load(): SignerState {
    return { last: this.state.last, lock: this.state.lock };
  }
  save(state: SignerState): void {
    this.state = { last: state.last, lock: state.lock };
  }
}

function isSlot(v: unknown): v is SignedSlot {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    Number.isSafeInteger(o.height) &&
    Number.isSafeInteger(o.round) &&
    (o.round as number) >= -1 && // -1: a placeholder at a new height (placeholderBefore)
    (o.step === 'proposal' || o.step === 'prevote' || o.step === 'precommit') &&
    (o.blockHash === null || typeof o.blockHash === 'string')
  );
}

function isLock(v: unknown): v is SignerState['lock'] {
  if (v === null) return true;
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return Number.isSafeInteger(o.height) && Number.isSafeInteger(o.round) && typeof o.blockHash === 'string';
}

/** Block the thread briefly (retrying a write Windows refused because something held the file). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The record format this code writes. Version 3 keeps each save exactly one
 * step past the save before it (placeholders, see SignerGuard.approve).
 * Older nodes refuse to read version 3, so they cannot write a save that
 * breaks that rule after it.
 *
 * Formats 1 and 2, written by older nodes, did not keep that rule, so a save
 * lost after one cannot be bounded. This release needs every network to start
 * from a new genesis, so a copy in an old format belongs to an older chain:
 * it is set aside like any record for another chain. One that names this
 * chain means the genesis was reused, and the node refuses to start.
 *
 * A later format must keep this checksum (the same fields, in recordBody's
 * order, with its own version number), so that this version can tell a copy
 * written by a newer node (checksum good: refuse to run on it) from a damaged
 * one (checksum bad: the other copy carries the record).
 */
const RECORD_VERSION = 3;

/** One copy of the record, as stored. Version 1 is the old single file (no sequence, no checksum). */
interface StoredRecord {
  version: number;
  seq: number;
  chainDomain: unknown;
  publicKey: unknown;
  last: unknown;
  lock: unknown;
}

/** The text a copy's checksum covers: every field but the checksum, in a fixed order. */
function recordBody(r: StoredRecord): string {
  return JSON.stringify({
    version: r.version,
    seq: r.seq,
    chainDomain: r.chainDomain,
    publicKey: r.publicKey,
    last: r.last,
    lock: r.lock,
  });
}

const checksumOf = (r: StoredRecord): string => createHash('sha256').update(recordBody(r)).digest('hex');

/**
 * A copy read from disk, or why it does not count (cut off, damaged). Throws
 * only for a copy that checks out in a format this version does not know.
 *
 *   - formats 3 (this version) and 2 (older versions) count only when their
 *     sequence number and checksum check out;
 *   - format 1, the old single file, has neither, so it counts only in the
 *     first file and only with neither field present (a format-3 copy whose
 *     version digit flipped to 1 still has both: damaged, not old);
 *   - any other version is damaged unless its checksum checks out, as a later
 *     format's must (RECORD_VERSION): then a newer version of the node wrote
 *     it, and this one refuses to run on it.
 */
function parseRecord(text: string, legacyAllowed: boolean): StoredRecord | { broken: string } {
  let o: Record<string, unknown>;
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { broken: 'it is not a JSON object' };
    o = v as Record<string, unknown>;
  } catch (err) {
    return { broken: `it is not valid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (o.version === 1 && legacyAllowed && !('seq' in o) && !('checksum' in o)) {
    return { version: 1, seq: 0, chainDomain: o.chainDomain, publicKey: o.publicKey, last: o.last, lock: o.lock };
  }
  const r: StoredRecord = {
    version: o.version as number,
    seq: o.seq as number,
    chainDomain: o.chainDomain,
    publicKey: o.publicKey,
    last: o.last,
    lock: o.lock,
  };
  const seqOk = Number.isSafeInteger(r.seq) && r.seq >= 1;
  if (o.version === 2 || o.version === RECORD_VERSION) {
    if (!seqOk) return { broken: 'its sequence number is missing or not a whole number' };
    if (o.checksum !== checksumOf(r)) return { broken: 'its checksum does not match its contents' };
    return r;
  }
  if (typeof o.version === 'number' && seqOk && o.checksum === checksumOf(r)) {
    throw new Error(
      `it is format ${o.version}, which this version of the node does not know (it was written by a newer ` +
        'version of the node; run that version)',
    );
  }
  return {
    broken:
      `its format (${JSON.stringify(o.version ?? null)}) is not one this version reads and its checksum does not ` +
      'match: damaged (or written by a newer version of the node)',
  };
}

/** Read one copy, retrying briefly when something holds it (as save does); null if it is gone. Throws if it stays unreadable. */
function readCopy(file: string): string | null {
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (attempt >= 5) throw err;
      pause(20 * (attempt + 1));
    }
  }
}

/**
 * Does this broken copy look like a write cut off by a crash (nothing, zero
 * bytes, or the start of what save() writes), rather than a whole copy
 * damaged afterwards? Both are recovered the same way (a whole copy cut short
 * looks exactly like a crash mid-write, so a cut-off copy is not trusted to
 * have been for a vote never sent); this only picks the words of the log
 * message, and whether a lone cut-off first save may be called safe to delete.
 *
 * save() writes one JSON.stringify'd object ending in its 64-hex checksum, so
 * a cut-off write is the start of such a text: it does not parse, has nothing
 * wrong in it before it stops (isJsonPrefix), and stops before the checksum
 * is complete. The cut can land anywhere, including just after an inner
 * object's '}'. A whole copy damaged later either still parses (and fails its
 * checksum), has a character wrong in the middle, or holds a complete
 * checksum: damaged, in each case.
 */
function looksCutOff(text: string): boolean {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0) end--; // a zero-filled tail
  const t = text.slice(0, end);
  if (t.trim() === '') return true; // empty, or only zero bytes
  if (t.includes('\u0000')) return false;
  const openings = ['{"version":2,', `{"version":${RECORD_VERSION},`];
  if (!openings.some((o) => t.startsWith(o) || o.startsWith(t))) return false;
  if (/"checksum":"[0-9a-f]{64}/.test(t)) return false; // written to its end: a whole copy
  try {
    JSON.parse(t);
    return false;
  } catch {
    return isJsonPrefix(t);
  }
}

/**
 * Is `t` the start of some JSON text with nothing wrong in it before it ends?
 * (True for a complete text too; looksCutOff asks only about text that does
 * not parse.)
 */
function isJsonPrefix(t: string): boolean {
  const stack: string[] = [];
  // What may come next: a value, a key, a colon, a comma or close, nothing.
  let want: 'value' | 'firstValue' | 'key' | 'firstKey' | 'colon' | 'next' | 'end' = 'value';
  const afterValue = (): typeof want => (stack.length > 0 ? 'next' : 'end');
  let i = 0;
  while (i < t.length) {
    const c = t[i];
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t') {
      i++;
      continue;
    }
    if (want === 'end') return false;
    if (want === 'colon') {
      if (c !== ':') return false;
      want = 'value';
      i++;
      continue;
    }
    if (want === 'next') {
      const top = stack[stack.length - 1];
      if (c === ',') {
        want = top === '{' ? 'key' : 'value';
      } else if ((c === '}' && top === '{') || (c === ']' && top === '[')) {
        stack.pop();
        want = afterValue();
      } else {
        return false;
      }
      i++;
      continue;
    }
    if ((want === 'firstKey' && c === '}') || (want === 'firstValue' && c === ']')) {
      stack.pop();
      want = afterValue();
      i++;
      continue;
    }
    if (want === 'key' || want === 'firstKey') {
      if (c !== '"') return false;
      const end = stringEnd(t, i);
      if (end < 0) return false;
      if (end > t.length) return true; // stops inside the key
      i = end;
      want = 'colon';
      continue;
    }
    // A value.
    if (c === '{' || c === '[') {
      stack.push(c);
      want = c === '{' ? 'firstKey' : 'firstValue';
      i++;
      continue;
    }
    if (c === '"') {
      const end = stringEnd(t, i);
      if (end < 0) return false;
      if (end > t.length) return true; // stops inside the string
      i = end;
      want = afterValue();
      continue;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      let j = i;
      while (j < t.length && '+-.eE0123456789'.includes(t[j])) j++;
      if (j === t.length) return true; // stops inside (or just after) the number
      if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(t.slice(i, j))) return false;
      i = j;
      want = afterValue();
      continue;
    }
    const literal = ['true', 'false', 'null'].find((w) => t.startsWith(w, i) || w.startsWith(t.slice(i)));
    if (!literal) return false;
    if (!t.startsWith(literal, i)) return true; // stops inside the literal
    i += literal.length;
    want = afterValue();
  }
  return true;
}

/**
 * Index just past the JSON string that starts at t[i] (a '"'); t.length + 1
 * when t ends inside it; -1 when something in it is not valid JSON.
 */
function stringEnd(t: string, i: number): number {
  for (let j = i + 1; j < t.length; j++) {
    const c = t[j];
    if (t.charCodeAt(j) < 0x20) return -1;
    if (c === '"') return j + 1;
    if (c !== '\\') continue;
    const e = t[j + 1];
    if (e === undefined) return t.length + 1;
    if (e === 'u') {
      const hex = t.slice(j + 2, j + 6);
      if (!/^[0-9a-fA-F]*$/.test(hex)) return -1;
      if (hex.length < 4) return t.length + 1;
      j += 5;
    } else if ('"\\/bfnrt'.includes(e)) {
      j += 1;
    } else {
      return -1;
    }
  }
  return t.length + 1;
}

/** What load() found wrong next to its newest good copy. */
export interface SignerRecordRecovery {
  /**
   * cut-off: the other copy was cut off mid-write (a crash);
   * damaged: the other copy does not check out as a whole, or cannot be read;
   * missing: there is no other copy;
   * out-of-sequence: the two copies are not consecutive saves (one of them
   * was replaced, from a backup or by hand).
   */
  kind: 'cut-off' | 'damaged' | 'missing' | 'out-of-sequence';
  /** The copy that did not count. */
  file: string;
  /** What was wrong with it. */
  detail: string;
  /** kind === 'cut-off'. */
  cutOff: boolean;
}

/** Flush a folder's entries to disk (a newly created file). POSIX only: Windows has no way to, and NTFS journals them. */
function fsyncDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  let fd: number | null = null;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch (err) {
    // Some filesystems refuse fsync on a folder; the file itself is flushed.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'EISDIR' && code !== 'EPERM' && code !== 'EBADF') throw err;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * The record next to the node key: two copies, `<path>` and `<path>.b`,
 * written in turn (see the durability note at the top of this file). Bound to
 * the chain and the key: a record for anything else reads as empty. A record
 * that cannot be read, or whose newest copy does not have the expected shape,
 * stops the node at boot rather than letting it sign blind.
 */
export class FileSignerStateStore implements ISignerStateStore {
  /** Sequence number of the newest copy on disk (0: none yet). */
  private seq = 0;
  /** Which copy (index into files) holds that newest record, if any. */
  private newest: number | null = null;
  /** Set by load() when its newest copy cannot be trusted to be the last save (see recovery()). */
  private recovered: SignerRecordRecovery | null = null;
  private readonly files: [string, string];

  constructor(
    private readonly path: string,
    private readonly binding: { chainDomain: string; publicKey: string },
  ) {
    this.files = FileSignerStateStore.filesFor(path);
  }

  /** Every file the record for `path` may occupy. Delete all of them to forget it. */
  static filesFor(path: string): [string, string] {
    return [path, `${path}.b`];
  }

  private unreadable(detail: string): Error {
    return new Error(
      `The validator's signing record (${this.files.join(', ')}) cannot be read: ${detail}. It stops this ` +
        'validator from signing two different votes for the same round, which costs its whole stake. Starting ' +
        'without it is only safe if this node has not voted in the last few minutes of the chain: stop it, wait ' +
        'until the chain has moved on by a block, delete those files, and start again.',
    );
  }

  /**
   * Set by load() when the copy next to the newest good one is cut off,
   * damaged, unreadable, missing, or out of sequence: what was found, for
   * SignerGuard to report. (SignerGuard moves the record past the save after
   * the newest good copy on every start anyway, see resumeFloorAfter.)
   */
  recovery(): SignerRecordRecovery | null {
    return this.recovered;
  }

  private namesThisChain(r: StoredRecord): boolean {
    return r.chainDomain === this.binding.chainDomain && r.publicKey === this.binding.publicKey;
  }

  load(): SignerState {
    const good: Array<{ index: number; record: StoredRecord }> = [];
    const broken: Array<{ index: number; detail: string; cutOff: boolean; text: string }> = [];
    this.recovered = null;
    this.files.forEach((file, index) => {
      if (!existsSync(file)) return;
      let text: string | null;
      try {
        text = readCopy(file);
      } catch (err) {
        // A copy that stays unreadable (a disk error, a program holding it)
        // counts as damaged: the other copy, if good, carries the record.
        broken.push({ index, detail: `it could not be read (${err instanceof Error ? err.message : String(err)})`, cutOff: false, text: '' });
        return;
      }
      if (text === null) return; // gone since the check
      let parsed: StoredRecord | { broken: string };
      try {
        // Only the first file can be an old single-file record.
        parsed = parseRecord(text, index === 0);
      } catch (err) {
        throw this.unreadable(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if ('broken' in parsed) {
        broken.push({ index, detail: parsed.broken, cutOff: looksCutOff(text), text });
      } else {
        good.push({ index, record: parsed });
      }
    });
    if (good.length === 0) {
      if (broken.length === 0) return emptyState();
      // Only the first copy, cut off, and what is left of it shows it was the
      // first save: that save was interrupted, so nothing it was for left this
      // node. Say so plainly; deleting it is safe. (Anything else unreadable,
      // an empty file included, gets the careful message: it could be a later
      // copy cut short, with the other one gone.)
      const only = broken[0];
      const firstSave = /^\{"version":[23],"seq":1,/.test(only.text.trim());
      if (broken.length === 1 && only.index === 0 && only.cutOff && firstSave && !existsSync(this.files[1])) {
        throw new Error(
          `The validator's signing record (${this.files[0]}) was cut off the first time it was being written ` +
            '(the node stopped in the middle of saving it). The vote it was being saved for was never sent, ' +
            `because a vote goes out only after its record is saved. It is safe to delete ${this.files[0]} and ` +
            'start the node again.',
        );
      }
      throw this.unreadable(broken.map((b) => `${this.files[b.index]}: ${b.detail}`).join('; '));
    }
    // An old-format copy for this chain: see RECORD_VERSION.
    const stale = good.find((g) => g.record.version < RECORD_VERSION && this.namesThisChain(g.record));
    if (stale) throw this.oldFormatForThisChain(stale.index, stale.record);
    good.sort((a, b) => b.record.seq - a.record.seq);
    const { index, record } = good[0];
    this.seq = record.seq;
    this.newest = index;
    const recovery = this.recoveryFor(good, broken);
    if (!this.namesThisChain(record)) {
      // The newest good copy is for another chain or key (in any format).
      // This chain's first save is always a placeholder (SignerGuard.approve)
      // and its second overwrites this copy, so with this copy still there at
      // most that placeholder was saved: nothing was signed on this chain.
      // (Only this version signs on this chain: records older versions wrote
      // for it are refused above.)
      logger.info(
        'bft',
        recovery
          ? `Signing record copy ${recovery.file}: ${recovery.detail}. The other copy is for another chain or key, ` +
              'so nothing was signed on this one yet; starting a fresh record.'
          : `Signing record ${this.files[index]} is for another chain or key; starting a fresh one`,
      );
      return emptyState();
    }
    this.recovered = recovery;
    // A record for this chain and key whose fields are not what this code
    // writes was edited or damaged in a way the checksum could not catch.
    // Reading it as "nothing signed" would let the node sign anything, so
    // refuse.
    if (record.last !== null && !isSlot(record.last)) {
      throw this.unreadable(`${this.files[index]}: its "last" entry is not a signed vote (height, round, step, block hash)`);
    }
    if (!isLock(record.lock)) {
      throw this.unreadable(`${this.files[index]}: its "lock" entry is not a lock (height, round, block hash)`);
    }
    return { last: record.last as SignedSlot | null, lock: record.lock };
  }

  /** The refusal for a record an older version wrote for this same chain (see RECORD_VERSION). */
  private oldFormatForThisChain(index: number, record: StoredRecord): Error {
    const past = isSlot(record.last) ? `height ${record.last.height + 1}` : 'the height in that file plus one';
    return new Error(
      `The validator's signing record (${this.files.join(', ')}) was written by an older version of the node ` +
        `for this same chain (${this.files[index]}, format ${record.version}). That format did not save every vote ` +
        'one step past the last, so this version cannot bound a vote that may have been lost from it. This ' +
        'release needs every network to start from a new genesis, so this means the old genesis was reused: start ' +
        `the network from a new genesis. Only if this chain must be kept: stop this node, wait until the chain is ` +
        `past ${past} (other validators have to make those blocks), then delete those files and start again.`,
    );
  }

  /**
   * Why the newest good copy may not be the last save, or null when it is.
   * Copies are written in turn, so two good copies are always consecutive
   * saves (sequence numbers one apart); anything else means a save may be
   * missing.
   */
  private recoveryFor(
    good: Array<{ index: number; record: StoredRecord }>,
    broken: Array<{ index: number; detail: string; cutOff: boolean; text: string }>,
  ): SignerRecordRecovery | null {
    const [newest, other] = good;
    if (broken.length > 0) {
      const b = broken[0];
      return { kind: b.cutOff ? 'cut-off' : 'damaged', file: this.files[b.index], detail: b.detail, cutOff: b.cutOff };
    }
    if (other) {
      if (newest.record.seq - other.record.seq === 1) return null;
      return {
        kind: 'out-of-sequence',
        file: this.files[other.index],
        detail:
          `its sequence number is ${other.record.seq} and the other copy's is ${newest.record.seq}, but copies ` +
          'written in turn are always one apart, so one of them was replaced (restored from a backup, or by hand)',
        cutOff: false,
      };
    }
    // A lone copy: the save after it went to the other file. (Even the first
    // save is only a placeholder, with the message after it in the other copy.)
    return {
      kind: 'missing',
      file: this.files[newest.index === 0 ? 1 : 0],
      detail:
        newest.record.seq === 1
          ? 'it does not exist (only one save so far, or it was deleted)'
          : 'it is missing (deleted, moved, or quarantined by another program)',
      cutOff: false,
    };
  }

  save(state: SignerState): void {
    // Never overwrite the newest copy: write the other one.
    const index = this.newest === 0 ? 1 : 0;
    const file = this.files[index];
    const record: StoredRecord = {
      version: RECORD_VERSION,
      seq: this.seq + 1,
      chainDomain: this.binding.chainDomain,
      publicKey: this.binding.publicKey,
      last: state.last,
      lock: state.lock,
    };
    const text = JSON.stringify({ ...JSON.parse(recordBody(record)), checksum: checksumOf(record) });
    const created = !existsSync(file);
    // Windows refuses to open a file something else (an antivirus or sync
    // tool) briefly holds. Retry a few times before giving up; the caller then
    // refuses to sign, which is the safe failure.
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = openSync(file, 'w', 0o600);
        try {
          const bytes = Buffer.from(text, 'utf8');
          for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
        pause(20 * (attempt + 1));
      }
    }
    if (created) fsyncDirectory(dirname(file));
    this.seq = record.seq;
    this.newest = index;
  }
}

/**
 * What to do when this validator's signing record is AHEAD of its chain: the
 * record says the key signed at `lastHeight`, but the database only reaches
 * `headHeight`. A validator signs at height h only after committing h - 1, so
 * an intact database is never more than one height behind the record; this
 * means the database was deleted or restored from an older copy while the
 * record (next to the key) survived. The guard will not sign below the
 * record's height, so:
 *
 *   - on a private chain (`soloNetwork`: the operator's config says no other
 *     computer runs this chain, no peers are configured, and the network id
 *     is one only a private chain gets; solo-network.ts declaredSoloNetwork)
 *     where this node
 *     is the only validator, nobody else can make the blocks it is waiting
 *     for and it would never sign again: refuse to start, naming the files
 *     and saying deleting them is safe here;
 *   - anywhere else, warn and keep following the chain: it syncs up from
 *     peers and signs again once past that height.
 *
 * "Only validator" alone is not enough to advise deleting: it is read from
 * this same database, which was reset, so validators added since are not in
 * it. A node told to delete its record there would sign blocks it already
 * signed differently, and lose its whole stake.
 *
 * Returns null when the record is not ahead.
 */
export function signerRecordAheadOfChain(input: {
  lastHeight: number | null;
  headHeight: number;
  onlyValidator: boolean;
  /** The operator declared a private chain (solo-network.ts declaredSoloNetwork). */
  soloNetwork?: boolean;
  recordFiles: readonly string[];
}): { refuse: boolean; message: string } | null {
  const { lastHeight, headHeight } = input;
  if (lastHeight === null || lastHeight <= headHeight + 1) return null;
  const files = input.recordFiles.join(' and ');
  const intro =
    `This validator's signing record says it already signed at height ${lastHeight}, but its database only ` +
    `reaches block ${headHeight}. The database was most likely deleted or replaced while the record next to ` +
    'the key was kept.';
  if (input.onlyValidator && input.soloNetwork) {
    return {
      refuse: true,
      message:
        `${intro} This is a private chain and this node is its only validator, so no one else can make those ` +
        `blocks, and it will never sign below height ${lastHeight + 1}: the chain would stand still. No other ` +
        `computer runs this chain, so deleting the record is safe: stop the node, delete ${files}, and start again.`,
    };
  }
  return {
    refuse: false,
    message:
      `${intro} Signing is paused until this node has synced past height ${lastHeight} from its peers; it ` +
      'follows the chain meanwhile. Do NOT delete the record if any other computer has ever run this chain: ' +
      'the record is what stops this key signing a second, different vote for a height it already voted on, ' +
      'which costs its whole stake (and this database, being older, may not know every validator). Delete ' +
      `${files} only if this chain is private to this one computer and you reset it on purpose` +
      (input.onlyValidator
        ? '; then also set "soloNetwork": true in the config file so the node says so itself next time.'
        : '.'),
  };
}

/**
 * The block hash of a placeholder slot SignerGuard.approve saves before a
 * message that is not one step past the last save. Never a real block hash
 * (those are hex), so no message matches it as "the same vote again".
 */
export const PLACEHOLDER_MARKER = 'none: placeholder, nothing was signed here';

/** The block hash of the slot recorded after a start-up recovery (resumeFloorAfter). */
export const RESUME_MARKER = 'none: resumed past a save that may have been lost';

/** Is this slot a placeholder (nothing was signed there), not a message this key signed? */
export function isPlaceholder(slot: SignedSlot): boolean {
  return typeof slot.blockHash === 'string' && slot.blockHash.startsWith('none:');
}

/** Is `next` exactly one step past `last`: the same round at a later step, or the next round at the same height? */
export function isNextStep(last: SignedSlot, next: { height: number; round: number; step: SignStep }): boolean {
  if (next.height !== last.height) return false;
  if (next.round === last.round) return STEP_ORDER[next.step] > STEP_ORDER[last.step];
  return next.round === last.round + 1;
}

/**
 * The placeholder saved before `msg` when it is not one step past the last
 * save: the last slot of the round before it (round -1 for round 0: "this
 * height entered, nothing signed in it"). `msg` is then one step past it.
 */
export function placeholderBefore(msg: { height: number; round: number }): SignedSlot {
  return { height: msg.height, round: msg.round - 1, step: 'precommit', blockHash: PLACEHOLDER_MARKER };
}

/**
 * Where to resume, on every start, given the last slot of the newest good
 * copy: the save after it may have been lost without a trace. If that
 * save was a message, it was one step past `last` (see the durability note
 * at the top): the rest of `last`'s round, or any step of the next round,
 * always at `last`'s height. (If it was a placeholder, nothing was signed.)
 * Every slot up to the end of the next round is treated as signed,
 * so the height starts at last.round + 2. Exact: no margin, nothing taken
 * from the copy that could not be trusted, and the same whatever the
 * database holds.
 */
export function resumeFloorAfter(last: SignedSlot): SignedSlot {
  return { height: last.height, round: last.round + 1, step: 'precommit', blockHash: RESUME_MARKER };
}

function compareSlots(a: SignedSlot, b: SignedSlot): number {
  if (a.height !== b.height) return a.height - b.height;
  if (a.round !== b.round) return a.round - b.round;
  return STEP_ORDER[a.step] - STEP_ORDER[b.step];
}

/** The double-sign guard over a store. One per local validator. */
export class SignerGuard implements ISignerGuard {
  private state: SignerState;
  private recovered: SignedSlot | null = null;

  /**
   * Loads the record, moves it past every slot the save after its newest good
   * copy could have been (resumeFloorAfter), and rewrites it, all before
   * anything is signed. Every start does this: a copy that silently went back
   * to its previous contents cannot be told from an ordinary one. The rewrite
   * goes over the other copy; if it is cut off or fails, the good copy is
   * still there and the next start computes the same floor. If it fails, this
   * throws: the node does not start until the record can be written.
   */
  constructor(private readonly store: ISignerStateStore) {
    this.state = store.load();
    const recovery = store.recovery?.() ?? null;
    if (this.state.last || recovery) this.resumeAfter(recovery);
  }

  private resumeAfter(recovery: SignerRecordRecovery | null): void {
    const last = this.state.last;
    if (!last) {
      throw new Error(
        `The validator's signing record cannot be trusted: ${recovery?.file}: ${recovery?.detail}, and the other ` +
          'copy holds nothing signed on this chain, so there is no telling what the lost save held. It stops this ' +
          'validator from signing two different votes for the same round, which costs its whole stake. Starting ' +
          'without it is only safe if this node has not voted in the last few minutes of the chain: stop it, wait ' +
          'until the chain has moved on by a block, delete both copies, and start again.',
      );
    }
    const floor = resumeFloorAfter(last);
    const next: SignerState = { last: floor, lock: this.state.lock };
    try {
      this.store.save(next);
    } catch (err) {
      throw new Error(
        `The validator's signing record could not be rewritten at start-up` +
          (recovery ? ` after ${recovery.file} could not be trusted (${recovery.detail})` : '') +
          `: ${err instanceof Error ? err.message : String(err)}. The node does not start until it can write its ` +
          'signing record: check the disk (free space, permissions, a program holding the file) and start again. ' +
          'Do not delete the record: the copy still good is what keeps the next start safe.',
      );
    }
    this.state = next;
    this.recovered = floor;
    const resume = `it resumes at height ${floor.height}, round ${floor.round + 1}, and the record was rewritten`;
    if (!recovery) {
      logger.info(
        'bft',
        `Signing record moved one round past its last save (height ${floor.height}, round ${floor.round}). Every ` +
          'start does this, so a copy that silently went back to an earlier save cannot lead to a second vote; it ' +
          'costs one round only when the node restarts in the middle of a height.',
      );
      return;
    }
    const what = `Signing record copy ${recovery.file}: ${recovery.detail}.`;
    switch (recovery.kind) {
      case 'cut-off':
        logger.warn(
          'bft',
          `${what} It was cut off mid-write, most likely by a crash. To be safe this validator treats the save it ` +
            `was making as sent: ${resume}.`,
        );
        break;
      case 'missing':
        logger.warn(
          'bft',
          `${what} This validator treats the save that copy may have held as sent: ${resume}. Never delete, move ` +
            'or restore copies of the signing record.',
        );
        break;
      case 'out-of-sequence':
        logger.error(
          'bft',
          `${what} This validator treats the save that copy should have held as sent: ${resume}. Never restore ` +
            'the signing record from a backup: an old copy lets the key sign again where it already signed, which ' +
            'costs its whole stake (and two copies restored together cannot be detected at all).',
        );
        break;
      default:
        logger.error(
          'bft',
          `${what} It is damaged and may have held this key's newest vote, so this validator treats that vote as ` +
            `sent: ${resume}. Nothing to do unless it happens again; then check the disk.`,
        );
    }
  }

  /**
   * The slot the record was moved to at start-up (every start moves it one
   * round past the newest good copy's last slot), or null when nothing was
   * signed on this chain yet.
   */
  recoveredFloor(): SignedSlot | null {
    return this.recovered ? { ...this.recovered } : null;
  }

  /** Height of the last slot recorded on this chain (a message signed, or a placeholder), or null. */
  lastSignedHeight(): number | null {
    return this.state.last?.height ?? null;
  }

  /** The last slot recorded on this chain (a message signed, or a placeholder), or null. */
  lastSigned(): SignedSlot | null {
    return this.state.last ? { ...this.state.last } : null;
  }

  approve(msg: SignedSlot): boolean {
    const last = this.state.last;
    if (last) {
      const order = compareSlots(msg, last);
      if (order < 0 || (order === 0 && isPlaceholder(last))) {
        logger.warn(
          'bft',
          isPlaceholder(last)
            ? `Not signing a ${msg.step} for h=${msg.height} r=${msg.round}: this key's record is past ` +
                `h=${last.height} r=${last.round}`
            : `Not signing a ${msg.step} for h=${msg.height} r=${msg.round}: this key already signed a ` +
                `${last.step} for h=${last.height} r=${last.round}, which comes later`,
        );
        return false;
      }
      if (order === 0) {
        if (msg.blockHash === last.blockHash) return true; // the same vote again: not a double-sign
        logger.warn(
          'bft',
          `Not signing a second ${msg.step} for h=${msg.height} r=${msg.round}: this key already signed ` +
            `one for ${last.blockHash?.slice(0, 12) ?? 'NIL'}, and two different ones would be slashed`,
        );
        return false;
      }
    }
    // Keep every save one step past the one before it (see the durability
    // note at the top): a message that is not gets a placeholder first, and
    // is not signed if that cannot be saved.
    if (!last || !isNextStep(last, msg)) {
      if (!this.persist({ last: placeholderBefore(msg), lock: this.state.lock }, msg)) return false;
    }
    const lock =
      msg.step === 'precommit' && msg.blockHash !== null
        ? { height: msg.height, round: msg.round, blockHash: msg.blockHash }
        : this.state.lock;
    return this.persist({ last: { ...msg }, lock }, msg);
  }

  /** Save `next` durably and make it the state; false (and nothing signed) if it cannot be saved. */
  private persist(next: SignerState, msg: SignedSlot): boolean {
    try {
      this.store.save(next);
    } catch (err) {
      logger.error(
        'bft',
        `Could not record a ${msg.step} for h=${msg.height} r=${msg.round} before signing it, so not signing: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
    this.state = next;
    return true;
  }

  startRoundFor(height: number): number {
    const last = this.state.last;
    return last && last.height === height ? last.round + 1 : 0;
  }

  lockFor(height: number): LockState | undefined {
    const lock = this.state.lock;
    return lock && lock.height === height ? { blockHash: lock.blockHash, round: lock.round } : undefined;
  }
}
