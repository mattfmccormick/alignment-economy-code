// Reading and writing the small files a validator must not lose: its signing
// record (signer-state.ts) and the block it is locked on
// (locked-block-store.ts). Windows refuses to open a file that something else
// (an antivirus or sync tool) holds for a moment, so both try a few times.

import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';

/** Block the thread briefly. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const ATTEMPTS = 6;

/** The file's text, or null if it does not exist. Throws if it stays unreadable. */
export function readRecordFile(file: string): string | null {
  for (let attempt = 1; ; attempt++) {
    try {
      return readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (attempt >= ATTEMPTS) throw err;
      pause(20 * attempt);
    }
  }
}

/** Replace the file's text, flushed to disk when this returns. Throws if it cannot be written. */
export function writeRecordFile(file: string, text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  for (let attempt = 1; ; attempt++) {
    try {
      const fd = openSync(file, 'w', 0o600);
      try {
        for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= ATTEMPTS || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      pause(20 * attempt);
    }
  }
}
