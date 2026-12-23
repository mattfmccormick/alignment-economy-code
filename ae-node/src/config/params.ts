import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { DEFAULT_PARAMS } from './defaults.js';
import { PARAM_GOVERNANCE, canonicalParamJson, paramHardRange, paramSince, validateParamChange, type ParamClass } from './governance.js';
import { runTransaction } from '../db/connection.js';

// Protocol params are chain state. A network's starting values come from its
// genesis file (applyGenesisParams) and every later change rides a block
// (core/consensus/param-change.ts). A key missing from the table falls back to
// DEFAULT_PARAMS, which is the same on every node running the same code.
//
// Every value is stored as canonicalParamJson (object keys sorted at every
// level), never plain JSON.stringify. The stored text is hashed into the state
// root, while the block hash, the genesis hash and the param-change checks all
// read values canonically. With insertion-order text, two copies of one block
// (or two copies of one genesis file) whose object-valued setting listed its
// keys in a different order had the same hash, yet nodes stored different
// text and their state roots split at the next block.
//
// There is deliberately no value cache. The old one was a single map for the
// whole process, so two databases open in one process (tests, a node plus a
// tool) read each other's values, and a write made inside a block that was
// then rolled back stayed in the cache as if it had happened. A read is one
// indexed row; only the prepared statement is reused, per database.
const selectStatements = new WeakMap<DatabaseSync, StatementSync>();

function selectValue(db: DatabaseSync, key: string): string | undefined {
  let stmt = selectStatements.get(db);
  if (!stmt) {
    stmt = db.prepare('SELECT value FROM protocol_params WHERE key = ?');
    selectStatements.set(db, stmt);
  }
  return (stmt.get(key) as { value: string } | undefined)?.value;
}

/**
 * Write DEFAULT_PARAMS into an empty table. Kept for hand-built databases
 * (tests, tools). A node never calls it: its params come from its genesis
 * file, and a key with no row reads as its default anyway.
 */
export function seedParams(db: DatabaseSync, now: number = Math.floor(Date.now() / 1000)): void {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO protocol_params (key, value, updated_at) VALUES (?, ?, ?)'
  );
  runTransaction(db, () => {
    for (const [key, value] of Object.entries(DEFAULT_PARAMS)) {
      // A late setting (governance.ts `since`) has no row until a change sets
      // it, as on a running network; it reads as its default.
      if (paramSince(key) !== null) continue;
      insert.run(key, canonicalParamJson(value), now);
    }
  });
}

/**
 * Write a network's starting params: the genesis file's `protocolParams`,
 * which lists every registered param (genesis-config.ts refuses a file that
 * does not). DEFAULT_PARAMS only fill a gap in a spec built by hand in a test.
 * Stamped with the genesis timestamp so every node writes identical rows. The
 * caller has validated the values (genesis-config.ts validateGenesisSpec).
 */
export function applyGenesisParams(
  db: DatabaseSync,
  overrides: Record<string, unknown> | undefined,
  genesisTimestamp: number,
): void {
  const upsert = db.prepare(
    `INSERT INTO protocol_params (key, value, updated_at, updated_by, signature)
     VALUES (?, ?, ?, 'genesis', NULL)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
       updated_by = excluded.updated_by, signature = NULL`,
  );
  // Late settings (governance.ts `since`) start with no row unless the genesis
  // file lists them: a computer starting fresh from an older network's file
  // must reach exactly the starting state the others did.
  const defaults = Object.fromEntries(Object.entries(DEFAULT_PARAMS).filter(([key]) => paramSince(key) === null));
  const values: Record<string, unknown> = { ...defaults, ...(overrides ?? {}) };
  runTransaction(db, () => {
    for (const key of Object.keys(values).sort()) {
      upsert.run(key, canonicalParamJson(values[key]), genesisTimestamp);
    }
  });
}

export function getParam<T = unknown>(db: DatabaseSync, key: string): T {
  const raw = selectValue(db, key);
  if (raw === undefined) {
    const defaultVal = DEFAULT_PARAMS[key];
    if (defaultVal === undefined) {
      throw new Error(`Unknown protocol param: ${key}`);
    }
    // A copy, so a caller that edits the object (the verification policy is
    // one) can never change the default every later read sees.
    return (defaultVal !== null && typeof defaultVal === 'object' ? structuredClone(defaultVal) : defaultVal) as T;
  }
  return JSON.parse(raw) as T;
}

/**
 * A number param as the code should use it: the stored value (else the
 * default), clamped into the param's range and rounded down to a whole number
 * where the param must be one. The range is the genesis range, which contains
 * every value a genesis file or an approved change can store.
 *
 * Governance and genesis checks already keep stored values in range; this is
 * the second line, so a value written some other way (a local test write, a
 * future bug) still reads as the same usable number on every node instead of
 * making a block lane throw or misbehave (a negative deadline, a fractional
 * panel size).
 */
export function getNumberParam(db: DatabaseSync, key: string): number {
  const raw = getParam<unknown>(db, key);
  const def = DEFAULT_PARAMS[key];
  let n = typeof raw === 'number' && Number.isFinite(raw) ? raw : typeof def === 'number' ? def : 0;
  const range = paramHardRange(key);
  if (range) {
    if (range.integer) n = Math.floor(n);
    n = Math.min(range.high, Math.max(range.low, n));
  }
  return n;
}

