// Evidence files an applicant uploaded to THIS node for a verification panel.
//
// What this is, honestly
// ----------------------
// Access control on one node, not end-to-end encryption. The bytes sit in this
// node's own database (table evidence_files) in the clear. They never go into a
// block, the state root, peer sync or a snapshot (scripts/snapshot.mjs scrubs
// the table), and the API hands them only to the applicant and to miners the
// chain allows to score the panel, while it is open. But the person who runs
// this node can read them, and if this node is offline no miner can review the
// panel, which then closes at its deadline. Encrypting each file to the panel's
// miners' keys is the follow-up that removes the operator from that list.
//
// Lifecycle
// ---------
//   1. Draft: the applicant uploads files (panel_id NULL). Limits are checked
//      on the bytes themselves: type by magic number, 5 MB a file, 20 MB and
//      10 files an application.
//   2. Attached: POST /verification/panels commits the sha256 of every draft in
//      the signed panel_create and links the rows to the derived panel id.
//   3. Deleted: when the panel completes, expires or is withdrawn, the next
//      block this node applies removes them (purgeEvidenceAfterBlock). Drafts
//      nobody turned into a panel, and attachments whose panel never reached
//      the chain, are removed after a few days.
//
// Deletion is a local side effect of applying a block. It reads consensus state
// (panel status and deadline) but writes only this node-local table, so it
// cannot make two nodes disagree about anything the chain depends on.

import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const EVIDENCE_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const EVIDENCE_MAX_APPLICATION_BYTES = 20 * 1024 * 1024;
/** Also the block lane's cap on fingerprints per panel_create. */
export const EVIDENCE_MAX_FILES = 10;
/** A draft nobody turned into a review is deleted after this long. */
export const EVIDENCE_DRAFT_RETENTION_SEC = 3 * 24 * 3600;
/** Files linked to a panel that never reached the chain are deleted after this long. */
export const EVIDENCE_ORPHAN_RETENTION_SEC = 24 * 3600;

export const EVIDENCE_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'] as const;
export type EvidenceMediaType = (typeof EVIDENCE_MEDIA_TYPES)[number];

export function isEvidenceMediaType(v: unknown): v is EvidenceMediaType {
  return typeof v === 'string' && (EVIDENCE_MEDIA_TYPES as readonly string[]).includes(v);
}

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (bytes[offset + i] !== sig[i]) return false;
  return true;
}

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/**
 * What the bytes actually are, from their magic numbers. The declared type is a
 * claim; this is the check. Returns a media type string even for formats we
 * refuse (so the caller can say "that is a QuickTime video"), or null.
 */
export function sniffMediaType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) return 'image/webp';
  // ISO base media: a box size, then "ftyp", then the major brand. QuickTime
  // (.mov, brand "qt  ") shares the container but is not a format we accept.
  if (startsWith(bytes, ascii('ftyp'), 4)) {
    return startsWith(bytes, ascii('qt  '), 8) ? 'video/quicktime' : 'video/mp4';
  }
  // EBML (Matroska family). WebM names itself as DocType "webm" in the header;
  // plain Matroska (.mkv) says "matroska" and is refused.
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 64))).toString('latin1');
    return head.includes('webm') ? 'video/webm' : 'video/x-matroska';
  }
  return null;
}

export class EvidenceRejected extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number = 400,
  ) {
    super(message);
  }
}

export interface EvidenceFileMeta {
  hash: string;
  mimeType: EvidenceMediaType;
  sizeBytes: number;
  panelId: string | null;
  createdAt: number;
}

