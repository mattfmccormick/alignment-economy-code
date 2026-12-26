import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { initializeSchema } from '../db/schema.js';
import { getLatestBlock, getBlock } from '../core/block.js';
import type { Block } from '../core/types.js';
import {
  loadGenesisSpec,
  applyGenesisSpec,
  genesisSpecHash,
  genesisBlockHash,
  type GenesisSpec,
} from './genesis-config.js';
import { resumeCycle, getCycleState, isInterruptedCyclePhase } from '../core/day-cycle.js';
import { startServer } from '../api/server.js';
import { humanOperationsForBlock, pruneHumanQueue } from '../human/queue.js';
import type { HumanOperation } from '../human/operations.js';
import type { ChainActivity } from '../api/chain-progress.js';
import { NODE_VERSION, bindNetworkId, isOutdatedVersion, readStoredNetworkId } from '../core/network-id.js';
import {
  pruneStandingQueue,
  standingLaneOpen,
  standingOperationsForBlock,
  standingPaymentsOfBlock,
  type StandingReadiness,
} from '../core/standing-order.js';
import { LATEST_RULES_UPGRADE, runsRules, upgradeReadiness, type UpgradeReadiness } from '../core/rules-upgrade.js';
import { AENode } from '../network/node.js';
import { loadOrCreateNodeIdentity, type NodeIdentity } from '../network/node-identity.js';
import { type IncomingBlockPayload } from '../network/block-validator.js';
import { runTransaction } from '../db/connection.js';
import { seatsOnDuty } from '../core/consensus/seats.js';
import { SqliteValidatorSet } from '../core/consensus/SqliteValidatorSet.js';
import { BftBlockProducer } from '../core/consensus/BftBlockProducer.js';
import { chainDomainFor } from '../core/consensus/chain-domain.js';
import {
  FileSignerStateStore,
  SignerGuard,
  signerRecordAheadOfChain,
} from '../core/consensus/signer-state.js';
import { FileLockedBlockStore } from '../core/consensus/locked-block-store.js';
import { declaredSoloNetwork } from './solo-network.js';
import {
  drainValidatorChanges,
  removeAppliedValidatorChanges,
} from '../core/consensus/validator-change.js';
import {
  drainAccountRegistrations,
  maintainAccountRegistrationQueue,
  removeAppliedAccountRegistrations,
} from '../core/account-registration.js';
import {
  drainParamChanges,
  removeAppliedParamChanges,
} from '../core/consensus/param-change.js';
import {
  drainEvidence,
  removeAppliedEvidence,
  evidenceAdmissionProblem,
  enqueueEvidence,
  type EquivocationEvidence,
} from '../core/consensus/equivocation-evidence.js';
import type { IValidatorSet, ValidatorInfo } from '../core/consensus/IValidatorSet.js';
import { eventBus } from '../api/websocket.js';
import { StateRootMismatchError } from '../core/state-root.js';
import { applySyncedBlock } from './sync-apply.js';
import {
  drainVouchOperations,
  removeAppliedVouchOperations,
} from '../verification/vouch-operation.js';
import {
  drainMinerOperations,
  removeAppliedMinerOperations,
} from '../mining/miner-operation.js';
import {
  drainPanelOperations,
  maintainPanelOperationQueue,
  removeAppliedPanelOperations,
} from '../verification/panel-operation.js';
import {
  drainTaggingOperations,
  removeAppliedTaggingOperations,
} from '../tagging/tagging-operation.js';
import { removeAppliedCourtOperations } from '../court/court-operation.js';
import { courtNotices, selectCourtOperationsForBlock } from '../court/admission.js';
import { logger, setLogLevel } from './logger.js';
import {
  EVIDENCE_DEFAULT_QUOTA_BYTES,
  EvidenceStore,
  evidenceDbPathFor,
  useEvidenceStore,
} from '../verification/evidence-files.js';
import type { AENodeConfig } from './config.js';
import { SeatDuty, SIGN_OFF_TIMEOUT_MS, fallenBehind, type SignOffResult } from './seat-duty.js';

/** How often every node re-checks its account registration queue. */
const REGISTRATION_QUEUE_CHECK_MS = 60_000;

/** How often the node notes the time (noteTime), and the gap that means the computer was asleep. */
const CLOCK_CHECK_MS = 5_000;
const ASLEEP_AFTER_SEC = 30;

/** How long to sign off when the window was closed: less than the five seconds Windows gives. */
const WINDOW_CLOSED_TIMEOUT_MS = 4_000;

const SIGNED_OFF: Record<SignOffResult, string> = {
  off: 'The network carries on without this computer. It goes back on duty by itself when you start it again.',
  'not-on-duty': 'This computer was not on duty, so nothing depends on it.',
  'only-one': 'This is the only computer keeping the record, so the network pauses until it is back.',
  alone: 'This computer is not connected to any other, so it could not say that it is leaving.',
  timeout: 'No other computer took over in time. If this was the only one keeping the record, the network pauses until it is back.',
};

export class AENodeRunner {
  private config: AENodeConfig;
  private db!: DatabaseSync;
  /** This node's evidence files, in a database of their own (verification/evidence-files.ts). */
  private evidenceStore: EvidenceStore | null = null;
  private p2pNode!: AENode;
  private nodeIdentity!: NodeIdentity;
  /** Where the node key lives; the validator's signing record sits next to it. */
  private nodeKeyPath = '';
  /** The double-sign guard for this computer's key. */
  private signerGuard: SignerGuard | undefined;
  /** Puts this computer on duty and takes it off (seat-duty.ts). */
  private seatDuty: SeatDuty | null = null;
  /** Set once a shutdown was asked for (registerSignalHandlers). */
  private shuttingDown = false;
  private apiServer: ReturnType<typeof startServer> | null = null;
  /** Validator-set view, constructed once in startP2P. */
  private bftValidatorSet: IValidatorSet | null = null;
  /** BFT block producer: drives rounds, votes (when a validator), commits. */
  private bftBlockProducer: BftBlockProducer | null = null;
  /**
   * Human-readable network identifier captured from the loaded GenesisSpec.
   * Threaded into the P2P handshake so peers can refuse to talk across
   * networks. 'ae-legacy-dev' only for a database that was seeded by hand
   * (tests) and never stored an id.
   */
  private networkId: string = 'ae-legacy-dev';
  /**
   * Set when consensus fail-stops because a certified block could not be
   * applied locally (see BftDriverConfig.onApplyFailed). Non-null means this
   * node has permanently stopped participating and needs operator attention;
   * it is surfaced on the health endpoint so the condition is queryable rather
   * than log-only. Never cleared at runtime — the node must be restarted after
   * the underlying state disagreement is fixed.
   */
  private consensusHalt:
    | { height: number; blockHash: string; reason: string; at: number }
    | null = null;
  /**
   * Set when catch-up sync refused a block because its parent state root did
   * not match this node's replay (node/sync-apply.ts). Like consensusHalt it is
   * never cleared at runtime: sync stops trying until the node is rebuilt.
   */
  private syncStoppedForStateRoot = false;
  /** Unix seconds at which this node last committed a new block: for chainActivity. */
  private lastBlockSeenAt: number | null = null;
  /** What noteTime last saw, in Unix seconds: the time, since when the computer is awake, and when the chain last grew. */
  private readonly clock = { at: 0, awakeSince: 0, height: -1, grewAt: 0 };
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  /** The once-a-minute re-check of the registration and panel queues (checkLocalQueues). */
  private registrationQueueTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Null when consensus is healthy (or not in BFT mode). Non-null means the
   * node has fail-stopped and is no longer voting or producing.
   */
  getConsensusHalt(): { height: number; blockHash: string; reason: string; at: number } | null {
    return this.consensusHalt;
  }

