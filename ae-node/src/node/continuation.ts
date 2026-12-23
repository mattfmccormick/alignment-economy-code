// Continuation genesis: restarting a stopped chain from its last state.
//
// A chain stops for good when too many of the computers voting on it are lost at
// the same moment (quorum.ts): no block can get the votes it needs, and the one
// block that could take them out can never commit. The way out is a new chain that starts
// exactly where the old one stopped.
//
//   1. `npm run chain:export` on a surviving node writes a continuation file:
//      a genesis spec whose `continuation` section holds the full state of
//      every registered table at the stopped height (core/state-root.ts), the
//      old chain's identity at that height {networkId, height, blockHash,
//      stateRoot}, a NEW network id, and the validator list.
//   2. Operators delete the validators that are not coming back from that
//      list (they may only delete; adding or editing is refused).
//   3. Every surviving operator starts a fresh database from the same file,
//      with their OWN database of the stopped chain beside it as the trust
//      anchor (see ContinuationTrust below). The node refuses to start unless
//      the file continues exactly that database: same network, the file's
//      height is the database's newest block, the same block hash and state
//      root, every carried row identical to the database's rows, and a
//      validator list that only drops validators the database has. Then the
//      listed ones vote from block 1 on, and everyone else is off duty. A
//      database that stopped one block short replays the file's copy of that
//      block first (previousBlock: checked against its own validators, on a
//      scratch copy), then runs the same checks against the result.
//
// Why the old database and not the file itself. The file carries the state
// AND the root it claims, so a check of one against the other proves nothing:
// anyone can edit a balance or add a validator, recompute the root and hand the
// result around. Each surviving operator's own database is the one copy of the
// stopped chain they did not get from someone else.
//
// A brand-new node (no database of the stopped chain, for example someone
// joining the continued chain later, or an operator whose old database is
// gone) trusts the file like any genesis file: it says so explicitly
// (trustContinuationFile), and its operator compares the spec hash with the
// others before starting. It can only ever peer with nodes that started from
// the same file, because the whole file is folded into the genesis hash.
//
// What is carried: everything in the state root (balances, verification
// scores, vouches, miners, panels, products, spaces, open tags, params,
// seats, jail, replay counters, and the on-chain court: cases, jurors, sealed
// votes, arguments, held stakes). Two height-keyed records start empty instead:
// the proposer rosters (the
// new chain's first block records the set it starts with), and the list of
// double-sign offenses already punished (applied_evidence). That list names offenses by
// height, the new chain counts heights from 0 again, and a carried entry would
// stop a real double-sign at the same height on the new chain from ever being
// punished. An old-chain offense cannot be brought on the new chain anyway:
// votes name their chain and pre-genesis votes are refused. Like
// every genesis file it also lists the full settings map (protocolParams),
// which must equal the carried protocol_params rows. What is not: block
// and transaction history, and node-local data (contacts, pending queues,
// uploaded evidence files). Open court cases are adapted to the new chain
// after the import (court/continuation.ts: heights converted, fresh jury
// seeds, and sealed votes that could never be revealed replaced by a new
// jury round).
//
// The new network id is required, not optional, and it is checked against the
// old database's own id (not the file's claim of it). Every signed message
// (payments, signed requests, validator changes, ops, votes) names the network
// id and the genesis hash (core/chain-domain.ts), and a continuation always has
// a new genesis hash; the new id keeps the two chains apart for people and
// tools as well, and is a second line against replaying an old payment.

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateIncomingBlock, type IncomingBlockPayload } from '../network/block-validator.js';
import { syncBlockEntry } from '../network/sync.js';
import { applySyncedBlock } from './sync-apply.js';
import { verifyCommitCertificate } from '../core/consensus/commit-certificate.js';
import { chainDomainFor } from '../core/consensus/chain-domain.js';
import type { IConsensusEngine } from '../core/consensus/IConsensusEngine.js';
import { deriveAccountId } from '../core/crypto.js';
import { carryCourtIntoContinuation } from '../court/continuation.js';
import { carryHumanIntoContinuation } from '../human/continuation.js';
import { getLatestBlock } from '../core/block.js';
import { initializeSchema } from '../db/schema.js';
import { CHAIN_RULES_VERSION, carriesOn, readStoredNetworkId, setNetworkId } from '../core/network-id.js';
import { canonicalHexToBytes } from '../core/hex.js';
import { vrfPublicKeyProblem } from '../core/consensus/ecvrf.js';
import { blockVrfProblem } from '../core/consensus/block-vrf.js';
import { SqliteValidatorSet } from '../core/consensus/SqliteValidatorSet.js';
import { ELECTORATE_WINDOW_BLOCKS, dutyProblem, getSeat, seatsOnDuty } from '../core/consensus/seats.js';
import { canonicalParamJson, registeredParamKeys } from '../config/governance.js';
import {
  STATE_TABLES,
  countsNow,
  type StateTableSpec,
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
   * The computers that will vote on the new chain from its first block on.
   * Exported as every one on duty, voting or standing by; operators delete the
   * ones that are not coming back. (A network of two has one voting and one
   * standing by: when the voting one is lost for good, this is how the other
   * takes over.)
   */
  validators: ContinuationValidator[];
  /** Every registered table (core/state-root.ts STATE_TABLES), rows that count only. */
  state: Record<string, ContinuationTable>;
  /**
   * Block `previous.height` itself, as a catch-up sync reply carries it
   * (network/sync.ts syncBlockEntry), with its commit certificate. It lets an
   * operator whose database stopped ONE block short replay that block on a
   * copy of their database, checked against their own validator set, and then
   * check the file against the result (checkContinuationAgainstPreviousChain).
   * Absent from files made before it existed, or when the exporter held no
   * certificate for its newest block.
   *
   * Not in continuationDigest (so not in the genesis hash): it changes no
   * state on the new chain, and it proves itself (certificate, hashes, state
   * roots) to every node that uses it. A file with it and the same file
   * without it start the same chain.
   */
  previousBlock?: Record<string, unknown>;
}

