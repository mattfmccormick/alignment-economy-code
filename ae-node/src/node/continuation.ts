// Continuation genesis: restarting a stopped chain from its last state.
//
// A BFT chain stops for good when validators holding more than a third of the
// stake go away: no block can get the votes it needs, and the one block that
// could remove them can never commit. The way out is a new chain that starts
// exactly where the old one stopped.
//
//   1. `npm run chain:export` on a surviving node writes a continuation file:
//      a genesis spec whose `continuation` section holds the full state of
//      every registered table at the stopped height (core/state-root.ts), the
//      old chain's identity at that height {networkId, height, blockHash,
//      stateRoot}, a NEW network id, and the validator list.
//   2. Operators delete the validators that are not coming back from that
//      list (they may only delete; adding or editing is refused).
//   3. Every surviving operator starts a fresh database from the same file.
//      On import the node recomputes the state root of the imported tables
//      and refuses to start if it is not the root the old chain recorded,
//      then removes the dropped validators (stake unlocked, no penalty).
//
// What is carried: everything in the state root (balances, verification
// scores, vouches, miners, panels, products, spaces, open tags, params,
// validators, jail, unbonding stakes, applied evidence, replay counters, and
// the on-chain court: cases, jurors, sealed votes, arguments, held stakes). Like
// every genesis file it also lists the full settings map (protocolParams),
// which must equal the carried protocol_params rows. What is not: block
// and transaction history, and node-local data (contacts, pending queues,
// uploaded evidence files). Open court cases are adapted to the new chain
// after the import (court/continuation.ts: heights converted, fresh jury
// seeds, and sealed votes that could never be revealed replaced by a new
// jury round).
//
// The new network id is required, not optional: payments and requests are
// signed for one network id, and the old chain's transaction history is not
// carried, so reusing the id would let an old signed payment be replayed.
// (Vouch, miner, panel and tagging ops and account registrations are also
// bound to the genesis hash, core/chain-domain.ts, which a continuation always
// changes; payments are bound only to the network id.)

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { deriveAccountId } from '../core/crypto.js';
import { carryCourtIntoContinuation } from '../court/continuation.js';
import { getLatestBlock } from '../core/block.js';
import { readStoredNetworkId } from '../core/network-id.js';
import { SqliteValidatorSet } from '../core/consensus/SqliteValidatorSet.js';
import { getAccount, updateBalance } from '../core/account.js';
import { recordLog } from '../core/transaction.js';
import { canonicalParamJson, registeredParamKeys } from '../config/governance.js';
import {
  STATE_TABLES,
  STATE_ROOT_VERSION,
  computeStateRoot,
  iterateStateRows,
} from '../core/state-root.js';

export const CONTINUATION_FORMAT = 'ae.continuation.v1';

export type ContinuationValue = string | number | null;

export interface ContinuationTable {
  /** Every column of the table, in the order the rows list them. */
  columns: string[];
  rows: ContinuationValue[][];
}

export interface ContinuationValidator {
  accountId: string;
  nodePublicKey: string;
  vrfPublicKey: string;
  /** Fixed-precision bigint string, as stored. */
  stake: string;
}

export interface ContinuationSpec {
  format: typeof CONTINUATION_FORMAT;
  /** The stopped chain at the height the state was taken. */
  previous: {
    networkId: string;
    height: number;
    blockHash: string;
    /** State root after block `height`, as the old chain recorded it. */
    stateRoot: string;
  };
  /** Must equal core/state-root.ts STATE_ROOT_VERSION on the importing node. */
  stateRootVersion: string;
  /**
   * The validators that will run the new chain. Exported as every active
   * validator; operators delete the ones that are not coming back.
   */
  validators: ContinuationValidator[];
  /** Every registered table (core/state-root.ts STATE_TABLES), rows that count only. */
  state: Record<string, ContinuationTable>;
}

const HEX_64_LOWER = /^[0-9a-f]{64}$/;
const HEX_64 = /^[0-9a-fA-F]{64}$/;
const ACCOUNT_ID = /^[0-9a-f]{40}$/;
const NETWORK_ID = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

