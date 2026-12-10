import { DatabaseSync } from 'node:sqlite';
import { getLatestBlock, getBlock, blockStore } from '../core/block.js';
import { serializeBlock } from './messages.js';
import { SqliteTransactionStore } from '../core/stores/SqliteTransactionStore.js';
import { validateIncomingBlock, type IncomingBlockPayload } from './block-validator.js';
import { jsonBytes, MAX_MESSAGE_BYTES } from '../core/block-size.js';
import type { WebSocket } from 'ws';
import type { PeerManager } from './peer.js';
import type { IConsensusEngine } from '../core/consensus/IConsensusEngine.js';
import type { IValidatorSet } from '../core/consensus/IValidatorSet.js';
import { verifyCommitCertificate, type CommitCertificate } from '../core/consensus/commit-certificate.js';
import { chainDomainFor } from '../core/consensus/chain-domain.js';
import { blockVrfProblem } from '../core/consensus/block-vrf.js';
import { logger } from '../node/logger.js';

/**
 * Is this validation failure a transient ordering race rather than misbehaviour?
 *
 * Two honest nodes on a live chain constantly disagree by a block or two: the
 * height is checked before validation runs, and the chain can advance in
 * between. The peer that answers a moment late is not dishonest, and banning
 * them permanently partitions the network — the ban list is memory-only with no
 * expiry, so it outlives the race by hours.
 *
 * Kept as a narrow allowlist matched on the validator's own message text. Only
 * height and parent-linkage failures qualify; anything cryptographic (hash,
 * signature, certificate, merkle root) falls through and still bans, because
 * those cannot happen by accident.
 */
export function isOrderingFailure(error?: string): boolean {
  if (!error) return false;
  const e = error.toLowerCase();
  return (
    e.includes('height gap') ||
    e.includes('previous hash mismatch') ||
    e.includes('previous block') ||
    e.includes('already') ||
    // A MISSING parent certificate can be a race; a wrong one cannot (a bad
    // certificate, a seal mismatch, one for a different block), so those ban.
    (e.includes('parent') && e.includes('missing'))
  );
}

/**
 * Failures that say something about THIS node, not the peer: the block is
 * signed by an account this node has not heard of. Accounts still reach
 * nodes by gossip as well as on chain, so an honest block can name one that
 * a given node missed. Refuse the block, but do not ban the sender for it: a
 * ban here cut honest validators off each other, and on a network of three
 * or fewer that alone stops the chain.
 */
function isLocalKnowledgeGap(error?: string): boolean {
  return !!error && error.includes('is not a known account');
}

const BATCH_SIZE = 100;

/**
 * Most bytes of blocks in one sync reply. A reply stops before the block that
 * would pass this (but always carries at least one), so it fits in a message
 * (MAX_MESSAGE_BYTES) however large the blocks are: 100 blocks per reply with
 * no byte bound could pass the peers' message limit, the reply was dropped,
 * and a new or restarted node could never catch up.
 */
export const SYNC_REPLY_MAX_BYTES = 12 * 1024 * 1024;

export interface SyncState {
  isSyncing: boolean;
  targetHeight: number;
  currentHeight: number;
  syncPeer: string | null;
}

/**
 * One block as a sync reply carries it: the block, its transaction ids and
 * full transactions (for replay), the certificate for its parent, and its own
 * certificate when this node holds one. The continuation file carries the
 * stopped chain's last block in this same form (node/continuation.ts), so a
 * node one block behind replays it exactly as catch-up sync would.
 */