const HEX_64_LOWER = /^[0-9a-f]{64}$/;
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
    // Lower-case only (core/hex.ts), as at validator registration: votes are
    // matched to a seat by its key text, so a seat spelled in upper case could
    // never vote on the new chain. Such a seat can only be dropped from the list.
    if (typeof x.nodePublicKey !== 'string' || canonicalHexToBytes(x.nodePublicKey, 32) === null) {
      throw new Error(
        `continuation.validators[${i}].nodePublicKey must be 64 lower-case hex characters ` +
          '(a validator whose key is spelled otherwise could never vote; drop it from the list)',
      );
    }
    if (typeof x.vrfPublicKey !== 'string' || canonicalHexToBytes(x.vrfPublicKey, 32) === null) {
      throw new Error(
        `continuation.validators[${i}].vrfPublicKey must be 64 lower-case hex characters ` +
          '(a validator whose key is spelled otherwise could never vote; drop it from the list)',
      );
    }
    const vrfKey = vrfPublicKeyProblem(x.vrfPublicKey);
    if (vrfKey) {
      throw new Error(
        `continuation.validators[${i}]: ${vrfKey} (a validator with such a key could never prove a block; drop it from the list)`,
      );
    }
    return { accountId: x.accountId, nodePublicKey: x.nodePublicKey, vrfPublicKey: x.vrfPublicKey };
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
    if (t === undefined && spec.countsOnceUsed) continue;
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

  // Only its outline here; everything else is checked by the node that
  // replays it, against its own database (replayPreviousBlock).
  let previousBlock: Record<string, unknown> | undefined;
  if (c.previousBlock !== undefined && c.previousBlock !== null) {
    if (typeof c.previousBlock !== 'object' || Array.isArray(c.previousBlock)) {
      throw new Error('continuation.previousBlock must be an object (the stopped chain\'s last block)');
    }
    previousBlock = c.previousBlock as Record<string, unknown>;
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
    ...(previousBlock ? { previousBlock } : {}),
  };
}

