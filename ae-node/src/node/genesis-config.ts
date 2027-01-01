// Genesis configuration â€” the canonical specification of a chain's
// starting state.
//
// Why this exists:
//   Every node's createGenesisBlock() defaulted to Math.floor(Date.now()/1000)
//   for the genesis timestamp. Two nodes booting at different times produced
//   different genesis hashes, so when they tried to peer the handshake
//   rejected them on genesisHash mismatch. Single-node testing worked;
//   "Matt and his wife each run a node and they peer" did not.
//
//   The fix is a JSON spec that pins:
//     - the genesis block's timestamp (-> deterministic block hash)
//     - the initial set of accounts and their balances
//     - the initial validator set (so a BFT chain has quorum at boot)
//
//   Both nodes load the SAME spec, run applyGenesisSpec on a fresh DB, and
//   end up with byte-identical genesis state.
//
// Design notes:
//   - The spec carries publicKeys, NOT private keys. Private keys live in
//     each operator's local keystore (ML-DSA account key, Ed25519 node key,
//     Ed25519 VRF key). A future CLI can generate the keypairs and emit
//     both the spec (shared) and per-operator key files (private).
//   - Balances are fixed-precision bigint strings ("100000" = 1000.00 points).
//     This matches what's already on the wire and avoids JSON's lack of
//     bigint support.
//   - Idempotent on a fresh DB. Re-running on a DB that already has a
//     genesis block is a no-op (schema-init guards prevent double-insert).

import { insertFounder } from '../people/tables.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256, deriveAccountId, ML_DSA65_PUBLIC_KEY_BYTES } from '../core/crypto.js';
import { canonicalHexToBytes } from '../core/hex.js';
import { vrfPublicKeyProblem } from '../core/consensus/ecvrf.js';
import { computeBlockHash } from '../core/block.js';
import { blockStore, getLatestBlock } from '../core/block.js';
import { accountStore } from '../core/account.js';
import { registerValidator } from '../core/consensus/registration.js';
import type { Block, AccountType } from '../core/types.js';
import { applyGenesisParams } from '../config/params.js';
import { DEFAULT_PARAMS } from '../config/defaults.js';
import { canonicalParamJson, genesisParamProblem, genesisRequiredParamKeys, paramSince, registeredParamKeys } from '../config/governance.js';
import { runTransaction } from '../db/connection.js';
import {
  checkContinuationAgainstPreviousChain,
  continuationDigest,
  continuationParamsMismatch,
  importContinuationState,
  validateContinuation,
  type ContinuationSpec,
  type ContinuationTrust,
} from './continuation.js';

export interface GenesisAccountSpec {
  /** ML-DSA-65 account signing key, hex-encoded. */
  publicKey: string;
  /** Account category. Only 'individual' accounts get daily allocations. */
  type: AccountType;
  /** 0â€“100 verification score. Set 100 for testnet bootstrap accounts. */
  percentHuman: number;
  /**
   * Initial earned balance, fixed-precision bigint as a base-10 string.
   * "100000" = 1000.00 points (PRECISION = 100).
   */
  earnedBalance: string;
  /**
   * If present, this person's computer votes from block 1 on, and they start as
   * a miner. Any other miner's computer joins by itself later
   * (core/consensus/seats.ts).
   */
  validator?: GenesisValidatorSpec;
}

export interface GenesisValidatorSpec {
  /** Ed25519 P2P-layer publicKey, hex (32 bytes / 64 chars). */
  nodePublicKey: string;
  /** Ed25519 VRF publicKey, hex (32 bytes / 64 chars). */
  vrfPublicKey: string;
}