// ── Shape checks ────────────────────────────────────────────────────────

/**
 * Structural validation of a continuation section. Content (does the state
 * really hash to the claimed root?) is checked on import, where the rows are
 * written to a database.
 */
export function validateContinuation(raw: unknown, newNetworkId: string): ContinuationSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('continuation must be an object');
  }
  const c = raw as Record<string, unknown>;
  if (c.format !== CONTINUATION_FORMAT) {
    throw new Error(`continuation.format must be "${CONTINUATION_FORMAT}", got ${JSON.stringify(c.format)}`);
  }
  const prev = c.previous as Record<string, unknown> | undefined;
  if (!prev || typeof prev !== 'object') throw new Error('continuation.previous must be an object');
  if (typeof prev.networkId !== 'string' || !NETWORK_ID.test(prev.networkId)) {
    throw new Error('continuation.previous.networkId must be a valid network id');
  }
  if (prev.networkId === newNetworkId) {
    throw new Error(
      `The continuation's networkId must be new; it is the same as the stopped chain's (${newNetworkId}). ` +
        'Payments are signed for one network id and the old history is not carried, so reusing it would ' +
        'let old signed payments be replayed.',
    );
  }
  if (typeof prev.height !== 'number' || !Number.isSafeInteger(prev.height) || prev.height < 1) {
    throw new Error('continuation.previous.height must be a positive integer');
  }
  if (typeof prev.blockHash !== 'string' || !HEX_64_LOWER.test(prev.blockHash)) {
    throw new Error('continuation.previous.blockHash must be 64 lowercase hex characters');
  }
  if (typeof prev.stateRoot !== 'string' || !HEX_64_LOWER.test(prev.stateRoot)) {
    throw new Error('continuation.previous.stateRoot must be 64 lowercase hex characters');
  }
  if (c.stateRootVersion !== STATE_ROOT_VERSION) {
    throw new Error(
      `This continuation file was made with state format ${JSON.stringify(c.stateRootVersion)}; this node ` +
        `uses ${STATE_ROOT_VERSION}. Export and import with the same software version.`,
    );
  }

  if (!Array.isArray(c.validators) || c.validators.length === 0) {
    throw new Error('continuation.validators must list at least one validator (a chain needs someone to sign blocks)');
  }
  const seen = new Set<string>();
  const validators: ContinuationValidator[] = c.validators.map((v: unknown, i: number) => {
    const x = v as Record<string, unknown>;
    if (!x || typeof x !== 'object') throw new Error(`continuation.validators[${i}] must be an object`);
    if (typeof x.accountId !== 'string' || !ACCOUNT_ID.test(x.accountId)) {
      throw new Error(`continuation.validators[${i}].accountId must be 40 lowercase hex characters`);
    }
    if (seen.has(x.accountId)) throw new Error(`continuation.validators lists ${x.accountId} twice`);
    seen.add(x.accountId);
    if (typeof x.nodePublicKey !== 'string' || !HEX_64.test(x.nodePublicKey)) {
      throw new Error(`continuation.validators[${i}].nodePublicKey must be 64 hex characters`);
    }
    if (typeof x.vrfPublicKey !== 'string' || !HEX_64.test(x.vrfPublicKey)) {
      throw new Error(`continuation.validators[${i}].vrfPublicKey must be 64 hex characters`);
    }
    if (typeof x.stake !== 'string' || !/^[0-9]+$/.test(x.stake)) {
      throw new Error(`continuation.validators[${i}].stake must be an integer string`);
    }
    return { accountId: x.accountId, nodePublicKey: x.nodePublicKey, vrfPublicKey: x.vrfPublicKey, stake: x.stake };
  });

  const stateRaw = c.state as Record<string, unknown> | undefined;
  if (!stateRaw || typeof stateRaw !== 'object' || Array.isArray(stateRaw)) {
    throw new Error('continuation.state must be an object of tables');
  }
  const known = new Set(STATE_TABLES.map((s) => s.table));
  for (const name of Object.keys(stateRaw)) {
    if (!known.has(name)) throw new Error(`continuation.state has a table this node does not know: ${name}`);
  }
  const state: Record<string, ContinuationTable> = {};
  for (const spec of STATE_TABLES) {
    const t = stateRaw[spec.table] as Record<string, unknown> | undefined;
    if (!t || typeof t !== 'object') throw new Error(`continuation.state is missing table ${spec.table}`);
    const columns = t.columns;
    if (!Array.isArray(columns) || columns.length === 0 || !columns.every((x) => typeof x === 'string')) {
      throw new Error(`continuation.state.${spec.table}.columns must be a list of column names`);
    }
    if (!Array.isArray(t.rows)) throw new Error(`continuation.state.${spec.table}.rows must be a list`);
    for (let r = 0; r < t.rows.length; r++) {
      const row = t.rows[r];
      if (!Array.isArray(row) || row.length !== columns.length) {
        throw new Error(`continuation.state.${spec.table}.rows[${r}] must have ${columns.length} values`);
      }
      for (const v of row) {
        if (v !== null && typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) {
          throw new Error(`continuation.state.${spec.table}.rows[${r}] holds a value that is not text, a number or null`);
        }
      }
    }
    state[spec.table] = { columns: columns as string[], rows: t.rows as ContinuationValue[][] };
  }

  return {
    format: CONTINUATION_FORMAT,
    previous: {
      networkId: prev.networkId,
      height: prev.height,
      blockHash: prev.blockHash,
      stateRoot: prev.stateRoot,
    },
    stateRootVersion: STATE_ROOT_VERSION,
    validators,
    state,
  };
}

