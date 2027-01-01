// The state root: one fingerprint of everything nodes must agree on.
//
// What it is
// ----------
// A SHA-256 digest over every consensus table in the registry below, each
// table read in primary-key order with its values exactly as stored (TEXT as
// TEXT, so balances above 2^53 stay exact). Two nodes that applied the same
// blocks hold the same rows and therefore the same root; any difference in a
// balance, a verification score, a vouch, a miner, a param or a validator
// shows up as a different root.
//
// How it is enforced (since CHAIN_RULES_VERSION 2026-12-09.6)
// ------------------------------------------------------------
// Block N carries `parentStateRoot`, the root of the state after block N-1
// applied (its day cycle included), and the root is folded into block N's
// hash like every other lane. Then:
//   - the vote gate (BftBlockProducer.validateStashedBlock) recomputes the
//     root and votes NIL when it differs, so no certificate forms for a block
//     whose parent state an honest validator does not share;
//   - the commit path (BftBlockProducer.applyCommittedBlock) checks again
//     before applying. A block that commits anyway (the others agreed) while
//     this node's root differs stops this node (fail-stop) with a message
//     naming the height and the first table that differs;
//   - catch-up sync (node/sync-apply.ts) refuses a block whose root does not
//     match its own replay.
// The block also carries `parentStateTables`, the per-table digests behind
// the root. They are not in the block hash; a node uses them only after
// checking they hash to the root, to name the first table that differs.
//
// The registry (STATE_TABLES) is the single list of what counts. Every table
// in the schema is either in it or in EXCLUDED_TABLES with a reason, and every
// column of a registered table is either hashed or listed in its
// excludedColumns with a reason (tests/state-root-registry.test.ts enforces
// both). A column set from this computer's clock, or by a path that runs on
// one node only, must never be hashed: it would stop honest nodes. To add a
// table, append a spec (the on-chain court's tables live in court/tables.ts).
// Changing the registry changes every root, so it needs a CHAIN_RULES_VERSION
// bump and a new network, unless the table is marked countsOnceUsed: then a
// running network takes it along.
//
// Cost
// ----
// O(rows): every call reads every registered row. That is fine up to roughly
// 10,000 users (tens of thousands of rows, a few hundred milliseconds at most
// per call, three or four calls per block). Past that, replace the body of
// computeStateTableDigests with an incremental Merkle structure updated as
// rows change; nothing outside this file depends on how the digests are made,
// only on what they cover.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { COURT_CONSENSUS_TABLES } from '../court/tables.js';
import { HUMAN_CONSENSUS_TABLES } from '../human/tables.js';
import { PEOPLE_CONSENSUS_TABLES } from '../people/tables.js';

/** Digest format tag. Part of every table digest and of the root. */
export const STATE_ROOT_VERSION = 'ae.stateRoot.v4';

export interface StateTableSpec {
  /** Table name. */
  readonly table: string;
  /** Columns hashed, in this order. */
  readonly columns: readonly string[];
  /** Row order: the primary key (or, for a table whose key is local, every hashed column). */
  readonly orderBy: readonly string[];
  /** Rows that count, when not all of them do. */
  readonly where?: string;
  /** Columns of the table that are deliberately not hashed, with the reason. */
  readonly excludedColumns?: Readonly<Record<string, string>>;
  /**
   * Added after networks were already running: it enters the root only while it
   * holds rows, so a network that never used it keeps the roots it had. (A table
   * from the start needs no flag: an empty one has a digest of its own.)
   */
  readonly countsOnceUsed?: boolean;
  /** Why the table is consensus state. */
  readonly why: string;
}

/**
 * Every consensus table. Order matters (it is the root's order), so append new
 * tables at the end.
 */
