// The block this validator last voted to commit, kept on disk with the votes
// that justified it.
//
// A validator that precommits a block is locked on it: until the height is
// decided it may vote for nothing else, and the double-sign guard
// (signer-state.ts) remembers that across a restart. It used to remember only
// the hash. The block itself lived in memory, so a power cut between that vote
// and the commit left a validator locked on a block it could neither propose
// nor check. On a network that needs that validator (any of two or three) the
// chain then stopped for good; with every machine on the same power, nobody
// had the block any more.
//
// So the block is written here just before the vote is signed, with the
// prevotes of 2/3 of the validators for it. Those let the others accept the
// block after a long outage, when its timestamp is too old for a new one
// (BftDriver.wasAgreedOn).
//
// Not a safety record: losing it can cost a stuck height, never a double vote.
// So anything wrong with it when it is read is logged and it reads as empty.
// But if the block cannot be written, the vote is not signed
// (BftDriver.maySign): voting anyway is what this file is there to prevent. Two copies,
// written in turn and flushed, each with a sequence number and a checksum: a
// crash can tear only the copy being written, and since it is written before
// the guard records the lock, the other copy is then still the right one.

import { createHash } from 'node:crypto';
import { logger } from '../../node/logger.js';
import { readRecordFile, writeRecordFile } from './record-file.js';
import type { Vote } from './votes.js';

export interface LockedBlock {
  height: number;
  round: number;
  blockHash: string;
  /** The block as it goes over the wire (serializeBlock). */
  block: Record<string, unknown>;
  /** The prevotes for it in `round`. */
  prevotes: Vote[];
}

export interface ILockedBlockStore {
  load(): LockedBlock | null;
  save(locked: LockedBlock): void;
}

const VERSION = 1;

interface Stored extends LockedBlock {
  version: number;
  seq: number;
  chainDomain: string;
  publicKey: string;
}

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

export class FileLockedBlockStore implements ILockedBlockStore {
  private seq: number | null = null;
  private readonly files: [string, string];

  constructor(
    path: string,
    private readonly binding: { chainDomain: string; publicKey: string },
  ) {
    this.files = FileLockedBlockStore.filesFor(path);
  }

  /** Both copies. */
  static filesFor(path: string): [string, string] {
    return [path, `${path}.b`];
  }

  load(): LockedBlock | null {
    let newest: Stored | null = null;
    for (const file of this.files) {
      const r = this.read(file);
      if (r && (!newest || r.seq > newest.seq)) newest = r;
    }
    this.seq = newest?.seq ?? 0;
    if (!newest || newest.chainDomain !== this.binding.chainDomain || newest.publicKey !== this.binding.publicKey) return null;
    const { height, round, blockHash, block, prevotes } = newest;
    return { height, round, blockHash, block, prevotes };
  }

  /** Durable when it returns; throws if the copy cannot be written. */
  save(locked: LockedBlock): void {
    if (this.seq === null) this.load();
    const seq = (this.seq ?? 0) + 1;
    const stored: Stored = {
      version: VERSION,
      seq,
      ...this.binding,
      height: locked.height,
      round: locked.round,
      blockHash: locked.blockHash,
      block: locked.block,
      prevotes: locked.prevotes,
    };
    const body = JSON.stringify(stored);
    writeRecordFile(this.files[seq % 2], `${sha256Hex(body)}\n${body}`);
    this.seq = seq;
  }

  /** One copy, or null when it is missing, cut off or damaged. */
  private read(file: string): Stored | null {
    let text: string | null;
    try {
      text = readRecordFile(file);
    } catch (err) {
      logger.warn('bft', `Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    if (text === null) return null;
    const body = text.slice(65);
    if (text[64] !== '\n' || sha256Hex(body) !== text.slice(0, 64)) {
      logger.warn('bft', `${file} was cut off or damaged (a crash while it was being written?); using the other copy`);
      return null;
    }
    try {
      const o = JSON.parse(body) as Stored;
      const ok =
        o.version === VERSION &&
        Number.isSafeInteger(o.seq) &&
        Number.isSafeInteger(o.height) &&
        Number.isSafeInteger(o.round) &&
        typeof o.blockHash === 'string' &&
        o.block !== null &&
        typeof o.block === 'object' &&
        Array.isArray(o.prevotes);
      return ok ? o : null;
    } catch {
      return null;
    }
  }
}