/**
 * Digest of a continuation section, folded into the genesis spec hash (and so
 * into the new chain's genesis block hash). Covers the anchor, the validator
 * list and every row value, so two operators whose files differ in anything at
 * all can never peer.
 */
export function continuationDigest(c: ContinuationSpec): string {
  const h = createHash('sha256');
  const validators = [...c.validators]
    .sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))
    .map((v) => [v.accountId, v.nodePublicKey, v.vrfPublicKey, v.stake]);
  h.update(
    JSON.stringify([
      c.format,
      c.previous.networkId,
      c.previous.height,
      c.previous.blockHash,
      c.previous.stateRoot,
      c.stateRootVersion,
      validators,
    ]),
  );
  for (const spec of STATE_TABLES) {
    const t = c.state[spec.table];
    h.update(`\n#${spec.table}\n${JSON.stringify(t.columns)}`);
    for (const row of t.rows) h.update(`\n${JSON.stringify(row)}`);
  }
  return h.digest('hex');
}

// ── Export ──────────────────────────────────────────────────────────────

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name);
}

function toContinuationValue(v: unknown, table: string, column: string): ContinuationValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'bigint') {
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new Error(`${table}.${column} holds an integer too large to export exactly: ${v}`);
    }
    return Number(v);
  }
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  throw new Error(`${table}.${column} holds a value that cannot be exported (${typeof v})`);
}

/**
 * The default id for a restarted chain: "-r2" appended, or the number after
 * an existing "-rN" raised by one (ae-friends, ae-friends-r2, ae-friends-r3).
 */
export function nextNetworkId(previous: string): string {
  const m = /^(.*)-r([0-9]+)$/.exec(previous);
  const next = m ? `${m[1]}-r${Number(m[2]) + 1}` : `${previous}-r2`;
  if (!NETWORK_ID.test(next)) {
    throw new Error(
      `Cannot make a new network id from "${previous}" (the result would be too long). Choose one with --network-id.`,
    );
  }
  return next;
}

export interface BuildContinuationOptions {
  /** The height to export. Must be this database's newest block. */
  height: number;
  /** The new chain's network id. Default: nextNetworkId(the stopped chain's). */
  networkId?: string;
  /** The new chain's genesis timestamp (unix seconds). Default: now. */
  genesisTimestamp?: number;
}

