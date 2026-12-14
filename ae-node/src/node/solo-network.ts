// A private one-validator network for a node started with no network settings.
//
// Every node runs BFT consensus, and a BFT chain is defined by its genesis
// file: who the first validators are and what they start with. A node started
// with no genesis file (plain `npm run dev`, the desktop apps' Solo mode, a
// bare `docker run`) therefore needs one made for it. This module makes it the
// first time and reuses it after that.
//
// One validator is a real BFT chain at its smallest: the same producer, the
// same commit-time apply path and the same chain-driven day cycle as a
// 50-validator network, with a quorum of one. It replaced the old
// single-authority mode, which accepted payments and never settled them.
//
// Layout (all private to this machine, next to the database):
//   <dir>/genesis.json          the network spec, one validator
//   <dir>/keys/<accountId>.json that validator's keystore (account, node and VRF keys)
//
// The network id is random per network ("ae-solo-<8 hex>"), so a signature
// made for one person's solo chain is never valid on another's.

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildGenesisSet, writeGenesisSet } from './genesis-init.js';
import { loadGenesisSpec } from './genesis-config.js';
import { deriveAccountId } from '../core/crypto.js';
import type { AENodeConfig } from './config.js';
import { FileSignerStateStore } from '../core/consensus/signer-state.js';
import { FileLockedBlockStore } from '../core/consensus/locked-block-store.js';

/** The network id `npm run dev:solo` gives its chain (scripts/dev-solo.mjs). */
export const DEV_SOLO_NETWORK_ID = 'ae-devnet-solo';

/**
 * Is `networkId` one that only a private chain gets: the node's own chain
 * ("ae-solo-<8 hex>", ensureSoloNetwork) or dev:solo's?
 */
export function isSoloNetworkId(networkId: string): boolean {
  return /^ae-solo-[0-9a-f]{8}$/.test(networkId) || networkId === DEV_SOLO_NETWORK_ID;
}

/**
 * Does this node's config truthfully declare a private chain? `soloNetwork`
 * counts only with no peers configured AND on a network id that only a
 * private chain gets. A real network's first node often has no seed nodes
 * (the others dial it); if its config was copied from a dev:solo one, the
 * flag would otherwise make the node call deleting its signing record safe,
 * and a deleted record there means signing a second, different vote for a
 * height it already voted on, which costs its whole stake. In that case the
 * flag is ignored and `warn` says so.
 */
export function declaredSoloNetwork(
  config: Pick<AENodeConfig, 'soloNetwork' | 'seedNodes'>,
  networkId: string,
  warn: (message: string) => void,
): boolean {
  if (config.soloNetwork !== true || (config.seedNodes?.length ?? 0) > 0) return false;
  if (isSoloNetworkId(networkId)) return true;
  warn(
    `IGNORING "soloNetwork": true in the config: this node runs network "${networkId}", which is not a private ` +
      `chain made on this computer (those are named ae-solo-... or ${DEV_SOLO_NETWORK_ID}). Other computers may ` +
      'hold this chain, so the node treats its signing record as if they do. Remove "soloNetwork" from the ' +
      'config file to silence this.',
  );
  return false;
}

export interface SoloNetwork {
  /** Folder holding genesis.json and keys/. */
  dir: string;
  genesisPath: string;
  keystorePath: string;
  /** The validator's account id; also this node's id. */
  accountId: string;
  networkId: string;
  /** True when this call created the network. */
  created: boolean;
}

/** Earned points and stake the solo validator starts with (display units). */
const SOLO_INITIAL_EARNED = 5000;
const SOLO_STAKE = 1000;

/**
 * Starting params for a network of a handful of people. The defaults assume
 * a crowd: a 3-miner verification panel and 11 miners before a jury, which a
 * two-person test can never reach, so nobody could ever be verified. These go
 * in the genesis file (so they are chain state every node agrees on), and
 * several sit below their governance floor on purpose: the floor limits later
 * on-chain changes, not where a network starts. Used by the solo network and
 * by `genesis:init --small-network`.
 */
export const SMALL_NETWORK_PARAMS: Readonly<Record<string, unknown>> = Object.freeze({
  'court.jury_size': 1,
  'mining.panel_size': 1,
  'mining.min_miners_for_jury': 1,
});

function readSoloNetwork(dir: string): SoloNetwork {
  const genesisPath = join(dir, 'genesis.json');
  const keysDir = join(dir, 'keys');
  const keystores = existsSync(keysDir) ? readdirSync(keysDir).filter((f) => f.endsWith('.json')) : [];
  if (keystores.length !== 1) {
    throw new Error(
      `The private network in ${dir} should hold exactly one validator keystore in keys/, found ${keystores.length}. ` +
        'Stop the node, delete that folder and its database, and start again to make a new one.',
    );
  }
  const keystorePath = join(keysDir, keystores[0]);
  const keystore = JSON.parse(readFileSync(keystorePath, 'utf8')) as { accountId?: unknown };
  let spec;
  try {
    spec = loadGenesisSpec(genesisPath);
  } catch (err) {
    // Most likely a genesis file made by an older version (it listed only
    // the settings that differ from the defaults; a genesis file now carries
    // every setting).
    throw new Error(
      `The private network in ${dir} cannot be loaded: ${err instanceof Error ? err.message : String(err)} ` +
        'Stop the node, delete that folder and its database, and start again to make a new one.',
    );
  }
  const accountId = String(keystore.accountId ?? '');
  const validators = spec.accounts.filter((a) => a.validator);
  if (validators.length !== 1 || deriveAccountId(validators[0].publicKey) !== accountId) {
    throw new Error(
      `The keystore in ${keysDir} is not the single validator of ${genesisPath}. ` +
        'Stop the node, delete that folder and its database, and start again to make a new one.',
    );
  }
  return { dir, genesisPath, keystorePath, accountId, networkId: spec.networkId, created: false };
}