export function syncBlockEntry(
  db: DatabaseSync,
  block: NonNullable<ReturnType<typeof getBlock>>,
  txStore: SqliteTransactionStore = new SqliteTransactionStore(db),
  bStore: ReturnType<typeof blockStore> = blockStore(db),
): Record<string, unknown> {
  const serialized = serializeBlock(block as unknown as Record<string, unknown>);
  const txRows = txStore.findTransactionsByBlock(block.number);
  const txIds = txRows.map((t) => t.id);
  const transactions = txRows.map((t) => ({
    id: t.id,
    from: t.from,
    to: t.to,
    amount: t.amount,
    fee: t.fee,
    netAmount: t.netAmount,
    pointType: t.pointType,
    isInPerson: t.isInPerson,
    // recipientIsHuman and receiverSignature are part of the SIGNED
    // payload (core/transaction.ts:440-463) and, for in-person txs, are
    // what the countersignature check needs. Omitting them here made a
    // syncing node default them to false/null (runner.ts sync path uses
    // `?? false` / `?? null`), so the replayed tx no longer matched its
    // own signature or reproduced the merkle root, and the node wedged on
    // the first block carrying such a tx. The live-gossip path
    // (txRowToWire) already ships both.
    recipientIsHuman: t.recipientIsHuman,
    receiverSignature: t.receiverSignature,
    memo: t.memo,
    signature: t.signature,
    timestamp: t.timestamp,
  }));
  // Block N's parentCertificate proves block N-1 was finalized.
  // Block 1's parent is genesis (no cert), left undefined so
  // validateIncomingBlock skips the parent-cert check.
  const parentCertificate =
    block.number >= 2 ? (bStore.findCommitCertificate(block.number - 1) ?? undefined) : undefined;
  // This block's own certificate, so the receiver can check it was
  // finalized before applying it (see the blocks:received handler).
  const commitCertificate = bStore.findCommitCertificate(block.number) ?? undefined;
  // No validator-set snapshot: receivers verify certificates against their
  // own snapshot for the height (validateIncomingBlock), never one a sender
  // supplies, so it was only bytes (up to a few hundred KiB a block on a
  // large set). Live gossip stopped sending it for the same reason.
  return {
    ...serialized,
    txIds,
    transactions,
    parentCertificate,
    commitCertificate,
  };
}

export class ChainSync {
  private db: DatabaseSync;
  private peerManager: PeerManager;
  private consensus: IConsensusEngine;
  /**
   * Validator set used for cert checks on incoming blocks.
   * validateIncomingBlock REQUIRES every block N >= 2 to ship a valid
   * parentCertificate, and catch-up sync additionally requires proof that
   * each block itself was certified.
   */
  private validatorSet: IValidatorSet;
  private state: SyncState = {
    isSyncing: false,
    targetHeight: 0,
    currentHeight: 0,
    syncPeer: null,
  };
  /**
   * Sync apply handler — fires on 'blocks:received' (historical blocks
   * arriving in response to a get_blocks request during catch-up sync).
   * These blocks were already committed on the chain we're syncing from;
   * live gossip is owned by BftBlockProducer, never persisted here.
   */
  private onSyncBlockApply: ((block: Record<string, unknown>) => boolean) | null = null;

  // ── Stall watchdog ──────────────────────────────────────────────────
  // A get_blocks request that never gets answered (dropped message, a peer
  // that went away mid-batch) would otherwise leave isSyncing=true forever,
  // and since startSync() early-returns while syncing the follower wedges
  // until it reconnects. The watchdog re-requests the outstanding batch a few
  // times, then gives up and frees isSyncing so the next periodic startSync
  // can retry — possibly against a different, healthier peer.
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private batchRetries = 0;
  private readonly batchTimeoutMs: number;
  private readonly maxBatchRetries: number;
  /** Public key of the peer the current sync is pinned to. */
  private syncPeerKey: string | null = null;

  // ── Peer cool-down ──────────────────────────────────────────────────
  // A peer that claimed to be ahead and then gave us nothing (an empty
  // reply, blocks that do not follow ours, no answer at all) is left out of
  // peer selection for a while, longer each time it happens again. Before
  // this, sync always picked the highest claim and the claim never came
  // down, so one peer advertising a made-up height pinned every sync to
  // itself while honest peers that had the blocks sat unused.
  private readonly cooldowns = new Map<string, { until: number; strikes: number }>();
  private readonly peerCooldownMs: number;
  private readonly maxPeerCooldownMs: number;
  private readonly random: () => number;
  private readonly maxReplyBytes: number;