export const STATE_TABLES: readonly StateTableSpec[] = [
  {
    table: 'accounts',
    columns: [
      'id',
      'type',
      'earned_balance',
      'active_balance',
      'supportive_balance',
      'ambient_balance',
      'locked_balance',
      'percent_human',
      'joined_day',
      'is_active',
      'protection_window_end',
      'created_at',
      'last_activity_at',
      'inheritance',
      'is_escrowed',
    ],
    orderBy: ['id'],
    excludedColumns: {
      public_key:
        'Pinned by the id, which is the first 20 bytes of sha256(public_key) and is checked at genesis, at ' +
        'registration and on importing a continuation file. Hashing the 1,952-byte keys would dominate the cost.',
    },
    why: 'Balances, verification scores and account status. created_at is the registering block\'s timestamp, last_activity_at the signed transaction\'s.',
  },
  {
    table: 'fee_pool',
    columns: ['id', 'total_accumulated', 'total_distributed', 'current_balance'],
    orderBy: ['id'],
    why: 'Fees waiting to be paid to miners.',
  },
  {
    table: 'day_cycle_state',
    columns: ['id', 'current_day', 'cycle_phase', 'phase_started_at'],
    orderBy: ['id'],
    why: 'The protocol day and cycle phase. phase_started_at is the block timestamp that moved the phase (genesis: the genesis timestamp).',
  },
  {
    table: 'rebase_events',
    columns: ['day', 'participant_count', 'pre_rebase_total', 'target_total', 'rebase_multiplier', 'post_rebase_total'],
    orderBy: ['day'],
    why: 'One row per day; a stored row is what makes a re-run rebase reuse the same multiplier.',
  },
  {
    table: 'protocol_params',
    columns: ['key', 'value'],
    orderBy: ['key'],
    excludedColumns: {
      updated_at: 'Audit metadata. A local setParam stamps this computer\'s clock.',
      updated_by: 'Audit metadata (genesis, proposal:<id>, or whoever ran a local edit).',
      signature: 'Unused audit field.',
    },
    why: 'Every protocol setting, including the day-cycle schedule (cycle.next_cycle_at_utc).',
  },
  {
    table: 'protocol_param_changes',
    columns: ['proposal_id', 'key', 'old_value', 'new_value', 'block_number', 'updated_at', 'updated_by'],
    orderBy: ['proposal_id', 'key', 'block_number', 'old_value', 'new_value', 'updated_at', 'updated_by'],
    where: 'proposal_id IS NOT NULL',
    excludedColumns: {
      id: 'Autoincrement counter. Local edits (rows with no proposal id) take numbers too, so it differs between nodes.',
      signature: 'Always NULL on chain-applied rows.',
    },
    why: 'Chain-applied setting changes only (rows with a proposal id). The proposal id is what stops an approved change from applying twice.',
  },
  {
    table: 'validators',
    columns: [
      'account_id',
      'node_public_key',
      'vrf_public_key',
      'is_active',
      'registered_at',
      'deregistered_at',
      'seated_height',
      'last_signed_height',
      'duty_seq',
      'ready_height',
      'present_since',
      'leaving',
      'off_height',
    ],
    orderBy: ['account_id'],
    why:
      'Whose computer is enrolled, with what keys, and which of them vote, stand by or are off ' +
      '(core/consensus/seats.ts). Written only while applying blocks.',
  },
  {
    table: 'validator_jail',
    columns: ['account_id', 'jailed_at_height', 'jailed_until_height', 'reason'],
    orderBy: ['account_id'],
    why: 'Whose computer may not go on duty again yet (double-signing).',
  },
  {
    table: 'applied_evidence',
    columns: ['evidence_hash', 'validator_account_id', 'evidence_height', 'block_number'],
    orderBy: ['evidence_hash'],
    why: 'Double-sign offenses already punished; stops one offense being punished twice.',
  },
  {
    table: 'signed_op_sequence',
    columns: ['lane', 'account_id', 'last_timestamp'],
    orderBy: ['lane', 'account_id'],
    why: 'Newest applied signed operation per account and lane; refuses replays and out-of-order operations.',
  },
  {
    table: 'miners',
    columns: ['id', 'account_id', 'tier', 'is_active', 'registered_at', 'deactivated_at', 'bootstrap_admitted'],
    orderBy: ['id'],
    why: 'Who is paid from the fee pool, at which tier.',
  },
  {
    table: 'miner_tier_changes',
    columns: ['id', 'miner_id', 'from_tier', 'to_tier', 'reason', 'timestamp'],
    orderBy: ['id'],
    why: 'Tier history written at day boundaries with derived ids and the block timestamp.',
  },
  {
    table: 'vouches',
    columns: ['id', 'voucher_id', 'vouched_id', 'stake_amount', 'staked_percentage', 'is_active', 'created_at', 'withdrawn_at'],
    orderBy: ['id'],
    why: 'Stakes on other people\'s humanity; they feed percentHuman and locked balances.',
  },
  {
    table: 'verification_panels',
    columns: [
      'id',
      'account_id',
      'status',
      'created_at',
      'completed_at',
      'median_score',
      'target_reviews',
      'deadline',
      'evidence_hashes',
      'evidence_host',
    ],
    orderBy: ['id'],
    why: 'Open and closed verification panels; a completed panel sets percentHuman.',
  },
  {
    table: 'panel_reviews',
    columns: ['id', 'panel_id', 'miner_id', 'score', 'evidence_hash_of_review', 'submitted_at'],
    orderBy: ['id'],
    why: 'Scores counted toward a panel\'s median.',
  },
  {
    table: 'products',
    columns: ['id', 'name', 'category', 'manufacturer_id', 'created_by', 'is_active', 'created_at'],
    orderBy: ['id'],
    why: 'Durable goods that receive supportive points.',
  },
  {
    table: 'spaces',
    columns: ['id', 'name', 'type', 'parent_id', 'entity_id', 'collection_rate', 'is_active', 'created_at'],
    orderBy: ['id'],
    why: 'Spaces that receive ambient points.',
  },
  {
    table: 'supportive_tags',
    columns: ['id', 'account_id', 'day', 'product_id', 'minutes_used', 'points_allocated', 'status'],
    orderBy: ['id'],
    where: "status = 'active'",
    why:
      'Tags waiting for the day boundary to pay out. Finalized tags are history: their payouts are already in ' +
      'balances and replays are refused by signed_op_sequence, and they grow every day, so they are left out.',
  },
  {
    table: 'ambient_tags',
    columns: ['id', 'account_id', 'day', 'space_id', 'minutes_occupied', 'points_allocated', 'status'],
    orderBy: ['id'],
    where: "status = 'active'",
    why: 'Same as supportive_tags.',
  },
  {
    table: 'used_evidence_hashes',
    columns: ['hash', 'panel_id', 'account_id'],
    orderBy: ['hash', 'panel_id'],
    why:
      'Evidence files that already verified someone, read by the rule that one file cannot verify two people. ' +
      'Written when a panel completes in block apply; derived from verification_panels, but a divergence here ' +
      'would change which panel operations apply, so it is hashed too.',
  },
  {
    table: 'proposer_rosters',
    columns: ['height', 'roster'],
    orderBy: ['height'],
    why:
      'Which validators, with what weights, each epoch draws its block proposers from (core/consensus/proposer-roster.ts). ' +
      'Written and pruned only by block apply, from chain tables.',
  },
  {
    table: 'standing_orders',
    columns: ['id', 'from_id', 'to_id', 'kind', 'point_type', 'amount', 'schedule', 'created_at', 'updated_at', 'last_day', 'last_result'],
    orderBy: ['id'],
    countsOnceUsed: true,
    why: 'Payments the network makes by itself (core/standing-order.ts). Written while applying blocks; times are block timestamps.',
  },
  {
    table: 'chain_upgrades',
    columns: ['version', 'height'],
    orderBy: ['version'],
    countsOnceUsed: true,
    why: 'Which rules the chain switched to, and in which block (core/rules-upgrade.ts). Written only by applying a marker block.',
  },
  // The on-chain court (schema v30): cases, parties, jurors, sealed votes,
  // arguments, held voucher stakes, juror duty and miner jury service. Kept
  // last, as one block.
  ...COURT_CONSENSUS_TABLES,
  // Proof of human (rules 2026-12-23.1, human/tables.ts): drawn reviewers,
  // flags, meetings, test cases, findings, fades and two-key proofs. Every one
  // counts once used, so a running network takes them along.
  ...HUMAN_CONSENSUS_TABLES,
  // The add chain (schema v39, people/tables.ts): who added whom, invites,
  // flags going up the chain, penalties, bounties, pots, the node bonus and
  // the daily drawing.
  ...PEOPLE_CONSENSUS_TABLES,
];