// A LOCAL write: it changes this database only and never rides a block. For
// tests, hand-built tools and node-local bookkeeping. On a network, params
// change through an approved on-chain change (core/consensus/param-change.ts);
// writing one node's table directly would leave it disagreeing with the rest.
//
// skipGovernance: bypass governance validation (WP v2 Appendix A: constitutional
// immutability, bounded ranges) for tests that need a value outside the bounds.
export function setParam(
  db: DatabaseSync,
  key: string,
  value: unknown,
  updatedBy?: string,
  signature?: string,
  skipGovernance?: boolean,
): void {
  if (!skipGovernance) validateParamChange(key, value);

  const now = Math.floor(Date.now() / 1000);
  const jsonValue = canonicalParamJson(value);

  const existing = selectValue(db, key);

  runTransaction(db, () => {
    db.prepare(
      `INSERT INTO protocol_param_changes (key, old_value, new_value, updated_at, updated_by, signature)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(key, existing ?? null, jsonValue, now, updatedBy ?? null, signature ?? null);

    db.prepare(
      `INSERT INTO protocol_params (key, value, updated_at, updated_by, signature) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
         updated_by = excluded.updated_by, signature = excluded.signature`
    ).run(key, jsonValue, now, updatedBy ?? null, signature ?? null);
  });
}

/**
 * Apply an approved on-chain change (core/consensus/param-change.ts). Runs
 * inside a committed block's apply, so every value comes from the block:
 * updated_at is the block timestamp and the history row names the block and
 * the proposal, never this node's clock.
 */
export function writeParamFromChain(
  db: DatabaseSync,
  change: { key: string; value: unknown; proposalId: string; blockNumber: number; blockTimestamp: number },
): void {
  const jsonValue = canonicalParamJson(change.value);
  const existing = selectValue(db, change.key);
  const updatedBy = `proposal:${change.proposalId}`;
  db.prepare(
    `INSERT INTO protocol_param_changes
       (key, old_value, new_value, updated_at, updated_by, signature, block_number, proposal_id)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(change.key, existing ?? null, jsonValue, change.blockTimestamp, updatedBy, change.blockNumber, change.proposalId);
  db.prepare(
    `INSERT INTO protocol_params (key, value, updated_at, updated_by, signature) VALUES (?, ?, ?, ?, NULL)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
       updated_by = excluded.updated_by, signature = NULL`,
  ).run(change.key, jsonValue, change.blockTimestamp, updatedBy);
}

/** Has an on-chain change with this proposal id ever been applied here? */
export function isParamProposalApplied(db: DatabaseSync, proposalId: string): boolean {
  return (
    db.prepare('SELECT 1 AS x FROM protocol_param_changes WHERE proposal_id = ? LIMIT 1').get(proposalId) !==
    undefined
  );
}

export function getAllParams(db: DatabaseSync): Record<string, unknown> {
  const rows = db.prepare('SELECT key, value FROM protocol_params').all() as Array<{
    key: string;
    value: string;
  }>;
  const result: Record<string, unknown> = {};
  for (const row of rows) {
    result[row.key] = JSON.parse(row.value);
  }
  return result;
}

export interface EffectiveParam {
  key: string;
  /** The value in force: the stored row, else the default. */
  value: unknown;
  /** 'chain' when a stored row (genesis or a later change) sets it, 'default' otherwise. */
  source: 'chain' | 'default';
  defaultValue: unknown;
  updatedAt: number | null;
  updatedBy: string | null;
  class: ParamClass | null;
  low: number | null;
  high: number | null;
  description: string | null;
}

/** Every registered or defaulted param with the value in force, sorted by key. */
export function listEffectiveParams(db: DatabaseSync): EffectiveParam[] {
  const rows = db
    .prepare('SELECT key, value, updated_at, updated_by FROM protocol_params')
    .all() as Array<{ key: string; value: string; updated_at: number; updated_by: string | null }>;
  const stored = new Map(rows.map((r) => [r.key, r]));
  const keys = [...new Set([...Object.keys(DEFAULT_PARAMS), ...Object.keys(PARAM_GOVERNANCE)])].sort();
  return keys.map((key) => {
    const row = stored.get(key);
    const spec = PARAM_GOVERNANCE[key];
    return {
      key,
      value: row ? JSON.parse(row.value) : (DEFAULT_PARAMS[key] ?? null),
      source: row ? 'chain' : 'default',
      defaultValue: DEFAULT_PARAMS[key] ?? null,
      updatedAt: row?.updated_at ?? null,
      updatedBy: row?.updated_by ?? null,
      class: spec?.class ?? null,
      low: spec?.low ?? null,
      high: spec?.high ?? null,
      description: spec?.description ?? null,
    };
  });
}

export interface ParamChangeRecord {
  id: number;
  key: string;
  oldValue: unknown;
  newValue: unknown;
  updatedAt: number;
  updatedBy: string | null;
  /** The block that carried the change; null for a local write. */
  blockNumber: number | null;
  proposalId: string | null;
}

/** Recorded param changes, newest first. */
export function listParamChanges(
  db: DatabaseSync,
  opts: { key?: string; limit?: number } = {},
): ParamChangeRecord[] {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
  const rows = (
    opts.key
      ? db
          .prepare(
            `SELECT id, key, old_value, new_value, updated_at, updated_by, block_number, proposal_id
               FROM protocol_param_changes WHERE key = ? ORDER BY id DESC LIMIT ?`,
          )
          .all(opts.key, limit)
      : db
          .prepare(
            `SELECT id, key, old_value, new_value, updated_at, updated_by, block_number, proposal_id
               FROM protocol_param_changes ORDER BY id DESC LIMIT ?`,
          )
          .all(limit)
  ) as Array<{
    id: number;
    key: string;
    old_value: string | null;
    new_value: string;
    updated_at: number;
    updated_by: string | null;
    block_number: number | null;
    proposal_id: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    oldValue: r.old_value === null ? null : JSON.parse(r.old_value),
    newValue: JSON.parse(r.new_value),
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
    blockNumber: r.block_number,
    proposalId: r.proposal_id,
  }));
}
