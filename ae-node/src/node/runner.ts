import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { initializeSchema } from '../db/schema.js';
import { getLatestBlock, getBlock } from '../core/block.js';
import { loadGenesisSpec, applyGenesisSpec, genesisSpecHash, genesisBlockHash } from './genesis-config.js';
import { resumeCycle, getCycleState, applyChainDayCycle, isInterruptedCyclePhase } from '../core/day-cycle.js';
import { startServer } from '../api/server.js';
import { bindNetworkId, readStoredNetworkId } from '../core/network-id.js';
import { AENode } from '../network/node.js';
import { loadOrCreateNodeIdentity, type NodeIdentity } from '../network/node-identity.js';
import { payloadToBlock, type IncomingBlockPayload } from '../network/block-validator.js';
import { blockStore } from '../core/block.js';
import { replayTransaction } from '../core/transaction.js';
import { commitBlockSideEffects } from '../mining/rewards.js';
import { runTransaction } from '../db/connection.js';
import { SqliteValidatorSet } from '../core/consensus/SqliteValidatorSet.js';
import { BftBlockProducer } from '../core/consensus/BftBlockProducer.js';
import { chainDomainFor } from '../core/consensus/chain-domain.js';
import { FileSignerStateStore, SignerGuard } from '../core/consensus/signer-state.js';
import {
  drainValidatorChanges,
  removeAppliedValidatorChanges,
} from '../core/consensus/validator-change.js';
import {
  drainAccountRegistrations,
  removeAppliedAccountRegistrations,
} from '../core/account-registration.js';
import {
  applyBlockAccountRegistrations,
  applyBlockOperations,
  applyBlockParamChanges,
} from '../core/consensus/apply-operations.js';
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
import type { IValidatorSet } from '../core/consensus/IValidatorSet.js';
import { eventBus } from '../api/websocket.js';
import { recordStateRoot } from '../core/state-root.js';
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
  removeAppliedPanelOperations,
} from '../verification/panel-operation.js';
import {
  drainTaggingOperations,
  removeAppliedTaggingOperations,
} from '../tagging/tagging-operation.js';
import { logger, setLogLevel } from './logger.js';
import {
  EVIDENCE_DEFAULT_QUOTA_BYTES,
  EvidenceStore,
  evidenceDbPathFor,
  useEvidenceStore,
} from '../verification/evidence-files.js';
import type { AENodeConfig } from './config.js';

export class AENodeRunner {
  private config: AENodeConfig;
  private db!: DatabaseSync;
  /** This node's evidence files, in a database of their own (verification/evidence-files.ts). */
  private evidenceStore: EvidenceStore | null = null;
  private p2pNode!: AENode;
  private nodeIdentity!: NodeIdentity;
  /** Where the node key lives; the validator's signing record sits next to it. */
  private nodeKeyPath = '';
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
    logger.info(
      'node',
      this.config.bftLocalAccountId
        ? `Consensus: BFT, validating as ${this.config.bftLocalAccountId}`
        : 'Consensus: BFT, observer (follows the chain, does not vote)',
    );
    logger.info('node', '========================================');

    // 1. Initialize database
    this.initDatabase();

    // 2. Load (or generate on first boot) the long-lived P2P node identity
    this.loadNodeIdentity();

    // 3. Resume any interrupted cycle
    this.resumeIfNeeded();

    // 4. Start API server
    this.startApiServer();

    // 5. Start P2P network
    this.startP2P();

