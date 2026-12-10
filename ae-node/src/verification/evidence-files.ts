// Evidence files an applicant uploaded to THIS node for a verification panel.
//
// What this is, honestly
// ----------------------
// Access control on one node, not end-to-end encryption. The bytes sit in this
// node's evidence database in the clear. They never go into a block, the state
// root, peer sync or a snapshot, and the API hands them only to the applicant
// and to miners the chain allows to score the panel, while it is open. But the
// person who runs this node can read them, and if this node is offline no miner
// can review the panel, which then closes at its deadline. Encrypting each file
// to the panel's miners' keys is the follow-up that removes the operator from
// that list.
//
// Where the bytes live (December 2026)
// ------------------------------------
// In their OWN SQLite file next to the node database (evidenceDbPathFor), never
// in the database that holds consensus state. Uploads used to share that file:
// a full disk then stopped this node applying blocks. Now:
//   - a node-wide quota (evidenceQuotaMb, default 2 GB) refuses uploads with a
//     plain message once the evidence database is full;
//   - each account holds at most 10 drafts and 20 MB, and only while it has a
//     reason to (an individual, below 100 percent human, with no review open);
//   - drafts nobody turned into a review are deleted after two hours;
//   - accounts cost little to make, so the quota is also shared out by where
//     the uploads come from (second pass, December 2026): files sent from one
//     internet address (one IPv6 /64) may hold at most
//     EVIDENCE_MAX_BYTES_PER_SOURCE, and once the evidence database is past
//     EVIDENCE_HIGH_WATER_PERCENT of its quota an account that already holds
//     a file cannot add another (one with none still can, so a new person is
//     never shut out by a crowd of throwaway accounts). The address is the
//     one Express reports (req.ip, which honours the node's trustProxy
//     setting behind a reverse proxy);
//   - nothing here can halt block apply: a failure in the evidence database is
//     logged and retried, never treated as a failure of the chain database.
// The operator can put the evidence file on another disk (AE_EVIDENCE_DB_PATH).
//
// Lifecycle
// ---------
//   1. Draft: the applicant uploads files (panel_id NULL). Limits are checked
//      on the bytes themselves: type by magic number, 5 MB a file, 20 MB and
//      10 files an application.
//   2. Attached: POST /verification/panels commits the sha256 of every draft in
//      the signed panel_create and links the rows to the derived panel id.
//   3. Deleted: when the block that closes the panel (complete, withdrawn or
//      expired) applies on this node, and never before: withdrawing only
//      queues the withdrawal, and the files stay until it is on chain.
//      Cleanup is driven by the panels THIS block closed, never a scan of
//      every panel, and skipped outright while the evidence database is empty.
//   4. Orphans: a draft never attached is deleted after two hours. Files attached
//      to a request that never reached the chain are deleted once that request
//      can no longer land: it is no longer waiting in this node's queue, or it
//      is older than a panel operation may be (PANEL_OP_MAX_AGE_SEC).
//
// Deletion is a local side effect of applying a block. It reads consensus state
// (which panels closed) but writes only the evidence database, so it cannot
// make two nodes disagree about anything the chain depends on.

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, join } from 'node:path';

export const EVIDENCE_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const EVIDENCE_MAX_APPLICATION_BYTES = 20 * 1024 * 1024;
/** Also the block lane's cap on fingerprints per panel_create. */
export const EVIDENCE_MAX_FILES = 10;
/** Default node-wide cap on stored evidence (config evidenceQuotaMb / AE_EVIDENCE_QUOTA_MB). */
export const EVIDENCE_DEFAULT_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * A draft nobody turned into a review is deleted after this long. Was a day;
 * two hours is plenty to upload and send a request, and a shorter hold means
 * throwaway accounts must keep re-uploading to keep the evidence disk full.
 */