  constructor(
    db: DatabaseSync,
    peerManager: PeerManager,
    consensus: IConsensusEngine,
    validatorSet: IValidatorSet,
    options?: {
      batchTimeoutMs?: number;
      maxBatchRetries?: number;
      /** First cool-down for a peer that let a sync down; doubles per repeat. Default 30 s. */
      peerCooldownMs?: number;
      /** Longest cool-down. Default 5 minutes. */
      maxPeerCooldownMs?: number;
      /** Random source for peer selection (tests). */
      random?: () => number;
      /** Most bytes of blocks per sync reply this node serves. Default SYNC_REPLY_MAX_BYTES. */
      maxReplyBytes?: number;
    },
  ) {
    this.db = db;
    this.peerManager = peerManager;
    this.consensus = consensus;
    this.validatorSet = validatorSet;
    this.batchTimeoutMs = options?.batchTimeoutMs ?? 8000;
    this.maxBatchRetries = options?.maxBatchRetries ?? 3;
    this.peerCooldownMs = options?.peerCooldownMs ?? 30_000;
    this.maxPeerCooldownMs = options?.maxPeerCooldownMs ?? 300_000;
    this.random = options?.random ?? Math.random;
    this.maxReplyBytes = Math.min(options?.maxReplyBytes ?? SYNC_REPLY_MAX_BYTES, SYNC_REPLY_MAX_BYTES);
    this.setupListeners();
  }

  /**
   * Set the sync-path handler. Catch-up sync persists historical blocks
   * here (after validateIncomingBlock and the certificate proof have
   * passed), while live gossip is owned by BftBlockProducer, which
   * subscribes to 'block:received' directly.
   */
  setSyncBlockApplyHandler(handler: (block: Record<string, unknown>) => boolean): void {
    this.onSyncBlockApply = handler;
  }

  getState(): SyncState {
    return { ...this.state };
  }

  /**
   * Start syncing from a connected peer that says it is ahead of us. Picked at
   * random among those not cooling down (see cooldowns), not always the
   * highest claim: a claim costs nothing to make, so the highest one is the
   * one an attacker would make.
   */
  startSync(): void {
    if (this.state.isSyncing) return;

    const peers = this.peerManager.getConnectedPeers();
    if (peers.length === 0) return;

    const localHeight = getLatestBlock(this.db)?.number ?? 0;
    const now = Date.now();
    const ready = peers.filter(
      (p) => p.blockHeight > localHeight && (this.cooldowns.get(p.publicKey)?.until ?? 0) <= now,
    );
    if (ready.length === 0) return; // caught up, or every peer ahead is cooling down

    const peer = ready[Math.min(ready.length - 1, Math.floor(this.random() * ready.length))];
    this.state = {
      isSyncing: true,
      targetHeight: peer.blockHeight,
      currentHeight: localHeight,
      syncPeer: peer.id,
    };
    this.syncPeerKey = peer.publicKey;
    this.batchRetries = 0;

    this.requestNextBatch();
  }

  /**
   * The sync peer let us down: lower its recorded height to what it actually
   * delivered, cool it down (doubling on each repeat), and end this sync so the
   * next periodic startSync can try another peer.
   */
  private penalizeSyncPeer(reason: string, deliveredHeight: number): void {
    const id = this.state.syncPeer;
    const key = this.syncPeerKey;
    if (id && key) {
      this.peerManager.resetPeerHeight(id, key, deliveredHeight);
      const strikes = (this.cooldowns.get(key)?.strikes ?? 0) + 1;
      const ms = Math.min(this.peerCooldownMs * 2 ** (strikes - 1), this.maxPeerCooldownMs);
      if (this.cooldowns.size >= 1000) this.cooldowns.clear();
      this.cooldowns.set(key, { until: Date.now() + ms, strikes });
      logger.info('sync', `sync peer ${id.slice(0, 10)}… ${reason}; asking other peers for ${Math.round(ms / 1000)}s`);
    }
    this.finishSync();
  }

  /** True while `publicKey` is cooling down after letting a sync down. Test / observability hook. */
  isCoolingDown(publicKey: string): boolean {
    return (this.cooldowns.get(publicKey)?.until ?? 0) > Date.now();
  }

  private requestNextBatch(): void {
    if (!this.state.syncPeer) return;

    const fromHeight = this.state.currentHeight + 1;
    const toHeight = Math.min(fromHeight + BATCH_SIZE - 1, this.state.targetHeight);

    this.peerManager.sendTo(this.state.syncPeer, 'get_blocks', {
      fromHeight,
      toHeight,
    });
    // Arm the watchdog for THIS request. If no batch advances us past
    // fromHeight before it fires, we re-request (or give up).
    this.armBatchTimeout(fromHeight);
  }