    // 6. Start the BFT consensus loop
    this.startBftBlockProducer();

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
        : EvidenceStore.openFile(this.config.evidenceDbPath ?? evidenceDbPathFor(this.config.dbPath), quotaBytes);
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
        const genesis = applyGenesisSpec(this.db, spec);
        logger.info(
          'db',
          `Applied genesis spec from ${this.config.genesisConfigPath}: ` +
            `network=${spec.networkId}, ` +
            `${spec.accounts.length} accounts, ` +
            `${spec.accounts.filter((a) => a.validator).length} validators, ` +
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

  private loadNodeIdentity(): void {
    const keyPath =
      this.config.nodeKeyPath ?? join(dirname(this.config.dbPath), 'node-key.json');
    this.nodeIdentity = loadOrCreateNodeIdentity(keyPath);
    this.nodeKeyPath = keyPath;
    logger.info(
      'p2p',
      `Node identity loaded. publicKey=${this.nodeIdentity.publicKey.slice(0, 16)}…`,
    );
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
      // Validator changes must ride a block. The legacy direct-write routes
      // would change only this node's validator set.
      validatorDirectWrites: false,
      nodeIdentity: {
        accountId: this.config.bftLocalAccountId ?? null,
        consensusMode: 'bft',
        blockIntervalMs: this.config.blockIntervalMs,
      },
      // Deferred, same reason as txBroadcaster above: startApiServer runs before
      // startP2P, so this.p2pNode does not exist yet. Returns 0 until the P2P
      // layer is up, which is the honest answer during that window.
      getPeerCount: () => this.p2pNode?.peerManager.getPeerCount() ?? 0,
      vouchOpBroadcaster: (op) => this.p2pNode?.broadcastVouchOp(op as never),
      minerOpBroadcaster: (op) => this.p2pNode?.broadcastMinerOp(op as never),
      panelOpBroadcaster: (op) => this.p2pNode?.broadcastPanelOp(op as never),
      taggingOpBroadcaster: (op) => this.p2pNode?.broadcastTaggingOp(op as never),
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
      localAccountId: this.config.bftLocalAccountId,
    });

