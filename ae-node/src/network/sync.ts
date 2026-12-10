import { DatabaseSync } from 'node:sqlite';
import { getLatestBlock, getBlock, blockStore } from '../core/block.js';
import { serializeBlock } from './messages.js';
import { SqliteTransactionStore } from '../core/stores/SqliteTransactionStore.js';
import {
  validateIncomingBlock,
  checkBlockContentIntegrity,
  checkParentCertificateSeal,
  validateBlockTimestamp,
  DEFAULT_MAX_TIMESTAMP_DRIFT_SEC,
  type IncomingBlockPayload,
  type ValidationResult,
} from './block-validator.js';
import type { WebSocket } from 'ws';
import type { PeerManager } from './peer.js';
import type { IConsensusEngine } from '../core/consensus/IConsensusEngine.js';
import type { IValidatorSet } from '../core/consensus/IValidatorSet.js';
import { verifyCommitCertificate, type CommitCertificate } from '../core/consensus/commit-certificate.js';
import { chainDomainFor } from '../core/consensus/chain-domain.js';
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

export interface SyncState {
  isSyncing: boolean;
  targetHeight: number;
  currentHeight: number;
  syncPeer: string | null;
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

  /**
   * Verdicts on live candidates for our next height, by
   * `headHash:blockHash`, so a block relayed again under another round tag
   * (or by another peer) is not re-verified. Scoped to the head by the key.
   */
  private readonly liveVerdicts = new Map<string, ValidationResult>();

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
        const lastSent = blocks[blocks.length - 1]?.number;
        const askedTo = Math.min(expectedFrom + BATCH_SIZE - 1, this.state.targetHeight);
        if (typeof lastSent === 'number' && lastSent < askedTo) {
          // A short reply: the peer has less than it claimed. Believe what it
          // showed us, and let the next startSync choose again.
          this.peerManager.resetPeerHeight(senderId, senderPublicKey, Math.max(lastSent, this.state.currentHeight));
          this.finishSync();
          return;
        }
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

      for (let i = from; i <= to; i++) {
        const block = getBlock(this.db, i);
        if (!block) break; // no more blocks
        const serialized = serializeBlock(block as unknown as Record<string, unknown>);
        const txRows = txStore.findTransactionsByBlock(i);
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
        // Block 1's parent is genesis (no cert) — left undefined so
        // validateIncomingBlock skips the parent-cert check.
        const parentCertificate =
          i >= 2 ? (bStore.findCommitCertificate(i - 1) ?? undefined) : undefined;
        // This block's own certificate, so the receiver can check it was
        // finalized before applying it (see the blocks:received handler).
        const commitCertificate = bStore.findCommitCertificate(i) ?? undefined;
        // The validator-set snapshot from block N-1 — what signed the
        // cert. Without this, slashed validators' old signatures fail
        // to verify because their entries are inactive in the current set.
        // bigint stake → string for JSON serialization, mirroring
        // BftBlockProducer's live-gossip path. The receiver's
        // validateIncomingBlock parses stake back to bigint via
        // SnapshotValidatorSet. Without this, JSON.stringify throws
        // "Do not know how to serialize a BigInt" the moment a sync reply
        // includes any block N >= 2 (every one of which carries a snapshot),
        // which silently broke catch-up sync for a restarted validator.
        const parentValidatorSnapshotRaw =
          i >= 2 ? (bStore.findValidatorSnapshot(i - 1) ?? undefined) : undefined;
        const parentValidatorSnapshot = parentValidatorSnapshotRaw
          ? parentValidatorSnapshotRaw.map((v) => ({
              ...v,
              stake: v.stake.toString() as unknown as bigint,
            }))
          : undefined;
        blocks.push({
          ...serialized,
          txIds,
          transactions,
          parentCertificate,
          parentValidatorSnapshot,
          commitCertificate,
        });
      }

      // ws is the raw WebSocket passed through from peer.ts
      this.peerManager.sendToWs(ws as WebSocket, 'blocks', blocks);
    });

    // ── Live gossip: a candidate for our next height. Nothing here applies
    //    it (BftBlockProducer applies a block only with a commit certificate
    //    for its hash); this checks it fully, so a valid one can be relayed
    //    onward, and learns how far the sender has got.
    this.peerManager.on(
      'block:received',
      (data: unknown, senderId: string, senderPublicKey: string, relay?: () => void) => {
        const blockData = data as IncomingBlockPayload;
        if (typeof blockData?.number !== 'number' || !Number.isSafeInteger(blockData.number)) return;

        // A gossiped block is a CANDIDATE: its sender has not committed it.
        // What it does show is that the sender holds the block before it,
        // which is what catch-up sync needs to know. Recording the candidate's
        // own height (as this used to) made every node that saw a candidate
        // for the next height believe its sender was a block ahead, and start
        // a sync for a block that did not exist yet.
        this.peerManager.recordPeerHeight(senderId, senderPublicKey, blockData.number - 1);
        if (this.state.isSyncing) return; // ignore gossip during sync

        // Only a block at exactly our next height is checked here. One further
        // ahead means WE are behind (the periodic catch-up sync pulls the
        // gap); an older one is already decided.
        const head = getLatestBlock(this.db);
        const localHeight = head?.number ?? 0;
        if (blockData.number !== localHeight + 1) return;

        // The clock check depends on the time, so it runs every time and is
        // never cached.
        if (typeof blockData.timestamp !== 'number') return;
        const ts = validateBlockTimestamp(
          blockData.timestamp,
          Math.floor(Date.now() / 1000),
          DEFAULT_MAX_TIMESTAMP_DRIFT_SEC,
        );
        if (!ts.valid) return;

        // Per copy: the contents must be the ones the hash commits to, and
        // the parent certificate the one it seals. Then the expensive part
        // (certificate signatures, operation signatures), which depends only
        // on what the hash commits to, once per hash at this head.
        const integrity = checkBlockContentIntegrity(blockData);
        const seal = integrity.valid ? checkParentCertificateSeal(blockData) : integrity;
        if (!seal.valid) return;
        const key = `${head?.hash ?? ''}:${blockData.hash}`;
        let verdict = this.liveVerdicts.get(key);
        if (!verdict) {
          verdict = validateIncomingBlock(this.db, this.consensus, blockData, senderId, senderPublicKey, {
            bftValidatorSet: this.validatorSet,
            // The envelope sender is whoever relayed this copy: peer.ts
            // re-wraps every relayed block under the relayer's own key, and
            // the payload does not name its producer. Who sent it proves
            // nothing either way; finality does.
            skipProducerCheck: true,
            // The parent certificate's precommits were signed when the parent
            // was decided, which can be longer ago than the per-vote replay
            // window after a slow round. Its signatures and quorum still count.
            skipCertTimestampWindow: true,
            // Checked just above.
            skipBlockTimestampWindow: true,
          });
          if (this.liveVerdicts.size >= 256) this.liveVerdicts.clear();
          this.liveVerdicts.set(key, verdict);
        }
        if (!verdict.valid) {
          // Never a ban on this path. The block may have been relayed by an
          // honest node (bans here once cut honest validators off each other
          // over one bad block, and on a network of three or fewer that alone
          // stops the chain), and refusing it already stops it here: it is
          // not relayed.
          logger.debug('sync', `not relaying gossiped block ${blockData.number}: ${verdict.error ?? 'invalid'}`);
          return;
        }
        relay?.();
      },
    );
  }

  private finishSync(): void {
    this.clearBatchTimeout();
    this.state.isSyncing = false;
    this.state.syncPeer = null;
    this.syncPeerKey = null;
  }
}