/** A genesis spec (version 2) carrying a continuation section. */
export interface ContinuationGenesisSpec {
  version: 2;
  networkId: string;
  genesisTimestamp: number;
  genesisDay: number;
  accounts: [];
  /**
   * The full settings map, as every genesis file carries: exactly the carried
   * protocol_params rows, parsed. Redundant with the carried state on purpose,
   * so the file reads like any other genesis and the loader's full-map check
   * applies to it too.
   */
  protocolParams: Record<string, unknown>;
  continuation: ContinuationSpec;
}

/**
 * The settings the carried protocol_params rows hold, key to parsed value:
 * the registered protocol parameters only. The table also holds chain
 * bookkeeping that is not a setting (the day cycle's next boundary,
 * cycle.next_cycle_at_utc); that travels in the carried rows, not in the map.
 */
function carriedParams(c: ContinuationSpec): Record<string, unknown> | string {
  const registered = new Set(registeredParamKeys());
  const t = c.state.protocol_params;
  const k = t.columns.indexOf('key');
  const v = t.columns.indexOf('value');
  if (k < 0 || v < 0) return 'continuation.state.protocol_params has no key/value columns';
  const out: Record<string, unknown> = {};
  for (const row of t.rows) {
    if (typeof row[k] !== 'string' || typeof row[v] !== 'string') {
      return 'continuation.state.protocol_params holds a row whose key or value is not text';
    }
    if (!registered.has(row[k] as string)) continue;
    try {
      out[row[k] as string] = JSON.parse(row[v] as string);
    } catch {
      return `continuation.state.protocol_params.${String(row[k])} is not valid JSON`;
    }
  }
  return out;
}

/**
 * Why a continuation's `protocolParams` map is not exactly its carried
 * protocol_params rows, or null when it is. The rows are what the node runs
 * under (and what the state root covers); the map must not say otherwise.
 */
export function continuationParamsMismatch(c: ContinuationSpec, params: Record<string, unknown>): string | null {
  const carried = carriedParams(c);
  if (typeof carried === 'string') return carried;
  const keys = new Set([...Object.keys(carried), ...Object.keys(params)]);
  for (const key of [...keys].sort()) {
    const a = key in carried ? canonicalParamJson(carried[key]) : undefined;
    const b = key in params ? canonicalParamJson(params[key]) : undefined;
    if (a !== b) {
      return (
        `protocolParams.${key} (${b ?? 'missing'}) does not match the stopped chain's setting (${a ?? 'missing'}). ` +
        'A continuation starts with the settings the old chain ended with; change them on the new chain the normal way.'
      );
    }
  }
  return null;
}

/**
 * Build a continuation genesis spec from the state of `db` at its newest
 * block. Refuses when `height` is not the newest block (older states are not
 * kept), when the block has no recorded state root, or when the state no
 * longer matches the root recorded for it (something changed it since).
 */
