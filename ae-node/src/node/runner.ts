import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { initializeSchema } from '../db/schema.js';
import { seedParams } from '../config/params.js';
import { createGenesisBlock, getLatestBlock, getBlock, createBlock, computeBlockHash } from '../core/block.js';
import { sha256 } from '../core/crypto.js';
import { loadGenesisSpec, applyGenesisSpec, genesisSpecHash } from './genesis-config.js';
import {
  runExpireAndRebase,
  runMintAndAdvance,
  resumeCycle,
  getCycleState,
  catchUpCycles,
  getNextCycleAt,
  setNextCycleAt,
  applyChainDayCycle,
} from '../core/day-cycle.js';
import { startServer } from '../api/server.js';
import { bindNetworkId, readStoredNetworkId } from '../core/network-id.js';
import { AENode } from '../network/node.js';
import { loadOrCreateNodeIdentity, type NodeIdentity } from '../network/node-identity.js';
import { payloadToBlock, type IncomingBlockPayload, type WireTransaction } from '../network/block-validator.js';
import { blockStore } from '../core/block.js';
import { transactionStore, replayTransaction } from '../core/transaction.js';
import { commitBlockSideEffects } from '../mining/rewards.js';
import { AuthorityConsensus } from '../network/consensus.js';
import { runTransaction } from '../db/connection.js';
import { SqliteValidatorSet } from '../core/consensus/SqliteValidatorSet.js';
import { BftBlockProducer } from '../core/consensus/BftBlockProducer.js';
import {
  drainValidatorChanges,
  removeAppliedValidatorChanges,
} from '../core/consensus/validator-change.js';
import {
  drainAccountRegistrations,
  removeAppliedAccountRegistrations,
} from '../core/account-registration.js';
import { applyBlockAccountRegistrations, applyBlockOperations } from '../core/consensus/apply-operations.js';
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
import type { AENodeConfig } from './config.js';
import type { TransactionRow } from '../core/stores/ITransactionStore.js';

function txRowToWire(tx: TransactionRow): WireTransaction {
  return {
    id: tx.id,
    from: tx.from,
    to: tx.to,
    amount: tx.amount,
    fee: tx.fee,
    netAmount: tx.netAmount,
    pointType: tx.pointType,
    isInPerson: tx.isInPerson,
    recipientIsHuman: tx.recipientIsHuman,
    receiverSignature: tx.receiverSignature,
    memo: tx.memo,
    signature: tx.signature,
    timestamp: tx.timestamp,
  };
}

