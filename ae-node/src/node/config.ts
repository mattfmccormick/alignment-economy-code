import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeApiPublicUrl } from '../verification/evidence-host.js';


export interface AENodeConfig {
  // Node identity
  nodeId: string;

  // Network
  apiPort: number;
  p2pPort: number;
  /**
   * Which network interface the HTTP API listens on. Default '127.0.0.1': only
   * programs on this computer (the wallet, the miner, scripts) can reach it.
   * An operator who wants other machines on the LAN or the internet to reach
   * the API (for example so joining validators can POST their registration
   * here, or a hosted wallet behind a reverse proxy) sets '0.0.0.0'
   * (env AE_API_HOST=0.0.0.0). Separate from p2pHost: peers talk over the P2P
   * port, not the API, so a validator does not need its API exposed to peer.
   */
  apiHost: string;
  /**
   * Interface the P2P port listens on. '0.0.0.0' (the default) means every
   * interface, IPv4 and IPv6; set an address to listen on that one only.
   */
  p2pHost: string;
  /**
   * Browser origins allowed to call the API (CORS). Requests that carry an
   * Origin header not on this list are refused with 403. Requests with no
   * Origin header (curl, scripts, node-to-node) are unaffected. Default:
   * DEFAULT_CORS_ORIGINS below. Env AE_CORS_ORIGINS takes a comma-separated
   * list and REPLACES the default. '*' allows every origin (only sensible for a
   * public read-only node, since signed requests still need the user's key).
   * "null" and "file://" are never allowed by this list; see api/origin-policy.ts.
   */
  corsOrigins: string[];
  /**
   * The path a reverse proxy serves the API under, in front of /api/v1 (for
   * example "/ae" for https://example.org/ae/api/v1). Signed requests may then
   * cover the public path as well as the one this node sees. Env
   * AE_API_PUBLIC_PATH_PREFIX. Unset when there is no such proxy.
   */
  apiPublicPathPrefix?: string;
  /** Express trust-proxy setting for a node behind a reverse proxy (env AE_TRUST_PROXY). See CreateAppOptions.trustProxy. */
  trustProxy?: string;
  /**
   * The address other computers use to reach this node's API, in front of
   * /api/v1 (for example "https://node.example.org" or
   * "https://example.org/ae"). Env AE_API_PUBLIC_URL. A verification request
   * names it as the host of the applicant's photos and video, so miners on
   * other nodes know where to fetch them. Required on a multi-validator network
   * before this node accepts evidence uploads; a one-validator network falls
   * back to the local address. Checked at startup.
   */
  apiPublicUrl?: string;

  // Database
  dbPath: string;

  /**
   * Where this node keeps evidence files (applicants' photos and video) it
   * hosts for verification reviews: a SQLite file of its own, never the
   * database above. Default: next to it, "<name>-evidence.db". Put it on
   * another disk if you like. Env AE_EVIDENCE_DB_PATH.
   */
  evidenceDbPath?: string;
  /**
   * Most megabytes of evidence files this node stores; past it, uploads are
   * refused with a plain message. Default 2048 (2 GB). Env AE_EVIDENCE_QUOTA_MB.
   */
  evidenceQuotaMb?: number;

  // P2P node identity (Ed25519 keypair). Defaults to node-key.json next to the DB.
  nodeKeyPath?: string;

  /**
   * Path to a JSON GenesisSpec (see src/node/genesis-config.ts). When set
   * AND the local DB has no genesis block yet, the runner applies the
   * spec to seed the deterministic genesis state shared across operators.
   *
   * Every node runs BFT consensus, and a chain is defined by its genesis
   * file. The runner refuses an empty database with no spec. The
   * command-line node (cli.ts) fills this in when it is unset, by creating a
   * private one-validator network next to the database (solo-network.ts), so
   * "start a node with no settings" still gives a working chain.
   */
  genesisConfigPath?: string;

