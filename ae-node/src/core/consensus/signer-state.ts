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
// round past the last one signed there, carrying the lock, so it does not even
// try to sign into a round it already spoke in (BftDriver).
//
// Node-local, never part of consensus state. The record lives next to the node
// key (it belongs to the key, not the chain database: wiping the database to
// resync must not forget what the key signed) and is bound to the chain
// (network id and genesis hash) and the key. A record for another chain or
// another key is ignored, so reusing a key on a fresh genesis starts clean.
//
// Durability. The record is two files, written in turn, each overwritten in
// place and flushed to disk (fsync) before the vote is released, each carrying
// a sequence number and a checksum. A power cut can tear only the copy being
// written; the other copy still holds the record before it, and that write was
// never acknowledged, so the vote it was for was never sent. On start the
// newest copy that checks out wins. A copy that is damaged as a whole (not cut
// off mid-write) may have held the newest vote, so after falling back from one
// the node moves its record past every (height, round) that vote could have
// been for and resumes one round later (damagedCopyFloor,
// SignerGuard.resumeAbove), rewriting the record so the next start is clean.
// (The old single file was replaced by a
// rename, and a rename is not durable until its folder is flushed, which
// Windows offers no way to do: a power cut could bring back an older record
// and let the node sign a second, different vote, slashed at 100%.)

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

