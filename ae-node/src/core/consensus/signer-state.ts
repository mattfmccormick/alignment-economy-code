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
// Node-local, never part of consensus state. The file lives next to the node
// key (it belongs to the key, not the chain database: wiping the database to
// resync must not forget what the key signed) and is bound to the chain
// (network id and genesis hash) and the key. A record for another chain or
// another key is ignored, so reusing a key on a fresh genesis starts clean.

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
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

/** Block the thread briefly (retrying a rename Windows refused because something held the file). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * A JSON file next to the node key, written atomically (temp file, fsync,
 * rename). Bound to the chain and the key: a record for anything else reads as
 * empty. A file that exists but cannot be read stops the node at boot rather
 * than letting it sign blind.
 */
export class FileSignerStateStore implements ISignerStateStore {
  constructor(
    private readonly path: string,
    private readonly binding: { chainDomain: string; publicKey: string },
  ) {}

  load(): SignerState {
    if (!existsSync(this.path)) return emptyState();
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `The validator's signing record ${this.path} cannot be read ` +
          `(${err instanceof Error ? err.message : String(err)}). It stops this validator from signing ` +
          'two different votes for the same round, which costs its whole stake. Starting without it is ' +
          'only safe if this node has not voted in the last few minutes of the chain: stop it, wait until ' +
          'the chain has moved on by a block, delete the file, and start again.',
      );
    }
    if (parsed.chainDomain !== this.binding.chainDomain || parsed.publicKey !== this.binding.publicKey) {
      logger.info('bft', `Signing record ${this.path} is for another chain or key; starting a fresh one`);
      return emptyState();
    }
    return {
      last: isSlot(parsed.last) ? parsed.last : null,
      lock: isLock(parsed.lock) ? parsed.lock : null,
    };
  }

  save(state: SignerState): void {
    const json = JSON.stringify({
      version: 1,
      chainDomain: this.binding.chainDomain,
      publicKey: this.binding.publicKey,
      last: state.last,
      lock: state.lock,
    });
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, json);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Windows refuses a rename onto a file something else (an antivirus or
    // sync tool) briefly holds open. Retry a few times before giving up; the
    // caller then refuses to sign, which is the safe failure.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, this.path);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
        pause(20 * (attempt + 1));
      }
    }
  }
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

  approve(msg: SignedSlot): boolean {
    const last = this.state.last;
    if (last) {
      const order = compareSlots(msg, last);
      if (order < 0) {
        logger.warn(
          'bft',
          `Not signing a ${msg.step} for h=${msg.height} r=${msg.round}: this key already signed a ` +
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