export class AENodeRunner {
  private config: AENodeConfig;
  private db!: DatabaseSync;
  private p2pNode!: AENode;
  private nodeIdentity!: NodeIdentity;
  private dayCycleTimers: ReturnType<typeof setTimeout>[] = [];
  private blockTimer: ReturnType<typeof setInterval> | null = null;
  private apiServer: ReturnType<typeof startServer> | null = null;
  /** BFT validator-set view, constructed once in startP2P when in BFT mode. */
  private bftValidatorSet: IValidatorSet | null = null;
  /** BFT block producer, only present when consensusMode === 'bft'. */
  private bftBlockProducer: BftBlockProducer | null = null;
  /**
   * Human-readable network identifier captured from the loaded GenesisSpec.
   * Threaded into the P2P handshake so peers can refuse to talk across
   * networks. Defaults to 'ae-legacy-dev' on the legacy random-timestamp
   * genesis path (single-node Authority dev only — never a real network).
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
    logger.info('node', `Authority: ${this.config.authorityNodeId}`);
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

    // 6. Start block production (authority only)
    this.startBlockProduction();

    // 7. Start day cycle timer
    this.startDayCycleTimer();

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
    seedParams(this.db);

    // Ensure genesis block exists. Three paths:
    //   1. Genesis already in DB → no-op (any prior boot already applied
    //      whatever spec or random-timestamp genesis was used).
    //   2. genesisConfigPath set → load + apply the shared spec. This is
    //      the multi-operator path: every node loads the SAME spec and
    //      ends up with byte-identical genesis state. Without it, two
    //      nodes would generate different genesis hashes and reject each
    //      other at handshake on genesisHash mismatch.
    //   3. No spec → fall back to the legacy random-timestamp path.
    //      Fine for single-node Authority development; broken for any
    //      multi-operator deployment.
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
        createGenesisBlock(this.db);
        logger.info('db', 'Created genesis block (legacy random-timestamp path; multi-operator networks should set genesisConfigPath)');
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
      // Genesis is fully determined by the spec (timestamp and day are the
      // only variable inputs to its hash), so recomputing it here is exact.
      // Refuse to start rather than run a node that can never peer.
      const block0 = getBlock(this.db, 0);
      if (block0) {
        const expectedHash = computeBlockHash(
          0,
          '0'.repeat(64),
          spec.genesisTimestamp,
          sha256('genesis'),
          spec.genesisDay,
        );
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
    logger.info(
      'p2p',
      `Node identity loaded. publicKey=${this.nodeIdentity.publicKey.slice(0, 16)}…`,
    );
  }

  private resumeIfNeeded(): void {
    const state = getCycleState(this.db);
    if (state.cyclePhase !== 'idle') {
      logger.warn('cycle', `Resuming interrupted cycle from phase: ${state.cyclePhase}`);
      resumeCycle(this.db);
      logger.info('cycle', 'Cycle resumed successfully');
    }
  }

  private startApiServer(): void {
    // BFT mode: provide a tx broadcaster so API-submitted txs gossip out
    // and every validator sees them. The lookup is deferred (closes over
    // `this`) because startApiServer runs BEFORE startP2P; this.p2pNode
    // doesn't exist yet at API-construction time.
    const txBroadcaster =
      this.config.consensusMode === 'bft'
        ? (tx: Parameters<NonNullable<Parameters<typeof startServer>[2]>['txBroadcaster'] & {}>[0]) => {
            // p2pNode is set by the time the API actually services a request
            this.p2pNode?.peerManager.broadcast(
              'new_transaction',
              tx as unknown as Record<string, unknown>,
            );
          }
        : undefined;

    // Same deferred-lookup shape as txBroadcaster above: startApiServer runs
    // before startP2P, so this.p2pNode does not exist yet at construction time.
    //
    // Only meaningful in BFT mode. A single-node network has nobody to tell,
    // and in Authority mode followers get state from blocks the authority
    // produces. In BFT every validator replays every block against its own
    // state, so it needs the account row before the block arrives.
    const accountBroadcaster =
      this.config.consensusMode === 'bft'
        ? (reg: Parameters<NonNullable<Parameters<typeof startServer>[2]>['accountBroadcaster'] & {}>[0]) => {
            this.p2pNode?.broadcastAccount(reg);
          }
        : undefined;

    this.apiServer = startServer(this.db, this.config.apiPort, {
      // Listen where the operator configured (default 127.0.0.1, this computer
      // only) and answer only the configured browser origins.
      host: this.config.apiHost,
      corsOrigins: this.config.corsOrigins,
      txBroadcaster,
      accountBroadcaster,
      executionMode: this.config.executionMode,
      // On a BFT chain, validator changes must ride a block. The legacy
      // direct-write routes would change only this node's validator set.
      validatorDirectWrites: this.config.consensusMode !== 'bft',
      nodeIdentity: {
        accountId: this.config.bftLocalAccountId ?? null,
        consensusMode: this.config.consensusMode ?? 'authority',
        blockIntervalMs: this.config.blockIntervalMs,
      },
      // Deferred, same reason as txBroadcaster above: startApiServer runs before
      // startP2P, so this.p2pNode does not exist yet. Returns 0 until the P2P
      // layer is up, which is the honest answer during that window.
      getPeerCount: () => this.p2pNode?.peerManager.getPeerCount() ?? 0,
      vouchOpBroadcaster:
        this.config.consensusMode === 'bft'
          ? (op) => this.p2pNode?.broadcastVouchOp(op as never)
          : undefined,
      minerOpBroadcaster:
        this.config.consensusMode === 'bft'
          ? (op) => this.p2pNode?.broadcastMinerOp(op as never)
          : undefined,
      panelOpBroadcaster:
        this.config.consensusMode === 'bft'
          ? (op) => this.p2pNode?.broadcastPanelOp(op as never)
          : undefined,
      taggingOpBroadcaster:
        this.config.consensusMode === 'bft'
          ? (op) => this.p2pNode?.broadcastTaggingOp(op as never)
          : undefined,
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

    // Construct the BFT validator-set view once if we're in BFT mode.
    // AENode + BftBlockProducer share the same instance.
    if (this.config.consensusMode === 'bft') {
      this.bftValidatorSet = new SqliteValidatorSet(this.db);
    }

    this.p2pNode = new AENode(this.db, {
      nodeId: this.config.nodeId,
      genesisHash,
      networkId: this.networkId,
      p2pPort: this.config.p2pPort,
      authorityNodeId: this.config.authorityNodeId,
      seedNodes: this.config.seedNodes,
      maxPeers: this.config.maxPeers,
      identity: this.nodeIdentity,
      consensusMode: this.config.consensusMode,
      executionMode: this.config.executionMode,
      bftValidatorSet: this.bftValidatorSet ?? undefined,
      bftLocalAccountId: this.config.bftLocalAccountId,
    });

    // Bind the authority's publicKey on the consensus engine so
    // validateBlockProducer enforces cryptographic identity, not just the
    // spoofable nodeId string.
    //   - If THIS node is the authority, the authority's key is our own.
    //   - Otherwise, we use the configured authorityPublicKey (followers
    //     should always supply this in production).
    if (this.p2pNode.consensus instanceof AuthorityConsensus) {
      if (this.p2pNode.consensus.isAuthority()) {
        this.p2pNode.consensus.setAuthorityPublicKey(this.nodeIdentity.publicKey);
      } else if (this.config.authorityPublicKey) {
        this.p2pNode.consensus.setAuthorityPublicKey(this.config.authorityPublicKey);
      } else {
        logger.warn(
          'p2p',
          'Follower has no authorityPublicKey configured. Block validation will fall back to nodeId-only check (spoofable). Set AE_AUTHORITY_PUBLIC_KEY before production use.',
        );
      }
    }

    // Block-apply handler.
    //
    // Authority mode: validateIncomingBlock has already run; we replay txs +
    // insert the block header atomically. Same handler fires for both live
    // gossip ('block:received') and catch-up sync ('blocks:received').
    //
    // BFT mode: live gossip is owned by BftBlockProducer (stash + onCommit).
    // We install only the SYNC-path handler here so a validator that fell
    // behind can still catch up to the chain head when they connect to
    // peers. Persisting on live gossip would commit blocks BEFORE consensus
    // finalized them — silent fork risk; that's why setBlockApplyHandler
    // (which sets BOTH paths) is wrong here.
    if (this.config.consensusMode === 'bft') {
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
            commitBlockSideEffects(this.db, block.number, block.hash);
          });

          // Run the day cycle for this block, exactly as the live commit path
          // does (BftBlockProducer.onCommit) — same position, same input, same
          // error handling.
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
          try {
            applyChainDayCycle(this.db, block.timestamp);
          } catch (err) {
            // Matching the commit path: the block itself is applied and the
            // cycle is a separate, resumable state machine. Logged, because a
            // silent failure here is a node that quietly stops minting.
            logger.error(
              'cycle',
              `Day cycle FAILED while syncing block ${block.number}; this node did not expire/rebase/mint. ` +
                (err instanceof Error ? (err.stack ?? err.message) : String(err)),
            );
          }

          // Same point in the sequence as the live commit path, which is the
          // whole point: a node that catches up by sync must end each height
          // with the same fingerprint as the validators that produced it live.
          recordStateRoot(this.db, block.number);

          this.p2pNode.consensus.notifyHeightAdvanced?.(block.number);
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
    } else {
      this.p2pNode.chainSync.setBlockApplyHandler((blockData) => {
      try {
        const payload = blockData as unknown as IncomingBlockPayload;
        const block = payloadToBlock(payload);
        const txs = payload.transactions ?? [];

        runTransaction(this.db, () => {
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
          blockStore(this.db).insert(block, /* isGenesis */ false);
          commitBlockSideEffects(this.db, block.number, block.hash);
        });

        // Authority mode has no chain-driven day cycle (it runs on the
        // wall-clock timer in this file), so end-of-block is simply
        // end-of-apply here.
        recordStateRoot(this.db, block.number);

        this.p2pNode.consensus.notifyHeightAdvanced?.(block.number);
        logger.info(
          'blocks',
          `Applied block ${block.number} from authority (${txs.length} txs replayed)`,
        );
        return true;
      } catch (err) {
        logger.error('blocks', 'Failed to apply validated block', err);
        return false;
      }
    });
    }

    // Wire P2P events to API WebSocket eventBus
    this.p2pNode.peerManager.on('block:received', (data: unknown) => {
      eventBus.emit('block:new', data);
    });

    this.p2pNode.start();
    logger.info('p2p', `P2P node listening on port ${this.config.p2pPort}`);
  }

  private startBlockProduction(): void {
    // BFT mode: spawn a BftBlockProducer instead of the interval timer.
    // It only emits block-production behavior when this node is selected
    // as the round proposer; otherwise it just tracks rounds.
    if (this.config.consensusMode === 'bft') {
      this.startBftBlockProducer();
      return;
    }

    if (!this.p2pNode.consensus.isAuthority()) {
      logger.info('blocks', 'Not authority node, skipping block production');
      return;
    }

    logger.info('blocks', `Authority node, producing blocks every ${this.config.blockIntervalMs}ms`);

    this.blockTimer = setInterval(() => {
      try {
        // Pending = (a) txs that hit our API and have block_number=NULL,
        //          (b) gossiped txs sitting in our mempool (peer-of-peer
        //              relay flow; not used in single-authority mode).
        // For a single-authority deployment (a) is the only relevant source.
        const unblocked = transactionStore(this.db).findUnblockedTransactions();
        if (unblocked.length === 0) return; // no transactions to include

        const state = getCycleState(this.db);
        const txIds = unblocked.map((tx) => tx.id);
        const block = createBlock(this.db, state.currentDay, txIds);

        // Drain anything from mempool that we just included (back-compat).
        this.p2pNode.mempool.removeMany(txIds);

        // Ship full tx data so followers can replay and reproduce state.
        const wireTxs = unblocked.map(txRowToWire);
        this.p2pNode.broadcastBlock(
          block as unknown as Record<string, unknown>,
          txIds,
          wireTxs,
        );

        // Tell the consensus engine the chain advanced so finalizedHeight()
        // and other observability methods stay current.
        this.p2pNode.consensus.notifyHeightAdvanced?.(block.number);

        // Notify API clients
        eventBus.emit('block:new', block);

        logger.info('blocks', `Produced block ${block.number} with ${txIds.length} transactions`);
      } catch (err) {
        logger.error('blocks', 'Block production failed', err);
      }
    }, this.config.blockIntervalMs);
  }

  /**
   * Spawn a BftBlockProducer that drives propose/prevote/precommit rounds.
   * Runs on every BFT validator regardless of whether they're the current
   * proposer — only the elected proposer for each round actually builds
   * a block; everyone else votes.
   */
  private startBftBlockProducer(): void {
    if (!this.bftValidatorSet) {
      throw new Error('BFT mode set but bftValidatorSet not initialized; check startP2P order');
    }
    if (!this.config.bftLocalAccountId) {
      throw new Error("consensusMode='bft' requires bftLocalAccountId");
    }
    if (this.config.nodeId !== this.config.bftLocalAccountId) {
      // The wire-envelope senderId is config.nodeId; consensus.validateBlockProducer
      // looks up the validator by that string. If they don't match, every
      // gossiped block fails validation and the sender gets banned.
      throw new Error(
        `consensusMode='bft' requires nodeId === bftLocalAccountId (got nodeId='${this.config.nodeId}', bftLocalAccountId='${this.config.bftLocalAccountId}')`,
      );
    }

    const state = getCycleState(this.db);
    this.bftBlockProducer = new BftBlockProducer({
      db: this.db,
      peerManager: this.p2pNode.peerManager,
      validatorSet: this.bftValidatorSet,
      localValidator: {
        accountId: this.config.bftLocalAccountId,
        publicKey: this.nodeIdentity.publicKey,
        secretKey: this.nodeIdentity.secretKey,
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
      // Accounts created locally via POST /accounts, waiting to go on-chain.
      // Gossip already told every peer that is online; putting them in a block
      // is what lets a node that was offline at the time learn about them by
      // syncing, instead of fail-stopping on the first block that references
      // an account it has never heard of.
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
      // AE_BLOCK_INTERVAL_MS finally applies in BFT mode. It previously only
      // paced the legacy Authority path, so a BFT chain produced blocks as
      // fast as consensus completed — ~2.7s, ~32,400/day, almost all empty.
      blockIntervalMs: this.config.blockIntervalMs,
    });
    this.bftBlockProducer.start();
    logger.info('blocks', 'BFT consensus loop started');
  }

  private startDayCycleTimer(): void {
    // BFT: the chain drives the day cycle and nothing else does.
    //
    // This timer was meant to be authority-only, and the comments on the
    // chain-driven path say it "silently no-ops in BFT mode". It did not:
    // the gate below is isAuthority(), which on a BFT chain is true for every
    // active validator. So each validator ran the cycle twice over, once from
    // its own wall clock and once when a block crossed 08:59 UTC. The two
    // disagree about ORDER (wall clock: cycle, then the boundary block; a
    // syncing node: block, then cycle), the boot-time catch-up ran missed
    // cycles before the blocks that preceded them had been replayed, and the
    // timer's unconditional +24h on next_cycle_at could land on top of the
    // chain path's, skipping a day on that node only.
    if (this.config.consensusMode === 'bft') {
      logger.info('cycle', 'Day cycle is chain-driven: it runs when a committed block crosses 08:59 UTC');
      return;
    }

    if (!this.p2pNode.consensus.isAuthority()) {
      logger.info('cycle', 'Not authority, day cycle managed by authority node');
      return;
    }

    // 1) Catch up any cycles whose 08:59 UTC trigger time has already passed
    //    (e.g., the node was off for a few days). This runs them as fast as
    //    possible until we're current. Each catch-up cycle uses the unified
    //    runDayCycle() (no live-time blackout split), since the schedule
    //    they should have run on is already in the past.
    const catchup = catchUpCycles(this.db);
    if (catchup.ranCount > 0) {
      logger.warn('cycle', `Caught up ${catchup.ranCount} missed day cycles`);
      eventBus.emit('network:day-change', { day: getCycleState(this.db).currentDay });
    }

    // 2) Schedule the next on-time cycle at the live UTC trigger.
    this.scheduleNextExpireAndRebase();

    const nextAt = getNextCycleAt(this.db);
    logger.info(
      'cycle',
      `Day cycle anchored to 08:59 UTC daily. Next runs at ${nextAt ? new Date(nextAt * 1000).toISOString() : 'unknown'}`,
    );
  }

  /** Schedule the 08:59 UTC expire+rebase. After it fires, schedule the 09:00 UTC mint+advance. */
  private scheduleNextExpireAndRebase(): void {
    const nextAt = getNextCycleAt(this.db);
    if (nextAt === null) return;
    const delayMs = Math.max(0, nextAt * 1000 - Date.now());

    const t = setTimeout(() => {
      try {
        logger.info('cycle', 'Running expire + rebase (08:59 UTC)...');
        const rebaseEvent = runExpireAndRebase(this.db);
        if (rebaseEvent) {
          eventBus.emit('rebase:complete', rebaseEvent);
          logger.info(
            'cycle',
            `Rebase complete: ${rebaseEvent.participantCount} participants, multiplier ${rebaseEvent.rebaseMultiplier.toFixed(6)}`,
          );
        }
      } catch (err) {
        logger.error('cycle', 'Expire+rebase failed', err);
      }
      this.scheduleMintAndAdvance();
    }, delayMs);
    this.dayCycleTimers.push(t);
  }

  /** Mint+advance fires 60 seconds after expire+rebase (the white paper's 09:00 UTC step). */
  private scheduleMintAndAdvance(): void {
    const t = setTimeout(() => {
      try {
        logger.info('cycle', 'Running mint + advance (09:00 UTC)...');
        runMintAndAdvance(this.db);
        const day = getCycleState(this.db).currentDay;
        eventBus.emit('network:day-change', { day });
        logger.info('cycle', `Day cycle complete. Now on day ${day}`);
      } catch (err) {
        logger.error('cycle', 'Mint+advance failed', err);
      }
      // Bump next_cycle_at by 24h and chain.
      const cur = getNextCycleAt(this.db);
      if (cur !== null) setNextCycleAt(this.db, cur + 86400);
      this.scheduleNextExpireAndRebase();
    }, 60_000);
    this.dayCycleTimers.push(t);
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
    for (const t of this.dayCycleTimers) clearTimeout(t);
    this.dayCycleTimers = [];
    if (this.blockTimer) {
      clearInterval(this.blockTimer);
      this.blockTimer = null;
    }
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