export interface GenesisSpec {
  /** Schema version. Bump when the format changes incompatibly. */
  version: 2;
  /**
   * Human-readable network identifier â€” e.g. "ae-mainnet-1", "ae-testnet-1",
   * "ae-devnet-matt". Allows operators to confirm which network they're on
   * without computing a hash, and surfaces a clear error message ("you're on
   * mainnet, this peer is on testnet") at handshake time. Folded into the
   * spec hash so two networks with the same accounts but different IDs still
   * produce different chain genesis hashes. Lowercase alphanumeric + hyphens,
   * 3-32 chars.
   */
  networkId: string;
  /**
   * Unix-second timestamp written into the genesis block. Pinning this is
   * what makes the genesis hash agree across operators.
   */
  genesisTimestamp: number;
  /** Day number stored on the genesis block. Typically 0. */
  genesisDay: number;
  /** Accounts created at genesis. Non-empty for any usable network. */
  accounts: GenesisAccountSpec[];
  /**
   * EVERY protocol param this network starts with: the full map, not just the
   * ones that differ from a default. Every node writes exactly these values at
   * genesis, and the whole map is part of the spec hash (and so of the genesis
   * block hash): two nodes with different starting params can never peer, and
   * two builds of the node with different built-in defaults can never quietly
   * share a genesis, because the defaults are not read at all.
   *
   * The loader refuses a file that leaves out any registered param (old
   * genesis files, which listed only overrides, are not supported: make a new
   * one) or names one this build does not know. A constitutional param must
   * carry exactly this build's value. A governable number must sit inside its
   * genesis range, which for a few params is wider than the range a live
   * on-chain change may use: that is what lets a tiny test network start with
   * a verification panel of 1 while a live change can never go below 3. See
   * config/governance.ts.
   *
   * Optional only in the type, for specs built in memory: fullGenesisParams
   * fills it, and validateGenesisSpec always returns it complete.
   */
  protocolParams?: Record<string, unknown>;
  /**
   * Present on a continuation genesis (node/continuation.ts): the full state of
   * a stopped chain at its last height, which this chain starts from. With it,
   * `accounts` is empty (accounts come from the carried state) and
   * `protocolParams` is the full map of the settings the stopped chain ended
   * with; the loader refuses a file whose map differs from the carried
   * protocol_params rows. Folded into the spec hash.
   */
  continuation?: ContinuationSpec;
}

/** Canonical regex for valid networkId values. */
export const NETWORK_ID_REGEX = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

/**
 * The full starting param map for a new genesis file: every registered param
 * at this build's default, with `overrides` on top. Each value is checked the
 * way the loader checks it, so a bad override fails when the file is made,
 * not at boot.
 */
export function fullGenesisParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Late settings (governance.ts `since`) only when asked for: a network starts
  // without them and they read as their defaults, as on one made before them.
  for (const key of registeredParamKeys()) {
    if (paramSince(key) !== null && !(key in overrides)) continue;
    const value = key in overrides ? overrides[key] : DEFAULT_PARAMS[key];
    out[key] = value !== null && typeof value === 'object' ? structuredClone(value) : value;
  }
  for (const key of Object.keys(overrides).sort()) {
    const problem = genesisParamProblem(key, overrides[key]);
    if (problem) throw new Error(`protocolParams.${key}: ${problem}`);
  }
  return out;
}

/**
 * The param map a spec's hash covers and its genesis writes: the spec's own
 * map. A spec built in memory without one (tests) is read as all defaults; a
 * spec loaded from a file always has the full map (validateGenesisSpec).
 */
function effectiveGenesisParams(spec: GenesisSpec): Record<string, unknown> {
  return { ...GENESIS_DEFAULTS, ...(spec.protocolParams ?? {}) };
}

/**
 * The defaults a spec without its own value starts with: every setting but the
 * late ones (governance.ts `since`). A late setting enters a starting state only
 * when the genesis file itself lists it, so a network made before it existed
 * keeps the genesis hash and starting state it had.
 */
const GENESIS_DEFAULTS: Record<string, unknown> = Object.fromEntries(
  Object.entries(DEFAULT_PARAMS).filter(([key]) => paramSince(key) === null),
);

/**
 * Stable, single-line digest of a GenesisSpec. Two operators can compare
 * these out-of-band ("text me your genesis hash") to confirm they're on
 * the same network before they try to peer. Independent of computation
 * order â€” the digest is computed over a canonicalized representation.
 */