export function buildContinuationSpec(db: DatabaseSync, opts: BuildContinuationOptions): ContinuationGenesisSpec {
  const head = getLatestBlock(db);
  if (!head || head.number < 1) throw new Error('This database has no blocks past genesis; there is nothing to continue.');
  if (opts.height !== head.number) {
    throw new Error(
      `This database's newest block is ${head.number}, not ${opts.height}. A continuation can only be made at ` +
        'the newest block, because a node keeps only its current state. Export from the node with the highest ' +
        'block, at that block.',
    );
  }
  const recorded = (db.prepare('SELECT state_root FROM blocks WHERE number = ?').get(head.number) as
    | { state_root: string | null }
    | undefined)?.state_root ?? null;
  if (!recorded) {
    throw new Error(`Block ${head.number} has no recorded state root; this database predates enforced state roots.`);
  }
  const local = computeStateRoot(db);
  if (local !== recorded) {
    throw new Error(
      `This node's state (fingerprint ${local.slice(0, 16)}...) is not the state it recorded after block ` +
        `${head.number} (${recorded.slice(0, 16)}...). Something changed the database outside the chain. ` +
        'Export from another surviving node.',
    );
  }
  const previousNetworkId = readStoredNetworkId(db);
  if (!previousNetworkId) throw new Error('This database does not record which network it belongs to.');
  const networkId = opts.networkId ?? nextNetworkId(previousNetworkId);
  if (!NETWORK_ID.test(networkId)) {
    throw new Error(`The new network id must be lowercase letters, digits and hyphens, 3 to 32 characters: ${networkId}`);
  }
  if (networkId === previousNetworkId) {
    throw new Error(`The new network id must differ from the stopped chain's (${previousNetworkId}).`);
  }
  const genesisTimestamp = opts.genesisTimestamp ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(genesisTimestamp) || genesisTimestamp < head.timestamp) {
    throw new Error(
      `The new genesis time (${genesisTimestamp}) must not be earlier than block ${head.number}'s timestamp (${head.timestamp}).`,
    );
  }

  const state: Record<string, ContinuationTable> = {};
  for (const spec of STATE_TABLES) {
    const columns = tableColumns(db, spec.table);
    const rows: ContinuationValue[][] = [];
    for (const values of iterateStateRows(db, spec, columns)) {
      rows.push(values.map((v, i) => toContinuationValue(v, spec.table, columns[i])));
    }
    state[spec.table] = { columns, rows };
  }

  const validators = (
    db
      .prepare(
        `SELECT account_id, node_public_key, vrf_public_key, stake FROM validators
          WHERE is_active = 1 ORDER BY account_id ASC`,
      )
      .all() as Array<{ account_id: string; node_public_key: string; vrf_public_key: string; stake: string }>
  ).map((v) => ({
    accountId: v.account_id,
    nodePublicKey: v.node_public_key,
    vrfPublicKey: v.vrf_public_key,
    stake: v.stake,
  }));

  const day = (db.prepare('SELECT current_day FROM day_cycle_state WHERE id = 1').get() as { current_day: number } | undefined)
    ?.current_day;

  // The full settings map every genesis file carries, read from the rows
  // being carried (registered settings only; see carriedParams).
  const registered = new Set(registeredParamKeys());
  const protocolParams: Record<string, unknown> = {};
  for (const r of db.prepare('SELECT key, value FROM protocol_params ORDER BY key').all() as Array<{ key: string; value: string }>) {
    if (registered.has(r.key)) protocolParams[r.key] = JSON.parse(r.value);
  }

  return {
    version: 2,
    networkId,
    genesisTimestamp,
    genesisDay: typeof day === 'number' ? day : 0,
    accounts: [],
    protocolParams,
    continuation: {
      format: CONTINUATION_FORMAT,
      previous: {
        networkId: previousNetworkId,
        height: head.number,
        blockHash: head.hash,
        stateRoot: recorded,
      },
      stateRootVersion: STATE_ROOT_VERSION,
      validators,
      state,
    },
  };
}

// ── Import ──────────────────────────────────────────────────────────────

/**
 * Write a continuation's state into a fresh database (the genesis block is
 * already inserted, inside the same transaction as this call), verify it, then
 * apply the operators' validator edits. Throws, leaving the caller to roll
 * back, when anything does not check out.
 */