  private armBatchTimeout(expectedFromHeight: number): void {
    this.clearBatchTimeout();
    this.batchTimer = setTimeout(() => this.onBatchTimeout(expectedFromHeight), this.batchTimeoutMs);
    // The watchdog must never keep a node's event loop alive on its own.
    this.batchTimer.unref?.();
  }

  private clearBatchTimeout(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
  }

  private onBatchTimeout(expectedFromHeight: number): void {
    if (!this.state.isSyncing) return;
    // If the next needed height moved, a reply already landed and re-armed;
    // this is a stale timer, ignore it.
    if (this.state.currentHeight + 1 !== expectedFromHeight) return;

    if (this.batchRetries < this.maxBatchRetries) {
      this.batchRetries++;
      this.requestNextBatch(); // re-request the same, unanswered batch
    } else {
      // Give up on this peer: it claimed blocks it will not send. Freeing
      // isSyncing lets the next periodic startSync try another peer, and the
      // cool-down stops it picking this one straight back.
      this.penalizeSyncPeer('did not answer', this.state.currentHeight);
    }
  }

  private setupListeners(): void {
    // ── Catch-up sync: a batch of historical blocks arrives in response
    //    to our get_blocks request. Validate each one against our local
    //    chain before applying. As of Session 10, sync replies ship the
    //    full txIds for each historical block (fetched from the
    //    tx-to-block linkage), so the merkle re-derivation runs the same
    //    way it does for live gossip.
    this.peerManager.on(
      'blocks:received',
      (data: unknown, senderId: string, senderPublicKey: string) => {
        if (!this.state.isSyncing) return;
        if (senderId !== this.state.syncPeer) return;

        const blocks = data as Array<IncomingBlockPayload>;
        const expectedFrom = this.state.currentHeight + 1;
        // A late answer to an earlier request (we asked again after a
        // timeout and both answers came): all of it is below what we are
        // asking for now. Ignore it; the current request is still due and its
        // watchdog stays armed. Acting on it used to clear that watchdog and
        // send the same request a second time.
        if (
          Array.isArray(blocks) &&
          blocks.length > 0 &&
          blocks.every((b) => typeof b?.number === 'number' && b.number < expectedFrom)
        ) {
          return;
        }

        // A reply landed for the outstanding request — cancel the watchdog.
        this.clearBatchTimeout();

        if (!Array.isArray(blocks) || blocks.length === 0) {
          // It said it was ahead of us and then had nothing to send.
          this.penalizeSyncPeer('had no blocks to send', this.state.currentHeight);
          return;
        }
        let applied = 0;

        for (let idx = 0; idx < blocks.length; idx++) {
          const blockData = blocks[idx];
          // A retried request can bring back blocks we already applied on a
          // previous (late) reply. Skip them: validating a stale block against
          // our now-advanced head would fail and wrongly ban an honest peer
          // that simply answered our retry.
          // Compare against the LIVE chain head, not the height captured when
          // this sync began. Gossip keeps committing while a batch is in
          // flight — a healthy two-node chain can advance seven blocks in under
          // a second — so `this.state.currentHeight` goes stale inside this very
          // loop. A block we already hold then slips past this guard, fails
          // validation with "Height gap: expected N+1, got N", and the peer is
          // banned for answering a question we had already answered ourselves.
          const liveHead = getLatestBlock(this.db)?.number ?? this.state.currentHeight;
          if (blockData.number <= liveHead) continue;

          const result = validateIncomingBlock(
            this.db,
            this.consensus,
            blockData,
            senderId,
            senderPublicKey,
            {
              bftValidatorSet: this.validatorSet,
              // Who SENT a historical block says nothing about whether it is
              // valid: the certificates do. The sender is whichever peer we
              // asked, and checking it against the validator set we have
              // replayed so far (the set as of an old height) rejected, and
              // banned, every current validator once the original validators
              // had all left. A new node could then never join. The block's
              // own certificate (checked below) and its sealed parent
              // certificate prove it was finalized whoever relays it.
              skipProducerCheck: true,
              // Catch-up sync ships historical certs whose precommits are
              // older than the per-vote replay window — skip the timestamp
              // check on the inner votes, the outer checks (height, hash,
              // quorum, signatures) still all run.
              skipCertTimestampWindow: true,
              // Same reasoning for the block-timestamp drift check
              // (Session 44): historical blocks have legitimately old
              // timestamps. Live gossip below leaves this enforced.
              skipBlockTimestampWindow: true,
              // A final block is applied whatever its size; the size limit
              // binds before anyone votes (checkBlockContentIntegrity).
              skipSizeLimit: true,
            },
          );
          if (!result.valid) {
            // Only ban for failures that mean the peer is actually dishonest.
            //
            // A height or ordering mismatch means the two of us are momentarily
            // out of step. That is routine on a live chain and says nothing
            // about their honesty. Banning on it partitions the network over a
            // transient race, and the ban outlives its cause because the list
            // is memory-only with no expiry — the peer is healthy again seconds
            // later but stays locked out until somebody restarts the node.
            //
            // Cryptographic failures are different: a bad hash, signature or
            // certificate cannot happen by accident.
            if (isLocalKnowledgeGap(result.error)) {
              this.finishSync();
              return;
            }
            if (isOrderingFailure(result.error)) {
              // Not proof of dishonesty, but no use to us either: blocks that
              // skip heights or build on a different parent. Try others.
              this.penalizeSyncPeer(`sent a block that does not follow ours (${result.error})`, this.state.currentHeight);
              return;
            }
            this.peerManager.banPeer(senderPublicKey, `bad sync block: ${result.error ?? 'unknown'}`);
            this.finishSync();
            return;
          }

          // Proof that THIS block was finalized, before we apply it.
          //
          // validateIncomingBlock proves the PARENT was finalized (via the
          // parent certificate). Nothing proved the block itself was, so the
          // newest block of every reply was taken on the peer's word: a
          // dishonest peer could append a block nobody committed and we would
          // build on it. The proof is either the certificate the peer ships
          // for this block or the parent certificate of the next block in the
          // same reply, checked against the validators we hold right now
          // (the set that votes on this height). With neither, stop here
          // without blaming the peer: the newest block's certificate may
          // simply not exist yet, and the next round of sync picks it up.
          {
            const proof: CommitCertificate | undefined =
              blockData.commitCertificate ?? blocks[idx + 1]?.parentCertificate;
            if (!proof) {
              // Keep what was proven. A reply that proved nothing at all is a
              // peer claiming more than it can show: try others for a while.
              if (applied === 0) {
                this.penalizeSyncPeer('sent a block with no commit certificate', this.state.currentHeight);
              } else {
                this.peerManager.resetPeerHeight(senderId, senderPublicKey, this.state.currentHeight);
                this.finishSync();
              }
              return;
            }
            const proofOk =
              proof !== null &&
              typeof proof === 'object' &&
              proof.height === blockData.number &&
              proof.blockHash === blockData.hash &&
              verifyCommitCertificate(proof, this.validatorSet, {
                skipTimestampWindow: true,
                chainDomain: chainDomainFor(this.db),
              }).valid;
            if (!proofOk) {
              this.peerManager.banPeer(
                senderPublicKey,
                `bad sync block: block ${blockData.number} has no valid commit certificate`,
              );
              this.finishSync();
              return;
            }
            // The proposer it names must be the one scheduled for some round up
            // to the round it committed in: the vote gate's own check
            // (block-vrf.ts), against the roster this node replayed
            // (proposer-roster.ts), so a node that caught up agrees with the
            // validators that voted.
            const schedule = blockVrfProblem(this.db, blockData, { round: proof.round, validatorSet: this.validatorSet });
            if (schedule) {
              this.peerManager.banPeer(senderPublicKey, `bad sync block: ${schedule}`);
              this.finishSync();
              return;
            }
            // Hand the apply step the certificate we actually checked, so the
            // node keeps one for its head even if the next block never
            // arrives. Without it, this node would propose its next block with
            // no parent certificate, and that block gets refused.
            blockData.commitCertificate = proof;
          }

          if (this.onSyncBlockApply) {
            const ok = this.onSyncBlockApply(blockData as unknown as Record<string, unknown>);
            if (!ok) {
              this.finishSync();
              return;
            }
          }
          this.state.currentHeight = blockData.number;
          applied++;
        }

        // Blocks skipped above as already held still count: the live chain
        // moved while the reply was in flight, which is nobody's fault.
        const liveHead = getLatestBlock(this.db)?.number ?? this.state.currentHeight;
        this.state.currentHeight = Math.max(this.state.currentHeight, liveHead);

        // Update peer manager's block height
        this.peerManager.setBlockHeight(this.state.currentHeight);

        // Progress made — reset the retry budget for the next batch.
        this.batchRetries = 0;
        if (applied > 0 && this.syncPeerKey) this.cooldowns.delete(this.syncPeerKey);

        if (this.state.currentHeight >= this.state.targetHeight) {
          this.finishSync();
          return;
        }
        // A reply shorter than asked for is normal: replies are capped by
        // bytes (SYNC_REPLY_MAX_BYTES), so large blocks come a few at a time.
        // Ask for the rest. A peer that has less than it claimed answers the
        // next request with nothing, and is cooled down for it (above). This
        // used to end the sync on any short reply and lower the peer's
        // height, so a chain of large blocks could only be fetched a reply
        // per sync tick, and the peer chosen again had to be rediscovered.
        this.requestNextBatch();
      },
    );

    // Handle block requests from other peers. Each historical block ships
    // with both its txIds (for merkleRoot re-derivation), its full
    // transaction data (for follower replay), AND its parentCertificate
    // (the cert for block N-1, fetched from local storage). The cert
    // lets a fresh BFT validator verify each block's parent without
    // ever having seen the consensus round that produced it.
    this.peerManager.on('blocks:requested', (data: unknown, ws: unknown) => {
      const req = data as { fromHeight: number; toHeight: number };
      const blocks: Array<Record<string, unknown>> = [];
      const txStore = new SqliteTransactionStore(this.db);
      const bStore = blockStore(this.db);

      const from = Math.max(0, req.fromHeight);
      const to = Math.min(req.toHeight, from + BATCH_SIZE - 1);
      let bytes = 0;

      for (let i = from; i <= to; i++) {
        const block = getBlock(this.db, i);
        if (!block) break; // no more blocks
        const entry = syncBlockEntry(this.db, block, txStore, bStore);
        // Stop at the byte budget, but always send at least one block: the
        // largest valid block, with its certificates, fits in one message.
        const size = jsonBytes(entry) + 1;
        if (blocks.length > 0 && bytes + size > this.maxReplyBytes) break;
        if (size > MAX_MESSAGE_BYTES) {
          logger.warn('sync', `block ${i} is ${size} bytes with its certificates: too large for one message`);
          break;
        }
        bytes += size;
        blocks.push(entry);
      }

      // ws is the raw WebSocket passed through from peer.ts
      this.peerManager.sendToWs(ws as WebSocket, 'blocks', blocks);
    });

    // ── Live gossip: a candidate for our next height. All this path learns
    //    from it is how far the sender has got. It neither applies the block
    //    (BftBlockProducer applies a block only with a commit certificate for
    //    its hash) nor passes it on: the producer does that once a proposal
    //    names the block. This path used to relay every candidate that passed
    //    its checks, and anyone can build one that does (a block carries no
    //    producer signature), so honest nodes spread junk under their own
    //    names.
    this.peerManager.on('block:received', (data: unknown, senderId: string, senderPublicKey: string) => {
      const blockData = data as IncomingBlockPayload;
      if (typeof blockData?.number !== 'number' || !Number.isSafeInteger(blockData.number)) return;
      // A gossiped block is a CANDIDATE: its sender has not committed it.
      // What it does show is that the sender holds the block before it,
      // which is what catch-up sync needs to know. Recording the candidate's
      // own height (as this used to) made every node that saw a candidate
      // for the next height believe its sender was a block ahead, and start
      // a sync for a block that did not exist yet.
      this.peerManager.recordPeerHeight(senderId, senderPublicKey, blockData.number - 1);
    });
  }

  private finishSync(): void {
    this.clearBatchTimeout();
    this.state.isSyncing = false;
    this.state.syncPeer = null;
    this.syncPeerKey = null;
  }
}