/** Every other table in the schema, with the reason it is not consensus state. */
export const EXCLUDED_TABLES: Readonly<Record<string, string>> = {
  schema_version: 'Which schema this database file is on. A software fact, not chain state.',
  sqlite_sequence: 'SQLite\'s internal autoincrement counters.',
  chain_meta: 'Facts about this database file (network id, rules version), written at boot.',
  blocks:
    'The chain itself. Each block is fixed by its hash; the certificates and snapshots stored with it are this ' +
    'node\'s own copies, and its state_root column is where this root is recorded.',
  transactions:
    'Payments are fixed by the merkle root in each block hash and their effects are in balances and the fee ' +
    'pool. Rows with no block are this node\'s pending pool.',
  transaction_log:
    'Per-account history with random ids. Every effect is already in balances and the fee pool, and it grows ' +
    'with all history.',
  fee_distributions:
    'Per-block record of how fees were split. The effect is in balances and the fee pool, and it grows every block.',
  human_tags:
    'Random ids, read only by the percent-human decay code, which nothing runs yet. Add it when decay runs on chain.',
  pending_account_registrations: 'This node\'s queue of operations waiting for a block.',
  pending_evidence: 'This node\'s queue of operations waiting for a block.',
  pending_miner_operations: 'This node\'s queue of operations waiting for a block.',
  pending_panel_operations: 'This node\'s queue of operations waiting for a block.',
  pending_param_changes: 'This node\'s queue of operations waiting for a block.',
  pending_tagging_operations: 'This node\'s queue of operations waiting for a block.',
  pending_validator_changes: 'This node\'s queue of operations waiting for a block.',
  pending_vouch_operations: 'This node\'s queue of operations waiting for a block.',
  request_nonces: 'API replay protection for requests made to this node.',
  verification_evidence: 'Written by the API of the node that received it, stamped with its clock.',
  panel_call_messages: 'Chat messages kept by the node that relayed them.',
  contacts: 'A wallet user\'s address book on this node.',
  recurring_transfers: 'A wallet user\'s schedule on this node; each payment it makes is an ordinary signed transaction.',
  standing_payments:
    'What standing orders paid, kept for people\'s history. Derived from standing_orders, balances and the day, the ' +
    'effects are in balances and the fee pool, and it grows every day.',
  pending_standing_operations: 'This node\'s queue of operations waiting for a block.',
  pending_human_operations: 'This node\'s queue of proof-of-human operations waiting for a block.',
  vouch_requests: 'Requests between users, kept by the node that received them.',
  pending_court_operations: "This node's queue of operations waiting for a block (created_at is this node's clock).",
  miner_verification_assignments:
    'Written only by the legacy FIFO queue (mining/fifo-queue.ts assignMinersToPanel), which nothing in production ' +
    "calls since panels moved on chain; the day cycle's deadline sweep only marks rows already there. Add it if " +
    'assignments ever come back.',
};