    // Block-apply handler, catch-up sync only.
    //
    // Live gossip is owned by BftBlockProducer (stash + onCommit). We install
    // only the SYNC-path handler here so a node that fell behind can still
    // catch up to the chain head when it connects to peers. Persisting on
    // live gossip would commit blocks BEFORE consensus finalized them.
    {
      this.p2pNode.chainSync.setSyncBlockApplyHandler((blockData) => {
        try {
          const payload = blockData as unknown as IncomingBlockPayload;
          const block = payloadToBlock(payload);
          const txs = payload.transactions ?? [];
          // Block N ships parentCertificate = cert for block N-1 (already
          // checked against the seal in this block's hash and against our own
          // validator snapshot). Persist it so this node can serve it onward
          // in its own sync replies.
          const parentCert = payload.parentCertificate;
          // Session 51: validatorChanges that rode this block. The
          // sync source ships them as part of the block payload (via
          // serializeBlock spreading the persisted Block fields).
          // Apply them post-snapshot so the snapshot we save for THIS
          // block reflects the pre-change set — matching what
          // BftBlockProducer.onCommit does on the live path.
          const validatorChanges = payload.validatorChanges ?? [];
          // Accounts that joined in this block. This is the whole point of
          // putting registrations on-chain: a node catching up has no other
          // way to learn about an account created while it was offline, and
          // without the row the very next transaction replay throws.
          const accountRegistrations = payload.accountRegistrations ?? [];
          runTransaction(this.db, () => {
            // Before the transactions, for the same reason as on the live
            // commit path: a newly registered account can be paid inside the
            // block that creates it, and the credit needs somewhere to land.
            applyBlockAccountRegistrations(this.db, accountRegistrations, block.timestamp, block.number);
            for (const wireTx of txs) {
              replayTransaction(
                this.db,
                {
                  id: wireTx.id,
                  from: wireTx.from,
                  to: wireTx.to,
                  amount: BigInt(wireTx.amount),
                  fee: BigInt(wireTx.fee),
                  netAmount: BigInt(wireTx.netAmount),
                  pointType: wireTx.pointType,
                  isInPerson: wireTx.isInPerson,
                  recipientIsHuman: wireTx.recipientIsHuman ?? false,
                  memo: wireTx.memo,
                  signature: wireTx.signature,
                  receiverSignature: wireTx.receiverSignature ?? null,
                  timestamp: wireTx.timestamp,
                },
                block.number,
              );
            }
            const store = blockStore(this.db);
            // Block insert persists block.validatorChanges via
            // SqliteBlockStore so this node can serve the changes
            // onward when it later acts as a sync source.
            store.insert(block, /* isGenesis */ false);
            // This block's own certificate, which sync already checked
            // against our validator set. Keeping it means this node can build
            // the next block (which must seal it) and serve the block onward.
            // The next block's sealed copy replaces it when that block applies.
            if (payload.commitCertificate) {
              store.saveCommitCertificate(block.number, payload.commitCertificate);
            }
            if (parentCert) {
              // The cert is for the PARENT block (height = block.number - 1).
              store.saveCommitCertificate(block.number - 1, parentCert);
            }
            // The peer's parentValidatorSnapshot is deliberately NOT saved.
            // It is the sender's claim about who the validators were, and
            // writing it over our own record let a dishonest sync peer pick
            // the validator set every later certificate is checked against.
            // Our snapshot for the parent's height was written when we applied
            // the parent (just below, one block ago), from our own state.
            // Snapshot the validator set as it stands right now —
            // BEFORE applying this block's changes. This becomes the
            // snapshot for cert(N), which was signed by validators
            // voting at the start of height N (= end of N-1, before
            // block N's mutations). Without this, a future joiner
            // verifying cert(N) against the wrong-era snapshot would
            // see signatures from validators "not in the active set."
            if (this.bftValidatorSet) {
              store.saveValidatorSnapshot(block.number, this.bftValidatorSet.listAll());
            }
            // Apply validator changes to mutate the set for block
            // N+1 onward. Same code path as BftBlockProducer.onCommit;
            // every honest node arrives at the same set after applying
            // because the inputs (chain state + signed change) are
            // identical.
            //
            // Then vouches, miners, panels and tags, in the same fixed order
            // and through the same helper as the live commit path, so a
            // syncing node skips exactly the operations the live nodes skipped.
            applyBlockOperations(
              this.db,
              {
                validatorChanges,
                evidence: payload.evidence ?? [],
                vouchOperations: payload.vouchOperations ?? [],
                minerOperations: payload.minerOperations ?? [],
                panelOperations: payload.panelOperations ?? [],
                taggingOperations: payload.taggingOperations ?? [],
                parentCertificate: parentCert ?? null,
              },
              block.timestamp,
              block.number,
            );

            // Distribute fees per WP economics. Idempotent — matches the
            // distribution the original proposer ran on its side.
            commitBlockSideEffects(this.db, block.number, block.hash, block.timestamp);

            // Parameter changes after the lanes and fees and before the day
            // cycle, exactly where the live commit path applies them.
            applyBlockParamChanges(this.db, payload.paramChanges ?? [], block.timestamp, block.number);
            // Run the day cycle for this block exactly as the live commit
            // path does (BftBlockProducer.onCommit): same position, same
            // input, and inside the same transaction, so a failure leaves
            // this block unapplied and sync retries it with the same
            // timestamp rather than letting a later block run the cycle.
            applyChainDayCycle(this.db, block.timestamp);
          });

          // Why the cycle runs on the sync path at all:
          //
          // Without this, catch-up sync could never replay a chain that had
          // seen a day boundary. The cycle is what mints daily allocations, and
          // a syncing node skipped it entirely: every account stayed at zero,
          // so the first historical transaction that spent minted points threw
          //   "Replay: insufficient active balance ... has 0, needs N"
          // and the node retried the same block forever. A fresh node simply
          // could not join a chain that had any real activity on it — which is
          // exactly what happened bringing a new machine online.
          //
          // Deterministic because it keys off block.timestamp, so a node
          // replaying history at full speed derives the same mints, expiries
          // and rebases the original validators did in real time.

          // Same point in the sequence as the live commit path, which is the
          // whole point: a node that catches up by sync must end each height
          // with the same fingerprint as the validators that produced it live.
          recordStateRoot(this.db, block.number);

          this.p2pNode.consensus.notifyHeightAdvanced?.(block.number);
          // Tell API clients, as the live commit path does: the block is now
          // part of this node's chain.
          eventBus.emit('block:new', block);
          // Move the consensus loop up to the new head, or a node that started
          // behind keeps running rounds for a height the network has left and
          // never votes again (BftBlockProducer.syncToChainHead).
          this.bftBlockProducer?.syncToChainHead();
          logger.info(
            'blocks',
            `Synced historical block ${block.number} (${txs.length} txs replayed, ${validatorChanges.length} validator changes applied)`,
          );
          return true;
        } catch (err) {
          logger.error('blocks', 'Failed to apply synced block', err);
          return false;
        }
      });
    }

