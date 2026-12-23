import { MAX_MESSAGE_BYTES } from '../core/block-size.js';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { createServer, type Server } from 'http';
import { PeerManager } from './peer.js';
import {
  verifyVouchOperation,
  enqueueVouchOperation,
  drainVouchOperations,
  type VouchOperation,
} from '../verification/vouch-operation.js';
import {
  verifyMinerOperation,
  enqueueMinerOperation,
  drainMinerOperations,
  type MinerOperation,
} from '../mining/miner-operation.js';
import {
  verifyPanelOperation,
  enqueuePanelOperation,
  panelAdmissionProblem,
  panelOperationShapeProblem,
  type PanelOperation,
} from '../verification/panel-operation.js';
import { pageCourtQueue, type CourtOperation } from '../court/court-operation.js';
import { admitCourtOperation } from '../court/admission.js';
import { admitStandingOperation, pendingStandingOperations, type StandingOperation } from '../core/standing-order.js';
import { admitHumanOperation } from '../human/queue.js';
import type { HumanOperation } from '../human/operations.js';
import {
  verifyTaggingOperation,
  enqueueTaggingOperation,
  drainTaggingOperations,
  checkTaggingAdmissionPolicy,
  type TaggingOperation,
} from '../tagging/tagging-operation.js';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { paramChangeProblem, enqueueParamChange, drainParamChanges, type ParamChange } from '../core/consensus/param-change.js';
import {
  enqueueValidatorChange,
  pendingValidatorChanges,
  validateValidatorChangeApplicable,
  validatorChangeShapeProblem,
  verifyValidatorChange,
  type ValidatorChange,
} from '../core/consensus/validator-change.js';
import {
  evidenceAdmissionProblem,
  enqueueEvidence,
  type EquivocationEvidence,
} from '../core/consensus/equivocation-evidence.js';
import { txRowToWire } from '../core/consensus/BftBlockProducer.js';
import type { IConsensusEngine } from '../core/consensus/IConsensusEngine.js';
import { BFTConsensus } from '../core/consensus/BFTConsensus.js';
import type { IValidatorSet } from '../core/consensus/IValidatorSet.js';
import { ChainSync } from './sync.js';
import { PeerDiscovery, type DiscoveryConfig } from './discovery.js';
import { listensOnThisMachineOnly } from './address-book.js';
import { getLatestBlock } from '../core/block.js';
import { serializeBlock } from './messages.js';
import type { NodeIdentity } from './node-identity.js';
import type { WireTransaction } from './block-validator.js';
import { acceptPendingTransaction, transactionStore } from '../core/transaction.js';
import { txTimestampProblem } from '../core/tx-expiry.js';
import { submitAccountRegistration, type AccountRegistration } from '../core/account-registration.js';
import { logger } from '../node/logger.js';

export interface NodeConfig {
  nodeId: string;
  genesisHash: string;
  /**
   * Human-readable network identifier (e.g. "ae-mainnet-1"). Required.
   * Sourced from the loaded GenesisSpec — peers compare this on handshake
   * and reject mismatches with a friendly error before falling back to the
   * cryptographic genesisHash check.
   */
  networkId: string;
  p2pPort: number;
  /** Interface to listen on. Unset, '' or '0.0.0.0': every interface (IPv4 and IPv6). */
  p2pHost?: string;
  seedNodes?: Array<{ host: string; port: number }>;
  maxPeers?: number;
  /** Long-lived Ed25519 keypair that authenticates this node on the P2P network. */
  identity: NodeIdentity;
  /** Live view of the validator table. */
  validatorSet: IValidatorSet;
  /** File to remember other nodes' addresses in across restarts (address-book.ts). Unset: not remembered. */
  knownPeersPath?: string;
}

/** Without a new block for this long, the node looks for more peers than usual (discovery.ts). */
const STALLED_SEC = 60;

/** How long the list of validator keys is used before it is read again (validatorKeyCheck). */
const VALIDATOR_KEYS_MS = 5000;

/** Items of each kind sent to peers again at a time (resendWaiting). */
const MAX_RESEND = 50;

/**
 * Is this the node key of an active validator? Connection handling asks that
 * of every address it knows, so the list is read once every few seconds.
 */