function rowToMeta(r: Record<string, unknown>): EvidenceFileMeta {
  return {
    hash: r.hash as string,
    mimeType: r.mime_type as EvidenceMediaType,
    sizeBytes: r.size_bytes as number,
    panelId: (r.panel_id as string | null) ?? null,
    createdAt: r.created_at as number,
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Check and store one uploaded file as a draft. Idempotent for the same bytes
 * from the same account (returns the existing row). Throws EvidenceRejected
 * with a plain message for every refusal.
 */
export function storeEvidenceDraft(
  db: DatabaseSync,
  input: { accountId: string; declaredType: unknown; bytes: Uint8Array; nowSec: number },
): EvidenceFileMeta {
  const { accountId, declaredType, bytes, nowSec } = input;
  if (!isEvidenceMediaType(declaredType)) {
    throw new EvidenceRejected(
      'EVIDENCE_TYPE_NOT_ALLOWED',
      'Only photos (JPEG, PNG, WebP) and short videos (MP4, WebM) can be shared.',
    );
  }
  if (bytes.length === 0) throw new EvidenceRejected('EVIDENCE_EMPTY', 'That file is empty.');
  if (bytes.length > EVIDENCE_MAX_FILE_BYTES) {
    throw new EvidenceRejected('EVIDENCE_TOO_LARGE', 'Each file can be at most 5 MB.', 413);
  }
  const actual = sniffMediaType(bytes);
  if (actual !== declaredType) {
    throw new EvidenceRejected(
      'EVIDENCE_TYPE_MISMATCH',
      actual && !isEvidenceMediaType(actual)
        ? `That file is ${actual}, which is not accepted. Use JPEG, PNG or WebP photos, or MP4 or WebM video.`
        : `That file is not really ${declaredType}. Its contents do not match its type.`,
    );
  }

  const hash = sha256Hex(bytes);
  const existing = db
    .prepare('SELECT hash, mime_type, size_bytes, panel_id, created_at FROM evidence_files WHERE account_id = ? AND hash = ?')
    .get(accountId, hash) as Record<string, unknown> | undefined;
  if (existing) return rowToMeta(existing);

  // One file proves one person: the same bytes under another account on this
  // node is the duplicate-credential attack in its simplest form.
  const otherOwner = db
    .prepare('SELECT 1 FROM evidence_files WHERE hash = ? AND account_id != ? LIMIT 1')
    .get(hash, accountId);
  if (otherOwner) {
    throw new EvidenceRejected('DUPLICATE_CREDENTIAL', 'This exact file was already shared by another account.', 409);
  }

  const drafts = db
    .prepare('SELECT COUNT(*) AS c, COALESCE(SUM(size_bytes), 0) AS total FROM evidence_files WHERE account_id = ? AND panel_id IS NULL')
    .get(accountId) as { c: number; total: number };
  if (drafts.c >= EVIDENCE_MAX_FILES) {
    throw new EvidenceRejected('EVIDENCE_TOO_MANY_FILES', `You can share at most ${EVIDENCE_MAX_FILES} files in one request.`);
  }
  if (drafts.total + bytes.length > EVIDENCE_MAX_APPLICATION_BYTES) {
    throw new EvidenceRejected('EVIDENCE_APPLICATION_TOO_LARGE', 'All files together can be at most 20 MB.', 413);
  }

  db.prepare(
    `INSERT INTO evidence_files (account_id, hash, mime_type, size_bytes, data, panel_id, created_at, attached_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)`,
  ).run(accountId, hash, declaredType, bytes.length, bytes, nowSec);
  return { hash, mimeType: declaredType, sizeBytes: bytes.length, panelId: null, createdAt: nowSec };
}

/** Every file this account has on this node (drafts and ones attached to a panel). */
export function listEvidenceForAccount(db: DatabaseSync, accountId: string): EvidenceFileMeta[] {
  return (
    db
      .prepare(
        `SELECT hash, mime_type, size_bytes, panel_id, created_at FROM evidence_files
          WHERE account_id = ? ORDER BY created_at ASC, hash ASC`,
      )
      .all(accountId) as Array<Record<string, unknown>>
  ).map(rowToMeta);
}

export function listEvidenceForPanel(db: DatabaseSync, panelId: string): EvidenceFileMeta[] {
  return (
    db
      .prepare(
        `SELECT hash, mime_type, size_bytes, panel_id, created_at FROM evidence_files
          WHERE panel_id = ? ORDER BY hash ASC`,
      )
      .all(panelId) as Array<Record<string, unknown>>
  ).map(rowToMeta);
}

/** The bytes of one file, looked up by owner or by panel. */
export function readEvidenceFile(
  db: DatabaseSync,
  where: { accountId: string; hash: string } | { panelId: string; hash: string },
): { meta: EvidenceFileMeta; data: Uint8Array } | null {
  const row = (
    'accountId' in where
      ? db
          .prepare('SELECT hash, mime_type, size_bytes, panel_id, created_at, data FROM evidence_files WHERE account_id = ? AND hash = ?')
          .get(where.accountId, where.hash)
      : db
          .prepare('SELECT hash, mime_type, size_bytes, panel_id, created_at, data FROM evidence_files WHERE panel_id = ? AND hash = ?')
          .get(where.panelId, where.hash)
  ) as Record<string, unknown> | undefined;
  if (!row) return null;
  return { meta: rowToMeta(row), data: row.data as Uint8Array };
}

/** The account's drafts with these hashes, or the hashes that are not drafts here. */
export function findDrafts(
  db: DatabaseSync,
  accountId: string,
  hashes: readonly string[],
): { found: EvidenceFileMeta[]; missing: string[] } {
  const found: EvidenceFileMeta[] = [];
  const missing: string[] = [];
  const stmt = db.prepare(
    'SELECT hash, mime_type, size_bytes, panel_id, created_at FROM evidence_files WHERE account_id = ? AND hash = ? AND panel_id IS NULL',
  );
  for (const h of hashes) {
    const row = stmt.get(accountId, h) as Record<string, unknown> | undefined;
    if (row) found.push(rowToMeta(row));
    else missing.push(h);
  }
  return { found, missing };
}

/** Link drafts to the panel id their panel_create derives. */
export function attachDraftsToPanel(
  db: DatabaseSync,
  accountId: string,
  hashes: readonly string[],
  panelId: string,
  nowSec: number,
): void {
  const stmt = db.prepare(
    'UPDATE evidence_files SET panel_id = ?, attached_at = ? WHERE account_id = ? AND hash = ? AND panel_id IS NULL',
  );
  for (const h of hashes) stmt.run(panelId, nowSec, accountId, h);
}

/** Delete one draft. Returns false when there is no such draft (attached files go with their panel). */
export function deleteEvidenceDraft(db: DatabaseSync, accountId: string, hash: string): boolean {
  const r = db.prepare('DELETE FROM evidence_files WHERE account_id = ? AND hash = ? AND panel_id IS NULL').run(accountId, hash);
  return Number(r.changes) > 0;
}

export function deleteEvidenceForPanel(db: DatabaseSync, panelId: string): number {
  return Number(db.prepare('DELETE FROM evidence_files WHERE panel_id = ?').run(panelId).changes);
}

/**
 * Remove files whose panel is over (complete, withdrawn, expired, or past its
 * deadline at this block), plus stale drafts and attachments whose panel never
 * reached the chain. Called after every block's operations apply, on the live
 * commit path and on catch-up sync. Writes only evidence_files.
 */
export function purgeEvidenceAfterBlock(db: DatabaseSync, blockTimestampSec: number): number {
  const closed = db
    .prepare(
      `DELETE FROM evidence_files WHERE panel_id IN (
         SELECT id FROM verification_panels
          WHERE status IN ('complete', 'withdrawn', 'expired')
             OR (deadline IS NOT NULL AND deadline < ?))`,
    )
    .run(blockTimestampSec);
  const stale = db
    .prepare(
      `DELETE FROM evidence_files
        WHERE (panel_id IS NULL AND created_at < ?)
           OR (panel_id IS NOT NULL AND attached_at < ?
               AND NOT EXISTS (SELECT 1 FROM verification_panels p WHERE p.id = evidence_files.panel_id))`,
    )
    .run(blockTimestampSec - EVIDENCE_DRAFT_RETENTION_SEC, blockTimestampSec - EVIDENCE_ORPHAN_RETENTION_SEC);
  return Number(closed.changes) + Number(stale.changes);
}