/** Per-table digests in registry order. */
export type StateTableDigests = Record<string, string>;

/**
 * One stored value, exactly. INTEGER columns are read as bigint (setReadBigInts),
 * so they print as their exact digits. REAL values print as ECMAScript's
 * shortest round-trip form (String), which is fixed by the language spec rather
 * than by the SQLite build. TEXT is JSON-quoted, so a string and a number never
 * look alike and no separator inside a string can shift a field.
 */
export function canonicalStateValue(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`state root: non-finite number ${v}`);
    return String(v);
  }
  if (typeof v === 'string') return JSON.stringify(v);
  if (v instanceof Uint8Array) return `x'${Buffer.from(v).toString('hex')}'`;
  throw new Error(`state root: unsupported value type ${typeof v}`);
}

function rowValues(row: unknown, columns: readonly string[]): unknown[] {
  if (Array.isArray(row)) return row;
  const obj = row as Record<string, unknown>;
  return columns.map((c) => obj[c]);
}

/**
 * Read registered rows in canonical order, values exact (INTEGER as bigint).
 * Used by the digest below and by the continuation export, so both see the
 * same rows.
 */
export function* iterateStateRows(
  db: DatabaseSync,
  spec: StateTableSpec,
  columns: readonly string[] = spec.columns,
): Generator<unknown[]> {
  const cols = columns.map((c) => `"${c}"`).join(', ');
  const order = spec.orderBy.map((c) => `"${c}" ASC`).join(', ');
  const sql = `SELECT ${cols} FROM "${spec.table}"${spec.where ? ` WHERE ${spec.where}` : ''} ORDER BY ${order}`;
  let stmt;
  try {
    stmt = db.prepare(sql);
  } catch (err) {
    throw new Error(
      `state root: cannot read table ${spec.table} (${err instanceof Error ? err.message : String(err)}). ` +
        'The database schema does not match this software version.',
    );
  }
  stmt.setReadBigInts(true);
  const arrays = typeof (stmt as { setReturnArrays?: unknown }).setReturnArrays === 'function';
  if (arrays) stmt.setReturnArrays(true);
  for (const row of stmt.iterate()) yield rowValues(row, columns);
}