  constructor(config: AENodeConfig) {
    this.config = config;
    setLogLevel(config.logLevel);
  }

  /** Full node startup sequence */
  start(): void {
    logger.info('node', '========================================');
    logger.info('node', 'Alignment Economy Node starting...');
    logger.info('node', `Node ID: ${this.config.nodeId}`);
    logger.info('node', '========================================');

    // 1. Initialize database
    this.initDatabase();

    // 2. Load (or generate on first boot) the long-lived P2P node identity
    this.loadNodeIdentity();

    // 2b. What this validator key last signed. Read before anything listens,
    // so a record this node can never get past stops it here with a plain
    // message (openSignerGuard).
    this.signerGuard = this.openSignerGuard();

    // 3. Resume any interrupted cycle
    this.resumeIfNeeded();

    // 4. Start API server
    this.startApiServer();

    // 5. Start P2P network
    this.startP2P();

    // 6. Start the BFT consensus loop
    this.startBftBlockProducer();

    // 6b. Go on duty once caught up, if a miner registered on this computer.
    this.startSeatDuty();
    this.checkConfiguredAccount();

    // 7. Re-check the account registration and panel queues once a minute, so
    // nothing waits in them forever (a node that never proposes never drains
    // them) and what validators missed is offered again (checkLocalQueues).
    this.registrationQueueTimer = setInterval(() => this.checkLocalQueues(), REGISTRATION_QUEUE_CHECK_MS);
    this.registrationQueueTimer.unref?.();
    this.noteTime();
    this.clockTimer = setInterval(() => this.noteTime(), CLOCK_CHECK_MS);
    this.clockTimer.unref?.();

    // The day cycle needs no timer: it runs when a committed block crosses
    // 08:59 UTC, identically on every node (applyChainDayCycle).
    logger.info('cycle', 'Day cycle is chain-driven: it runs when a committed block crosses 08:59 UTC');

    // 8. Register signal handlers
    this.registerSignalHandlers();

    logger.info('node', 'Node fully started');
  }