export function genesisSpecHash(spec: GenesisSpec): string {
  // Canonical form: sort accounts by publicKey so the digest doesn't
  // depend on the spec author's ordering. Keys-of-objects must also be
  // emitted in a fixed order. networkId is folded in so two networks with
  // identical accounts but different IDs (mainnet vs testnet bootstrapped
  // from the same fixtures) still produce different genesis hashes.
  const sorted = [...spec.accounts].sort((a, b) =>
    a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0,
  );
  const canonical = {
    version: spec.version,
    networkId: spec.networkId,
    genesisTimestamp: spec.genesisTimestamp,
    genesisDay: spec.genesisDay,
    accounts: sorted.map((a) => ({
      publicKey: a.publicKey,
      type: a.type,
      percentHuman: a.percentHuman,
      earnedBalance: a.earnedBalance,
      validator: a.validator
        ? {
            nodePublicKey: a.validator.nodePublicKey,
            vrfPublicKey: a.validator.vrfPublicKey,
          }
        : null,
    })),
    // The FULL param map, every key, so the hash pins every value the network
    // runs under. canonicalParamJson sorts keys at every level.
    protocolParams: canonicalParamJson(effectiveGenesisParams(spec)),
    // Only a continuation genesis carries this; the digest covers its anchor,
    // validator list and every carried row.
    ...(spec.continuation ? { continuation: continuationDigest(spec.continuation) } : {}),
  };
  return sha256(JSON.stringify(canonical));
}

/**
 * The genesis block's merkle root: commits to the whole spec (accounts,
 * validators, starting params), so the genesis hash peers compare at
 * handshake proves they started from the same state, not just the same
 * timestamp.
 */
export function genesisMerkleRoot(spec: GenesisSpec): string {
  return sha256(`genesis\n${genesisSpecHash(spec)}`);
}

/** The hash of the genesis block a spec produces. Used to build it and to check a database against it. */
export function genesisBlockHash(spec: GenesisSpec): string {
  return computeBlockHash(0, '0'.repeat(64), spec.genesisTimestamp, genesisMerkleRoot(spec), spec.genesisDay);
}

function validateProtocolParams(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) {
    throw new Error(
      'This genesis file has no protocolParams. It was made by an older version of the node, which ' +
        'wrote only the settings that differed from its defaults. Make a new genesis file (npm run genesis:init, ' +
        'or the wallet\'s network setup); every node needs a fresh database for it.',
    );
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('protocolParams must be an object of { "param.key": value }');
  }
  const given = raw as Record<string, unknown>;
  const missing = genesisRequiredParamKeys().filter((k) => !(k in given));
  if (missing.length > 0) {
    throw new Error(
      `This genesis file does not list every protocol setting (missing: ${missing.slice(0, 5).join(', ')}` +
        `${missing.length > 5 ? `, and ${missing.length - 5} more` : ''}). A genesis file must carry the full ` +
        'set, so every node runs the values in the file rather than its own built-in defaults. It was most ' +
        'likely made by an older version: make a new genesis file (npm run genesis:init).',
    );
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(given).sort()) {
    const value = given[key];
    const problem = genesisParamProblem(key, value);
    if (problem) throw new Error(`protocolParams.${key}: ${problem}`);
    out[key] = value;
  }
  return out;
}

// â”€â”€â”€ Loading â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// Ed25519 node and VRF keys: lower-case only, the spelling votes and proposals carry.
const HEX_64 = /^[0-9a-f]{64}$/;
const VALID_TYPES: ReadonlySet<AccountType> = new Set([
  'individual',
  'company',
  'government',
  'ai_bot',
]);

/**
 * Read a genesis spec from disk and validate it. Throws with a specific
 * error message on any structural problem so a misconfigured network is
 * caught at boot, not at first peer handshake.
 */