/** Digest of one registered table. */
function tableDigest(db: DatabaseSync, spec: StateTableSpec): string {
  const h = createHash('sha256');
  h.update(`${STATE_ROOT_VERSION}\n${spec.table}\n${spec.columns.join(',')}\n`);
  for (const values of iterateStateRows(db, spec)) {
    h.update(`[${values.map(canonicalStateValue).join(',')}]\n`);
  }
  return h.digest('hex');
}

/**
 * Per-table digests of the state as it stands, in registry order. The one
 * place the state is read for the root: an incremental Merkle version would
 * replace this body and nothing else.
 */
export function computeStateTableDigests(db: DatabaseSync): StateTableDigests {
  const out: StateTableDigests = {};
  for (const spec of STATE_TABLES) if (countsNow(db, spec)) out[spec.table] = tableDigest(db, spec);
  return out;
}

/** Is this table part of the root right now? (countsOnceUsed) A database from before the table existed has no use of it. */
export function countsNow(db: DatabaseSync, spec: StateTableSpec): boolean {
  if (!spec.countsOnceUsed) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(spec.table)) return false;
  return db.prepare(`SELECT 1 FROM "${spec.table}" LIMIT 1`).get() !== undefined;
}

/**
 * The root over a set of per-table digests, or null when the set does not
 * name exactly the registered tables (a malformed or foreign sidecar). One that
 * countsOnceUsed may be missing; the root says by its value whether it was.
 */
export function stateRootFromTableDigests(digests: unknown): string | null {
  if (!digests || typeof digests !== 'object' || Array.isArray(digests)) return null;
  const d = digests as Record<string, unknown>;
  const lines: string[] = [];
  for (const spec of STATE_TABLES) {
    const v = d[spec.table];
    if (v === undefined && spec.countsOnceUsed) continue;
    if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) return null;
    lines.push(`${spec.table}=${v}`);
  }
  if (Object.keys(d).length !== lines.length) return null;
  return createHash('sha256').update(`${STATE_ROOT_VERSION}\n${lines.join('\n')}`).digest('hex');
}

/** The state root of the database as it stands. */
export function computeStateRoot(db: DatabaseSync): string {
  return stateRootFromTableDigests(computeStateTableDigests(db))!;
}

/** First registered table (registry order) whose digest differs, or null. */
export function firstDifferingTable(a: StateTableDigests, b: StateTableDigests): string | null {
  for (const spec of STATE_TABLES) {
    if (a[spec.table] !== b[spec.table]) return spec.table;
  }
  return null;
}

