// Genesis-set generator.
//
// Produces (genesis spec + per-operator keystores) for a fresh AE
// network. The spec is the public artifact every operator loads at
// boot (Session 41); the keystores are private to each operator and
// hold all the secret material for a single validator.
//
// Why this is split from the CLI in src/scripts/init-genesis.ts:
//
//   - Pure functions are testable. `buildGenesisSet(opts)` returns
//     {spec, keystores} from inputs without touching disk; phase48
//     tests run thousands of variations to prove every keystore
//     matches its spec entry.
//   - `writeGenesisSet(outputDir, set)` is the only side-effecting
//     piece. Tested separately with mkdtemp directories.
//   - The CLI parses argv and calls both. That layer is just plumbing.
//
// Output layout:
//
//   <outputDir>/genesis.json                — shared spec, sent to every operator
//   <outputDir>/keys/<accountId>.json       — one per validator, PRIVATE
//
// The keystore format mirrors NodeIdentity for the node key but adds
// the account and VRF keys + a friendly `name` field. Keystores are
// written with mode 0600 on POSIX (Windows ignores the mode flag, but
// the file is created in the user's home dir by default so it's still
// not world-readable in practice).

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair, deriveAccountId } from '../core/crypto.js';
import { generateNodeIdentity } from '../network/node-identity.js';
import { Ed25519VrfProvider } from '../core/consensus/Ed25519VrfProvider.js';
import { vrfPublicKeyProblem } from '../core/consensus/ecvrf.js';
import { MIN_VALIDATOR_STAKE } from '../core/consensus/registration.js';
import { PRECISION } from '../core/constants.js';
import {
  NETWORK_ID_REGEX,
  fullGenesisParams,
  validateGenesisSpec,
  type GenesisSpec,
  type GenesisAccountSpec,
} from './genesis-config.js';

/**
 * One operator's complete secret material for a single validator. Each
 * file is written with mode 0o600 and should never leave the operator's
 * machine. Loading the keystore restores the account+node+VRF identities
 * needed to participate in consensus and sign transactions.
 *
 * The Ed25519 P2P-layer keys sit at the JSON top level so
 * `loadOrCreateNodeIdentity(path)` can read this same file directly —
 * NodeIdentity's `{publicKey, secretKey}` shape is a strict subset of
 * the keystore. The runner reads it once for AE_NODE_KEY_PATH; the
 * rest of the fields (account, vrf, name, accountId) are ignored by
 * that loader but available for other tooling.
 */
export interface ValidatorKeystore {
  /** Ed25519 P2P-layer publicKey, hex. Top-level so NodeIdentity loaders work directly. */
  publicKey: string;
  /** Ed25519 P2P-layer secretKey, hex. Top-level so NodeIdentity loaders work directly. */
  secretKey: string;
  /** Friendly label set by the CLI (e.g., "validator-1", "matt"). */
  name: string;
  /** Derived account id (first 20 bytes of SHA-256(accountPublicKey), hex). */
  accountId: string;
  /** ML-DSA-65 keys for signing transactions. */
  account: { publicKey: string; privateKey: string };
  /** Ed25519 VRF keys. Used by proposer selection / lottery. */
  vrf: { publicKey: string; secretKey: string };
}

export interface BuildGenesisSetOptions {
  /**
   * Human-readable network identifier baked into the spec and the genesis
   * hash. Required — there is no sensible default. Must match
   * NETWORK_ID_REGEX (lowercase alphanumeric+hyphen, 3-32 chars). Examples:
   * "ae-mainnet-1", "ae-testnet-2026", "ae-devnet-matt".
   */
  networkId: string;
  /** Number of validators to seed. Default 2 (Matt + wife). */
  validatorCount?: number;
  /** Unix-second timestamp baked into the spec. Default = Math.floor(Date.now() / 1000). */
  genesisTimestamp?: number;
  /** Day number stamped on the genesis block. Default 0. */
  genesisDay?: number;
  /**
   * Initial earned balance per validator in DISPLAY units. Default 500
   * (= 50,000 fixed-precision). Must be >= stakeDisplay so the validator
   * registration math works.
   */
  initialEarnedDisplay?: number;
  /**
   * Stake locked per validator in DISPLAY units. Default 200. Must be
   * >= MIN_VALIDATOR_STAKE / PRECISION, which is 0.0001 display units today.
   * That number is wrong on purpose and known to be wrong - see the comment on
   * MIN_VALIDATOR_STAKE in core/consensus/registration.ts.
   */
  stakeDisplay?: number;
  /**
   * Optional human-readable names per validator (e.g. ["alice", "bob"]).
   * Used in the keystore filename hint and friendly logs. Default
   * ["validator-1", "validator-2", ...].
   */
  names?: string[];
  /**
   * Starting protocol params that differ from this build's defaults. The spec
   * gets the FULL map (every registered param; GenesisSpec.protocolParams),
   * with these on top. Checked here so a bad key fails when the file is made,
   * not at boot.
   */
  protocolParams?: Record<string, unknown>;
}