export function loadGenesisSpec(path: string): GenesisSpec {
  const raw = readFileSync(resolve(path), 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Genesis spec at ${path} is not valid JSON: ${(err as Error).message}`);
  }
  return validateGenesisSpec(parsed);
}

/** Pure validator. Use this when the spec is already in memory (e.g. tests). */
export function validateGenesisSpec(parsed: unknown): GenesisSpec {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Genesis spec is not an object');
  }
  const s = parsed as Record<string, unknown>;
  if (s.version !== 2) {
    throw new Error(`Genesis spec version must be 2, got ${String(s.version)}`);
  }
  if (typeof s.networkId !== 'string' || !NETWORK_ID_REGEX.test(s.networkId)) {
    throw new Error(
      `networkId must be a lowercase alphanumeric+hyphen string of 3-32 chars (e.g. "ae-mainnet-1"), got ${JSON.stringify(s.networkId)}`,
    );
  }
  if (typeof s.genesisTimestamp !== 'number' || !Number.isInteger(s.genesisTimestamp) || s.genesisTimestamp <= 0) {
    throw new Error('genesisTimestamp must be a positive integer (unix seconds)');
  }
  if (typeof s.genesisDay !== 'number' || !Number.isInteger(s.genesisDay) || s.genesisDay < 0) {
    throw new Error('genesisDay must be a non-negative integer');
  }
  // A continuation genesis carries its accounts inside the continued state,
  // so its own list stays empty. It still carries the full settings map, like
  // every genesis file; it must equal the carried protocol_params rows
  // (checked here and again when the rows are written).
  if (s.continuation !== undefined && s.continuation !== null) {
    const continuation = validateContinuation(s.continuation, s.networkId);
    if (!Array.isArray(s.accounts) || s.accounts.length !== 0) {
      throw new Error('A continuation genesis must have an empty accounts list; accounts come from the continued state');
    }
    const protocolParams = validateProtocolParams(s.protocolParams);
    const mismatch = continuationParamsMismatch(continuation, protocolParams);
    if (mismatch) throw new Error(mismatch);
    return {
      version: 2,
      networkId: s.networkId,
      genesisTimestamp: s.genesisTimestamp,
      genesisDay: s.genesisDay,
      accounts: [],
      protocolParams,
      continuation,
    };
  }
  if (!Array.isArray(s.accounts) || s.accounts.length === 0) {
    throw new Error('accounts must be a non-empty array');
  }
  const protocolParams = validateProtocolParams(s.protocolParams);

  const seenPublicKeys = new Set<string>();
  const seenNodeKeys = new Set<string>();
  const seenVrfKeys = new Set<string>();
  const accounts: GenesisAccountSpec[] = [];

  for (let i = 0; i < s.accounts.length; i++) {
    const a = s.accounts[i] as Record<string, unknown>;
    // Lower-case hex of exactly an ML-DSA-65 key: the one spelling signatures
    // verify against (core/hex.ts). Any other spelling would give the account
    // a key nothing it signs could ever match.
    if (typeof a.publicKey !== 'string' || !canonicalHexToBytes(a.publicKey, ML_DSA65_PUBLIC_KEY_BYTES)) {
      throw new Error(
        `accounts[${i}].publicKey must be an ML-DSA-65 public key as lower-case hex (${ML_DSA65_PUBLIC_KEY_BYTES * 2} characters)`,
      );
    }
    if (seenPublicKeys.has(a.publicKey)) {
      throw new Error(`duplicate publicKey in accounts: ${a.publicKey.slice(0, 16)}â€¦`);
    }
    seenPublicKeys.add(a.publicKey);
    if (typeof a.type !== 'string' || !VALID_TYPES.has(a.type as AccountType)) {
      throw new Error(`accounts[${i}].type must be one of individual|company|government|ai_bot`);
    }
    if (typeof a.percentHuman !== 'number' || !Number.isFinite(a.percentHuman) || a.percentHuman < 0 || a.percentHuman > 100) {
      throw new Error(`accounts[${i}].percentHuman must be 0-100`);
    }
    if (typeof a.earnedBalance !== 'string') {
      throw new Error(`accounts[${i}].earnedBalance must be a string (bigint base-10)`);
    }
    let earned: bigint;
    try {
      earned = BigInt(a.earnedBalance);
    } catch {
      throw new Error(`accounts[${i}].earnedBalance is not a valid integer string`);
    }
    if (earned < 0n) {
      throw new Error(`accounts[${i}].earnedBalance must be non-negative`);
    }

    let validator: GenesisValidatorSpec | undefined;
    if (a.validator !== undefined && a.validator !== null) {
      const v = a.validator as Record<string, unknown>;
      if (typeof v.nodePublicKey !== 'string' || !HEX_64.test(v.nodePublicKey)) {
        throw new Error(`accounts[${i}].validator.nodePublicKey must be 64 lower-case hex characters`);
      }
      if (seenNodeKeys.has(v.nodePublicKey)) {
        throw new Error(`duplicate nodePublicKey in validators: ${v.nodePublicKey.slice(0, 16)}â€¦`);
      }
      seenNodeKeys.add(v.nodePublicKey);
      if (typeof v.vrfPublicKey !== 'string' || !HEX_64.test(v.vrfPublicKey)) {
        throw new Error(`accounts[${i}].validator.vrfPublicKey must be 64 lower-case hex characters`);
      }
      // A key that is not a usable VRF point could never prove a block, and a
      // chain whose validators cannot prove blocks never makes one.
      const vrfKey = vrfPublicKeyProblem(v.vrfPublicKey);
      if (vrfKey) throw new Error(`accounts[${i}].validator: ${vrfKey}`);
      if (seenVrfKeys.has(v.vrfPublicKey)) {
        throw new Error(`duplicate vrfPublicKey in validators: ${v.vrfPublicKey.slice(0, 16)}â€¦`);
      }
      seenVrfKeys.add(v.vrfPublicKey);
      if (v.stake !== undefined) {
        throw new Error(
          `accounts[${i}].validator has a stake: this genesis file was made for an older version of the software. ` +
            'A seat takes no points any more; make a new genesis file.',
        );
      }
      if (a.type !== 'individual') throw new Error(`accounts[${i}] is a validator but not a person (type ${JSON.stringify(a.type)})`);
      // The same floor every computer on duty has to meet
      // (consensus.validator_min_percent_human): a seat belongs to a verified
      // human. Genesis builders give founding validators 100.
      const minPercentHuman = protocolParams['consensus.validator_min_percent_human'] as number;
      if ((a.percentHuman as number) < minPercentHuman) {
        throw new Error(
          `accounts[${i}] is a validator with percentHuman ${String(a.percentHuman)}, below ` +
            `consensus.validator_min_percent_human (${minPercentHuman})`,
        );
      }
      validator = {
        nodePublicKey: v.nodePublicKey,
        vrfPublicKey: v.vrfPublicKey,
      };
    }

    accounts.push({
      publicKey: a.publicKey,
      type: a.type as AccountType,
      percentHuman: a.percentHuman,
      earnedBalance: a.earnedBalance,
      validator,
    });
  }

  return {
    version: 2,
    networkId: s.networkId,
    genesisTimestamp: s.genesisTimestamp,
    genesisDay: s.genesisDay,
    accounts,
    protocolParams,
  };
}

// â”€â”€â”€ Application â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * Apply a GenesisSpec to a fresh database. Idempotent: if the genesis
 * block already exists (from a prior boot), this is a no-op and the
 * existing block is returned.
 *
 * Application order:
 *   1. Insert the deterministic genesis block (timestamp from spec â†’ hash
 *      is reproducible across operators; its merkle root commits to the
 *      whole spec, see genesisMerkleRoot).
 *   1b. Write the starting protocol params (the spec's full map).
 *   2. Insert every account row directly via the store, using the spec's
 *      genesisTimestamp as createdAt so two operators get byte-identical
 *      account rows.
 *   3. Seat the founders' computers (registerValidator, which makes them
 *      miners too), passing now=genesisTimestamp so every row is the same on
 *      every node.
 *
 * The schema's `day_cycle_state` row keeps its default day and phase
 * (current_day=1, cycle_phase='idle'), with phase_started_at set to the
 * genesis timestamp so it is identical on every node. Operators
 * who want a different starting day should call `setNextCycleAt` after
 * apply, which is a separate concern from genesis.
 *
 * All or nothing: every write happens in one database transaction, so a crash
 * part way through leaves an empty database (the next start applies the spec
 * again), never a genesis block with half its accounts that the next start
 * would take as done.
 *
 * A continuation genesis needs `opts.continuation`: the operator's database of
 * the stopped chain to check the file against, or an explicit choice to trust
 * the file (node/continuation.ts ContinuationTrust). Without one it refuses.
 */
export function applyGenesisSpec(
  db: DatabaseSync,
  spec: GenesisSpec,
  opts: { continuation?: ContinuationTrust } = {},
): Block {
  const existing = getLatestBlock(db);
  if (existing) {
    // Already applied. Return the existing block; do NOT reapply (would
    // double-create accounts and validators). Caller can compare
    // existing.hash against an expected hash to detect a network mismatch.
    return existing;
  }

  // 1. Genesis block. Mirror the structure of createGenesisBlockWithStore
  // but with a fixed timestamp and day from the spec.
  const genesis: Block = {
    number: 0,
    day: spec.genesisDay,
    timestamp: spec.genesisTimestamp,
    previousHash: '0'.repeat(64),
    hash: '',
    merkleRoot: genesisMerkleRoot(spec),
    transactionCount: 0,
    rebaseEvent: null,
    prevCommitCertHash: null,
    validatorChanges: null,
    // Genesis accounts come from the spec's `accounts` list, applied below,
    // not from block-carried registrations. Null keeps genesis hashing
    // exactly as it always did, which matters because the genesis hash is the
    // network's identity in the P2P handshake.
    accountRegistrations: null,
    vouchOperations: null,
    minerOperations: null,
    panelOperations: null,
    taggingOperations: null,
  };
  genesis.hash = computeBlockHash(
    genesis.number,
    genesis.previousHash,
    genesis.timestamp,
    genesis.merkleRoot,
    genesis.day,
    genesis.prevCommitCertHash,
  );

  // A continuation genesis starts from a stopped chain's state instead of an
  // account list. First the file is checked against the operator's own
  // database of the stopped chain (unless this node explicitly trusts the
  // file); then the carried rows are written, checked against the root the
  // file claims, and the validators the operators removed are dropped. All or
  // nothing (node/continuation.ts).
  if (spec.continuation) {
    const continuation = spec.continuation;
    const trust = opts.continuation;
    if (!trust) {
      throw new Error(
        'This genesis file continues a stopped chain. Before starting from it, the node checks it against your own ' +
          'database of that chain: set previousChainDbPath (AE_PREVIOUS_CHAIN_DB_PATH) to the old database file. ' +
          'Only a node that never ran the old chain sets trustContinuationFile (AE_TRUST_CONTINUATION_FILE=1) ' +
          'instead, after comparing the spec hash with the other operators. See docs/recover-a-stopped-chain.md.',
      );
    }
    if ('previousChainDb' in trust) {
      checkContinuationAgainstPreviousChain(
        trust.previousChainDb,
        { networkId: spec.networkId, genesisTimestamp: spec.genesisTimestamp, continuation },
        trust.previousChainDbPath ? `your database of the stopped chain (${trust.previousChainDbPath})` : undefined,
      );
    }
    runTransaction(db, () => {
      blockStore(db).insert(genesis, /* isGenesis */ true);
      importContinuationState(db, continuation, spec.genesisTimestamp);
    });
    return genesis;
  }

  runTransaction(db, () => applyAccountGenesis(db, spec, genesis));
  return genesis;
}

/** Every write of an ordinary (account-list) genesis. Runs inside one transaction (applyGenesisSpec). */
function applyAccountGenesis(db: DatabaseSync, spec: GenesisSpec, genesis: Block): void {
  blockStore(db).insert(genesis, /* isGenesis */ true);

  // 1a. The cycle phase stamp is consensus state (it is in the state root).
  // initializeSchema leaves it at 0; every node starts from the genesis
  // timestamp, so the first day cycle stamps the same value everywhere.
  db.prepare('UPDATE day_cycle_state SET phase_started_at = ? WHERE id = 1').run(spec.genesisTimestamp);

  // 1b. Starting protocol params: the spec's full map, stamped with the
  // genesis timestamp so every node writes identical rows.
  applyGenesisParams(db, effectiveGenesisParams(spec), spec.genesisTimestamp);

  // 2. Accounts. Direct store.insert with deterministic createdAt + balance.
  const aStore = accountStore(db);
  for (const a of spec.accounts) {
    const id = deriveAccountId(a.publicKey);
    if (aStore.findById(id)) {
      // Defensive: a spec built in memory (validateGenesisSpec refuses this in
      // a file) may list the same key twice; insert it once.
      continue;
    }
    aStore.insert({
      id,
      publicKey: a.publicKey,
      type: a.type,
      percentHuman: a.percentHuman,
      joinedDay: spec.genesisDay,
      createdAt: spec.genesisTimestamp,
    });
    aStore.updateBalance(id, 'earned_balance', BigInt(a.earnedBalance));
    // The founders are the top of the add chain: nobody added them.
    insertFounder(db, id, spec.genesisTimestamp);
  }

  // 3. The founders' computers. atHeight 0: the genesis block seats them, so
  // they sign from block 1.
  for (const a of spec.accounts) {
    if (!a.validator) continue;
    const id = deriveAccountId(a.publicKey);
    registerValidator(db, {
      accountId: id,
      nodePublicKey: a.validator.nodePublicKey,
      vrfPublicKey: a.validator.vrfPublicKey,
      now: spec.genesisTimestamp,
      atHeight: 0,
    });
  }
}