function validatorKeyCheck(set: IValidatorSet): (publicKey: string) => boolean {
  let keys = new Set<string>();
  let readAt = -Infinity;
  return (publicKey) => {
    if (performance.now() - readAt > VALIDATOR_KEYS_MS) {
      keys = new Set(set.listActive().map((v) => v.nodePublicKey));
      readAt = performance.now();
    }
    return keys.has(publicKey);
  };
}

/** How often peers are pinged. One that misses a few in a row is dropped (PeerManager.pingPeers). */
const PING_INTERVAL_MS = 10_000;

export class AENode {
  readonly peerManager: PeerManager;
  readonly consensus: IConsensusEngine & { notifyHeightAdvanced?: (h: number) => void };
  readonly chainSync: ChainSync;
  readonly discovery: PeerDiscovery;

  private db: DatabaseSync;
  private config: NodeConfig;
  private wss: WebSocketServer | null = null;
  private server: Server | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private syncInterval: ReturnType<typeof setInterval> | null = null;

  constructor(db: DatabaseSync, config: NodeConfig) {
    this.db = db;
    this.config = config;

    const latestBlock = getLatestBlock(db);
    const blockHeight = latestBlock?.number ?? 0;

    this.peerManager = new PeerManager(
      config.identity,
      config.nodeId,
      config.genesisHash,
      config.networkId,
      config.maxPeers,
      { isValidator: validatorKeyCheck(config.validatorSet) },
    );
    this.peerManager.setBlockHeight(blockHeight);

    // BFTConsensus reads validators from the supplied IValidatorSet and
    // answers canProduceBlock / validateBlockProducer / quorumSize. Block
    // production itself runs through BftDriver, wired by the runner.
    this.consensus = new BFTConsensus({
      validatorSet: config.validatorSet,
      localNodePublicKey: config.identity.publicKey,
      initialHeight: blockHeight,
      initialSeed: latestBlock?.hash ?? '',
    });

    // ChainSync gets the validator set so validateIncomingBlock can run cert
    // checks on every incoming block.
    this.chainSync = new ChainSync(db, this.peerManager, this.consensus, config.validatorSet);

    const discoveryConfig: Partial<DiscoveryConfig> = {
      seedNodes: config.seedNodes ?? [],
      storePath: config.knownPeersPath,
      network: config.genesisHash,
      stalled: () => Date.now() / 1000 - (getLatestBlock(this.db)?.timestamp ?? 0) > STALLED_SEC,
    };
    this.discovery = new PeerDiscovery(this.peerManager, discoveryConfig);

    // Wire transaction-gossip handling at construction time, BEFORE start().
    // start() spins up the WebSocket server; tests that wire their own
    // server externally still need this listener active.
    //
    // Record each gossiped transaction as pending (acceptPendingTransaction).
    // Every node ends up with it in its unblocked queue, so whichever
    // validator gets elected proposer can include it in a block.
    //
    // Every gossip listener below gets a relay callback (peer.ts RelayFn) and
    // calls it only after the item was accepted into this node's queue, so a
    // node passes on what it checked and nothing else.
    this.peerManager.on('transaction:received', (txData: unknown, _senderId?: unknown, _senderPublicKey?: unknown, relay?: () => void) => {
      const tx = txData as Partial<WireTransaction>;
      const wire = {
        id: String(tx.id ?? ''),
        from: String(tx.from ?? ''),
        to: String(tx.to ?? ''),
        amount: BigInt(tx.amount ?? '0'),
        fee: BigInt(tx.fee ?? '0'),
        netAmount: BigInt(tx.netAmount ?? '0'),
        pointType: (tx.pointType ?? 'earned') as WireTransaction['pointType'],
        isInPerson: Boolean(tx.isInPerson),
        recipientIsHuman: Boolean(tx.recipientIsHuman),
        memo: String(tx.memo ?? ''),
        signature: String(tx.signature ?? ''),
        receiverSignature: tx.receiverSignature ?? null,
        timestamp: Number(tx.timestamp ?? 0),
      };
      try {
        // Record it, do not apply it. A gossiped transaction is a candidate
        // for a future block, nothing more: its effect lands when that block
        // commits, in the order consensus fixed, identically on every node.
        //
        // Applying here is what made state depend on gossip arrival order,
        // and with it came the double-spend hole: two conflicting spends
        // sent to two validators at once are each accepted by whichever
        // node saw them first, and the nodes then disagree.
        const known = transactionStore(this.db).hasTransaction(wire.id);
        acceptPendingTransaction(this.db, wire);
        if (!known) relay?.();
        this.peerManager.emit('transaction:applied', tx);
      } catch (err) {
        this.peerManager.emit('transaction:apply-failed', tx, err);
      }
    });

    // Gossiped account registrations: check the proof of work and the
    // account's own signature, then QUEUE it so whichever validator proposes
    // next can put it in a block. Never write an account row here. An account
    // exists only once a committed block carries its registration; rows made
    // from gossip are how accounts used to spread outside the chain (see
    // core/account-registration.ts).
    //
    // Wired here (constructor, not start()) for the same reason tx gossip is:
    // tests that supply their own WebSocket server need the listener live
    // without calling start().
    this.peerManager.on('account:received', (data: unknown, _senderId?: unknown, senderPublicKey?: unknown, relay?: () => void) => {
      try {
        // Remember which peer sent it: one peer gets a bounded share of the
        // queue, and this node's blocks take its own users first. Keyed on the
        // sender's public key, which peer.ts authenticated on its connection
        // (the sender id in a message is only the sender's own claim); without
        // one the registration shares a single bucket.
        const source =
          typeof senderPublicKey === 'string' && /^[0-9a-f]{64}$/.test(senderPublicKey)
            ? (`peer:${senderPublicKey}` as const)
            : 'peer:unknown';
        const outcome = submitAccountRegistration(this.db, data, source);
        // 'relayed': a fresh registration for an account whose first one
        // waits here. Ours stays; this one travels on to nodes that missed
        // the first (the wallet makes one when the first sits too long).
        if (outcome === 'queued' || outcome === 'relayed') {
          relay?.();
          const id = String((data as { accountId?: unknown })?.accountId ?? '?');
          logger.info('p2p', `${outcome === 'queued' ? 'Queued' : 'Passed on'} gossiped account registration ${id.slice(0, 12)}…`);
        }
      } catch (err) {
        // A malformed or forged registration is the sender's problem, not
        // ours. Log and drop; never let it reach an uncaught handler.
        logger.warn(
          'p2p',
          `Rejected gossiped account registration: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    // Gossiped vouch operations: verify the voucher's signature, then QUEUE it
    // (do not apply on receipt - it applies deterministically at block commit).
    // This lets the next proposer, whoever it is, include the op, instead of it
    // waiting for the submitting node's own turn to propose.
    this.peerManager.on('miner_op:received', (data: unknown, _senderId?: unknown, _senderPublicKey?: unknown, relay?: () => void) => {
      try {
        const op = data as MinerOperation;
        const acct = op?.accountId ? getAccount(this.db, op.accountId) : null;
        if (!acct) return;
        if (!verifyMinerOperation(op, acct.publicKey, chainDomain(this.db))) {
          logger.warn('p2p', 'Rejected gossiped miner op: signature does not verify');
          return;
        }
        enqueueMinerOperation(this.db, op);
        relay?.();
        logger.info('p2p', `Queued gossiped miner op from ${op.accountId.slice(0, 12)}…`);
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped miner op: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.peerManager.on('vouch_op:received', (data: unknown, _senderId?: unknown, _senderPublicKey?: unknown, relay?: () => void) => {
      try {
        const op = data as VouchOperation;
        const voucher = op?.voucherId ? getAccount(this.db, op.voucherId) : null;
        if (!voucher) return;
        if (!verifyVouchOperation(op, voucher.publicKey, chainDomain(this.db))) {
          logger.warn('p2p', 'Rejected gossiped vouch op: signature does not verify');
          return;
        }
        enqueueVouchOperation(this.db, op);
        relay?.();
        logger.info('p2p', `Queued gossiped vouch op from ${op.voucherId.slice(0, 12)}…`);
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped vouch op: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.peerManager.on('court_op:received', (data: unknown, _senderId?: unknown, senderPublicKey?: unknown, relay?: () => void) => {
      // The full check (shape, signature on this network and genesis, freshness
      // and every chain-state rule) before queueing, and relay only what was
      // newly queued: court/admission.ts. Queued under the sender's
      // authenticated key, so one peer's share of the queue is capped.
      try {
        const source = typeof senderPublicKey === 'string' && senderPublicKey !== '' ? `peer:${senderPublicKey}` : 'peer:unknown';
        const result = admitCourtOperation(this.db, data, Math.floor(Date.now() / 1000), source as `peer:${string}`);
        if (!result.ok) {
          logger.warn('p2p', `Rejected gossiped court op: ${result.error}`);
          return;
        }
        relay?.();
        const op = data as CourtOperation;
        logger.info('p2p', `Queued gossiped court op (${op.type}) from ${op.accountId.slice(0, 12)}…`);
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped court op: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.peerManager.on('standing_op:received', (data: unknown, _senderId?: unknown, _senderPublicKey?: unknown, relay?: () => void) => {
      try {
        const result = admitStandingOperation(this.db, data);
        if (!result.ok) {
          logger.warn('p2p', `Rejected gossiped standing order: ${result.error}`);
          return;
        }
        if (!result.fresh) return;
        relay?.();
        logger.info('p2p', `Queued gossiped standing order from ${(data as StandingOperation).accountId.slice(0, 12)}…`);
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped standing order: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.peerManager.on('human_op:received', (data: unknown, _senderId?: unknown, _senderPublicKey?: unknown, relay?: () => void) => {
      try {
        const result = admitHumanOperation(this.db, data, Math.floor(Date.now() / 1000));
        if (!result.ok) {
          logger.warn('p2p', `Rejected gossiped proof-of-human operation: ${result.error}`);
          return;
        }
        if (!result.fresh) return;
        relay?.();
        logger.info('p2p', `Queued gossiped proof-of-human operation from ${(data as HumanOperation).accountId.slice(0, 12)}…`);
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped proof-of-human operation: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // Gossiped panel ops meet the same rules as ones sent to this node's API
    // (panel-operation.ts panelOperationProblem: an individual, one open
    // review, an open panel to score, a day's validity) plus this node's queue
    // bounds, all checked before the signature, the one expensive step. Before
    // this only the signature was checked, so a peer could queue requests the
    // API would refuse and fill the queue with them. Each peer's requests count
    // against its own share, keyed on the public key peer.ts authenticated (as
    // for registrations), and this node's own users go first at drain.
    this.peerManager.on('panel_op:received', (data: unknown, _senderId?: unknown, senderPublicKey?: unknown, relay?: () => void) => {
      try {
        const op = data as PanelOperation;
        if (panelOperationShapeProblem(op) !== null) return;
        const acct = getAccount(this.db, op.accountId);
        if (!acct) return;
        const source =
          typeof senderPublicKey === 'string' && /^[0-9a-f]{64}$/.test(senderPublicKey)
            ? (`peer:${senderPublicKey}` as const)
            : 'peer:unknown';
        const problem = panelAdmissionProblem(this.db, op, undefined, source);
        if (problem) {
          logger.warn('p2p', `Rejected gossiped panel op (${op.type}): ${problem}`);
          return;
        }
        if (!verifyPanelOperation(op, acct.publicKey, chainDomain(this.db))) {
          logger.warn('p2p', 'Rejected gossiped panel op: signature does not verify');
          return;
        }
        if (enqueuePanelOperation(this.db, op, source) === 0) return; // already queued
        relay?.();
        logger.info('p2p', `Queued gossiped panel op (${op.type}) from ${op.accountId.slice(0, 12)}…`);
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped panel op: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.peerManager.on('tagging_op:received', (data: unknown, _senderId?: unknown, _senderPublicKey?: unknown, relay?: () => void) => {
      try {
        const op = data as TaggingOperation;
        const acct = op?.accountId ? getAccount(this.db, op.accountId) : null;
        if (!acct) return;
        if (!verifyTaggingOperation(op, acct.publicKey, chainDomain(this.db))) {
          logger.warn('p2p', 'Rejected gossiped tagging op: signature does not verify');
          return;
        }
        // Same queue-entry rule the HTTP route applies (no maker, no tag), so a
        // peer can't skip it by gossiping instead of posting.
        const policyProblem = checkTaggingAdmissionPolicy(this.db, op);
        if (policyProblem) {
          logger.warn('p2p', `Rejected gossiped tagging op: ${policyProblem}`);
          return;
        }
        enqueueTaggingOperation(this.db, op);
        relay?.();
        logger.info('p2p', `Queued gossiped tagging op (${op.type}) from ${op.accountId.slice(0, 12)}…`);
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped tagging op: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // Approved parameter changes: check shape and approvals against
    // this node's chain state before queueing, so a peer cannot fill the
    // queue with bundles that would only be skipped.
    this.peerManager.on('param_change:received', (data: unknown, _senderId?: unknown, _senderPublicKey?: unknown, relay?: () => void) => {
      try {
        const change = data as ParamChange;
        const problem = paramChangeProblem(this.db, change);
        if (problem) {
          logger.warn('p2p', `Rejected gossiped parameter change: ${problem}`);
          return;
        }
        if (enqueueParamChange(this.db, change)) {
          relay?.();
          logger.info('p2p', `Queued gossiped parameter change ${change.key} (proposal ${change.proposalId.slice(0, 12)}…)`);
        }
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped parameter change: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // A computer's enrollment, or its word that it goes on or off duty. Checked
    // against the chain first (one that cannot apply here is not passed on: the
    // computer says it again if it has to), then the signatures. One per
    // computer waits in the queue, so a flood of them replaces itself.
    this.peerManager.on('validator_change:received', (data: unknown, _senderId?: unknown, senderPublicKey?: unknown, relay?: () => void) => {
      try {
        if (validatorChangeShapeProblem(data) !== null) return;
        const change = data as ValidatorChange;
        const account = getAccount(this.db, change.accountId);
        if (!account || validateValidatorChangeApplicable(this.db, change) !== null) return;
        if (!verifyValidatorChange(change, account.publicKey, chainDomain(this.db))) {
          logger.warn('p2p', `Rejected gossiped duty message (${change.type}): a signature does not verify`);
          return;
        }
        if (!enqueueValidatorChange(this.db, change, typeof senderPublicKey === 'string' ? senderPublicKey : 'unknown')) return;
        relay?.();
        logger.info('p2p', `Queued gossiped duty message (${change.type}) from ${change.accountId.slice(0, 12)}…`);
        this.peerManager.emit('validator_change:queued', change);
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped duty message: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // Double-sign evidence: verify both votes against the validator's key
    // before queueing it for a block.
    this.peerManager.on('evidence:received', (data: unknown, _senderId?: unknown, _senderPublicKey?: unknown, relay?: () => void) => {
      try {
        const ev = data as EquivocationEvidence;
        const problem = evidenceAdmissionProblem(this.db, ev);
        if (problem) {
          logger.warn('p2p', `Rejected gossiped double-sign evidence: ${problem}`);
          return;
        }
        if (enqueueEvidence(this.db, ev)) {
          relay?.();
          logger.warn(
            'p2p',
            `Queued double-sign evidence against ${ev.first.validatorAccountId.slice(0, 12)}… at height ${ev.first.height}`,
          );
        }
      } catch (err) {
        logger.warn('p2p', `Rejected gossiped double-sign evidence: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /** Gossip a signed account registration so every node queues it for the next block. */
  broadcastAccount(reg: AccountRegistration): void {
    this.peerManager.broadcast('new_account', reg as unknown as Record<string, unknown>);
  }

  /** Gossip a signed vouch operation so every node queues it for the next block. */
  broadcastVouchOp(op: VouchOperation): void {
    this.peerManager.broadcast('new_vouch_op', op as unknown as Record<string, unknown>);
  }

  /** Gossip a signed miner operation so every node queues it for the next block. */
  broadcastMinerOp(op: MinerOperation): void {
    this.peerManager.broadcast('new_miner_op', op as unknown as Record<string, unknown>);
  }

  /** Gossip a signed court operation (already admitted here) so every node queues it for the next block. */
  broadcastCourtOp(op: CourtOperation): void {
    this.peerManager.broadcast('new_court_op', op as unknown as Record<string, unknown>);
  }

  /** Gossip a signed standing order operation (already admitted here) so every node queues it for the next block. */
  broadcastStandingOp(op: StandingOperation): void {
    this.peerManager.broadcast('new_standing_op', op as unknown as Record<string, unknown>);
  }

  /** Gossip a proof-of-human operation (already admitted here) so every node queues it for the next block. */
  broadcastHumanOp(op: HumanOperation): void {
    this.peerManager.broadcast('new_human_op', op as unknown as Record<string, unknown>);
  }

  /** Gossip a signed panel operation so every node queues it for the next block. */
  broadcastPanelOp(op: PanelOperation): void {
    this.peerManager.broadcast('new_panel_op', op as unknown as Record<string, unknown>);
  }

  /** Gossip a signed tagging operation so every node queues it for the next block. */
  broadcastTaggingOp(op: TaggingOperation): void {
    this.peerManager.broadcast('new_tagging_op', op as unknown as Record<string, unknown>);
  }

  /** Gossip an approved parameter change so every node queues it for the next block. */
  broadcastParamChange(change: ParamChange): void {
    this.peerManager.broadcast('new_param_change', change as unknown as Record<string, unknown>);
  }

  /** Gossip a computer's enrollment or duty message so every node queues it for the next block. */
  broadcastValidatorChange(change: ValidatorChange): void {
    this.peerManager.broadcast('new_validator_change', change as unknown as Record<string, unknown>);
  }

  /** Gossip double-sign evidence so every node queues it for the next block. */
  broadcastEvidence(ev: EquivocationEvidence): void {
    this.peerManager.broadcast('new_evidence', ev as unknown as Record<string, unknown>);
  }

  /**
   * Send what is waiting for a block to peers again: the runner does this once
   * a minute. Everything is sent once when it is made, so what was made while
   * this node had no connection never left it, and a payment the wallet showed
   * as waiting for the network was dropped after an hour although the network
   * was back in a minute. A peer that has an item already ignores it.
   * (Registrations and review operations have rules of their own: the runner's
   * checkLocalQueues. Evidence is made by every node for itself.)
   */
  resendWaiting(): void {
    if (this.peerManager.getPeerCount() === 0) return;
    const now = Math.floor(Date.now() / 1000);
    const payments = transactionStore(this.db)
      .findUnblockedTransactions()
      .filter((t) => txTimestampProblem(t.timestamp, now) === null);
    // More than fit: another part of them each time.
    const from = Math.floor(Math.random() * Math.max(1, payments.length - MAX_RESEND + 1));
    for (const t of payments.slice(from, from + MAX_RESEND)) this.broadcastTransaction({ ...txRowToWire(t) });
    for (const op of drainVouchOperations(this.db, MAX_RESEND)) this.broadcastVouchOp(op);
    for (const op of drainMinerOperations(this.db, MAX_RESEND)) this.broadcastMinerOp(op);
    for (const op of drainTaggingOperations(this.db, MAX_RESEND)) this.broadcastTaggingOp(op);
    for (const { op } of pageCourtQueue(this.db, [], MAX_RESEND)) if (op) this.broadcastCourtOp(op);
    for (const op of pendingStandingOperations(this.db, undefined, MAX_RESEND)) this.broadcastStandingOp(op);
    for (const change of drainParamChanges(this.db)) this.broadcastParamChange(change);
    for (const change of pendingValidatorChanges(this.db, MAX_RESEND)) this.broadcastValidatorChange(change);
  }

  /** Start the P2P WebSocket server and connect to the network */
  start(): void {
    this.server = createServer();
    // Cap inbound message size (audit #19). ws defaults to a 100 MiB frame
    // limit, so before this one peer could make the node buffer 100 MiB of
    // attacker-chosen bytes per message. The same cap applies to the sockets
    // this node dials (peer.ts) and to what it sends: one limit everywhere,
    // sized so the largest valid block always fits (core/block-size.ts).
    this.wss = new WebSocketServer({ server: this.server, maxPayload: MAX_MESSAGE_BYTES });

    this.wss.on('connection', (ws, req) => {
      const remoteAddress = req.socket.remoteAddress ?? 'unknown';
      this.peerManager.handleIncomingConnection(ws, remoteAddress);
    });

    const host = this.config.p2pHost;
    const onListening = () => {
      logger.info('p2p', 'P2P node listening', { port: this.getP2PPort(), host: host || 'all interfaces' });
      // Tell peers where this node can be reached, and only then start
      // looking for them: the handshake carries the port.
      this.peerManager.setListenPort(this.getP2PPort(), listensOnThisMachineOnly(host));
      this.discovery.start();
    };
    if (host && host !== '0.0.0.0') {
      this.server.listen(this.config.p2pPort, host, onListening);
    } else {
      this.server.listen(this.config.p2pPort, onListening);
    }

    // Start chain sync after a brief delay to allow connections, then keep
    // retrying on an interval. A single one-shot attempt was a race: a node
    // that reconnects (an operator restart, a heal after a partition)
    // slightly after the first tick would no-op and never catch up,
    // stranding it behind the chain head forever. startSync() returns early
    // when it's already syncing or already caught up, so polling is cheap.
    // The first fire is still at +2s (matching the old behavior); the
    // interval is what makes a fallen-behind validator reliably pull the
    // blocks it missed until it reaches the head.
    this.syncInterval = setInterval(() => {
      // Keep the height we advertise to peers in step with our committed
      // chain head. In BFT mode blocks commit through BftBlockProducer,
      // which (unlike the authority/sync apply paths) never updated the
      // gossip-layer height — so without this a validator would advertise
      // height 0 forever, no peer could tell it had advanced, and catch-up
      // sync could never trigger. Refresh first, then attempt a sync.
      this.peerManager.setBlockHeight(getLatestBlock(this.db)?.number ?? 0);
      this.chainSync.startSync();
    }, 2000);

    // Keep connections alive, and notice the ones that are not
    this.pingInterval = setInterval(() => this.peerManager.pingPeers(), PING_INTERVAL_MS);

    // Tx-gossip handling lives in the constructor (above) so tests that
    // wire their own WebSocket server can use it without calling start().
  }

  /**
   * The actual port this node's P2P server is bound to. Useful when
   * configured with port 0 (ephemeral) so other nodes can know where
   * to connect. Returns -1 before the server has started or after stop.
   */
  getP2PPort(): number {
    if (!this.server) return -1;
    const addr = this.server.address();
    if (typeof addr === 'object' && addr !== null) {
      return (addr as { port: number }).port;
    }
    return -1;
  }

  /**
   * Resolves once the P2P server has bound its port and is accepting
   * connections. Tests use this to wait for ephemeral-port allocation
   * before reading getP2PPort().
   */
  waitForP2PListening(): Promise<void> {
    if (!this.server) return Promise.reject(new Error('AENode not started'));
    if (this.server.listening) return Promise.resolve();
    return new Promise((resolve) => {
      this.server!.once('listening', () => resolve());
    });
  }

  /**
   * Broadcast a new block to all peers. The payload includes:
   *   - the serialized block header
   *   - the txIds list (so followers can re-derive merkleRoot)
   *   - the full transactions (so followers can replay state from scratch)
   */
  broadcastBlock(
    block: Record<string, unknown>,
    txIds: string[],
    transactions: WireTransaction[],
  ): void {
    const serialized = serializeBlock(block);
    this.peerManager.broadcast('new_block', { ...serialized, txIds, transactions });
  }

  /** Broadcast a new transaction to all peers */
  broadcastTransaction(tx: Record<string, unknown>): void {
    this.peerManager.broadcast('new_transaction', tx);
  }

  /** Gracefully shut down the node */
  stop(): void {
    this.discovery.stop();

    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }

    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }

    this.peerManager.disconnectAll();

    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }

    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  getStatus(): {
    nodeId: string;
    blockHeight: number;
    peerCount: number;
    isValidator: boolean;
    isSyncing: boolean;
  } {
    return {
      nodeId: this.config.nodeId,
      blockHeight: this.peerManager.getBlockHeight(),
      peerCount: this.peerManager.getPeerCount(),
      isValidator: this.consensus.isLocalValidator(),
      isSyncing: this.chainSync.getState().isSyncing,
    };
  }
}