export function importContinuationState(db: DatabaseSync, c: ContinuationSpec, genesisTimestamp: number): void {
  // 1. Rows, exactly as exported.
  for (const spec of STATE_TABLES) {
    const t = c.state[spec.table];
    const local = tableColumns(db, spec.table);
    const sameColumns = local.length === t.columns.length && t.columns.every((col) => local.includes(col));
    if (!sameColumns) {
      throw new Error(
        `The continuation's ${spec.table} table has columns [${t.columns.join(', ')}] but this node's has ` +
          `[${local.join(', ')}]. Export and import with the same software version.`,
      );
    }
    db.exec(`DELETE FROM "${spec.table}"`);
    if (t.rows.length === 0) continue;
    const insert = db.prepare(
      `INSERT INTO "${spec.table}" (${t.columns.map((col) => `"${col}"`).join(', ')}) ` +
        `VALUES (${t.columns.map(() => '?').join(', ')})`,
    );
    for (const row of t.rows) insert.run(...row);
  }

  // 2. Every account id must be the one its key derives. The state root does
  // not hash public keys (the id stands in for them), so this is what pins them.
  for (const a of db.prepare('SELECT id, public_key FROM accounts').all() as Array<{ id: string; public_key: string }>) {
    if (typeof a.public_key !== 'string' || deriveAccountId(a.public_key) !== a.id) {
      throw new Error(`Account ${a.id} in the continuation file does not match its public key. The file was altered.`);
    }
  }

  // 3. The state must be exactly the state the old chain recorded.
  const root = computeStateRoot(db);
  if (root !== c.previous.stateRoot) {
    throw new Error(
      `This continuation file does not hold the state it claims. Its tables have state fingerprint ` +
        `${root.slice(0, 16)}..., but the file says block ${c.previous.height} of ${c.previous.networkId} ` +
        `left ${c.previous.stateRoot.slice(0, 16)}.... The file was changed after export or is damaged; ` +
        'refusing to start from it.',
    );
  }

  // 4. Validator edits: the list may only drop validators.
  const active = db
    .prepare(
      `SELECT account_id, node_public_key, vrf_public_key, stake FROM validators
        WHERE is_active = 1 ORDER BY account_id ASC`,
    )
    .all() as Array<{ account_id: string; node_public_key: string; vrf_public_key: string; stake: string }>;
  const byId = new Map(active.map((v) => [v.account_id, v]));
  for (const v of c.validators) {
    const row = byId.get(v.accountId);
    if (
      !row ||
      row.node_public_key !== v.nodePublicKey ||
      row.vrf_public_key !== v.vrfPublicKey ||
      row.stake !== v.stake
    ) {
      throw new Error(
        `continuation.validators lists ${v.accountId}, which was not an active validator with those keys and ` +
          `stake at block ${c.previous.height}. The list can only have validators removed, not added or changed. ` +
          'New validators register on the new chain the normal way.',
      );
    }
  }
  const keep = new Set(c.validators.map((v) => v.accountId));
  const set = new SqliteValidatorSet(db);
  for (const v of active) {
    if (keep.has(v.account_id)) continue;
    // Removed by the operators: stake straight back to earned, no penalty and
    // no unbonding wait. Unbonding exists so double-sign evidence can still
    // reach a departed validator's stake, and none can here: evidence is
    // checked against this chain's own validator records, which start at this
    // genesis, and votes signed before it are refused (equivocation-evidence.ts).
    // The genesis timestamp on every node keeps the rows identical.
    set.markInactive(v.account_id, genesisTimestamp);
    const account = getAccount(db, v.account_id);
    if (!account) continue;
    const stake = BigInt(v.stake);
    const unlock = account.lockedBalance < stake ? account.lockedBalance : stake;
    if (unlock <= 0n) continue;
    updateBalance(db, v.account_id, 'locked_balance', account.lockedBalance - unlock);
    updateBalance(db, v.account_id, 'earned_balance', account.earnedBalance + unlock);
    recordLog(
      db,
      v.account_id,
      'vouch_unlock',
      'earned',
      unlock,
      account.earnedBalance,
      account.earnedBalance + unlock,
      `validator-dropped-at-continuation:${c.previous.networkId}:${c.previous.height}`,
      genesisTimestamp,
    );
  }

  // 5. Height-based records restart with the new chain, whose heights start
  // again at 0. Liveness starts fresh for everyone (the first block records
  // each active validator); jail terms and unbonding windows keep only what is
  // left of them, as if the old chain had carried on (its height H is this
  // chain's 0).
  db.exec('DELETE FROM validator_liveness');
  db.prepare('UPDATE validator_jail SET jailed_at_height = 0, jailed_until_height = jailed_until_height - ?').run(
    c.previous.height,
  );
  db.exec('DELETE FROM validator_jail WHERE jailed_until_height <= 0');
  // An unbonding record's seat start moves the same way. A carried seat is
  // seated by this genesis, like any genesis validator (bonded_height 0), so
  // it covers this chain's blocks from 1 on.
  db.prepare(
    'UPDATE validator_unbonding SET started_height = started_height - ?, bonded_height = bonded_height - ?',
  ).run(c.previous.height, c.previous.height);
  db.exec('UPDATE validators SET bonded_height = 0');

  // 6. Open court cases onto the new chain.
  carryCourtIntoContinuation(db, c.previous.height, genesisTimestamp);
}