    // API clients hear 'block:new' when a block is committed here (the live
    // commit path and the sync path above), never on gossip: a gossiped block
    // is only a candidate, and announcing every one (junk included) showed
    // clients blocks that never made it into the chain.

    this.p2pNode.start();
    logger.info('p2p', `P2P node listening on port ${this.config.p2pPort}`);
  }

  /**
   * Spawn a BftBlockProducer that drives propose/prevote/precommit rounds.
   * Runs on every node regardless of whether it is the current proposer:
   * only the elected proposer for each round builds a block, validators
   * vote, and an observer (no bftLocalAccountId) just follows the rounds and
   * commits what the network certifies.
   */
  private startBftBlockProducer(): void {
    if (!this.bftValidatorSet) {
      throw new Error('bftValidatorSet not initialized; check startP2P order');
    }
    const localAccountId = this.config.bftLocalAccountId;
    if (localAccountId && this.config.nodeId !== localAccountId) {
      // The wire-envelope senderId is config.nodeId; consensus.validateBlockProducer
      // looks up the validator by that string. If they don't match, every
      // gossiped block fails validation and the sender gets banned.
      throw new Error(
        `nodeId must equal bftLocalAccountId (got nodeId='${this.config.nodeId}', bftLocalAccountId='${localAccountId}')`,
      );
    }

    const state = getCycleState(this.db);
    const chainDomain = chainDomainFor(this.db);
    // What this validator key last signed, kept next to the key (not in the
    // chain database: wiping the database to resync must not forget it). It
    // stops a restarted validator signing a second, different vote for a round
    // it already voted in, which is slashed. The file name must not end in
    // .json: tools scan key folders for *.json key files.
    const signerGuard = localAccountId
      ? new SignerGuard(
          new FileSignerStateStore(`${this.nodeKeyPath}.last-signed`, {
            chainDomain,
            publicKey: this.nodeIdentity.publicKey,
          }),
        )
      : undefined;
    this.bftBlockProducer = new BftBlockProducer({
      db: this.db,
      peerManager: this.p2pNode.peerManager,
      validatorSet: this.bftValidatorSet,
      chainDomain,
      signerGuard,
      localValidator: localAccountId
        ? {
            accountId: localAccountId,
            publicKey: this.nodeIdentity.publicKey,
            secretKey: this.nodeIdentity.secretKey,
          }
        : undefined,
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
      pendingAccountRegistrations: () => drainAccountRegistrations(this.db),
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
      pendingPanelOperations: () => drainPanelOperations(this.db),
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
        eventBus.emit('block:new', block);
        logger.info(
          'blocks',
          `BFT committed block ${block.number} (${block.transactionCount} txs)`,
        );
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

  private registerSignalHandlers(): void {
    const shutdown = () => {
      logger.info('node', 'Shutting down...');
      this.stop();
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  stop(): void {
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