  /**
   * Only for a genesis file that continues a stopped chain
   * (docs/recover-a-stopped-chain.md): this operator's own database of the
   * stopped chain. On first start the node checks the file against it and
   * refuses to start unless the file continues exactly that chain (same
   * network, newest block, block hash, state and validators, minus the ones
   * dropped). Opened read-only, never changed. Env AE_PREVIOUS_CHAIN_DB_PATH.
   */
  previousChainDbPath?: string;

  /**
   * Only for a genesis file that continues a stopped chain, on a node that has
   * no database of that chain (it never ran it, or lost it): start from the
   * file without checking it against one, trusting it like any genesis file.
   * Compare the spec hash with the other operators first. Env
   * AE_TRUST_CONTINUATION_FILE=1.
   */
  trustContinuationFile?: boolean;

  /**
   * The account this computer is expected to keep the record for. Optional, and
   * only checked: the node warns when the chain has another computer enrolled
   * for it. Which computers vote, and for whom, is on the chain
   * (core/consensus/seats.ts); a computer is enrolled from Mining in the
   * wallet on it (or by `npm run validator:register` on a computer with no screen).
   */
  bftLocalAccountId?: string;

  /**
   * Session 54: delay BFT first round start by this many ms after the
   * runner finishes startup. Lets peer connections settle before round
   * 0 fires, preventing the early-startup desync where one runner
   * races through round 0 alone (broadcasting to zero peers) while
   * the other is still connecting. Without the delay,
   * RoundController's drop-on-round-mismatch leaves the validators
   * permanently out of sync.
   *
   * Default 3000ms (runner.ts), generous enough for local and LAN
   * deployments; a WAN network may want longer. Set 0 if peers are
   * guaranteed to be connected before BFT starts (rare).
   */
  bftStartupDelayMs?: number;

  /**
   * This chain is private to this one computer: no other computer runs it,
   * now or ever. Set for the node's own one-validator chain (no genesis file;
   * solo-network.ts) and by `npm run dev:solo`; config file key "soloNetwork".
   * It changes one thing: when the validator's signing record is ahead of a
   * reset database, the node may say deleting the record is safe
   * (signer-state.ts signerRecordAheadOfChain). It counts only with no peers
   * configured and on a network id only a private chain gets (ae-solo-...,
   * ae-devnet-solo; solo-network.ts declaredSoloNetwork); elsewhere the node
   * warns and ignores it. Never set it for a chain other computers hold.
   */
  soloNetwork?: boolean;

  // P2P
  seedNodes: Array<{ host: string; port: number }>;
  maxPeers: number;

  // Block production
  /**
   * Minimum gap between blocks, in ms. Default 10s.
   *
   * It once paced only the retired single-authority producer, so a BFT chain
   * ignored it entirely and produced blocks as fast as rounds completed — about every 2.7 seconds, whether or not anything
   * had happened. A real chain reached 30,932 blocks carrying 4 transactions.
   *
   * That is a joinability problem more than a disk one: a new node replays every
   * block, so if sync is slower than production, a node that falls behind can
   * never catch up, and the threshold tightens as the chain grows.
   *
   * EVERY VALIDATOR ON A NETWORK MUST USE THE SAME VALUE — see
   * BftDriverConfig.blockIntervalMs for why mismatched pacing desynchronises
   * rounds.
   */
  blockIntervalMs: number;


  // Logging
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

/**
 * Browser origins the API answers by default: the Vite dev servers for the
 * wallet (5173) and the block explorer (5175), plus 5174, where the separate
 * miner app ran before it became part of the wallet, under both spellings of
 * this computer's address.
 *
 * The packaged desktop apps load their pages from file://, which browsers
 * report as the origin "null". That is deliberately NOT a default, because a
 * sandboxed iframe on any web page also reports "null", and allowing it
 * everywhere would let any site the user visits drive their local node. The
 * desktop apps instead pass a per-launch token (AE_DESKTOP_ORIGIN_TOKEN) to the
 * node they start and send it from their own window (api/origin-policy.ts).
 */
export const DEFAULT_CORS_ORIGINS: readonly string[] = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://localhost:5175',
  'http://127.0.0.1:5175',
];