export const EVIDENCE_DRAFT_RETENTION_SEC = 2 * 3600;
/** Most bytes the files sent from one internet address (an IPv6 /64) may hold on this node. */
export const EVIDENCE_MAX_BYTES_PER_SOURCE = 200 * 1024 * 1024;
/** Past this share of the quota, an account that already holds a file cannot add another. */
export const EVIDENCE_HIGH_WATER_PERCENT = 80;
/**
 * The oldest a signed panel operation may be when its block applies (and the
 * most it may be ahead of the block's clock). Past it the op can never land,
 * so files attached to a request that never reached the chain can go.
 */
export const PANEL_OP_MAX_AGE_SEC = 24 * 3600;
export const PANEL_OP_MAX_FUTURE_SEC = 5 * 60;
/** How often (in block time) the orphan sweep runs. Closed panels are handled every block. */
export const EVIDENCE_SWEEP_INTERVAL_SEC = 60;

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
    sizeBytes: Number(r.size_bytes),
    panelId: (r.panel_id as string | null) ?? null,
    createdAt: Number(r.created_at),
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// ── The evidence database ──────────────────────────────────────────────

const EVIDENCE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS evidence_files (
    account_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    data BLOB NOT NULL,
    panel_id TEXT,
    created_at INTEGER NOT NULL,
    attached_at INTEGER,
    -- The signed timestamp of the panel_create these files were attached to.
    -- Once a block is past it by PANEL_OP_MAX_AGE_SEC the request can never
    -- land, so the files of one that never reached the chain can go.
    panel_signed_at INTEGER,
    -- Where the upload came from (evidenceSourceKey: an IPv4 address or an
    -- IPv6 /64), for the per-address share of the quota. NULL when unknown.
    source_ip TEXT,
    PRIMARY KEY (account_id, hash)
  );
  CREATE INDEX IF NOT EXISTS idx_evidence_files_panel ON evidence_files(panel_id);
  CREATE INDEX IF NOT EXISTS idx_evidence_files_hash ON evidence_files(hash);
  CREATE INDEX IF NOT EXISTS idx_evidence_files_drafts ON evidence_files(created_at) WHERE panel_id IS NULL;
`;

/**
 * The files one node holds, in a database of their own. Hand it the node
 * database it serves with useEvidenceStore, so the routes and the block apply
 * step find it.
 */
export class EvidenceStore {
  /** Block time of the last orphan sweep (in memory: a restart just sweeps again). */
  lastSweepAt = Number.NEGATIVE_INFINITY;

  constructor(
    /** The evidence database. Never the database that holds consensus state. */
    readonly db: DatabaseSync,
    readonly quotaBytes: number = EVIDENCE_DEFAULT_QUOTA_BYTES,
  ) {
    db.exec(EVIDENCE_SCHEMA);
    // Evidence databases made before source_ip existed.
    const cols = db.prepare('PRAGMA table_info(evidence_files)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'source_ip')) db.exec('ALTER TABLE evidence_files ADD COLUMN source_ip TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_evidence_files_source ON evidence_files(source_ip) WHERE source_ip IS NOT NULL');
  }

  /** Open (or create) the evidence database file at `path`. */
  static openFile(path: string, quotaBytes?: number): EvidenceStore {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
    return new EvidenceStore(db, quotaBytes);
  }

  /** A store that lives in memory: tests and hand-built apps. */
  static inMemory(quotaBytes?: number): EvidenceStore {
    return new EvidenceStore(new DatabaseSync(':memory:'), quotaBytes);
  }

  /** True when no file is stored. One index probe, so block apply can skip cleanup. */
  isEmpty(): boolean {
    return !this.db.prepare('SELECT 1 AS x FROM evidence_files LIMIT 1').get();
  }

  /** Bytes of every stored file. */
  usedBytes(): number {
    const row = this.db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM evidence_files').get() as {
      total: number;
    };
    return Number(row.total);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Where a node keeps its evidence database by default: next to the node
 * database, "<name>-evidence<ext>" (data/ae-node.db -> data/ae-node-evidence.db).
 */
export function evidenceDbPathFor(dbPath: string): string {
  const ext = extname(dbPath);
  return join(dirname(dbPath), `${basename(dbPath, ext)}-evidence${ext || '.db'}`);
}

const stores = new WeakMap<DatabaseSync, EvidenceStore>();

/** Use `store` for the evidence files of the node whose database is `nodeDb`. */
export function useEvidenceStore(nodeDb: DatabaseSync, store: EvidenceStore): void {
  stores.set(nodeDb, store);
}

/**
 * The evidence store serving `nodeDb`. A node database that was never given
 * one (unit tests, hand-built apps) gets an in-memory store on first use; the
 * runner always gives a running node its file (evidenceDbPathFor).
 */
export function evidenceStoreFor(nodeDb: DatabaseSync): EvidenceStore {
  let store = stores.get(nodeDb);
  if (!store) {
    store = EvidenceStore.inMemory();
    stores.set(nodeDb, store);
  }
  return store;
}

/** The evidence store serving `nodeDb`, or undefined when none was ever made (nothing to clean). */
export function existingEvidenceStore(nodeDb: DatabaseSync): EvidenceStore | undefined {
  return stores.get(nodeDb);
}

// ── Files ──────────────────────────────────────────────────────────────

/** The eight 16-bit groups of an IPv6 address, as lower-case hex without leading zeros. */
function ipv6Groups(address: string): string[] | null {
  let s = address;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    s = `${s.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(0, fill)).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16).toString(16));
}