export interface BuildGenesisSetResult {
  spec: GenesisSpec;
  keystores: ValidatorKeystore[];
}

const DEFAULT_INITIAL_EARNED_DISPLAY = 500;
const DEFAULT_STAKE_DISPLAY = 200;
const DEFAULT_VALIDATOR_COUNT = 2;
const DEFAULT_GENESIS_DAY = 0;

function displayToFixedString(display: number): string {
  // PRECISION = 100_000_000n — one point of display value = 10^8 base
  // units. Using `display * 100` would silently shrink stakes by 10^6
  // and break every downstream calculation.
  return BigInt(Math.round(display * Number(PRECISION))).toString();
}

function checkNetworkId(networkId: unknown, caller: string): asserts networkId is string {
  if (typeof networkId !== 'string' || !NETWORK_ID_REGEX.test(networkId)) {
    throw new Error(
      `${caller}: networkId is required and must match ${NETWORK_ID_REGEX} (e.g. "ae-mainnet-1")`,
    );
  }
}

/** Starting balance and stake, checked the same way for every builder. */
function resolveAmounts(opts: { initialEarnedDisplay?: number; stakeDisplay?: number }): {
  earnedBalance: string;
  stake: string;
} {
  const initialEarnedDisplay = opts.initialEarnedDisplay ?? DEFAULT_INITIAL_EARNED_DISPLAY;
  const stakeDisplay = opts.stakeDisplay ?? DEFAULT_STAKE_DISPLAY;
  if (initialEarnedDisplay <= 0) {
    throw new Error(`initialEarnedDisplay must be positive, got ${initialEarnedDisplay}`);
  }
  if (stakeDisplay <= 0) {
    throw new Error(`stakeDisplay must be positive, got ${stakeDisplay}`);
  }
  if (stakeDisplay > initialEarnedDisplay) {
    throw new Error(
      `stakeDisplay ${stakeDisplay} cannot exceed initialEarnedDisplay ${initialEarnedDisplay}`,
    );
  }
  const stakeFixed = BigInt(Math.round(stakeDisplay * Number(PRECISION)));
  if (stakeFixed < MIN_VALIDATOR_STAKE) {
    throw new Error(
      `stakeDisplay ${stakeDisplay} converts to ${stakeFixed}, below MIN_VALIDATOR_STAKE ${MIN_VALIDATOR_STAKE}`,
    );
  }
  return { earnedBalance: displayToFixedString(initialEarnedDisplay), stake: displayToFixedString(stakeDisplay) };
}

function checkNames(names: readonly unknown[]): void {
  const seenNames = new Set<string>();
  for (const n of names) {
    if (!n || typeof n !== 'string') throw new Error(`invalid name: ${n}`);
    if (seenNames.has(n)) throw new Error(`duplicate name: ${n}`);
    seenNames.add(n);
  }
}

function validatorAccount(
  keys: { accountPublicKey: string; nodePublicKey: string; vrfPublicKey: string },
  amounts: { earnedBalance: string; stake: string },
): GenesisAccountSpec {
  return {
    publicKey: keys.accountPublicKey,
    type: 'individual',
    percentHuman: 100,
    earnedBalance: amounts.earnedBalance,
    validator: {
      nodePublicKey: keys.nodePublicKey,
      vrfPublicKey: keys.vrfPublicKey,
      stake: amounts.stake,
    },
  };
}

/**
 * Generate a fresh validator set: one account/node/VRF triple per
 * validator. Pure function over crypto random — calling twice produces
 * different keys.
 *
 * Every private key comes back in `keystores`, so this is for an operator
 * generating keys on their own machine (the genesis:init CLI). The desktop
 * founder ceremony never uses it: there each validator's keys are made where
 * they will be used (see buildGenesisSpecFromPublicKeys).
 */