/**
 * Record the root of the state as it stands against `blockNumber`.
 *
 * Called at the END of a block's apply, inside the same DB transaction: after
 * transactions, operations, fee distribution, param changes and the day cycle
 * the block's timestamp may trigger. Every node reaches that point with the
 * same inputs. Throws if the block row is missing, which rolls the block back:
 * a block without its recorded root is a bug, not something to skip quietly.
 */
export function recordStateRoot(db: DatabaseSync, blockNumber: number, root: string = computeStateRoot(db)): string {
  const res = db.prepare('UPDATE blocks SET state_root = ? WHERE number = ?').run(root, blockNumber);
  if (Number(res.changes) !== 1) {
    throw new Error(`Cannot record the state root: block ${blockNumber} is not in this database`);
  }
  return root;
}

// ── Checking a block's parent root ─────────────────────────────────────

export interface ParentStateRootMismatch {
  /** Height of the block being checked. */
  height: number;
  /** The root the block claims, or null when it carries none. */
  claimed: string | null;
  /** This node's root. */
  local: string;
  /** First table that differs, when the block's per-table digests let us name it. */
  firstTable: string | null;
  /** Plain-language description. */
  message: string;
}

/** What a block needs for the check (an IncomingBlockPayload or a Block). */
export interface ParentStateRootCarrier {
  number: number;
  parentStateRoot?: string | null;
  parentStateTables?: unknown;
}

/**
 * Does `block` carry the root of this node's current state (which must be the
 * state after block number-1)? Returns null when it does, otherwise what
 * differs. Pass `localDigests` when the caller already computed them.
 */
export function checkParentStateRoot(
  db: DatabaseSync,
  block: ParentStateRootCarrier,
  localDigests: StateTableDigests = computeStateTableDigests(db),
): ParentStateRootMismatch | null {
  const local = stateRootFromTableDigests(localDigests)!;
  const claimed = typeof block.parentStateRoot === 'string' ? block.parentStateRoot : null;
  if (claimed === local) return null;
  const height = block.number;
  if (claimed === null) {
    return {
      height,
      claimed,
      local,
      firstTable: null,
      message: `Block ${height} carries no state fingerprint (parentStateRoot). Every block must carry one.`,
    };
  }
  // Name the first table that differs, from the block's per-table digests,
  // but only when they really are the digests behind the claimed root.
  let firstTable: string | null = null;
  if (stateRootFromTableDigests(block.parentStateTables) === claimed) {
    firstTable = firstDifferingTable(localDigests, block.parentStateTables as StateTableDigests);
  }
  const where = firstTable
    ? `The first table that differs is "${firstTable}".`
    : 'The block did not include per-table fingerprints, so the table that differs cannot be named here.';
  return {
    height,
    claimed,
    local,
    firstTable,
    message:
      `State fingerprint mismatch at height ${height}: block ${height} says the state after block ${height - 1} ` +
      `has fingerprint ${claimed.slice(0, 16)} (first 16 characters), this node has ${local.slice(0, 16)}. ${where}`,
  };
}

/**
 * Thrown when a committed or synced block's parent state root differs from
 * this node's. The node stops rather than carry on with state the rest of the
 * network does not have.
 */
export class StateRootMismatchError extends Error {
  readonly height: number;
  readonly firstTable: string | null;
  readonly claimed: string | null;
  readonly local: string;
  constructor(mismatch: ParentStateRootMismatch, context: string) {
    super(
      `${mismatch.message} ${context} This node stopped at height ${mismatch.height - 1} instead of carrying on ` +
        'with state the rest of the network does not have. The usual cause is a direct edit to this node\'s ' +
        'database (scripts/dev-bump-ph.mjs, a seed script, an admin day advance, a hand-set param). ' +
        'To recover, rebuild this node from a healthy node\'s snapshot or resync it from genesis.',
    );
    this.name = 'StateRootMismatchError';
    this.height = mismatch.height;
    this.firstTable = mismatch.firstTable;
    this.claimed = mismatch.claimed;
    this.local = mismatch.local;
  }
}