// ── File format ─────────────────────────────────────────────────────────

/**
 * Remove validators from a continuation's list (the edit operators make for
 * validators that are not coming back). Refuses unknown ids and an empty
 * result.
 */
export function dropContinuationValidators(spec: ContinuationGenesisSpec, accountIds: string[]): ContinuationGenesisSpec {
  const listed = new Set(spec.continuation.validators.map((v) => v.accountId));
  for (const id of accountIds) {
    if (!listed.has(id)) throw new Error(`${id} is not in the continuation's validator list`);
  }
  const drop = new Set(accountIds);
  const validators = spec.continuation.validators.filter((v) => !drop.has(v.accountId));
  if (validators.length === 0) throw new Error('Dropping those would leave no validators; at least one must stay');
  return { ...spec, continuation: { ...spec.continuation, validators } };
}

/**
 * JSON text for a continuation genesis: the header and validator list laid out
 * one field per line so an operator can delete a validator by hand, and each
 * table row on one line so a large state stays readable. Parses back to
 * exactly the same values.
 */
export function formatContinuationSpec(spec: ContinuationGenesisSpec): string {
  const j = (v: unknown) => JSON.stringify(v);
  const c = spec.continuation;
  const out: string[] = [];
  out.push('{');
  out.push(`  "version": ${j(spec.version)},`);
  out.push(`  "networkId": ${j(spec.networkId)},`);
  out.push(`  "genesisTimestamp": ${j(spec.genesisTimestamp)},`);
  out.push(`  "genesisDay": ${j(spec.genesisDay)},`);
  out.push('  "accounts": [],');
  out.push('  "protocolParams": {');
  const keys = Object.keys(spec.protocolParams).sort();
  keys.forEach((k, i) => out.push(`    ${j(k)}: ${j(spec.protocolParams[k])}${i < keys.length - 1 ? ',' : ''}`));
  out.push('  },');
  out.push('  "continuation": {');
  out.push(`    "format": ${j(c.format)},`);
  out.push('    "previous": {');
  out.push(`      "networkId": ${j(c.previous.networkId)},`);
  out.push(`      "height": ${j(c.previous.height)},`);
  out.push(`      "blockHash": ${j(c.previous.blockHash)},`);
  out.push(`      "stateRoot": ${j(c.previous.stateRoot)}`);
  out.push('    },');
  out.push(`    "stateRootVersion": ${j(c.stateRootVersion)},`);
  out.push('    "validators": [');
  c.validators.forEach((v, i) => {
    out.push('      {');
    out.push(`        "accountId": ${j(v.accountId)},`);
    out.push(`        "nodePublicKey": ${j(v.nodePublicKey)},`);
    out.push(`        "vrfPublicKey": ${j(v.vrfPublicKey)},`);
    out.push(`        "stake": ${j(v.stake)}`);
    out.push(`      }${i < c.validators.length - 1 ? ',' : ''}`);
  });
  out.push('    ],');
  out.push('    "state": {');
  STATE_TABLES.forEach((spec2, ti) => {
    const t = c.state[spec2.table];
    out.push(`      ${j(spec2.table)}: {`);
    out.push(`        "columns": ${j(t.columns)},`);
    if (t.rows.length === 0) {
      out.push('        "rows": []');
    } else {
      out.push('        "rows": [');
      t.rows.forEach((row, ri) => out.push(`          ${j(row)}${ri < t.rows.length - 1 ? ',' : ''}`));
      out.push('        ]');
    }
    out.push(`      }${ti < STATE_TABLES.length - 1 ? ',' : ''}`);
  });
  out.push('    }');
  out.push('  }');
  out.push('}');
  return `${out.join('\n')}\n`;
}