/**
 * Return the private network in `dir`, creating it on first use.
 *
 * Creation writes into a temporary sibling folder and renames it into place,
 * so a crash part way through never leaves a genesis file without its key
 * (or the reverse) for the next start to trip over.
 */
export function ensureSoloNetwork(dir: string): SoloNetwork {
  const target = resolve(dir);
  if (existsSync(join(target, 'genesis.json'))) return readSoloNetwork(target);
  if (existsSync(target) && readdirSync(target).length > 0) {
    throw new Error(
      `${target} exists but has no genesis.json. Move or delete it so a new private network can be created there.`,
    );
  }

  const set = buildGenesisSet({
    networkId: `ae-solo-${randomBytes(4).toString('hex')}`,
    validatorCount: 1,
    names: ['solo-validator'],
    initialEarnedDisplay: SOLO_INITIAL_EARNED,
    stakeDisplay: SOLO_STAKE,
    protocolParams: { ...SMALL_NETWORK_PARAMS },
  });
  mkdirSync(dirname(target), { recursive: true });
  const staging = `${target}.tmp-${randomBytes(4).toString('hex')}`;
  try {
    writeGenesisSet(staging, set);
    if (existsSync(target)) rmSync(target, { recursive: true, force: true }); // empty, checked above
    renameSync(staging, target);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  return { ...readSoloNetwork(target), created: true };
}

/**
 * The network id bound to an existing database, '' if it holds a chain whose
 * id was never recorded, or null if there is no database or no chain in it.
 * Opened read-only; never creates or changes anything.
 */
function existingChainNetworkId(dbPath: string): string | null {
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasBlocks = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'blocks'")
      .get();
    if (!hasBlocks) return null;
    const genesis = db.prepare('SELECT 1 AS ok FROM blocks WHERE number = 0').get();
    if (!genesis) return null;
    const hasMeta = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'chain_meta'")
      .get();
    if (!hasMeta) return '';
    const row = db.prepare("SELECT value FROM chain_meta WHERE key = 'network_id'").get() as
      | { value: string }
      | undefined;
    return row?.value ?? '';
  } finally {
    db.close();
  }
}

/**
 * Fill in a node config that names no network, so it runs the private solo
 * chain. Leaves a config with a genesis file untouched and returns null.
 *
 * Only the command-line entry point calls this. Code that builds an
 * AENodeRunner directly (tests, embedders) passes its own genesis file.
 */
export function applySoloNetworkDefaults(config: AENodeConfig): SoloNetwork | null {
  if (config.genesisConfigPath) return null;
  // An in-memory database is gone when the process exits, so its network
  // files go to a throwaway folder rather than the current directory.
  const dir =
    config.dbPath === ':memory:'
      ? join(tmpdir(), `ae-solo-${randomBytes(6).toString('hex')}`)
      : join(dirname(resolve(config.dbPath)), 'solo-network');
  // A database that already holds a chain, with no solo-network folder beside
  // it, belongs to some other network: the operator most likely forgot the
  // genesis file. Making a solo network here would only lead to "genesis
  // mismatch, delete the database", which is the wrong advice.
  if (config.dbPath !== ':memory:' && !existsSync(dir)) {
    const existing = existingChainNetworkId(config.dbPath);
    if (existing !== null) {
      throw new Error(
        `The database at ${config.dbPath} already holds a chain` +
          (existing ? ` (network "${existing}")` : '') +
          ', but no genesis file was given. Set AE_GENESIS_CONFIG_PATH (or genesisConfigPath in the ' +
          "config file) to that network's genesis.json. Nothing was changed.",
      );
    }
  }
  const solo = ensureSoloNetwork(dir);
  // The private chain's database is gone (deleted to start over) but its
  // network folder is not: the validator's signing record next to the key
  // still says it signed up to the old height, and a one-validator chain
  // restarted from block 0 would never sign again (runner.ts refuses to start
  // on that). Nobody else ever held this chain, so the record protects
  // nothing now: forget it with the database, and the block kept next to it.
  if (config.dbPath !== ':memory:' && !existsSync(config.dbPath)) {
    for (const f of [
      ...FileSignerStateStore.filesFor(`${solo.keystorePath}.last-signed`),
      ...FileLockedBlockStore.filesFor(`${solo.keystorePath}.locked-block`),
    ]) {
      if (existsSync(f)) rmSync(f, { force: true });
    }
  }
  config.genesisConfigPath = solo.genesisPath;
  config.nodeKeyPath = solo.keystorePath;
  config.bftLocalAccountId = solo.accountId;
  config.nodeId = solo.accountId;
  // A private chain has nobody to dial, and nobody else holds it.
  config.seedNodes = [];
  config.soloNetwork = true;
  return solo;
}