/** Parse a comma-separated origin list ("a,b, c"), dropping blanks. */
export function parseCorsOrigins(str: string): string[] {
  return str
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Database used when no genesis file is configured: the private solo chain.
 * Deliberately NOT the multi-operator default below, so starting a node with
 * no settings can never open (and write into) a real network's database that
 * happens to sit at ./data/ae-node.db.
 */
export const DEFAULT_SOLO_DB_PATH = './data/solo/ae-node.db';

export const DEFAULT_CONFIG: AENodeConfig = {
  nodeId: '',
  apiPort: 3000,
  p2pPort: 9000,
  // Local only by default. See the apiHost comment on AENodeConfig.
  apiHost: '127.0.0.1',
  p2pHost: '0.0.0.0',
  corsOrigins: [...DEFAULT_CORS_ORIGINS],
  dbPath: './data/ae-node.db',
  seedNodes: [],
  maxPeers: 20,
  blockIntervalMs: 10_000,
  logLevel: 'info',
};

/** A positive number from an env string or a config value, else undefined. */
function positiveNumber(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * A text setting from the environment or the config file, or undefined when
 * it is missing or blank. A blank value used to count as set (`??` only skips
 * a missing one): AE_EVIDENCE_DB_PATH="" opened SQLite's nameless temporary
 * database, so evidence files vanished at every restart; AE_DB_PATH="" did
 * the same to the chain; AE_API_HOST="" made the API listen on every network
 * interface instead of 127.0.0.1. Now a blank path, id, host or log level
 * reads as not set, and the default applies.
 */
function textSetting(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** Parse seed nodes from comma-separated string: "host1:port1,host2:port2" */
function parseSeedNodes(str: string): Array<{ host: string; port: number }> {
  if (!str.trim()) return [];
  return str.split(',').map((s) => {
    const [host, portStr] = s.trim().split(':');
    return { host, port: parseInt(portStr, 10) };
  });
}

/** Load config from environment variables, config file, or defaults */
export function loadConfig(configPath?: string): AENodeConfig {
  let fileConfig: Partial<AENodeConfig> = {};

  // Try loading config file
  const path = textSetting(configPath) ?? textSetting(process.env.AE_CONFIG_FILE);
  if (path && existsSync(path)) {
    const raw = readFileSync(resolve(path), 'utf-8');
    fileConfig = JSON.parse(raw);
  }

  // Settings that named the retired single-authority mode. Refuse them loudly
  // instead of ignoring them: an operator who asked for "authority" or
  // "receipt" expects behaviour this node no longer has.
  const legacy = fileConfig as Record<string, unknown>;
  const consensusMode = process.env.AE_CONSENSUS_MODE ?? legacy.consensusMode;
  if (consensusMode !== undefined && consensusMode !== 'bft') {
    throw new Error(
      `consensusMode "${String(consensusMode)}" is no longer supported. The single-authority mode was removed ` +
        '(December 2026): every node runs BFT consensus. Remove consensusMode / AE_CONSENSUS_MODE. ' +
        'With no genesis file the node starts its own private one-validator chain.',
    );
  }
  // Transactions always take effect when the block carrying them commits.
  // Applying them on receipt let two conflicting spends sent to two
  // validators each be accepted, and the nodes then disagreed.
  const executionMode = process.env.AE_EXECUTION_MODE ?? legacy.executionMode;
  if (executionMode !== undefined && executionMode !== 'commit') {
    throw new Error(
      `executionMode "${String(executionMode)}" is no longer supported. Transactions take effect when the ` +
        'block carrying them commits. Remove executionMode / AE_EXECUTION_MODE.',
    );
  }
  for (const key of ['authorityNodeId', 'authorityPublicKey', 'dayCycleIntervalMs']) {
    delete legacy[key];
  }
  delete legacy.consensusMode;
  delete legacy.executionMode;

  const env = (name: string): string | undefined => textSetting(process.env[name]);
  const file = (key: keyof AENodeConfig): string | undefined => textSetting(fileConfig[key]);
  const genesisConfigPath = env('AE_GENESIS_CONFIG_PATH') ?? file('genesisConfigPath');

  // Environment variables override file config
  const config: AENodeConfig = {
    ...DEFAULT_CONFIG,
    ...fileConfig,
    nodeId: env('AE_NODE_ID') ?? file('nodeId') ?? DEFAULT_CONFIG.nodeId,
    apiPort: (parseInt(process.env.AE_API_PORT ?? '', 10) || 0) || (fileConfig.apiPort ?? DEFAULT_CONFIG.apiPort),
    p2pPort: (parseInt(process.env.AE_P2P_PORT ?? '', 10) || 0) || (fileConfig.p2pPort ?? DEFAULT_CONFIG.p2pPort),
    apiHost: env('AE_API_HOST') ?? file('apiHost') ?? DEFAULT_CONFIG.apiHost,
    p2pHost: env('AE_P2P_HOST') ?? file('p2pHost') ?? DEFAULT_CONFIG.p2pHost,
    corsOrigins: process.env.AE_CORS_ORIGINS !== undefined
      ? parseCorsOrigins(process.env.AE_CORS_ORIGINS)
      : (Array.isArray(fileConfig.corsOrigins) ? fileConfig.corsOrigins : DEFAULT_CONFIG.corsOrigins),
    apiPublicPathPrefix: process.env.AE_API_PUBLIC_PATH_PREFIX ?? fileConfig.apiPublicPathPrefix,
    trustProxy: process.env.AE_TRUST_PROXY ?? fileConfig.trustProxy,
    apiPublicUrl: normalizeApiPublicUrl(process.env.AE_API_PUBLIC_URL ?? fileConfig.apiPublicUrl),
    dbPath:
      env('AE_DB_PATH') ??
      file('dbPath') ??
      (genesisConfigPath ? DEFAULT_CONFIG.dbPath : DEFAULT_SOLO_DB_PATH),
    nodeKeyPath: env('AE_NODE_KEY_PATH') ?? file('nodeKeyPath'),
    evidenceDbPath: env('AE_EVIDENCE_DB_PATH') ?? file('evidenceDbPath'),
    evidenceQuotaMb: positiveNumber(process.env.AE_EVIDENCE_QUOTA_MB) ?? positiveNumber(fileConfig.evidenceQuotaMb),
    genesisConfigPath,
    previousChainDbPath: env('AE_PREVIOUS_CHAIN_DB_PATH') ?? file('previousChainDbPath'),
    trustContinuationFile:
      process.env.AE_TRUST_CONTINUATION_FILE !== undefined
        ? ['1', 'true', 'yes'].includes(process.env.AE_TRUST_CONTINUATION_FILE.trim().toLowerCase())
        : fileConfig.trustContinuationFile === true,
    bftLocalAccountId: env('AE_BFT_LOCAL_ACCOUNT_ID') ?? file('bftLocalAccountId'),
    bftStartupDelayMs: process.env.AE_BFT_STARTUP_DELAY_MS
      ? parseInt(process.env.AE_BFT_STARTUP_DELAY_MS, 10)
      : fileConfig.bftStartupDelayMs,
    seedNodes: process.env.AE_SEED_NODES
      ? parseSeedNodes(process.env.AE_SEED_NODES)
      : (fileConfig.seedNodes ?? DEFAULT_CONFIG.seedNodes),
    maxPeers: (parseInt(process.env.AE_MAX_PEERS ?? '', 10) || 0) || (fileConfig.maxPeers ?? DEFAULT_CONFIG.maxPeers),
    blockIntervalMs: (parseInt(process.env.AE_BLOCK_INTERVAL_MS ?? '', 10) || 0) || (fileConfig.blockIntervalMs ?? DEFAULT_CONFIG.blockIntervalMs),
    logLevel: ((env('AE_LOG_LEVEL') ?? file('logLevel')) as AENodeConfig['logLevel'] | undefined) ?? DEFAULT_CONFIG.logLevel,
  };

  return config;
}