export function buildGenesisSet(opts: BuildGenesisSetOptions): BuildGenesisSetResult {
  checkNetworkId(opts?.networkId, 'buildGenesisSet');
  const validatorCount = opts.validatorCount ?? DEFAULT_VALIDATOR_COUNT;
  if (!Number.isInteger(validatorCount) || validatorCount < 1) {
    throw new Error(`validatorCount must be a positive integer, got ${validatorCount}`);
  }
  const amounts = resolveAmounts(opts);

  const names = opts.names ?? Array.from({ length: validatorCount }, (_, i) => `validator-${i + 1}`);
  if (names.length !== validatorCount) {
    throw new Error(
      `names array length ${names.length} must match validatorCount ${validatorCount}`,
    );
  }
  checkNames(names);

  const genesisTimestamp = opts.genesisTimestamp ?? Math.floor(Date.now() / 1000);
  const genesisDay = opts.genesisDay ?? DEFAULT_GENESIS_DAY;

  const accounts: GenesisAccountSpec[] = [];
  const keystores: ValidatorKeystore[] = [];

  for (let i = 0; i < validatorCount; i++) {
    const account = generateKeyPair(); // ML-DSA-65
    const node = generateNodeIdentity(); // Ed25519 P2P
    const vrf = Ed25519VrfProvider.generateKeyPair(); // Ed25519 VRF
    const accountId = deriveAccountId(account.publicKey);

    accounts.push(
      validatorAccount(
        { accountPublicKey: account.publicKey, nodePublicKey: node.publicKey, vrfPublicKey: vrf.publicKey },
        amounts,
      ),
    );

    keystores.push({
      publicKey: node.publicKey,
      secretKey: node.secretKey,
      name: names[i],
      accountId,
      account,
      vrf,
    });
  }

  const spec: GenesisSpec = {
    version: 2,
    networkId: opts.networkId,
    genesisTimestamp,
    genesisDay,
    accounts,
    // Every param, written out, so the file (not a build's defaults) decides.
    protocolParams: fullGenesisParams(opts.protocolParams ?? {}),
  };

  return { spec, keystores };
}

// ─── Founder ceremony: public keys only ─────────────────────────────────

/** Hex length of an ML-DSA-65 public key (1,952 bytes). */
export const ML_DSA_65_PUBLIC_KEY_HEX_LENGTH = 3904;
const HEX_RE = /^[0-9a-f]+$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;

/** One founding validator, as its owner hands it to the founder: public keys only. */
export interface GenesisValidatorPublicKeys {
  /** Friendly label, unique within the ceremony (e.g. "alice"). */
  name: string;
  /** ML-DSA-65 account key, made by the validator's own wallet. Hex. */
  accountPublicKey: string;
  /** Ed25519 node identity key, made by the validator's own node. 64 hex. */
  nodePublicKey: string;
  /** Ed25519 VRF key, made by the validator's own node. 64 hex. */
  vrfPublicKey: string;
}

export interface BuildGenesisSpecOptions {
  networkId: string;
  validators: GenesisValidatorPublicKeys[];
  genesisTimestamp?: number;
  genesisDay?: number;
  initialEarnedDisplay?: number;
  stakeDisplay?: number;
  /** Starting params that differ from the defaults; the spec gets the full map either way. */
  protocolParams?: Record<string, unknown>;
}

/**
 * Build a genesis spec from the founding validators' PUBLIC keys.
 *
 * This is what the desktop founder ceremony uses. Nothing secret goes in or
 * comes out: each validator's wallet makes its own account key, each
 * validator's node makes its own node and VRF keys (createLocalValidatorKeys),
 * and only the public halves reach the founder. Throws with a specific message
 * on any bad entry; the result also passes validateGenesisSpec.
 */
export function buildGenesisSpecFromPublicKeys(opts: BuildGenesisSpecOptions): GenesisSpec {
  checkNetworkId(opts?.networkId, 'buildGenesisSpecFromPublicKeys');
  if (!Array.isArray(opts.validators) || opts.validators.length === 0) {
    throw new Error('validators must be a non-empty array');
  }
  const amounts = resolveAmounts(opts);
  checkNames(opts.validators.map((v) => v?.name));

  const accounts = opts.validators.map((v, i) => {
    const label = `validators[${i}] (${v.name})`;
    if (
      typeof v.accountPublicKey !== 'string' ||
      v.accountPublicKey.length !== ML_DSA_65_PUBLIC_KEY_HEX_LENGTH ||
      !HEX_RE.test(v.accountPublicKey)
    ) {
      throw new Error(
        `${label}.accountPublicKey must be an ML-DSA-65 public key: ${ML_DSA_65_PUBLIC_KEY_HEX_LENGTH} lower-case hex characters`,
      );
    }
    for (const field of ['nodePublicKey', 'vrfPublicKey'] as const) {
      if (typeof v[field] !== 'string' || !HEX_64_RE.test(v[field])) {
        throw new Error(`${label}.${field} must be 64 lower-case hex characters`);
      }
    }
    // Refused here, before anyone shares the file, rather than when a node loads it.
    const vrfKey = vrfPublicKeyProblem(v.vrfPublicKey);
    if (vrfKey) throw new Error(`${label}: ${vrfKey}`);
    return validatorAccount(v, amounts);
  });

  const spec: GenesisSpec = {
    version: 2,
    networkId: opts.networkId,
    genesisTimestamp: opts.genesisTimestamp ?? Math.floor(Date.now() / 1000),
    genesisDay: opts.genesisDay ?? DEFAULT_GENESIS_DAY,
    accounts,
    protocolParams: fullGenesisParams(opts.protocolParams ?? {}),
  };
  // Duplicate account, node or VRF keys, and anything else the loader would
  // refuse at boot, are refused here instead of on every operator's machine.
  return validateGenesisSpec(spec);
}