/**
 * Where an upload came from, for the per-address share of the quota: an IPv4
 * address as is, an IPv6 address cut to its /64 (one home or phone usually
 * gets a whole /64, so counting single addresses would let one person use
 * millions), or null when there is none to read.
 */
function evidenceSourceKey(ip: string | null | undefined): string | null {
  if (typeof ip !== 'string' || ip.length === 0) return null;
  let a = ip.trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) a = mapped[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) return a;
  const groups = ipv6Groups(a);
  return groups ? `${groups.slice(0, 4).join(':')}::/64` : null;
}

/**
 * Check and store one uploaded file as a draft. Idempotent for the same bytes
 * from the same account (returns the existing row). Throws EvidenceRejected
 * with a plain message for every refusal, including a full evidence database.
 */
export function storeEvidenceDraft(
  store: EvidenceStore,
  input: {
    accountId: string;
    declaredType: unknown;
    bytes: Uint8Array;
    nowSec: number;
    /** The uploader's address (req.ip). Files from one address share EVIDENCE_MAX_BYTES_PER_SOURCE. */
    sourceIp?: string | null;
  },
): EvidenceFileMeta {
  const db = store.db;
  const { accountId, declaredType, bytes, nowSec } = input;
  const source = evidenceSourceKey(input.sourceIp);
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
  if (Number(drafts.c) >= EVIDENCE_MAX_FILES) {
    throw new EvidenceRejected('EVIDENCE_TOO_MANY_FILES', `You can share at most ${EVIDENCE_MAX_FILES} files in one request.`);
  }
  if (Number(drafts.total) + bytes.length > EVIDENCE_MAX_APPLICATION_BYTES) {
    throw new EvidenceRejected('EVIDENCE_APPLICATION_TOO_LARGE', 'All files together can be at most 20 MB.', 413);
  }
  const used = store.usedBytes();
  if (used + bytes.length > store.quotaBytes) {
    throw new EvidenceRejected(
      'EVIDENCE_STORAGE_FULL',
      'This node has no room for more files right now. Try again later, or ask the person who runs this node to make room.',
      507,
    );
  }
  if (source !== null) {
    const fromHere = db
      .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM evidence_files WHERE source_ip = ?')
      .get(source) as { total: number };
    if (Number(fromHere.total) + bytes.length > EVIDENCE_MAX_BYTES_PER_SOURCE) {
      throw new EvidenceRejected(
        'EVIDENCE_SOURCE_LIMIT',
        'Too many files have been shared from your internet connection on this node. Try again in a few hours, or send your request with the files you already added.',
        429,
      );
    }
  }
  if (Number(drafts.c) > 0 && used + bytes.length > Math.floor((store.quotaBytes * EVIDENCE_HIGH_WATER_PERCENT) / 100)) {
    throw new EvidenceRejected(
      'EVIDENCE_STORAGE_NEARLY_FULL',
      'This node is nearly out of room for files, so for now each person can add one file here. Send your request with the file you already added, or try again later.',
      507,
    );
  }

  db.prepare(
    `INSERT INTO evidence_files (account_id, hash, mime_type, size_bytes, data, panel_id, created_at, attached_at, source_ip)
     VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
  ).run(accountId, hash, declaredType, bytes.length, bytes, nowSec, source);
  return { hash, mimeType: declaredType, sizeBytes: bytes.length, panelId: null, createdAt: nowSec };
}

/** Every file this account has on this node (drafts and ones attached to a panel). */
export function listEvidenceForAccount(store: EvidenceStore, accountId: string): EvidenceFileMeta[] {
  return (
    store.db
      .prepare(
        `SELECT hash, mime_type, size_bytes, panel_id, created_at FROM evidence_files
          WHERE account_id = ? ORDER BY created_at ASC, hash ASC`,
      )
      .all(accountId) as Array<Record<string, unknown>>
  ).map(rowToMeta);
}

export function listEvidenceForPanel(store: EvidenceStore, panelId: string): EvidenceFileMeta[] {
  return (
    store.db
      .prepare(
        `SELECT hash, mime_type, size_bytes, panel_id, created_at FROM evidence_files
          WHERE panel_id = ? ORDER BY hash ASC`,
      )
      .all(panelId) as Array<Record<string, unknown>>
  ).map(rowToMeta);
}

/** The bytes of one file, looked up by owner or by panel. */
export function readEvidenceFile(
  store: EvidenceStore,
  where: { accountId: string; hash: string } | { panelId: string; hash: string },
): { meta: EvidenceFileMeta; data: Uint8Array } | null {
  const db = store.db;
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
  store: EvidenceStore,
  accountId: string,
  hashes: readonly string[],
): { found: EvidenceFileMeta[]; missing: string[] } {
  const found: EvidenceFileMeta[] = [];
  const missing: string[] = [];
  const stmt = store.db.prepare(
    'SELECT hash, mime_type, size_bytes, panel_id, created_at FROM evidence_files WHERE account_id = ? AND hash = ? AND panel_id IS NULL',
  );
  for (const h of hashes) {
    const row = stmt.get(accountId, h) as Record<string, unknown> | undefined;
    if (row) found.push(rowToMeta(row));
    else missing.push(h);
  }
  return { found, missing };
}

/** Link drafts to the panel id their panel_create derives (`signedAt`: the op's own timestamp). */
export function attachDraftsToPanel(
  store: EvidenceStore,
  accountId: string,
  hashes: readonly string[],
  panelId: string,
  nowSec: number,
  signedAt: number,
): void {
  const stmt = store.db.prepare(
    `UPDATE evidence_files SET panel_id = ?, attached_at = ?, panel_signed_at = ?
      WHERE account_id = ? AND hash = ? AND panel_id IS NULL`,
  );
  for (const h of hashes) stmt.run(panelId, nowSec, signedAt, accountId, h);
}

/** Undo attachDraftsToPanel (the request could not be queued after all). */
export function detachFromPanel(store: EvidenceStore, accountId: string, panelId: string): void {
  store.db
    .prepare(
      `UPDATE evidence_files SET panel_id = NULL, attached_at = NULL, panel_signed_at = NULL
        WHERE account_id = ? AND panel_id = ?`,
    )
    .run(accountId, panelId);
}

/** Delete one draft. Returns false when there is no such draft (attached files go with their panel). */
export function deleteEvidenceDraft(store: EvidenceStore, accountId: string, hash: string): boolean {
  const r = store.db
    .prepare('DELETE FROM evidence_files WHERE account_id = ? AND hash = ? AND panel_id IS NULL')
    .run(accountId, hash);
  return Number(r.changes) > 0;
}

export function deleteEvidenceForPanels(store: EvidenceStore, panelIds: readonly string[]): number {
  if (panelIds.length === 0) return 0;
  const del = store.db.prepare('DELETE FROM evidence_files WHERE panel_id = ?');
  let n = 0;
  for (const id of panelIds) n += Number(del.run(id).changes);
  return n;
}

// ── Cleanup after a block ──────────────────────────────────────────────

/** What the orphan sweep needs to know about the chain, so this module never imports the panel lane. */
export interface EvidenceChainView {
  /** The panel's on-chain status and deadline, or null when it is not on chain. */
  panel(panelId: string): { status: string; deadline: number | null } | null;
  /** Is an op for this panel still waiting in this node's queue? */
  isQueued(panelId: string): boolean;
}

/** A view over the node database's verification_panels and pending_panel_operations. */
export function evidenceChainView(nodeDb: DatabaseSync): EvidenceChainView {
  const panelStmt = nodeDb.prepare('SELECT status, deadline FROM verification_panels WHERE id = ?');
  const queuedStmt = nodeDb.prepare('SELECT 1 AS x FROM pending_panel_operations WHERE panel_id = ? LIMIT 1');
  return {
    panel: (id) => {
      const r = panelStmt.get(id) as { status: string; deadline: number | null } | undefined;
      return r ? { status: r.status, deadline: r.deadline === null ? null : Number(r.deadline) } : null;
    },
    isQueued: (id) => Boolean(queuedStmt.get(id)),
  };
}

const OPEN = new Set(['pending', 'in_progress']);

/**
 * Remove orphans: drafts never attached to a request, once past
 * EVIDENCE_DRAFT_RETENTION_SEC; and files attached to a request that never
 * reached the chain and never can (no longer queued here, or older than a
 * panel op may be). Also a safety net for files whose panel closed while this
 * store was not attached. Walks only what this node stores, never the chain's
 * panel table.
 */
export function sweepOrphanEvidence(store: EvidenceStore, chain: EvidenceChainView, blockTimestampSec: number): number {
  const db = store.db;
  let removed = Number(
    db
      .prepare('DELETE FROM evidence_files WHERE panel_id IS NULL AND created_at < ?')
      .run(blockTimestampSec - EVIDENCE_DRAFT_RETENTION_SEC).changes,
  );
  const attached = db
    .prepare(
      `SELECT panel_id, MAX(COALESCE(panel_signed_at, attached_at, created_at)) AS signed_at
         FROM evidence_files WHERE panel_id IS NOT NULL GROUP BY panel_id`,
    )
    .all() as Array<{ panel_id: string; signed_at: number }>;
  const gone: string[] = [];
  for (const { panel_id: panelId, signed_at: signedAt } of attached) {
    const panel = chain.panel(panelId);
    if (panel) {
      const over = !OPEN.has(panel.status) || (panel.deadline !== null && panel.deadline < blockTimestampSec);
      if (over) gone.push(panelId);
      continue;
    }
    const tooOld = blockTimestampSec - Number(signedAt) > PANEL_OP_MAX_AGE_SEC;
    if (tooOld || !chain.isQueued(panelId)) gone.push(panelId);
  }
  removed += deleteEvidenceForPanels(store, gone);
  return removed;
}

/**
 * Delete the files of the panels this block closed, and now and then sweep
 * orphans. Called after every block's operations apply, on the live commit
 * path and on catch-up sync, with the ids the block itself closed (completed,
 * withdrawn, expired). Returns at once when this node holds no evidence, so a
 * node that hosts nothing pays nothing per block.
 */
export function purgeEvidenceAfterBlock(
  nodeDb: DatabaseSync,
  closedPanelIds: readonly string[],
  blockTimestampSec: number,
): number {
  const store = existingEvidenceStore(nodeDb);
  if (!store || store.isEmpty()) return 0;
  let removed = deleteEvidenceForPanels(store, closedPanelIds);
  if (blockTimestampSec - store.lastSweepAt >= EVIDENCE_SWEEP_INTERVAL_SEC) {
    store.lastSweepAt = blockTimestampSec;
    removed += sweepOrphanEvidence(store, evidenceChainView(nodeDb), blockTimestampSec);
  }
  return removed;
}