/**
 * Digest of a continuation section, folded into the genesis spec hash (and so
 * into the new chain's genesis block hash). Covers the anchor, the validator
 * list and every row value, so two operators whose files differ in anything at
 * all can never peer. (Not previousBlock: see ContinuationSpec.)
 */
export function continuationDigest(c: ContinuationSpec): string {
  const h = createHash('sha256');
  const validators = [...c.validators]
    .sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))
    .map((v) => [v.accountId, v.nodePublicKey, v.vrfPublicKey]);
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
  for (const spec of carriedTables(c)) {
    const t = c.state[spec.table];
    h.update(`\n#${spec.table}\n${JSON.stringify(t.columns)}`);
    for (const row of t.rows) h.update(`\n${JSON.stringify(row)}`);
  }
  return h.digest('hex');
}

/** The registered tables a file holds: all, except one the stopped chain never used (StateTableSpec.countsOnceUsed). */
function carriedTables(c: Pick<ContinuationSpec, 'state'>): StateTableSpec[] {
  return STATE_TABLES.filter((s) => c.state[s.table] !== undefined);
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
  for (const spec of STATE_TABLES.filter((s) => countsNow(db, s))) {
    const columns = tableColumns(db, spec.table);
    const rows: ContinuationValue[][] = [];
    for (const values of iterateStateRows(db, spec, columns)) {
      rows.push(values.map((v, i) => toContinuationValue(v, spec.table, columns[i])));
    }
    state[spec.table] = { columns, rows };
  }

  const validators = seatsOnDuty(db).map((s) => ({
    accountId: s.accountId,
    nodePublicKey: s.nodePublicKey,
    vrfPublicKey: s.vrfPublicKey,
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

  // The newest block itself, with its certificate, for an operator whose
  // database stopped one block short (ContinuationSpec.previousBlock). Plain
  // JSON values only, so the file parses back to exactly this.
  const entry = syncBlockEntry(db, head);
  const previousBlock = entry.commitCertificate
    ? (JSON.parse(JSON.stringify(entry)) as Record<string, unknown>)
    : undefined;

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
      ...(previousBlock ? { previousBlock } : {}),
    },
  };
}

// ── Trust ───────────────────────────────────────────────────────────────

/**
 * What a node checks a continuation genesis against before starting from it.
 *
 *  - previousChainDb: the operator's own database of the stopped chain (opened
 *    read-only). The file must continue exactly that chain
 *    (checkContinuationAgainstPreviousChain). Every operator who ran the old
 *    chain uses this.
 *  - trustFile: a brand-new node with no database of the stopped chain. It
 *    trusts the file like any genesis file; its operator compares the spec
 *    hash with the others first.
 *
 * There is deliberately no default: a node that forgot to name its old
 * database must not quietly fall back to trusting the file.
 */
export type ContinuationTrust =
  | { previousChainDb: DatabaseSync; previousChainDbPath?: string }
  | { trustFile: true };

/** The parts of a continuation genesis the old database is checked against. */
export interface ContinuationGenesisHeader {
  networkId: string;
  genesisTimestamp: number;
  continuation: ContinuationSpec;
}

/**
 * Refuse (throw, with what to do) unless `spec` continues exactly the chain in
 * `old`, the operator's own database of the stopped chain:
 *
 *   - the old database belongs to the network the file continues, and the new
 *     network id differs from it;
 *   - the file's height is the old database's newest block, with the same
 *     block hash;
 *   - the file's state root is the one the old database recorded for that
 *     block AND the root it computes for its state now (nothing changed it
 *     since);
 *   - every carried row, every column, is exactly the old database's row;
 *   - the validator list only drops computers the old database has on duty,
 *     with the same keys;
 *   - the new genesis time is not before the old head's time.
 *
 * Read-only on `old`. Every value it trusts comes from `old`, never the file.
 *
 * One block short: when `old` stopped at block H-1 and the file carries block
 * H (previousBlock), block H is first replayed on a scratch copy of `old`,
 * exactly as catch-up sync would apply it: it must build on `old`'s block
 * H-1, pass every block check, carry a commit certificate signed by a
 * quorum of `old`'s own validator set, and start from `old`'s state. The
 * checks above then run against the copy. The copy is deleted afterwards;
 * `old` is never written. So the operator still vouches with their own
 * database, now plus one block their own validators signed.
 */
export function checkContinuationAgainstPreviousChain(
  old: DatabaseSync,
  spec: ContinuationGenesisHeader,
  oldLabel = 'your database of the stopped chain',
): void {
  const c = spec.continuation;
  const head = getLatestBlock(old);
  if (c.previousBlock && head && head.number >= 1 && head.number === c.previous.height - 1) {
    const replayed = replayPreviousBlock(old, c, oldLabel);
    try {
      checkAgainstStoppedChain(
        replayed.db,
        spec,
        `${oldLabel} (with block ${c.previous.height} from the file replayed on a copy of it)`,
      );
    } finally {
      replayed.discard();
    }
    return;
  }
  checkAgainstStoppedChain(old, spec, oldLabel);
}

/**
 * Replay the file's block H on a scratch copy of `old` (at H-1) with the same
 * checks and apply steps as catch-up sync (network/sync.ts, node/sync-apply.ts),
 * and return the copy with a way to delete it. Throws with what went wrong,
 * deleting the copy, when the block does not check out.
 */
function replayPreviousBlock(
  old: DatabaseSync,
  c: ContinuationSpec,
  oldLabel: string,
): { db: DatabaseSync; discard: () => void } {
  const height = c.previous.height;
  function fail(msg: string): never {
    throw new Error(`This continuation file does not continue ${oldLabel}: ${msg}`);
  }
  const block = c.previousBlock as unknown as IncomingBlockPayload;
  if (block.number !== height || block.hash !== c.previous.blockHash) {
    fail(
      `its previousBlock is not block ${height} with hash ${c.previous.blockHash.slice(0, 16)}... (the anchor the ` +
        'file names). The file was edited.',
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'ae-continuation-replay-'));
  const path = join(dir, 'replay.db');
  let copy: DatabaseSync | null = null;
  const discard = (): void => {
    try {
      copy?.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    copyDatabase(old, path, oldLabel);
    copy = new DatabaseSync(path);
    // Block H is applied by this software's rules. Only a database those same
    // rules built can be trusted to come out as the stopped chain did.
    const rules = (
      copy.prepare("SELECT value FROM chain_meta WHERE key = 'chain_rules'").get() as { value: string } | undefined
    )?.value;
    if (!carriesOn(rules)) {
      fail(
        `that database was built under chain rules ${rules ?? '(unrecorded)'}, and this software uses ` +
          `${CHAIN_RULES_VERSION}, so it cannot replay block ${height} the way the stopped chain applied it. Check ` +
          'the file with the software version the stopped chain ran, or sync your old node up to that block first.',
      );
    }
    // A database of older rules this version carries on lacks what was added since.
    initializeSchema(copy);
    const networkId = readStoredNetworkId(copy);
    if (!networkId) fail('that database does not record which network it belongs to (is it really a node database?).');
    // Signatures name the network: verify for the one the database belongs to.
    setNetworkId(copy, networkId);
    const set = new SqliteValidatorSet(copy);
    // A private deep copy: validation and apply may annotate the payload.
    const payload = JSON.parse(JSON.stringify(block)) as IncomingBlockPayload;
    const checked = validateIncomingBlock(copy, NO_PRODUCER_CHECK, payload, 'continuation-file', '', {
      bftValidatorSet: set,
      // As catch-up sync: who handed the block over says nothing; its
      // certificates do. Historical votes and times are old by nature, and
      // a final block is applied whatever its size.
      skipProducerCheck: true,
      skipCertTimestampWindow: true,
      skipBlockTimestampWindow: true,
      skipSizeLimit: true,
    });
    if (!checked.valid) {
      fail(
        `block ${height} in the file does not follow block ${height - 1} in that database (${checked.error}). ` +
          'The file continues a different chain, or was edited.',
      );
    }
    const cert = payload.commitCertificate;
    const certOk =
      cert !== undefined &&
      cert !== null &&
      typeof cert === 'object' &&
      cert.height === height &&
      cert.blockHash === payload.hash &&
      verifyCommitCertificate(cert, set, { skipTimestampWindow: true, chainDomain: chainDomainFor(copy) }).valid;
    if (!certOk) {
      fail(
        `block ${height} in the file has no commit certificate signed by enough of the validators ` +
          `that database holds for that height, so nothing proves the chain committed it. Do not trust this file.`,
      );
    }
    // As catch-up sync: the proposer it names was scheduled up to the round it committed in.
    const schedule = blockVrfProblem(copy, payload, { round: cert!.round, validatorSet: set });
    if (schedule) {
      fail(`block ${height} in the file does not follow that database's proposer schedule (${schedule}). Do not trust this file.`);
    }
    try {
      applySyncedBlock(copy, payload, set);
    } catch (err) {
      fail(
        `replaying block ${height} from the file on a copy of that database failed: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { db: copy, discard };
  } catch (err) {
    discard();
    throw err;
  }
}

/**
 * A consistent copy of `old` at `path` (VACUUM INTO); `old` is not written.
 * SQLite refuses VACUUM inside a transaction, and `chain:export --check`
 * holds a read transaction on `old` while it checks, so then the copy is made
 * through a second read-only connection to the same file. Everything after
 * the replay is checked against the copy alone, so it does not matter that
 * this connection sees the file as it is now. A failure says what to do, not
 * just what SQLite said.
 */
function copyDatabase(old: DatabaseSync, path: string, oldLabel: string): void {
  let second: DatabaseSync | null = null;
  try {
    let source = old;
    if (old.isTransaction) {
      const file = old.location();
      if (!file) throw new Error('it is open inside a transaction and has no file a second connection could read');
      second = new DatabaseSync(file, { readOnly: true });
      source = second;
    }
    source.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  } catch (err) {
    throw new Error(
      `Could not copy ${oldLabel} to replay the stopped chain's last block on the copy ` +
        `(${err instanceof Error ? err.message : String(err)}). Check that the database file is readable and ` +
        `that ${tmpdir()} has room for a copy of it.`,
    );
  } finally {
    second?.close();
  }
}

/** validateIncomingBlock's producer check is skipped for a replayed block; this is never asked. */
const NO_PRODUCER_CHECK = {
  validateBlockProducer: () => false,
} as unknown as IConsensusEngine;

/** checkContinuationAgainstPreviousChain's checks, against `old` as it stands. */
function checkAgainstStoppedChain(old: DatabaseSync, spec: ContinuationGenesisHeader, oldLabel: string): void {
  const c = spec.continuation;
  function fail(msg: string): never {
    throw new Error(`This continuation file does not continue ${oldLabel}: ${msg}`);
  }

  let oldNetworkId: string | null;
  try {
    oldNetworkId = readStoredNetworkId(old);
  } catch {
    oldNetworkId = null;
  }
  if (!oldNetworkId) {
    fail('that database does not record which network it belongs to (is it really a node database?).');
  }
  if (oldNetworkId !== c.previous.networkId) {
    fail(
      `that database belongs to network "${oldNetworkId}", but the file says it continues "${c.previous.networkId}". ` +
        'Point it at the database of the chain that stopped.',
    );
  }
  if (spec.networkId === oldNetworkId) {
    fail(
      `the new chain's network id must differ from the stopped chain's ("${oldNetworkId}"). Payments are signed ` +
        'for one network id and the old history is not carried, so reusing it would let old signed payments be replayed.',
    );
  }

  const h = getLatestBlock(old);
  if (!h || h.number < 1) fail('that database has no blocks past genesis.');
  if (h.number !== c.previous.height) {
    if (h.number === c.previous.height - 1 && !c.previousBlock) {
      fail(
        `that database's newest block is ${h.number}, one short of the file's block ${c.previous.height}, and the ` +
          `file does not carry block ${c.previous.height} (it was made by an older export, or the exporter held no ` +
          'certificate for it). Ask for the file to be exported again with the current software: it then carries ' +
          'that block and its certificate, and your node checks them against your own validators before trusting ' +
          'anything. Or start your old node once next to the exporter\'s old node so it syncs up to that block ' +
          '(then stop it and check again).',
      );
    }
    if (h.number < c.previous.height) {
      fail(
        `that database's newest block is ${h.number}, and the file continues from block ${c.previous.height}. ` +
          `Your node never got block${c.previous.height - h.number > 1 ? 's' : ''} ${h.number + 1}` +
          `${c.previous.height - h.number > 1 ? `-${c.previous.height}` : ''}, so it cannot vouch for the state at ` +
          `block ${c.previous.height}. Either start your old node once next to the exporter's old node so it syncs ` +
          'up to that block (then stop it and check again), or start as a new node that trusts the file ' +
          '(trustContinuationFile) after comparing the spec hash with the others.',
      );
    }
    fail(
      `that database's newest block is ${h.number}, past the file's block ${c.previous.height}. The file was not ` +
        'made from the survivor with the highest block: export again from the node with the highest block ' +
        '(your node may be that node).',
    );
  }
  if (h.hash !== c.previous.blockHash) {
    fail(
      `block ${h.number} in that database is ${h.hash.slice(0, 16)}..., but the file says ` +
        `${c.previous.blockHash.slice(0, 16)}.... The file continues a different chain, or was edited.`,
    );
  }
  const recorded = (old.prepare('SELECT state_root FROM blocks WHERE number = ?').get(h.number) as
    | { state_root: string | null }
    | undefined)?.state_root ?? null;
  if (!recorded) fail(`block ${h.number} in that database has no recorded state root; it predates enforced state roots.`);
  if (recorded !== c.previous.stateRoot) {
    fail(
      `that database recorded state fingerprint ${recorded.slice(0, 16)}... after block ${h.number}, but the file ` +
        `says ${c.previous.stateRoot.slice(0, 16)}.... The file was edited.`,
    );
  }
  const local = computeStateRoot(old);
  if (local !== recorded) {
    fail(
      `that database's state (fingerprint ${local.slice(0, 16)}...) is no longer the state it recorded after block ` +
        `${h.number}; something changed it outside the chain. Check against another survivor's database, or start ` +
        'as a new node that trusts the file (trustContinuationFile) after comparing the spec hash with the others.',
    );
  }
  if (spec.genesisTimestamp < h.timestamp) {
    fail(`the new genesis time (${spec.genesisTimestamp}) is earlier than block ${h.number}'s time (${h.timestamp}).`);
  }

  // Every carried row, every column (including the few the root leaves out,
  // such as account public keys), exactly as the old database holds it.
  for (const tableSpec of STATE_TABLES) {
    const t = c.state[tableSpec.table];
    if (!t) {
      if (countsNow(old, tableSpec)) fail(`it has no ${tableSpec.table} table, and that database has rows in it. The file was edited.`);
      continue;
    }
    const oldColumns = tableColumns(old, tableSpec.table);
    if (oldColumns.length !== t.columns.length || !t.columns.every((col) => oldColumns.includes(col))) {
      fail(
        `its ${tableSpec.table} table has columns [${t.columns.join(', ')}] but that database's has ` +
          `[${oldColumns.join(', ')}]. Export and check with the same software version.`,
      );
    }
    let i = 0;
    for (const values of iterateStateRows(old, tableSpec, t.columns)) {
      const want = JSON.stringify(values.map((v, k) => toContinuationValue(v, tableSpec.table, t.columns[k])));
      const got = i < t.rows.length ? JSON.stringify(t.rows[i]) : undefined;
      if (got !== want) {
        fail(
          `row ${i + 1} of its ${tableSpec.table} table is not that database's row ${i + 1}` +
            `${got === undefined ? ' (the file has fewer rows)' : ''}. The file was edited.`,
        );
      }
      i++;
    }
    if (i !== t.rows.length) {
      fail(`its ${tableSpec.table} table has ${t.rows.length} rows, that database has ${i}. The file was edited.`);
    }
  }

  for (const v of c.validators) {
    const problem = listedSeatProblem(old, v, h.number);
    if (problem) fail(`its validator list names ${v.accountId}: ${problem} in that database.`);
  }
}

// ── Import ──────────────────────────────────────────────────────────────

/**
 * Write a continuation's state into a fresh database (the genesis block is
 * already inserted, inside the same transaction as this call), verify it, then
 * apply the operators' validator edits. Throws, leaving the caller to roll
 * back, when anything does not check out.
 *
 * This checks the file against itself only (its rows hash to the root it
 * claims, keys match ids). Whether the file is the real stopped chain is
 * checkContinuationAgainstPreviousChain's job, run first by applyGenesisSpec
 * unless the node explicitly trusts the file.
 */
export function importContinuationState(db: DatabaseSync, c: ContinuationSpec, genesisTimestamp: number): void {
  // 1. Rows, exactly as exported.
  for (const spec of carriedTables(c)) {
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
    // Only rows the state root counts. The export writes nothing else (a
    // finalized tag, a local param edit), so anything else was added by hand
    // and would ride along unchecked by the root.
    if (spec.where) {
      const all = (db.prepare(`SELECT COUNT(*) AS n FROM "${spec.table}"`).get() as { n: number }).n;
      const counted = (db.prepare(`SELECT COUNT(*) AS n FROM "${spec.table}" WHERE ${spec.where}`).get() as { n: number }).n;
      if (all !== counted) {
        throw new Error(
          `The continuation's ${spec.table} table holds ${all - counted} row(s) the state fingerprint does not ` +
            'count; an export never writes those. The file was altered.',
        );
      }
    }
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

  // 4. The validator list: any computer enrolled on the old chain.
  for (const v of c.validators) {
    const problem = listedSeatProblem(db, v, c.previous.height);
    if (problem) throw new Error(`continuation.validators lists ${v.accountId}: ${problem}.`);
  }
  // The ones listed vote from block 1 on; everyone else is off and comes back
  // by itself. Heights start again at 0, and every seat's with them. Whoever was
  // off when the old chain stopped, but on in its last 30 days, counts as having
  // gone off just now: it keeps its say on settings and the lower bar for coming
  // back (seats.ts). Ones the operators dropped start over.
  db.prepare(
    `UPDATE validators SET is_active = 0, deregistered_at = CASE WHEN is_active = 1 THEN ? ELSE deregistered_at END,
            off_height = CASE WHEN present_since IS NULL AND off_height > 0 AND off_height >= ? THEN 1 ELSE 0 END,
            seated_height = 0, last_signed_height = 0, ready_height = NULL, present_since = NULL, leaving = 0`,
  ).run(genesisTimestamp, c.previous.height - ELECTORATE_WINDOW_BLOCKS);
  const seat = db.prepare('UPDATE validators SET is_active = 1, deregistered_at = NULL, present_since = 0, off_height = 0 WHERE account_id = ?');
  for (const v of c.validators) seat.run(v.accountId);

  // 5. Height-based records restart with the new chain, whose heights start
  // again at 0. Jail terms keep only what is left of them, as if the old chain
  // had carried on (its height H is this chain's 0). The list of punished double-sign offenses starts empty: it
  // names each offense by (kind, height, round, validator), so an old-chain
  // entry would make a real double-sign at the same height on this chain read
  // as "already punished". Old-chain offenses cannot be brought here anyway
  // (votes name their chain, and pre-genesis votes are refused).
  db.exec('DELETE FROM applied_evidence');
  // The proposer roster is keyed by height too. This chain's first block
  // records the set it starts with (after the drops above) as its roster
  // (core/consensus/proposer-roster.ts).
  db.exec('DELETE FROM proposer_rosters');
  db.prepare('UPDATE validator_jail SET jailed_at_height = 0, jailed_until_height = jailed_until_height - ?').run(
    c.previous.height,
  );
  db.exec('DELETE FROM validator_jail WHERE jailed_until_height <= 0');
  // The rules the old chain switched to hold on this one from its start
  // (core/rules-upgrade.ts).
  db.exec('UPDATE chain_upgrades SET height = 0');

  // 6. Open court cases onto the new chain.
  carryCourtIntoContinuation(db, c.previous.height, genesisTimestamp);
  // 7. Proof-of-human draws, seats and flags (human/continuation.ts).
  carryHumanIntoContinuation(db, c.previous.height, genesisTimestamp);
}

// ── File format ─────────────────────────────────────────────────────────

/**
 * Why a computer on a continuation's validator list may not be there, or null.
 * The operators decide who starts the new chain: usually the ones that were on
 * duty when the old one stopped, but if none of those comes back, anyone else
 * whose computer was enrolled. Not somebody the old chain did not know, and not
 * somebody it would not have let on duty.
 */
function listedSeatProblem(db: DatabaseSync, v: ContinuationValidator, height: number): string | null {
  const seat = getSeat(db, v.accountId);
  if (!seat || seat.nodePublicKey !== v.nodePublicKey || seat.vrfPublicKey !== v.vrfPublicKey) {
    return `no computer with those keys was enrolled for it at block ${height}`;
  }
  if (seat.voting || seat.readyHeight !== null) return null;
  const unfit = dutyProblem(db, v.accountId, height, seat);
  return unfit ? `its computer was off duty at block ${height} and may not keep the record (${unfit})` : null;
}

/** The computers that were enrolled on the stopped chain, as its state holds them, and whether they were on duty when it stopped. */
export function enrolledValidators(c: ContinuationSpec): Array<{ validator: ContinuationValidator; onDuty: boolean }> {
  const t = c.state.validators;
  const at = (name: string) => t.columns.indexOf(name);
  const [id, node, vrf, voting, ready] = ['account_id', 'node_public_key', 'vrf_public_key', 'is_active', 'ready_height'].map(at);
  return t.rows.map((r) => ({
    validator: { accountId: String(r[id]), nodePublicKey: String(r[node]), vrfPublicKey: String(r[vrf]) },
    onDuty: Number(r[voting]) === 1 || r[ready] !== null,
  }));
}

/**
 * The list of computers that start the new chain, edited: `add` puts in
 * enrolled ones that were off duty when the old chain stopped, `drop` takes out
 * ones that are not coming back. Refuses unknown ids and an empty result.
 */
export function editContinuationValidators(
  spec: ContinuationGenesisSpec,
  edit: { add?: string[]; drop?: string[] },
): ContinuationGenesisSpec {
  const listed = new Map(spec.continuation.validators.map((v) => [v.accountId, v]));
  const enrolled = new Map(enrolledValidators(spec.continuation).map((e) => [e.validator.accountId, e.validator]));
  for (const id of edit.add ?? []) {
    const v = enrolled.get(id);
    if (!v) throw new Error(`${id} has no computer enrolled on the stopped chain`);
    listed.set(id, v);
  }
  for (const id of edit.drop ?? []) {
    if (!listed.delete(id)) throw new Error(`${id} is not in the continuation's validator list`);
  }
  if (listed.size === 0) throw new Error('Dropping those would leave no validators; at least one must stay (--add puts in one that was off duty)');
  const validators = [...listed.values()].sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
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
    out.push(`        "vrfPublicKey": ${j(v.vrfPublicKey)}`);
    out.push(`      }${i < c.validators.length - 1 ? ',' : ''}`);
  });
  out.push('    ],');
  out.push('    "state": {');
  const tables = carriedTables(c);
  tables.forEach((spec2, ti) => {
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
    out.push(`      }${ti < tables.length - 1 ? ',' : ''}`);
  });
  if (c.previousBlock) {
    out.push('    },');
    // One line: it is checked, never edited.
    out.push(`    "previousBlock": ${j(c.previousBlock)}`);
  } else {
    out.push('    }');
  }
  out.push('  }');
  out.push('}');
  return `${out.join('\n')}\n`;
}