/** A copy read from disk, or why it does not count (cut off by a crash, damaged). */
function parseRecord(text: string, legacyAllowed: boolean): StoredRecord | { broken: string } {
  let o: Record<string, unknown>;
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { broken: 'it is not a JSON object' };
    o = v as Record<string, unknown>;
  } catch (err) {
    return { broken: `it is not valid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (o.version === 1 && legacyAllowed) {
    return { version: 1, seq: 0, chainDomain: o.chainDomain, publicKey: o.publicKey, last: o.last, lock: o.lock };
  }
  if (o.version !== 2) {
    throw new Error(
      `it is format ${JSON.stringify(o.version)}, which this version of the node does not know (it was most ` +
        'likely written by a newer version of the node; run that version)',
    );
  }
  const r: StoredRecord = {
    version: 2,
    seq: o.seq as number,
    chainDomain: o.chainDomain,
    publicKey: o.publicKey,
    last: o.last,
    lock: o.lock,
  };
  if (!Number.isSafeInteger(r.seq) || r.seq < 1) return { broken: 'its sequence number is missing or not a whole number' };
  if (o.checksum !== checksumOf(r)) return { broken: 'its checksum does not match its contents' };
  return r;
}

/**
 * Does this broken copy look like a write cut off by a crash (nothing, zero
 * bytes, or the start of what save() writes), rather than a whole copy
 * damaged afterwards? Only a cut-off write is known to be the copy whose vote
 * was never sent. Anything unclear counts as damaged (which costs only a
 * resume a few rounds later, see damagedCopyFloor).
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
  const opening = '{"version":2,';
  if (!t.startsWith(opening) && !opening.startsWith(t)) return false;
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

/** Why load() used an older copy, when it had to. */
export interface SignerRecordRecovery {
  /** The copy that did not count. */
  file: string;
  /** What was wrong with it. */
  detail: string;
  /**
   * True when it looked like a write cut off by a crash: the vote it was for
   * was never sent, so the older copy is complete. False when a whole copy
   * was damaged: it may have held this key's newest vote.
   */
  cutOff: boolean;
  /**
   * What the damaged copy still seems to say (its last vote and lock), when
   * it parses and those entries have the right shape; null otherwise. Damaged
   * data: damagedCopyFloor uses its last vote (in place of a safety margin)
   * only when it comes after the older copy's, as the next save's would.
   */
  claimed: SignerState | null;
}

/** The last vote and lock a broken copy still seems to name, or null when they do not read. */
function claimedStateOf(text: string): SignerState | null {
  try {
    const raw = JSON.parse(text) as { last?: unknown; lock?: unknown };
    if (!raw || typeof raw !== 'object' || !('last' in raw) || !('lock' in raw)) return null;
    const { last, lock } = raw;
    if (last !== null && !isSlot(last)) return null;
    if (!isLock(lock)) return null;
    return { last: last as SignedSlot | null, lock };
  } catch {
    return null;
  }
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
  /** Set by load() when it had to use an older copy. */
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
   * Set when load() had to use an older copy because the other one did not
   * count: which file, why, and whether it looked like a cut-off write (safe)
   * or a damaged whole copy (it may have held the newest vote). The runner
   * then moves the record past that vote (damagedCopyFloor,
   * SignerGuard.resumeAbove).
   */
  recovery(): SignerRecordRecovery | null {
    return this.recovered;
  }

  load(): SignerState {
    const good: Array<{ index: number; record: StoredRecord }> = [];
    const broken: Array<{ index: number; detail: string; cutOff: boolean; claimed: SignerState | null }> = [];
    this.recovered = null;
    this.files.forEach((file, index) => {
      if (!existsSync(file)) return;
      let parsed: StoredRecord | { broken: string };
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
        // Only the first file can be an old single-file record.
        parsed = parseRecord(text, index === 0);
      } catch (err) {
        throw this.unreadable(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if ('broken' in parsed) {
        broken.push({ index, detail: parsed.broken, cutOff: looksCutOff(text), claimed: claimedStateOf(text) });
      } else {
        good.push({ index, record: parsed });
      }
    });
    if (good.length === 0) {
      if (broken.length === 0) return emptyState();
      // Only the first copy, cut off: the very first save was interrupted, so
      // the vote it was for never left this node. Say so plainly; deleting
      // it is safe. (Anything else unreadable gets the careful message.)
      const only = broken[0];
      if (broken.length === 1 && only.index === 0 && only.cutOff && !existsSync(this.files[1])) {
        throw new Error(
          `The validator's signing record (${this.files[0]}) was cut off the first time it was being written ` +
            '(the node stopped in the middle of saving it). The vote it was being saved for was never sent, ' +
            `because a vote goes out only after its record is saved. It is safe to delete ${this.files[0]} and ` +
            'start the node again.',
        );
      }
      throw this.unreadable(broken.map((b) => `${this.files[b.index]}: ${b.detail}`).join('; '));
    }
    good.sort((a, b) => b.record.seq - a.record.seq);
    const { index, record } = good[0];
    this.seq = record.seq;
    this.newest = index;
    if (broken.length > 0) {
      const b = broken[0];
      this.recovered = { file: this.files[b.index], detail: b.detail, cutOff: b.cutOff, claimed: b.claimed };
      if (b.cutOff) {
        logger.warn(
          'bft',
          `Signing record copy ${this.files[b.index]}: ${b.detail}. It was cut off while being written when the ` +
            `node stopped (a crash or power cut); using the other copy, ${this.files[index]}, which holds the last ` +
            'vote this key actually sent.',
        );
      } else {
        logger.error(
          'bft',
          `Signing record copy ${this.files[b.index]} is damaged: ${b.detail}. It is a whole copy, not one cut off ` +
            `by a crash, so it may have held this key's newest vote. Using the older copy, ${this.files[index]}; ` +
            'the node moves its record past every round that vote could have been for before it signs again. ' +
            'If this happens again, check the disk.',
        );
      }
    }
    if (record.chainDomain !== this.binding.chainDomain || record.publicKey !== this.binding.publicKey) {
      logger.info('bft', `Signing record ${this.files[index]} is for another chain or key; starting a fresh one`);
      return emptyState();
    }
    // A record for this chain and key whose fields are not what this code
    // writes was edited or damaged in a way the checksum could not catch (an
    // old single-file record has none). Reading it as "nothing signed" would
    // let the node sign anything, so refuse.
    if (record.last !== null && !isSlot(record.last)) {
      throw this.unreadable(`${this.files[index]}: its "last" entry is not a signed vote (height, round, step, block hash)`);
    }
    if (!isLock(record.lock)) {
      throw this.unreadable(`${this.files[index]}: its "lock" entry is not a lock (height, round, block hash)`);
    }
    return { last: record.last as SignedSlot | null, lock: record.lock };
  }

  save(state: SignerState): void {
    // Never overwrite the newest copy: write the other one.
    const index = this.newest === 0 ? 1 : 0;
    const file = this.files[index];
    const record: StoredRecord = {
      version: 2,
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
          writeSync(fd, text);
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
 * The block hash written into the placeholder slot SignerGuard.resumeAbove
 * records. Never a real block hash (those are hex), so no message can match
 * it as "the same vote again", and someone reading the file sees what it is.
 */
export const RESUME_MARKER = 'none: resumed past a damaged copy of this record';

/**
 * Rounds added, when the damaged copy does not read, on top of the highest
 * round its vote could normally have been in. A validator signs a prevote and
 * a precommit in every round it passes through, so its next vote is at most
 * one round past the last one it recorded (or round 0 of a later height);
 * the margin covers rounds that passed while saves failed (each failure is
 * logged, and the node signs nothing in such a round). Larger only costs a
 * few rounds' timeouts once, on a network that cannot commit without this
 * node; elsewhere the others commit the height and this node joins the next.
 */
export const DAMAGED_COPY_ROUND_MARGIN = 10;

/** A (height, round) position: every message at or below it is refused. */
export interface ResumeFloor {
  height: number;
  round: number;
  /** True when the damaged copy's own last vote still read and was taken into account. */
  fromClaim: boolean;
}

function laterPosition(a: { height: number; round: number }, b: { height: number; round: number }): boolean {
  return a.height !== b.height ? a.height > b.height : a.round > b.round;
}

/**
 * Where a validator may resume after its signing record fell back to an older
 * copy, or null when it need not move at all.
 *
 * A copy cut off by a crash was for a vote that was never sent, so the older
 * copy is complete: null. A damaged whole copy may have held the newest vote,
 * the one save after the older copy's last vote (`last`): a later slot than
 * `last`, at most one height past this database's head (a validator votes at
 * height h only after committing h - 1). The returned floor is the highest
 * (height, round) that vote could have been for; the caller records it
 * (SignerGuard.resumeAbove) so the node refuses everything at or below it and
 * starts that height one round later. The chain never has to move without
 * this node, so a network that needs every validator (one to three of them)
 * keeps going.
 *
 *   - When the damaged copy still reads and its last vote comes after `last`
 *     (as the next save's does), that vote's height and round are used. A
 *     damaged lock is not taken over: a wrong lock could stall a height,
 *     and a lost lock is not a double sign.
 *   - Otherwise: head + 1 (or `last`'s height, if later), at the highest
 *     round the vote could normally have been in plus
 *     DAMAGED_COPY_ROUND_MARGIN.
 *
 * One gap remains: the database runs WAL with synchronous=NORMAL, so a power
 * cut can also roll back its newest blocks, and then "head" is lower than
 * when that vote was made. The damaged copy's own height covers that when it
 * still reads (the node then follows the chain up to it before signing).
 */
export function damagedCopyFloor(input: {
  recovery: SignerRecordRecovery | null;
  headHeight: number;
  last: SignedSlot | null;
}): ResumeFloor | null {
  const { recovery, headHeight, last } = input;
  if (!recovery || recovery.cutOff) return null;
  const height = Math.max(headHeight + 1, last?.height ?? 0);
  // The highest round the lost vote could normally hold at `height`: the
  // next round after `last` there, else round 0 (its first vote at a new height).
  const normal = last && last.height === height ? last.round + 1 : 0;
  const claimed = recovery.claimed?.last ?? null;
  if (claimed && (last === null || compareSlots(claimed, last) > 0)) {
    let floor: ResumeFloor = { height, round: normal, fromClaim: true };
    for (const pos of [claimed, recovery.claimed?.lock ?? null]) {
      if (pos && laterPosition(pos, floor)) floor = { height: pos.height, round: pos.round, fromClaim: true };
    }
    return floor;
  }
  return { height, round: normal + DAMAGED_COPY_ROUND_MARGIN, fromClaim: false };
}

function compareSlots(a: SignedSlot, b: SignedSlot): number {
  if (a.height !== b.height) return a.height - b.height;
  if (a.round !== b.round) return a.round - b.round;
  return STEP_ORDER[a.step] - STEP_ORDER[b.step];
}

/** The double-sign guard over a store. One per local validator. */
export class SignerGuard implements ISignerGuard {
  private state: SignerState;

  constructor(private readonly store: ISignerStateStore) {
    this.state = store.load();
  }

  /** Height of the last message this key signed on this chain (or of a resume floor), or null. */
  lastSignedHeight(): number | null {
    return this.state.last?.height ?? null;
  }

  /** The last message this key signed on this chain (or a resume floor's placeholder), or null. */
  lastSigned(): SignedSlot | null {
    return this.state.last ? { ...this.state.last } : null;
  }

  /**
   * Move the record past `floor` (damagedCopyFloor): from now on everything at
   * or below (floor.height, floor.round) is refused, and that height starts at
   * floor.round + 1. Recorded as a placeholder last slot (blockHash
   * RESUME_MARKER, matching no real vote), and saved at once: the save
   * overwrites the damaged copy, so the next start finds a clean record and
   * does not move again. If the save fails the floor still holds in memory,
   * and the first vote's save writes over the damaged copy instead. No-op when
   * the record is already past the floor.
   */
  resumeAbove(floor: { height: number; round: number }): void {
    const placeholder: SignedSlot = { height: floor.height, round: floor.round, step: 'precommit', blockHash: RESUME_MARKER };
    if (this.state.last && compareSlots(this.state.last, placeholder) >= 0) return;
    this.state = { last: placeholder, lock: this.state.lock };
    try {
      this.store.save(this.state);
    } catch (err) {
      logger.error(
        'bft',
        `Could not rewrite the signing record after a damaged copy (${err instanceof Error ? err.message : String(err)}). ` +
          'The node still refuses every round that copy could have held; check the disk.',
      );
    }
  }

  approve(msg: SignedSlot): boolean {
    const last = this.state.last;
    if (last) {
      const order = compareSlots(msg, last);
      if (order < 0 || (order === 0 && last.blockHash === RESUME_MARKER)) {
        logger.warn(
          'bft',
          last.blockHash === RESUME_MARKER
            ? `Not signing a ${msg.step} for h=${msg.height} r=${msg.round}: after a damaged copy of the signing ` +
                `record, this key resumes past h=${last.height} r=${last.round}`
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
    const lock =
      msg.step === 'precommit' && msg.blockHash !== null
        ? { height: msg.height, round: msg.round, blockHash: msg.blockHash }
        : this.state.lock;
    const next: SignerState = { last: { ...msg }, lock };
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