/**
 * What a node keeps for a validator it will run: its node identity (top-level
 * publicKey / secretKey, so loadOrCreateNodeIdentity reads this file directly
 * as AE_NODE_KEY_PATH) and its VRF keys. No account key: that stays in the
 * owner's wallet, and a node does not need it to validate.
 */
export interface LocalValidatorKeyFile {
  publicKey: string;
  secretKey: string;
  vrf: { publicKey: string; secretKey: string };
  createdAt: number;
}

/** Thrown when a node already holds MAX_LOCAL_VALIDATOR_KEY_FILES key files. */
export class TooManyKeyFilesError extends Error {}

/** Most unused key files a node will keep before it asks for a clean-up. */
export const MAX_LOCAL_VALIDATOR_KEY_FILES = 50;

/** Where a node keeps the validator key files it made: `<keyDir>/<nodePublicKey>.json`. */
export function localValidatorKeyPath(keyDir: string, nodePublicKey: string): string {
  if (!HEX_64_RE.test(nodePublicKey)) throw new Error('nodePublicKey must be 64 lower-case hex characters');
  return join(keyDir, `${nodePublicKey}.json`);
}

/**
 * Make a node identity key and a VRF key for a validator THIS node will run,
 * write them to `<keyDir>/<nodePublicKey>.json` (mode 0600, never
 * overwritten), and return only the public halves. The private keys never
 * leave the file; the desktop app later points AE_NODE_KEY_PATH at it.
 */
export function createLocalValidatorKeys(
  keyDir: string,
  now: number = Math.floor(Date.now() / 1000),
): { nodePublicKey: string; vrfPublicKey: string } {
  mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  const existing = readdirSync(keyDir).filter((f) => f.endsWith('.json')).length;
  if (existing >= MAX_LOCAL_VALIDATOR_KEY_FILES) {
    throw new TooManyKeyFilesError(
      `This node already holds ${existing} validator key files in ${keyDir}. ` +
        'Delete the ones you are not using, then try again.',
    );
  }
  const node = generateNodeIdentity();
  const vrf = Ed25519VrfProvider.generateKeyPair();
  const file: LocalValidatorKeyFile = { publicKey: node.publicKey, secretKey: node.secretKey, vrf, createdAt: now };
  // 'wx': refuse to overwrite. A key file that exists may be the one a
  // running validator uses.
  writeFileSync(localValidatorKeyPath(keyDir, node.publicKey), JSON.stringify(file, null, 2), {
    mode: 0o600,
    flag: 'wx',
  });
  return { nodePublicKey: node.publicKey, vrfPublicKey: vrf.publicKey };
}

/**
 * Persist a generated set to disk. Layout:
 *
 *   <outputDir>/genesis.json
 *   <outputDir>/keys/<accountId>.json   (mode 0o600)
 *
 * Returns the paths so the CLI can print them. Throws if outputDir
 * already exists with conflicting files; safe on a fresh empty dir.
 */
export function writeGenesisSet(
  outputDir: string,
  set: BuildGenesisSetResult,
): { specPath: string; keystorePaths: string[] } {
  mkdirSync(outputDir, { recursive: true });
  const keysDir = join(outputDir, 'keys');
  mkdirSync(keysDir, { recursive: true });

  const specPath = join(outputDir, 'genesis.json');
  writeFileSync(specPath, JSON.stringify(set.spec, null, 2), { mode: 0o644 });

  const keystorePaths: string[] = [];
  for (const ks of set.keystores) {
    const path = join(keysDir, `${ks.accountId}.json`);
    writeFileSync(path, JSON.stringify(ks, null, 2), { mode: 0o600 });
    keystorePaths.push(path);
  }

  return { specPath, keystorePaths };
}