  private initDatabase(): void {
    const dir = dirname(this.config.dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      logger.info('db', `Created data directory: ${dir}`);
    }

    this.db = new DatabaseSync(this.config.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    initializeSchema(this.db);
    // Evidence files live in their own database, never this one, so a full
    // evidence disk can refuse uploads but never stop block apply.
    const quotaBytes = this.config.evidenceQuotaMb
      ? Math.floor(this.config.evidenceQuotaMb * 1024 * 1024)
      : EVIDENCE_DEFAULT_QUOTA_BYTES;
    this.evidenceStore =
      this.config.dbPath === ':memory:' && !this.config.evidenceDbPath
        ? EvidenceStore.inMemory(quotaBytes)
        : // A blank path counts as unset (|| not ??): SQLite opens "" as a
          // nameless temporary database, gone at every restart.
          EvidenceStore.openFile(this.config.evidenceDbPath?.trim() || evidenceDbPathFor(this.config.dbPath), quotaBytes);
    useEvidenceStore(this.db, this.evidenceStore);
    // No param seeding here: a network's params come from its genesis file
    // (applyGenesisSpec, below) and change only through approved on-chain
    // changes. A key with no row reads as its default.

    // Ensure genesis block exists. Three paths:
    //   1. Genesis already in DB → no-op (any prior boot already applied
    //      the spec).
    //   2. genesisConfigPath set → load + apply the shared spec. Every node
    //      loads the SAME spec and ends up with byte-identical genesis state.
    //   3. No spec and an empty database → refuse. A BFT chain without a
    //      genesis spec has no validators and could never make a block. The
    //      command-line node never gets here: it creates a private
    //      one-validator spec first (solo-network.ts).
    if (!getLatestBlock(this.db)) {
      if (this.config.genesisConfigPath) {
        const spec = loadGenesisSpec(this.config.genesisConfigPath);
        this.networkId = spec.networkId;
        const { genesis, trusted } = this.applyGenesis(spec);
        logger.info(
          'db',
          `Applied genesis spec from ${this.config.genesisConfigPath}: ` +
            `network=${spec.networkId}, ` +
            (spec.continuation
              ? `continuing ${spec.continuation.previous.networkId} from block ${spec.continuation.previous.height} ` +
                `(${trusted}), ${spec.continuation.validators.length} validators, `
              : `${spec.accounts.length} accounts, ` +
                `${spec.accounts.filter((a) => a.validator).length} validators, `) +
            `genesisHash=${genesis.hash.slice(0, 16)}…, ` +
            `specHash=${genesisSpecHash(spec).slice(0, 16)}…`,
        );
      } else {
        throw new Error(
          `The database at ${this.config.dbPath} is empty and no genesis file is configured. ` +
            'Set AE_GENESIS_CONFIG_PATH to the network\'s genesis.json, or start the node from the ' +
            'command line with no network settings to get a private one-validator chain.',
        );
      }
    } else if (this.config.genesisConfigPath) {
      // DB already has a genesis block, but a spec is configured. Load the
      // spec so we know our networkId for the P2P handshake. (applyGenesisSpec
      // is a no-op when the genesis block already exists.)
      const spec = loadGenesisSpec(this.config.genesisConfigPath);
      this.networkId = spec.networkId;

      // Guard the sticky-legacy-genesis trap.
      //
      // The genesis branch above is gated on an empty DB. A node that booted
      // once WITHOUT a spec wrote a random-timestamp genesis block; pointing it
      // at a spec afterwards does not retro-apply anything, it only sets
      // networkId. The result is a node advertising the real network over a
      // legacy genesis hash, with none of the genesis accounts or validators.
      // It then fails every peer handshake on genesisHash and sits alone
      // forever, and the only message an operator sees is a generic mismatch
      // from the far end.
      //
      // Genesis is fully determined by the spec (its hash commits to the
      // timestamp, day and the whole spec), so recomputing it here is exact.
      // Refuse to start rather than run a node that can never peer.
      const block0 = getBlock(this.db, 0);
      if (block0) {
        const expectedHash = genesisBlockHash(spec);
        if (block0.hash !== expectedHash && spec.continuation &&
          readStoredNetworkId(this.db) === spec.continuation.previous.networkId) {
          // The operator pointed dbPath at the stopped chain's database. The
          // generic advice below (delete it) would destroy the trust anchor and
          // the old chain's history.
          throw new Error(
            `The database at ${this.config.dbPath} is the stopped chain's own database ` +
              `(network "${spec.continuation.previous.networkId}"), but ${this.config.genesisConfigPath} starts a ` +
              `new chain from it. Keep that database: set dbPath to a NEW file (for example ` +
              `./data/${spec.networkId}.db) and previousChainDbPath to ${this.config.dbPath}, then start again. ` +
              'Nothing was changed.',
          );
        }
        if (block0.hash !== expectedHash) {
          throw new Error(
            `Genesis mismatch: this database was created under a different genesis than ` +
              `${this.config.genesisConfigPath}.\n` +
              `  on disk:  ${block0.hash}\n` +
              `  expected: ${expectedHash}\n` +
              `The usual cause is booting once without AE_GENESIS_CONFIG_PATH, which writes a ` +
              `random-timestamp genesis. Setting the path afterwards does NOT retro-apply the ` +
              `spec's accounts or validators, and this node would fail every peer handshake on ` +
              `genesisHash while appearing healthy locally.\n` +
              `Fix: stop the node, delete ${this.config.dbPath} (and its -wal/-shm files), and ` +
              `start again with AE_GENESIS_CONFIG_PATH set. There is nothing worth keeping in a ` +
              `database on the wrong genesis.`,
          );
        }
      }
    }

    // Every signature this node verifies (transactions, signed requests) is
    // bound to this network id, so a signature made for one network is not
    // valid on another. Clients read it from GET /api/v1/status.
    //
    // The id is saved in the database on first boot. Restarting without the
    // genesis file used to fall back to 'ae-legacy-dev' and silently reject
    // every client signature; now the saved id wins when no spec is given, and
    // a spec that names a different network is refused (bindNetworkId).
    const storedNetworkId = readStoredNetworkId(this.db);
    if (storedNetworkId && !this.config.genesisConfigPath) this.networkId = storedNetworkId;
    bindNetworkId(this.db, this.networkId);

    const latest = getLatestBlock(this.db)!;
    logger.info('db', `Database initialized at block ${latest.number}`);
  }

  /**
   * Apply the genesis spec to the empty database. A continuation genesis is
   * first checked against this operator's own database of the stopped chain
   * (previousChainDbPath, opened read-only), unless the node explicitly trusts
   * the file (trustContinuationFile). Returns how the continuation was trusted,
   * for the log.
   */
  private applyGenesis(spec: GenesisSpec): { genesis: Block; trusted: string } {
    if (!spec.continuation) return { genesis: applyGenesisSpec(this.db, spec), trusted: '' };
    const oldPath = this.config.previousChainDbPath;
    if (oldPath) {
      if (!existsSync(oldPath)) {
        throw new Error(
          `previousChainDbPath is ${oldPath}, but there is no file there. It must name your database of the ` +
            `stopped chain (${spec.continuation.previous.networkId}), the file the node used before.`,
        );
      }
      if (resolve(oldPath) === resolve(this.config.dbPath)) {
        throw new Error('previousChainDbPath and dbPath name the same file. The new chain needs a new database file.');
      }
      const old = new DatabaseSync(oldPath, { readOnly: true });
      try {
        const genesis = applyGenesisSpec(this.db, spec, {
          continuation: { previousChainDb: old, previousChainDbPath: oldPath },
        });
        return { genesis, trusted: `state verified against ${oldPath}` };
      } finally {
        old.close();
      }
    }
    if (this.config.trustContinuationFile) {
      logger.warn(
        'db',
        'Starting from a continuation genesis WITHOUT checking it against a database of the stopped chain ' +
          '(trustContinuationFile). This is right only for a node that never ran the old chain; make sure your ' +
          'spec hash matches the other operators\'.',
      );
      return {
        genesis: applyGenesisSpec(this.db, spec, { continuation: { trustFile: true } }),
        trusted: 'file trusted, not checked against a database of the stopped chain',
      };
    }
    // applyGenesisSpec refuses with the plain message naming both settings.
    return { genesis: applyGenesisSpec(this.db, spec), trusted: '' };
  }

  private loadNodeIdentity(): void {
    const keyPath =
      this.config.nodeKeyPath?.trim() || join(dirname(this.config.dbPath), 'node-key.json');
    this.nodeIdentity = loadOrCreateNodeIdentity(keyPath);
    this.nodeKeyPath = keyPath;
    logger.info(
      'p2p',
      `Node identity loaded. publicKey=${this.nodeIdentity.publicKey.slice(0, 16)}…`,
    );
  }

  /**
   * The double-sign guard over this computer's signing record, kept next to
   * the key (not in the chain database: wiping the database to resync must not
   * forget it). It stops a restarted validator signing a second, different
   * vote for a round it already voted in, which bars its owner from duty for a
   * month. Every node opens one: any computer may come on duty while it runs
   * (core/consensus/seats.ts). The file names
   * must not end in .json: tools scan key folders for *.json key files.
   *
   * A record ahead of this database (it was deleted or replaced, the record
   * kept) stops a private one-validator chain for good, so that refuses to
   * start; anywhere else the node syncs past it and signs again
   * (signerRecordAheadOfChain). On every start the record is moved one round
   * past its newest good copy and rewritten before anything is signed
   * (SignerGuard), which also covers a copy that is damaged, cut off,
   * missing, out of sequence, or silently rolled back: exact, whatever this
   * database holds, and the node never waits on the others.
   */
  private openSignerGuard(): SignerGuard {
    const recordPath = `${this.nodeKeyPath}.last-signed`;
    const store = new FileSignerStateStore(recordPath, {
      chainDomain: chainDomainFor(this.db),
      publicKey: this.nodeIdentity.publicKey,
    });
    // Moves the record past the last save and rewrites it, or the node does
    // not start (SignerGuard's constructor).
    const guard = new SignerGuard(store);
    const headHeight = getLatestBlock(this.db)?.number ?? 0;
    // Private by the operator's word, with nobody to dial, on a network id
    // only a private chain gets: only then may the node call deleting its
    // record safe.
    const soloNetwork = declaredSoloNetwork(this.config, this.networkId, (m) => logger.warn('node', m));
    const active = new SqliteValidatorSet(this.db).listActive();
    const ahead = signerRecordAheadOfChain({
      lastHeight: guard.lastSignedHeight(),
      headHeight,
      onlyValidator: active.length === 1 && active[0].nodePublicKey === this.nodeIdentity.publicKey,
      soloNetwork,
      recordFiles: FileSignerStateStore.filesFor(recordPath),
    });
    if (ahead?.refuse) throw new Error(ahead.message);
    if (ahead) logger.warn('bft', ahead.message);
    return guard;
  }

  private resumeIfNeeded(): void {
    const state = getCycleState(this.db);
    // 'active', 'idle' and the blackout minute ('between_cycles') are resting
    // states; the next block carries the cycle on (see resumeCycle).
    if (isInterruptedCyclePhase(state.cyclePhase)) {
      logger.warn('cycle', `Resuming interrupted cycle from phase: ${state.cyclePhase}`);
      runTransaction(this.db, () => {
        resumeCycle(this.db, getLatestBlock(this.db)?.timestamp);
      });
      logger.info('cycle', 'Cycle resumed successfully');
    }
  }

  private startApiServer(): void {
    // A tx broadcaster so API-submitted txs gossip out and every validator
    // sees them. The lookup is deferred (closes over `this`) because
    // startApiServer runs BEFORE startP2P; this.p2pNode doesn't exist yet at
    // API-construction time.
    const txBroadcaster = (
      tx: Parameters<NonNullable<Parameters<typeof startServer>[2]>['txBroadcaster'] & {}>[0],
    ) => {
      // p2pNode is set by the time the API actually services a request
      this.p2pNode?.peerManager.broadcast('new_transaction', tx as unknown as Record<string, unknown>);
    };

    // Same deferred-lookup shape as txBroadcaster above. Gossips a pending
    // account registration so every node queues it and whichever validator
    // proposes next puts it in a block. Peers never create the row from this.
    const accountBroadcaster = (
      reg: Parameters<NonNullable<Parameters<typeof startServer>[2]>['accountBroadcaster'] & {}>[0],
    ) => {
      this.p2pNode?.broadcastAccount(reg);
    };

    this.apiServer = startServer(this.db, this.config.apiPort, {
      // Listen where the operator configured (default 127.0.0.1, this computer
      // only) and answer only the configured browser origins.
      host: this.config.apiHost,
      corsOrigins: this.config.corsOrigins,
      // The path prefix a reverse proxy adds in front of /api/v1, so a signed
      // request still verifies after the proxy rewrites the address.
      apiPublicPathPrefix: this.config.apiPublicPathPrefix,
      trustProxy: this.config.trustProxy,
      // Where miners on other nodes fetch evidence files this node holds. The
      // local address covers a one-validator chain, where the wallet, the
      // miner and the node share a computer.
      evidenceHost: {
        publicUrl: this.config.apiPublicUrl,
        localUrl: `http://127.0.0.1:${this.config.apiPort}`,
      },
      txBroadcaster,
      accountBroadcaster,
      validatorChangeBroadcaster: (change) => {
        this.p2pNode?.broadcastValidatorChange(change);
        this.bftBlockProducer?.hurry();
      },
      seat: {
        status: () => this.seatDuty?.status() ?? null,
        consent: (accountId) => {
          if (!this.seatDuty) throw new Error('This node is still starting');
          return this.seatDuty.consent(accountId);
        },
      },
      nodeIdentity: {
        // Whose computer this is, as the chain has it right now.
        accountId: () => this.localSeat()?.accountId ?? null,
        consensusMode: 'bft',
        blockIntervalMs: this.config.blockIntervalMs,
        // Deferred like getPeerCount: the producer starts after the API.
        proposing: () => this.bftBlockProducer?.proposingStatus() ?? null,
        chainActivity: () => this.chainActivity(),
        rules: () => this.rulesReadiness(),
      },
      // Deferred, same reason as txBroadcaster above: startApiServer runs before
      // startP2P, so this.p2pNode does not exist yet. Returns 0 until the P2P
      // layer is up, which is the honest answer during that window.
      getPeerCount: () => this.p2pNode?.peerManager.getPeerCount() ?? 0,
      vouchOpBroadcaster: (op) => this.p2pNode?.broadcastVouchOp(op as never),
      minerOpBroadcaster: (op) => this.p2pNode?.broadcastMinerOp(op as never),
      panelOpBroadcaster: (op) => this.p2pNode?.broadcastPanelOp(op as never),
      taggingOpBroadcaster: (op) => this.p2pNode?.broadcastTaggingOp(op as never),
      courtOpBroadcaster: (op) => this.p2pNode?.broadcastCourtOp(op),
      standingOrders: {
        broadcast: (op) => this.p2pNode?.broadcastStandingOp(op),
        readiness: () => this.standingReadiness(),
      },
      human: { broadcast: (op) => this.p2pNode?.broadcastHumanOp(op) },
      paramChangeBroadcaster: (change) => this.p2pNode?.broadcastParamChange(change),
    });
    logger.info('api', `API server listening on ${this.config.apiHost}:${this.config.apiPort}`);
  }

  private startP2P(): void {
    // The handshake genesisHash must be block 0's hash, NOT the chain head.
    // getLatestBlock() returns the head, which only equals genesis at height
    // 0 — so a node that had advanced (or, worse, restarted from disk with
    // blocks already on it) would advertise its head hash as the "genesis"
    // hash, and every peer would reject it with "genesis hash mismatch."
    // That made restart-rejoin impossible: a killed validator could never
    // get back onto its own network. Pin to block 0 so the network identity
    // is stable for the life of the chain.
    const genesisBlock = getBlock(this.db, 0);
    const genesisHash = genesisBlock?.hash ?? 'genesis';

    // The validator-set view. AENode + BftBlockProducer share the instance.
    const validatorSet = new SqliteValidatorSet(this.db);
    this.bftValidatorSet = validatorSet;

    this.p2pNode = new AENode(this.db, {
      nodeId: this.config.nodeId,
      genesisHash,
      networkId: this.networkId,
      p2pPort: this.config.p2pPort,
      p2pHost: this.config.p2pHost,
      seedNodes: this.config.seedNodes,
      maxPeers: this.config.maxPeers,
      identity: this.nodeIdentity,
      validatorSet,
      // Next to the database it belongs to. A private chain knows no other node.
      knownPeersPath:
        this.config.dbPath === ':memory:' || this.config.soloNetwork ? undefined : `${this.config.dbPath}.known-peers`,
    });

    // Block-apply handler, catch-up sync only.
    //
    // Live gossip is owned by BftBlockProducer (stash + onCommit). We install
    // only the SYNC-path handler here so a node that fell behind can still
    // catch up to the chain head when it connects to peers. Persisting on
    // live gossip would commit blocks BEFORE consensus finalized them.
    {
      this.p2pNode.chainSync.setSyncBlockApplyHandler((blockData) => {
        // A node stopped for a state-root mismatch stays stopped: retrying
        // every sync round would only repeat the refusal (and the log line).
        if (this.syncStoppedForStateRoot) return false;
        try {
          const payload = blockData as unknown as IncomingBlockPayload;
          // Checks the block's parent state root against this node's own
          // first, then applies it exactly as the live commit path does and
          // records this height's root (node/sync-apply.ts).
          const block = applySyncedBlock(this.db, payload, this.bftValidatorSet);
          this.p2pNode.consensus.notifyHeightAdvanced?.(block.number);
          // Tell API clients, as the live commit path does: the block is now
          // part of this node's chain.
          eventBus.emit('block:new', block);
          this.afterStandingOrders(block);
          // Move the consensus loop up to the new head, or a node that started
          // behind keeps running rounds for a height the network has left and
          // never votes again (BftBlockProducer.syncToChainHead).
          this.bftBlockProducer?.syncToChainHead();
          this.seatDuty?.tick();
          logger.info(
            'blocks',
            `Synced historical block ${block.number} (${(payload.transactions ?? []).length} txs replayed, ` +
              `${(payload.validatorChanges ?? []).length} validator changes applied)`,
          );
          return true;
        } catch (err) {
          if (err instanceof StateRootMismatchError) {
            // This node's replay disagrees with the chain the network built.
            // Stop taking part, the same way the live commit path fail-stops,
            // and make it queryable on the health endpoint.
            this.syncStoppedForStateRoot = true;
            const blockHash = String((blockData as { hash?: unknown }).hash ?? '');
            this.consensusHalt = {
              height: err.height,
              blockHash,
              reason: err.message,
              at: Math.floor(Date.now() / 1000),
            };
            this.bftBlockProducer?.stop();
            logger.error('blocks', `CONSENSUS HALTED: ${err.message}`);
            return false;
          }
          logger.error('blocks', 'Failed to apply synced block', err);
          return false;
        }
      });
    }

    // API clients hear 'block:new' when a block is committed here (the live
    // commit path and the sync path above), never on gossip: a gossiped block
    // is only a candidate, and announcing every one (junk included) showed
    // clients blocks that never made it into the chain.

    // A duty message from another computer: it may be one that wants to leave and
    // waits for this one to take over.
    this.p2pNode.peerManager.on('validator_change:queued', () => {
      this.seatDuty?.tick();
      this.bftBlockProducer?.hurry();
    });

    this.p2pNode.start();
    logger.info('p2p', `P2P node listening on port ${this.config.p2pPort}`);
  }

  /**
   * Spawn a BftBlockProducer that drives propose/prevote/precommit rounds.
   * Runs on every node: only the elected proposer for each round builds a
   * block, computers on duty vote, and the others follow the rounds and commit
   * what the network certifies. Which of them this one is, it asks the chain
   * at every height (localValidator below).
   */
  private startBftBlockProducer(): void {
    if (!this.bftValidatorSet) {
      throw new Error('bftValidatorSet not initialized; check startP2P order');
    }
    const state = getCycleState(this.db);
    const chainDomain = chainDomainFor(this.db);
    const signerGuard = this.signerGuard;
    this.bftBlockProducer = new BftBlockProducer({
      db: this.db,
      peerManager: this.p2pNode.peerManager,
      validatorSet: this.bftValidatorSet,
      chainDomain,
      signerGuard,
      // Next to the signing record, and like it not a .json file (openSignerGuard).
      lockedBlockStore: new FileLockedBlockStore(`${this.nodeKeyPath}.locked-block`, {
        chainDomain,
        publicKey: this.nodeIdentity.publicKey,
      }),
      localValidator: () => {
        const seat = this.localSeat();
        if (!seat?.isActive) return undefined;
        return {
          accountId: seat.accountId,
          publicKey: this.nodeIdentity.publicKey,
          secretKey: this.nodeIdentity.secretKey,
          // Proves each block this node proposes (core/consensus/block-vrf.ts).
          // A voter whose key is missing or does not match the enrolled
          // vrfPublicKey votes but never proposes; as the only one voting it
          // stops consensus once caught up (BftBlockProducer).
          vrfSecretKey: this.nodeIdentity.vrf?.secretKey,
        };
      },
      day: state.currentDay,
      // Session 49: drain the local pending-changes queue into each
      // candidate block. Other operators don't have entries in our
      // queue, but they still receive + apply the changes via the
      // block payload — every node sees the same set after commit.
      pendingValidatorChanges: () => drainValidatorChanges(this.db),
      // After commit, remove the drained entries so they don't ride
      // the next block too. Idempotent on missing entries (e.g., when
      // a non-proposer node receives a block whose changes weren't
      // in their local queue).
      onValidatorChangesApplied: (changes) => {
        const removed = removeAppliedValidatorChanges(this.db, changes);
        if (removed > 0) {
          logger.info(
            'validators',
            `Drained ${removed} validator change(s) from pending queue`,
          );
        }
      },
      // Under commit-time execution the balance moves when the block commits,
      // not when the API accepted the transaction. The API-time
      // balance:updated event therefore fires before anything has moved and
      // shows the user their old number. This is the moment that is actually
      // true, so re-emit here for both parties.
      onTransactionsApplied: (txs) => {
        for (const tx of txs) {
          for (const [accountId, reason] of [
            [tx.from, 'transaction:sent'],
            [tx.to, 'transaction:received'],
          ] as const) {
            eventBus.emit('balance:updated', { accountId, reason, transactionId: tx.id });
          }
        }
      },
      // New accounts waiting for a block (POST /accounts here, or gossiped
      // from a peer). An account exists only once a block carries it, so this
      // queue is the only way one is ever made on a running network.
      // Checked at the block's own timestamp, as validators will check it.
      pendingAccountRegistrations: (blockTs) => drainAccountRegistrations(this.db, undefined, blockTs),
      onAccountRegistrationsApplied: (regs) => {
        const removed = removeAppliedAccountRegistrations(this.db, regs);
        if (removed > 0) {
          logger.info(
            'accounts',
            `${removed} account registration(s) committed on-chain and drained from the queue`,
          );
        }
      },
      pendingVouchOperations: () => drainVouchOperations(this.db),
      onVouchOperationsApplied: (ops) => {
        const removed = removeAppliedVouchOperations(this.db, ops);
        if (removed > 0) {
          logger.info('vouch', `${removed} vouch operation(s) committed on-chain and drained`);
        }
      },
      pendingMinerOperations: () => drainMinerOperations(this.db),
      onMinerOperationsApplied: (ops) => {
        const removed = removeAppliedMinerOperations(this.db, ops);
        if (removed > 0) {
          logger.info('miner', `${removed} miner operation(s) committed on-chain and drained`);
        }
      },
      pendingPanelOperations: (blockTs) => drainPanelOperations(this.db, undefined, blockTs),
      onPanelOperationsApplied: (ops) => {
        const removed = removeAppliedPanelOperations(this.db, ops);
        if (removed > 0) {
          logger.info('panel', `${removed} panel operation(s) committed on-chain and drained`);
        }
        // Panel completion (median → percentHuman) happens inside the commit
        // apply. Tell the affected applicant's wallet to refresh: useAccount
        // listens on balance:updated filtered by accountId. Notification only —
        // never let it disturb the chain.
        try {
          const notified = new Set<string>();
          for (const op of ops) {
            if (op.type !== 'panel_score') continue;
            const panel = this.db
              .prepare('SELECT account_id, status, median_score FROM verification_panels WHERE id = ?')
              .get(op.panelId) as { account_id: string; status: string; median_score: number | null } | undefined;
            if (!panel || panel.status !== 'complete' || notified.has(panel.account_id)) continue;
            notified.add(panel.account_id);
            eventBus.emit('verification:complete', {
              accountId: panel.account_id,
              panelId: op.panelId,
              medianScore: panel.median_score,
            });
            eventBus.emit('score:changed', { accountId: panel.account_id, newScore: panel.median_score });
            eventBus.emit('balance:updated', { accountId: panel.account_id, reason: 'verification:complete' });
          }
        } catch (err) {
          void err;
        }
      },
      pendingTaggingOperations: () => drainTaggingOperations(this.db),
      onTaggingOperationsApplied: (ops) => {
        const removed = removeAppliedTaggingOperations(this.db, ops);
        if (removed > 0) {
          logger.info('tags', `${removed} tagging operation(s) committed on-chain and drained`);
        }
      },
      pendingCourtOperations: (blockTimestampSec) => selectCourtOperationsForBlock(this.db, blockTimestampSec),
      onCourtOperationsApplied: (ops) => {
        const removed = removeAppliedCourtOperations(this.db, ops);
        if (removed > 0) logger.info('court', `${removed} court operation(s) committed on-chain and drained`);
        try {
          for (const n of courtNotices(this.db, ops)) eventBus.emit(n.event, { accountId: n.accountId, caseId: n.caseId });
        } catch (err) {
          void err;
        }
      },
      pendingStandingOperations: (blockTs) =>
        this.standingReadiness().state === 'open' ? standingOperationsForBlock(this.db, blockTs) : [],
      pendingHumanOperations: (blockTs, height) => humanOperationsForBlock(this.db, blockTs, height),
      rulesUpgradeToPropose: () => {
        const r = this.rulesReadiness();
        return r.state === 'open' ? r.rules : null;
      },
      pendingEvidence: (height) => drainEvidence(this.db, height),
      onEvidenceApplied: (list) => {
        removeAppliedEvidence(this.db, list);
      },
      pendingParamChanges: () => drainParamChanges(this.db),
      onParamChangesApplied: (changes) => {
        const removed = removeAppliedParamChanges(this.db, changes);
        if (removed > 0) {
          logger.info('params', `${removed} parameter change(s) committed on-chain and drained`);
        }
      },
      onEquivocation: (ev) => this.recordEquivocation(ev),
      onBlockCommitted: (block) => {
        // Notify API clients + tell the consensus engine the chain
        // advanced so observability stays current. notifyHeightAdvanced
        // / notifyFinalized are intentionally idempotent.
        this.p2pNode.consensus.notifyHeightAdvanced?.(block.number);
        this.lastBlockSeenAt = Math.floor(Date.now() / 1000);
        eventBus.emit('block:new', block);
        this.afterStandingOrders(block);
        logger.info(
          'blocks',
          `BFT committed block ${block.number} (${block.transactionCount} txs)`,
        );
        this.seatDuty?.tick();
      },
      // Consensus fail-stopped: the network certified a block this node could
      // not apply. The driver has already halted and will not advance the
      // height, so from here the node is a spectator until an operator
      // intervenes. Make that loud and queryable. A silently stalled validator
      // is the worst outcome — the chain just appears to stop, with nothing in
      // any log saying why.
      onApplyFailed: (height, blockHash, err) => {
        this.consensusHalt = {
          height,
          blockHash,
          reason: err instanceof Error ? err.message : String(err),
          at: Math.floor(Date.now() / 1000),
        };
        logger.error(
          'bft',
          `CONSENSUS HALTED at height ${height - 1}. Block ${height} ` +
            `(${blockHash.slice(0, 12)}…) was committed by the network but could ` +
            `not be applied here, so this node stopped rather than diverge. It will ` +
            `not produce or vote on further blocks. Restarting will not help until ` +
            `the underlying state disagreement is fixed.`,
          err,
        );
      },
      // Session 54: hold off on round 0 until peers have time to
      // connect. Without this, the validator that boots first races
      // through round 0 alone and stays permanently out of sync with
      // peers who connected after. 3000ms is generous enough for
      // local + LAN deployments; production WAN may want longer.
      startupDelayMs: this.config.bftStartupDelayMs ?? 3000,
      // AE_BLOCK_INTERVAL_MS paces consensus. It once paced only the retired
      // single-authority producer, so a BFT chain produced blocks as fast as
      // consensus completed — ~2.7s, ~32,400/day, almost all empty.
      blockIntervalMs: this.config.blockIntervalMs,
    });
    this.bftBlockProducer.start();
    logger.info('blocks', 'BFT consensus loop started');
  }

  /** After a block: clear this node's queue, and tell open wallets about payments the network made by itself. */
  private afterStandingOrders(block: { number: number; timestamp: number; humanOperations?: HumanOperation[] | null }): void {
    try {
      pruneStandingQueue(this.db, block.timestamp);
      pruneHumanQueue(this.db, block.humanOperations ?? [], block.timestamp);
      for (const p of standingPaymentsOfBlock(this.db, block.number)) {
        for (const accountId of [p.from, p.to]) {
          eventBus.emit('balance:updated', { accountId, reason: 'standing-order', transactionId: p.id });
        }
      }
    } catch (err) {
      // The block is committed; nothing here may disturb that.
      logger.warn('cycle', `After block ${block.number}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Since when the computers on duty known to run this version are enough on their own (node-local manners, core/rules-upgrade.ts). */
  private rulesEnoughSince: number | null = null;

  /** May the next block this node proposes switch the chain to its rules? (core/rules-upgrade.ts) */
  rulesReadiness(): UpgradeReadiness {
    const versions = new Map(this.p2pNode?.peerManager.getConnectedPeers().map((p) => [p.publicKey, p.version]) ?? []);
    const onDuty = seatsOnDuty(this.db).map((seat) => {
      const self = seat.nodePublicKey === this.nodeIdentity.publicKey;
      const version = self ? NODE_VERSION : versions.get(seat.nodePublicKey);
      return { votes: seat.voting, outdated: version === undefined ? null : !runsRules(version, LATEST_RULES_UPGRADE) };
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const { updatedEnough, ...r } = upgradeReadiness(this.db, onDuty, this.rulesEnoughSince, nowSec);
    this.rulesEnoughSince = updatedEnough && r.state !== 'done' ? (this.rulesEnoughSince ?? nowSec) : null;
    return r;
  }

  /** Can the computers on duty follow a block with standing orders? (core/standing-order.ts) */
  private standingReadiness(): StandingReadiness {
    const versions = new Map(this.p2pNode?.peerManager.getConnectedPeers().map((p) => [p.publicKey, p.version]) ?? []);
    return standingLaneOpen(
      this.db,
      seatsOnDuty(this.db).map((seat) => {
        const self = seat.nodePublicKey === this.nodeIdentity.publicKey;
        const version = self ? NODE_VERSION : versions.get(seat.nodePublicKey);
        return { votes: seat.voting, outdated: version === undefined ? null : isOutdatedVersion(version) };
      }),
    );
  }

  /** The seat this computer is enrolled for, as the chain has it right now. */
  private localSeat(): ValidatorInfo | null {
    return this.bftValidatorSet?.findByNodePublicKey(this.nodeIdentity.publicKey) ?? null;
  }

  /**
   * Settings may name the account this node keeps the record for. Which one it
   * is, the chain says; a setting that says something else is most likely a key
   * file left behind or the wrong path, so say it.
   */
  private checkConfiguredAccount(): void {
    const named = this.config.bftLocalAccountId;
    if (!named) return;
    const seat = this.bftValidatorSet?.findByAccountId(named);
    if (!seat || seat.nodePublicKey === this.nodeIdentity.publicKey) return;
    logger.warn(
      'duty',
      `The settings say this computer keeps the record for account ${named}, but the chain has another computer ` +
        `for it (node key ${seat.nodePublicKey.slice(0, 16)}…, this one is ${this.nodeIdentity.publicKey.slice(0, 16)}…). ` +
        `Check nodeKeyPath (${this.nodeKeyPath}), or register this computer: open Mining in the wallet on this computer.`,
    );
  }

  private startSeatDuty(): void {
    const peers = () => this.p2pNode.peerManager.getConnectedPeers();
    this.seatDuty = new SeatDuty(this.db, this.nodeIdentity, {
      peers: () => this.p2pNode.peerManager.getPeerCount(),
      behind: () => this.isBehind(),
      hasBlock: (nodePublicKeys, height) => peers().some((p) => p.blockHeight >= height && nodePublicKeys.includes(p.publicKey)),
      halted: () => this.isHalted(),
      broadcast: (change) => this.p2pNode.broadcastValidatorChange(change),
      hurry: () => this.bftBlockProducer?.hurry(),
    });
    this.seatDuty.start();
  }

  /** Is there more of the chain than this node has? (seat-duty.ts, fallenBehind) */
  private isBehind(): boolean {
    const head = getLatestBlock(this.db);
    return fallenBehind({
      height: head?.number ?? 0,
      headAgeMs: Date.now() - (head?.timestamp ?? 0) * 1000,
      blockIntervalMs: this.config.blockIntervalMs,
      syncing: this.p2pNode?.getStatus().isSyncing ?? false,
      claimed: this.p2pNode?.peerManager.getConnectedPeers().map((p) => p.blockHeight) ?? [],
    });
  }

  /** Did this node stop following the chain? */
  private isHalted(): boolean {
    return (
      this.consensusHalt !== null ||
      this.syncStoppedForStateRoot ||
      (this.bftBlockProducer?.proposingStatus()?.stopped ?? false)
    );
  }

  /**
   * Consensus saw a validator sign two conflicting votes. Check the pair,
   * queue it for a block and gossip it, so whichever validator proposes next
   * includes it and every node slashes the offender at commit.
   */
  private recordEquivocation(ev: EquivocationEvidence): void {
    const problem = evidenceAdmissionProblem(this.db, ev);
    if (problem) {
      logger.warn('bft', `Saw conflicting votes but cannot use them as evidence: ${problem}`);
      return;
    }
    if (!enqueueEvidence(this.db, ev)) return;
    logger.warn(
      'bft',
      `Validator ${ev.first.validatorAccountId.slice(0, 12)}… signed two different ${ev.first.kind}s at ` +
        `height ${ev.first.height}, round ${ev.first.round}. Evidence queued for the next block.`,
    );
    this.p2pNode?.broadcastEvidence(ev);
  }

  /**
   * Drop registrations that waited past their hour or no longer meet the
   * difficulty (GET /accounts/:id then tells the wallet to send a fresh one),
   * and send the longest-quiet survivors to peers again, in case the
   * validators missed them. This node's queue only; never chain state.
   */
  private checkRegistrationQueue(): void {
    try {
      const { dropped, resend } = maintainAccountRegistrationQueue(this.db);
      for (const reg of resend) this.p2pNode?.broadcastAccount(reg);
      if (dropped > 0) logger.info('accounts', `${dropped} waiting account registration(s) dropped from the queue`);
    } catch (err) {
      logger.warn('accounts', `Account registration queue check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Note the time and the height, every few seconds. A gap means the computer
   * was asleep: its last block is hours old, but that says nothing about the
   * network yet. Returns the height.
   */
  private noteTime(): number {
    const now = Math.floor(Date.now() / 1000);
    const height = getLatestBlock(this.db)?.number ?? 0;
    const c = this.clock;
    if (now < c.at || now - c.at > ASLEEP_AFTER_SEC) c.awakeSince = now;
    if (height !== c.height || c.grewAt > now) c.grewAt = now;
    c.at = now;
    c.height = height;
    return height;
  }

  /** What GET /status needs to say whether the chain is moving (api/chain-progress.ts). */
  private chainActivity(): ChainActivity {
    this.noteTime();
    return {
      startedAt: this.clock.awakeSince,
      lastBlockSeenAt: this.lastBlockSeenAt,
      grewAt: this.clock.grewAt,
      peers: this.p2pNode?.peerManager.getPeerCount() ?? 0,
      behind: this.isBehind(),
      halted: this.isHalted(),
      quorum: this.bftBlockProducer?.getQuorumStatus() ?? null,
    };
  }

  /** The once-a-minute timer's work: what waits for a block on this node is offered to peers again. */
  private checkLocalQueues(): void {
    this.checkRegistrationQueue();
    this.checkPanelOperationQueue();
    try {
      this.p2pNode?.resendWaiting();
    } catch (err) {
      logger.warn('p2p', `Could not send waiting payments and operations again: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Drop review operations that can no longer apply, and send the
   * longest-quiet survivors to peers again (a validator may have refused
   * them while a relay's share was full; maintainPanelOperationQueue). This
   * node's queue only; never chain state.
   */
  private checkPanelOperationQueue(): void {
    try {
      const { dropped, resend } = maintainPanelOperationQueue(this.db);
      for (const op of resend) this.p2pNode?.broadcastPanelOp(op);
      if (dropped > 0) logger.info('verification', `${dropped} waiting review operation(s) dropped from the queue`);
    } catch (err) {
      logger.warn('verification', `Review operation queue check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Shut down on request: first take this computer off duty, so that the others
   * carry on without it (SeatDuty.signOff), then stop. Asked a second time, it
   * stops at once. Closing the window is SIGHUP on Windows, which ends the
   * program about five seconds later whatever it does; somebody who closes it
   * after Ctrl+C wants it gone, not the handover broken off.
   */
  private registerSignalHandlers(): void {
    // The window, or the app that started this node, may be gone, and a log line
    // must not end the program before it has handed over.
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    const shutdown = (signal: NodeJS.Signals) => {
      if (this.shuttingDown) {
        if (signal === 'SIGHUP') return;
        this.stop();
        process.exit(0);
      }
      this.shuttingDown = true;
      logger.info('node', 'Shutting down: telling the other computers first (press Ctrl+C again to stop at once)...');
      void this.shutdown(signal === 'SIGHUP' ? WINDOW_CLOSED_TIMEOUT_MS : SIGN_OFF_TIMEOUT_MS).finally(() => process.exit(0));
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(signal, shutdown);
    // The desktop apps ask this way (electron/main.cjs): Windows has no signal one program can send another.
    process.on('message', (m) => {
      if (m === 'shutdown') shutdown('SIGTERM');
    });
    // The app that started this node crashed or was ended: nobody is left to stop it.
    process.on('disconnect', () => {
      if (!this.shuttingDown) shutdown('SIGTERM');
    });
    process.channel?.unref(); // listening must not keep a program alive that is done
  }

  /** Take this computer off duty, then stop. Returns how going off went. */
  async shutdown(timeoutMs: number = SIGN_OFF_TIMEOUT_MS): Promise<SignOffResult> {
    let result: SignOffResult = 'not-on-duty';
    try {
      result = (await this.seatDuty?.signOff(timeoutMs)) ?? result;
      logger.info('node', SIGNED_OFF[result]);
    } catch (err) {
      logger.warn('node', `Could not sign off: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.stop();
    return result;
  }

  stop(): void {
    if (this.registrationQueueTimer) {
      clearInterval(this.registrationQueueTimer);
      this.registrationQueueTimer = null;
    }
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    this.seatDuty?.stop();
    if (this.bftBlockProducer) {
      this.bftBlockProducer.stop();
      this.bftBlockProducer = null;
    }
    if (this.p2pNode) {
      this.p2pNode.stop();
    }
    if (this.apiServer) {
      this.apiServer.server.close();
    }
    if (this.db) {
      this.db.close();
    }
    this.evidenceStore?.close();
    logger.info('node', 'Shutdown complete');
  }

  getDb(): DatabaseSync {
    return this.db;
  }

  getP2PNode(): AENode {
    return this.p2pNode;
  }

  /** Test/observability hook: returns the BFT block producer (only in BFT mode). */
  getBftBlockProducer(): BftBlockProducer | null {
    return this.bftBlockProducer;
  }

  /** Actual API server port (relevant when configured with port 0). */
  getApiPort(): number {
    if (!this.apiServer) return -1;
    const addr = this.apiServer.server.address();
    if (typeof addr === 'object' && addr !== null) {
      return (addr as { port: number }).port;
    }
    return -1;
  }

  /** Actual P2P port (relevant when configured with port 0). */
  getP2PPort(): number {
    return this.p2pNode?.getP2PPort() ?? -1;
  }

  /**
   * Resolves once both API and P2P servers are listening on their
   * (possibly-ephemeral) ports. Tests use this between sequential
   * runner starts so the next runner can use the previous one's port
   * as a seed node.
   */
  async waitForReady(): Promise<void> {
    if (!this.p2pNode || !this.apiServer) {
      throw new Error('Runner not started');
    }
    await this.p2pNode.waitForP2PListening();
    if (!this.apiServer.server.listening) {
      await new Promise<void>((resolve) => {
        this.apiServer!.server.once('listening', () => resolve());
      });
    }
  }
}
