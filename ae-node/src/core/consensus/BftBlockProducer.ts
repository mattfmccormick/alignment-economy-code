// BftBlockProducer — end-to-end block production in BFT mode.
//
// Wraps BftRuntime + a local block stash to drive real block production:
//
//   When local node is selected as proposer (BftDriver calls
//   blockProviderFor):
//     1. Drain pending transactions (block_number IS NULL on this node's DB)
//     2. Build the candidate block locally (computeBlockHash, etc.) WITHOUT
//        persisting — the block isn't real until consensus commits it.
//     3. Stash the IncomingBlockPayload keyed by block hash.
//     4. Broadcast the block content via the existing 'new_block' wire
//        type so every follower has the bytes by the time they need to
//        replay on commit.
//     5. Return the hash to BftDriver for inclusion in the proposal.
//
//   When ANY node receives a 'new_block' over the wire:
//     - Add the payload to the local stash. Do NOT persist yet — BFT
//       hasn't committed it. Persistence happens in onCommit.
//
//   When BftDriver fires onCommit(height, blockHash, cert):
//     - Look up the stashed payload by hash.
//     - Atomically: replay every transaction in the payload + insert the
//       block header. The runner's existing replayTransaction handles
//       idempotency (the proposer's own txs are already locally applied;
//       linkTransactionsToBlock just stamps them).
//     - Drain the stash entry.
//     - notifyHeightAdvanced + notifyFinalized on the consensus engine.
//
// Stash discipline (anyone can send a new_block, so the stash is attack
// surface):
//   - Admission: only heights head+1 and head+2, contents matching the hash,
//     and a parent certificate that verifies against the validator set.
//   - Pinning: every hash the round state references at the current height
//     (our candidate, accepted proposals, our votes, the lock, polkas) is
//     never evicted. A flood can delay content that has not been proposed
//     yet, never take away what consensus is already using.
//   - Eviction: head+2 before head+1, blocks relayed by non-validators
//     before blocks relayed by validators, oldest first; plus a cap per
//     relaying peer.
//
// When onCommit fires for a hash whose content never arrived (possible once
// a quorum can form without this node, or on an observer), the driver pauses
// at that height instead of halting, and resumes when the block arrives by
// late gossip or catch-up sync (syncToChainHead).

import { DatabaseSync } from 'node:sqlite';
import { runTransaction } from '../../db/connection.js';
import { logger } from '../../node/logger.js';
import {
  checkParentStateRoot,
  computeStateTableDigests,
  recordStateRoot,
  stateRootFromTableDigests,
  StateRootMismatchError,
} from '../state-root.js';
import {
  computeAccountRegistrationsHash,
  maxRegistrationsPerBlock,
  type AccountRegistration,
} from '../account-registration.js';
import {
  computeVouchOperationsHash,
  type VouchOperation,
} from '../../verification/vouch-operation.js';
import {
  computeMinerOperationsHash,
  type MinerOperation,
} from '../../mining/miner-operation.js';
import {
  computePanelOperationsHash,
  type PanelOperation,
} from '../../verification/panel-operation.js';
import {
  computeTaggingOperationsHash,
  type TaggingOperation,
} from '../../tagging/tagging-operation.js';
import { computeEvidenceListHash, type EquivocationEvidence } from './equivocation-evidence.js';
import { computeParamChangesHash, type ParamChange } from './param-change.js';
import { computeCourtOperationsHash, type CourtOperation } from '../../court/court-operation.js';
import { computeStandingOperationsHash, type StandingOperation } from '../standing-order.js';
import { computeHumanOperationsHash, type HumanOperation } from '../../human/operations.js';

/**
 * Sentinel thrown to unwind a successful dry run so runTransaction rolls it
 * back. A unique object rather than an Error subclass so it can never be
 * confused with a genuine replay failure, however that failure is constructed.
 */
const DRY_RUN_ROLLBACK = Symbol('bft.dryRunRollback');

/**
 * Replay a candidate block's transactions against local state, then roll the
 * whole thing back. Returns whether this node could actually apply the block.
 *
 * Exported so it can be tested directly: the interesting cases (a sender with
 * no local account row, a balance local state says is too low) are cheap to
 * construct against a bare DB and expensive to stage through a whole consensus
 * round.
 *
 * Rollback works by throwing a sentinel once the replays succeed, which makes
 * `runTransaction` unwind everything. That helper is depth-aware, so this must
 * NOT be called from inside an existing DB transaction — otherwise the rollback
 * is deferred to the outer scope and dry-run state leaks into it. The consensus
 * caller satisfies this: validation runs from message handling, not from within
 * an apply.
 */
/**
 * Filter a candidate transaction set down to the ones that actually apply, in
 * order, against current state — then roll the rehearsal back.
 *
 * Under commit-time execution nothing has moved balances yet, so the pending
 * set can legitimately contain transactions that conflict with each other: the
 * same account spending the same points twice, submitted to two validators at
 * once. That is not misbehaviour, it is the ordering question the chain exists
 * to answer.
 *
 * A proposer must answer it here rather than ship both. A block containing two
 * conflicting spends is unappliable on every node including its author, so it
 * would either be voted down or, worse, commit and fail-stop the network. First
 * in deterministic order wins; the loser stays pending and gets rejected on its
 * own merits next round.
 *
 * Iteration order comes from findUnblockedTransactions (ORDER BY id), so every
 * proposer would make the same selection from the same pending set.
 */
export function selectApplicableTransactions(
  db: DatabaseSync,
  txs: WireTransaction[],
  height: number,
): WireTransaction[] {
  if (txs.length === 0) return [];
  const kept: WireTransaction[] = [];

  try {
    runTransaction(db, () => {
      for (const wireTx of txs) {
        try {
          replayTransaction(
            db,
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
            height,
          );
          kept.push(wireTx);
        } catch {
          // Does not fit after its predecessors. Leave it pending; it is a
          // candidate for a later block, or it is a double-spend that will
          // never fit and will age out.
        }
      }
      throw DRY_RUN_ROLLBACK;
    });
  } catch (err) {
    if (err !== DRY_RUN_ROLLBACK) throw err;
  }

  return kept;
}

export function dryRunBlockTransactions(
  db: DatabaseSync,
  txs: WireTransaction[],
  height: number,
  // The block's account registrations and timestamp. They apply first, as at
  // commit, so a payment to an account this same block creates rehearses the
  // way it will really apply (accounts no longer arrive by gossip beforehand).
  registrations: AccountRegistration[] = [],
  blockTimestampSec = 0,
): { valid: boolean; error?: string } {
  if (txs.length === 0) return { valid: true };

  try {
    runTransaction(db, () => {
      if (registrations.length > 0) {
        applyBlockAccountRegistrations(db, registrations, blockTimestampSec, height);
      }
      for (const wireTx of txs) {
        replayTransaction(
          db,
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
          height,
        );
      }
      // Everything applied cleanly. Throw to roll it all back — this is a
      // rehearsal, not the performance.
      throw DRY_RUN_ROLLBACK;
    });
    /* c8 ignore next */
    return { valid: true }; // unreachable: the sentinel always throws
  } catch (err) {
    if (err === DRY_RUN_ROLLBACK) return { valid: true };
    return {
      valid: false,
      error: `does not apply against local state: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}
import {
  blockStore,
  computeBlockHash,
  computeMerkleRoot,
  getLatestBlock,
} from '../block.js';
import { transactionStore, replayTransaction } from '../transaction.js';
import { applyChainDayCycle } from '../day-cycle.js';
import {
  dropExpiredPendingTransactions,
  isTxTimestampValidForBlock,
  txTimestampProblem,
} from '../tx-expiry.js';
import { commitBlockSideEffects } from '../../mining/rewards.js';
import type { Block } from '../types.js';
import { BftRuntime } from './BftRuntime.js';
import { BlockContentUnavailableError, type IBftClock } from './bft-driver.js';
import type { IValidatorSet } from './IValidatorSet.js';
import { localValidatorNow, type LocalValidator, type LocalValidatorSource, type TimeoutConfig } from './round-controller.js';
import type { CommitCertificate } from './commit-certificate.js';
import { computeCertHash, verifyCommitCertificate, withLatePrecommits } from './commit-certificate.js';
import type { Vote } from './votes.js';
import { SnapshotValidatorSet } from './SnapshotValidatorSet.js';
import { chainDomainFor } from './chain-domain.js';
import {
  blockSeed,
  blockVrfProblem,
  canProveForSeat,
  leavesNeutralSeed,
  proveBlockVrf,
  vrfKeyStartProblem,
  vrfPublicKeyOf,
  type BlockVrf,
} from './block-vrf.js';
import { ensureProposerRoster, PROPOSER_EPOCH_BLOCKS, recordProposerRoster, scheduledProposer } from './proposer-roster.js';
import { seatsOnDuty } from './seats.js';
import type { ISignerGuard } from './signer-state.js';
import type { ILockedBlockStore, LockedBlock } from './locked-block-store.js';
import type { QuorumStatus } from './bft-driver.js';
import { blockContentDigest } from '../../network/content-digest.js';
import { BlockByteBudget, BLOCK_BUILD_BUDGET_BYTES, jsonBytes } from '../block-size.js';

/** Room kept for a candidate's header fields (hashes, roots, counts) out of the build budget. */
const BLOCK_HEADER_ALLOWANCE_BYTES = 64 * 1024;

/** How often a height's failed rounds halve the room in a fresh block (buildCandidateBlock). */
const MAX_BLOCK_HALVINGS = 5;
import { applyBlockAccountRegistrations, applyBlockOperations, applyBlockParamChanges } from './apply-operations.js';
import {
  computeValidatorChangesHash,
  handoverWaiting,
  type ValidatorChange,
} from './validator-change.js';
import type { PeerManager } from '../../network/peer.js';
import type {
  IncomingBlockPayload,
  WireTransaction,
} from '../../network/block-validator.js';
import {
  payloadToBlock,
  validateBlockTimestamp,
  DEFAULT_MAX_TIMESTAMP_DRIFT_SEC,
  checkBlockContentIntegrity,
  checkParentCertificateSeal,
  checkBlockOperationSignatures,
} from '../../network/block-validator.js';
import type { TransactionRow } from '../stores/ITransactionStore.js';
import { serializeBlock } from '../../network/messages.js';

export function txRowToWire(tx: TransactionRow): WireTransaction {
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

/** Whether this validator can propose (BftBlockProducer.proposingStatus, shown by GET /status). */
export interface ProposingStatus {
  /** True when its VRF key matches its active seat, so it proves the blocks it proposes. */
  canPropose: boolean;
  /** What is wrong and what to do, or null. */
  problem: string | null;
  /** True once it found itself the only active validator without a usable key and stopped consensus. */
  stopped: boolean;
}

export interface BftBlockProducerConfig {
  db: DatabaseSync;
  peerManager: PeerManager;
  validatorSet: IValidatorSet;
  /**
   * This node's validator credentials. Unset on an observer, which follows and
   * commits but never votes or proposes. The runner passes a function that looks
   * this computer up in the chain, and gives nothing while it is not on duty.
   */
  localValidator?: LocalValidatorSource;
  /** Day to stamp on produced blocks. Static for now; runner sets it from cycle state. */
  day: number;
  /** Per-phase timeouts for BftDriver. */
  timeouts?: Partial<TimeoutConfig>;
  /** Inject a clock for tests. Defaults to RealClock inside BftRuntime. */
  clock?: IBftClock;
  /** Optional callback for telemetry; fires after a block is persisted locally. */
  onBlockCommitted?: (block: Block, cert: CommitCertificate) => void;
  /**
   * Session 48: callback the proposer invokes inside buildCandidateBlock
   * to pull pending validator changes for inclusion in the next block.
   * The implementation typically reads from a local queue table; for
   * tests, it can return a hardcoded list. Returning [] means "no
   * changes this block." Receivers don't use this — they trust whatever
   * arrives in the payload (after signature verification).
   */
  pendingValidatorChanges?: () => ValidatorChange[];
  /**
   * Session 48: callback fired AFTER a block's validator changes have
   * been successfully applied locally. Implementations typically use
   * this to drain matching entries from the proposer's queue table —
   * but a non-proposer node calls this too, so the implementation
   * should be idempotent (e.g., delete-by-id, ignore missing rows).
   */
  onValidatorChangesApplied?: (changes: ValidatorChange[]) => void;
  /**
   * Pull account registrations to include in the next block this node
   * proposes. Same contract as pendingValidatorChanges: the proposer reads its
   * own local queue; receivers take whatever arrives in the payload. Gets the
   * timestamp of the block being built, so entries are judged (proof-of-work
   * difficulty) exactly as validators will judge the block.
   */
  pendingAccountRegistrations?: (blockTimestampSec: number) => AccountRegistration[];
  /**
   * Fired after a block's account registrations have been applied locally.
   * Used to drain the proposer's queue. Every node calls this, including ones
   * that never queued the entries, so implementations must be idempotent.
   */
  onAccountRegistrationsApplied?: (regs: AccountRegistration[]) => void;
  /**
   * Pull signed vouch operations to include in the next block this node
   * proposes. Same contract as the queues above: only the proposer's own queue
   * feeds a block; receivers apply whatever arrives in the payload.
   */
  pendingVouchOperations?: () => VouchOperation[];
  onVouchOperationsApplied?: (ops: VouchOperation[]) => void;
  /** Pull signed miner operations to include in the next block this node proposes. */
  pendingMinerOperations?: () => MinerOperation[];
  /** Fired after a block's miner operations applied locally; must be idempotent. */
  onMinerOperationsApplied?: (ops: MinerOperation[]) => void;
  /** Pull signed panel operations for the next block this node proposes, checked at the block's timestamp. */
  pendingPanelOperations?: (blockTimestampSec: number) => PanelOperation[];
  /** Fired after a block's panel operations applied locally; must be idempotent. */
  onPanelOperationsApplied?: (ops: PanelOperation[]) => void;
  /** Pull signed tagging operations to include in the next block this node proposes. */
  pendingTaggingOperations?: () => TaggingOperation[];
  /** Fired after a block's tagging operations applied locally; must be idempotent. */
  onTaggingOperationsApplied?: (ops: TaggingOperation[]) => void;
  /**
   * Pull signed court operations for the next block this node proposes, each
   * checked against chain state at the block's timestamp. Drained before
   * transactions are chosen: a block that files against an account leaves out
   * that account's earned payments (the same-block freeze rule).
   */
  pendingCourtOperations?: (blockTimestampSec: number) => CourtOperation[];
  /** Fired after a block's court operations applied locally; must be idempotent. */
  onCourtOperationsApplied?: (ops: CourtOperation[]) => void;
  /** Standing order operations to carry in a block at this time (core/standing-order.ts). */
  pendingStandingOperations?: (blockTimestampSec: number) => StandingOperation[];
  /** Proof-of-human operations to carry in the block at this time and height (human/queue.ts). */
  pendingHumanOperations?: (blockTimestampSec: number, height: number) => HumanOperation[];
  /** The rules marker to put in the next block this node proposes, if any (core/rules-upgrade.ts upgradeReadiness). */
  rulesUpgradeToPropose?: () => string | null;
  /**
   * Pull double-sign evidence for the block this node is about to propose at
   * `height`. Only evidence for earlier heights may go in (the validator set
   * that signed it must be on record).
   */
  pendingEvidence?: (height: number) => EquivocationEvidence[];
  /** Fired after a block's evidence applied locally; must be idempotent. */
  onEvidenceApplied?: (evidence: EquivocationEvidence[]) => void;
  /** Pull approved protocol parameter changes for the next block this node proposes. */
  pendingParamChanges?: () => ParamChange[];
  /** Fired after a block's parameter changes applied locally; must be idempotent. */
  onParamChangesApplied?: (changes: ParamChange[]) => void;
  /**
   * Consensus saw one validator sign two conflicting votes. The node checks,
   * queues and gossips the pair so it lands in a block.
   */
  onEquivocation?: (evidence: EquivocationEvidence) => void;
  /**
   * Fired after a block's transactions have been applied to balances.
   *
   * Under commit-time execution this is the moment money actually moves, so it
   * is the only correct moment to tell a connected wallet its balance changed.
   * The API-time event fires before anything has moved and would show the user
   * their old balance.
   */
  onTransactionsApplied?: (txs: WireTransaction[]) => void;
  /**
   * Fired when a committed block cannot be applied locally. Consensus has
   * already fail-stopped at the previous height by the time this runs, so an
   * implementation should treat it as "this node is out of the network until
   * an operator intervenes" — surface it, don't try to continue. See
   * BftDriverConfig.onApplyFailed.
   */
  onApplyFailed?: (height: number, blockHash: string, err: unknown) => void;
  /**
   * Session 54: forwarded to BftRuntime. Delays first round start by
   * this many ms so peer mesh has time to establish before round 0
   * fires. See BftDriverConfig.startupDelayMs for full rationale.
   */
  startupDelayMs?: number;
  /**
   * Minimum gap between committing a block and starting the next round.
   * Forwarded to BftDriver. Must be identical on every validator.
   */
  blockIntervalMs?: number;
  /**
   * The chain votes, proposals and certificates are signed for (network id
   * and genesis hash). Defaults to this database's (chainDomainFor).
   */
  chainDomain?: string;
  /**
   * Double-sign guard for this node's validator key (signer-state.ts),
   * forwarded to the driver. The runner passes one backed by a file next to
   * the node key; without one a restarted validator can sign a second,
   * different vote for a round it already voted in, and be slashed for it.
   */
  signerGuard?: ISignerGuard;
  /**
   * Where the block this validator last voted to commit is kept across a
   * restart (locked-block-store.ts). The runner passes one backed by files next
   * to the signing record.
   */
  lockedBlockStore?: ILockedBlockStore;
  /** See BftDriverConfig.holdResendMs. */
  holdResendMs?: number;
  /** Bytes a candidate block is filled to. Default BLOCK_BUILD_BUDGET_BYTES; tests set it lower. */
  blockBuildBudgetBytes?: number;
}

/** A stashed candidate block and who handed it to us. */
interface StashEntry {
  payload: IncomingBlockPayload;
  /** Public key of the peer that delivered it ('self' for our own candidates). */
  relayer: string;
  /**
   * Every peer that delivered this same copy (bounded). An entry only one
   * peer delivered counts against that peer's share and is the first to go
   * when that peer floods; one an honest peer also delivered is not evicted
   * by anyone else's junk.
   */
  deliverers: Set<string>;
  /** The relayer is an active validator (or us). Kept longer under pressure. */
  fromValidator: boolean;
  /** blockContentDigest of the copy held: which copy of this hash it is. */
  digest: string;
  /** The vote gate refused this copy. Only then may a different copy replace it (see addToStash). */
  failedValidation?: boolean;
  /** peer.ts relay callback for this copy, held until a proposal names the block (see relayWhenNamed). */
  pendingRelay?: () => void;
}

/** A block hash a proposal admitted by the gossip gate put up for vote. */
interface NamedBlock {
  height: number;
  /** Named by the proposer selected for its round (the seed was known), not just by some validator. */
  byExpectedProposer: boolean;
}

export class BftBlockProducer {
  private readonly db: DatabaseSync;
  private readonly peerManager: PeerManager;
  /** Insertion-ordered (oldest first); re-inserting moves an entry to the end. */
  private readonly stash = new Map<string, StashEntry>();
  /**
   * Most candidate blocks held at once, not counting pinned ones (see
   * pinnedHashes, bounded by rounds at one height). Gossip is relayed by every
   * node, so anything a peer sends lands here; without a bound, a peer
   * streaming internally consistent junk blocks could grow memory without
   * limit. A healthy chain needs a handful (one per round at the current
   * height).
   */
  static readonly MAX_STASH = 64;
  /**
   * Most unpinned entries one relaying peer can hold. An honest peer relays
   * about one candidate per round, so this only bites a flooder, who then
   * evicts its own junk instead of other peers' blocks. Peer identities are
   * cheap, so this narrows a flood rather than stopping it; pinning and the
   * eviction order are what protect the blocks consensus needs.
   */
  static readonly MAX_STASH_PER_RELAYER = 8;
  /** Most peers recorded as having delivered one copy. */
  private static readonly MAX_DELIVERERS = 4;
  /** Our own candidates at the current height. Pinned. Cleared on height change. */
  private readonly ownCandidates = new Set<string>();
  /**
   * Block hashes named by proposals the gossip gate admitted, at heights not
   * yet decided. A candidate is passed on to peers only once named: anyone
   * can mint a block that passes admission at head+1 (blocks carry no
   * producer signature), and when honest nodes relayed those on arrival,
   * junk reached every node under honest relays' names and evicted the real
   * block from the stash before its proposal arrived. Bounded (oldest first).
   */
  private readonly namedBlocks = new Map<string, NamedBlock>();
  /** admissionVerdicts keys whose refusal is view-independent (content or seal check). */
  private readonly provablyInvalid = new Set<string>();
  private static readonly MAX_NAMED = 256;
  private proposalHandler: ((data: unknown) => void) | null = null;
  private precommitHandler: ((data: unknown) => void) | null = null;
  /** Precommits for the newest block (latePrecommitsFor, its hash) that came in after its certificate, by account. */
  private readonly latePrecommits = new Map<string, Vote>();
  private latePrecommitsFor = '';
  /**
   * A block this node holds a commit certificate for but not the content of.
   * The driver is paused at its height (BlockContentUnavailableError) until the
   * content arrives by gossip (applied here with this certificate) or catch-up
   * sync applies the block (syncToChainHead).
   */
  private awaitingContent: { height: number; hash: string; cert: CommitCertificate } | null = null;
  private readonly blockIntervalMs: number | undefined;
  private readonly lockedBlockStore: ILockedBlockStore | undefined;
  /** Set when sync applied a block other than the one this node holds a certificate for: consensus stays stopped. */
  private syncConflictHalted = false;
  /**
   * Parent certificates that verified, by (height, cert hash). Every candidate
   * at a height seals one of very few distinct parent certificates, so
   * admission pays for the signature checks once per certificate, not once per
   * block.
   *
   * Positive verdicts only, keyed on the canonical certificate hash (the seal
   * check proved the block's prevCommitCertHash is that hash). A refusal was
   * once cached too, under a hash that a malformed copy of a real certificate
   * could share: one junk copy made this node refuse every honest candidate
   * sealing the real one.
   */
  private readonly parentCertVerified = new Set<string>();
  /**
   * Admission verdicts for candidates not (or no longer) stashed, by
   * `hash:digest`, for the current head: null = admissible, else the reason.
   * A copy relayed again under another round tag costs a map lookup instead of
   * the integrity, seal and certificate checks. Cleared when the head moves.
   */
  private readonly admissionVerdicts = new Map<string, string | null>();
  private readonly chainDomain: string;
  private readonly onApplyFailed: ((height: number, blockHash: string, err: unknown) => void) | undefined;
  /**
   * Memoised dry-run verdicts, keyed by block hash. The round controller
   * validates a candidate twice per round (once before prevote, once before
   * precommit) and replaying a whole block for each is pure waste. Cleared
   * with the stash.
   */
  private readonly dryRunCache = new Map<string, { valid: boolean; error?: string }>();
  /**
   * Memoised parent-state-root verdicts, keyed by block hash, for the same
   * reason as dryRunCache. Cleared with the stash.
   */
  private readonly stateRootVerdicts = new Map<string, { valid: boolean; error?: string }>();
  private readonly runtime: BftRuntime;
  private readonly onBlockCommitted: ((block: Block, cert: CommitCertificate) => void) | undefined;
  private readonly day: number;
  private readonly blockBuildBudgetBytes: number;
  private readonly validatorSet: IValidatorSet;
  private readonly pendingValidatorChanges: (() => ValidatorChange[]) | undefined;
  private readonly onValidatorChangesApplied:
    | ((changes: ValidatorChange[]) => void)
    | undefined;
  private readonly pendingVouchOperations: (() => VouchOperation[]) | undefined;
  private readonly onVouchOperationsApplied: ((ops: VouchOperation[]) => void) | undefined;
  private readonly pendingMinerOperations: (() => MinerOperation[]) | undefined;
  private readonly onMinerOperationsApplied: ((ops: MinerOperation[]) => void) | undefined;
  private readonly pendingPanelOperations: ((blockTimestampSec: number) => PanelOperation[]) | undefined;
  private readonly onPanelOperationsApplied: ((ops: PanelOperation[]) => void) | undefined;
  private readonly pendingTaggingOperations: (() => TaggingOperation[]) | undefined;
  private readonly onTaggingOperationsApplied: ((ops: TaggingOperation[]) => void) | undefined;
  private readonly pendingCourtOperations: ((blockTimestampSec: number) => CourtOperation[]) | undefined;
  private readonly onCourtOperationsApplied: ((ops: CourtOperation[]) => void) | undefined;
  private readonly pendingStandingOperations: ((blockTimestampSec: number) => StandingOperation[]) | undefined;
  private readonly pendingHumanOperations: ((blockTimestampSec: number, height: number) => HumanOperation[]) | undefined;
  private readonly rulesUpgradeToPropose: (() => string | null) | undefined;
  private readonly pendingEvidence: ((height: number) => EquivocationEvidence[]) | undefined;
  private readonly onEvidenceApplied: ((evidence: EquivocationEvidence[]) => void) | undefined;
  private readonly pendingParamChanges: (() => ParamChange[]) | undefined;
  private readonly onParamChangesApplied: ((changes: ParamChange[]) => void) | undefined;
  private readonly pendingAccountRegistrations: ((blockTimestampSec: number) => AccountRegistration[]) | undefined;
  private readonly onAccountRegistrationsApplied:
    | ((regs: AccountRegistration[]) => void)
    | undefined;
  private readonly onTransactionsApplied: ((txs: WireTransaction[]) => void) | undefined;
  private readonly localValidatorSource: LocalValidatorSource | undefined;
  /** The VRF public key this node's key file makes, derived once per secret (null without a usable one). */
  private localVrfKey: { secret: string | undefined; publicKey: string | null } | null = null;
  /** Height of the last repeated cannot-propose warning (checkProposing), null while it can propose. */
  private proposingWarnedAt: number | null = null;
  /** Set when checkProposing stopped consensus: the only active validator cannot propose. */
  private proposingStopped = false;
  /** Set by stop(): nothing may start consensus again (checkProposing). */
  private shutDown = false;
  private incomingBlockHandler:
    | ((data: unknown, senderId?: unknown, senderPublicKey?: unknown, relay?: unknown) => void)
    | null = null;

  constructor(config: BftBlockProducerConfig) {
    this.db = config.db;
    this.peerManager = config.peerManager;
    this.day = config.day;
    this.blockBuildBudgetBytes = Math.min(config.blockBuildBudgetBytes ?? BLOCK_BUILD_BUDGET_BYTES, BLOCK_BUILD_BUDGET_BYTES);
    this.onBlockCommitted = config.onBlockCommitted;
    this.validatorSet = config.validatorSet;
    this.pendingValidatorChanges = config.pendingValidatorChanges;
    this.onValidatorChangesApplied = config.onValidatorChangesApplied;
    this.pendingAccountRegistrations = config.pendingAccountRegistrations;
    this.onAccountRegistrationsApplied = config.onAccountRegistrationsApplied;
    this.pendingVouchOperations = config.pendingVouchOperations;
    this.onVouchOperationsApplied = config.onVouchOperationsApplied;
    this.pendingMinerOperations = config.pendingMinerOperations;
    this.onMinerOperationsApplied = config.onMinerOperationsApplied;
    this.pendingPanelOperations = config.pendingPanelOperations;
    this.onPanelOperationsApplied = config.onPanelOperationsApplied;
    this.pendingTaggingOperations = config.pendingTaggingOperations;
    this.onTaggingOperationsApplied = config.onTaggingOperationsApplied;
    this.pendingCourtOperations = config.pendingCourtOperations;
    this.onCourtOperationsApplied = config.onCourtOperationsApplied;
    this.pendingStandingOperations = config.pendingStandingOperations;
    this.pendingHumanOperations = config.pendingHumanOperations;
    this.rulesUpgradeToPropose = config.rulesUpgradeToPropose;
    this.pendingEvidence = config.pendingEvidence;
    this.onEvidenceApplied = config.onEvidenceApplied;
    this.pendingParamChanges = config.pendingParamChanges;
    this.onParamChangesApplied = config.onParamChangesApplied;
    this.onTransactionsApplied = config.onTransactionsApplied;
    this.onApplyFailed = config.onApplyFailed;
    this.chainDomain = config.chainDomain ?? chainDomainFor(config.db);
    this.blockIntervalMs = config.blockIntervalMs;
    this.lockedBlockStore = config.lockedBlockStore;

    const latest = getLatestBlock(this.db);
    const initialHeight = (latest?.number ?? 0) + 1;
    this.localValidatorSource = config.localValidator;
    // A seated validator must be able to prove the blocks it proposes
    // (core/consensus/block-vrf.ts). Without its VRF key, or with one that
    // does not match its seat, it votes but never proposes (provideBlock),
    // which the other validators carry. As the only active validator it
    // would make no block at all, so it stops consensus, saying what to fix,
    // but only at the network head: this database may be behind a chain that
    // has since registered the keys in this key file (checkProposing). At
    // boot it only says so and lets catch-up sync run.
    const problem = this.proposingProblem(config.validatorSet);
    if (problem) {
      logger.error('bft', problem.message);
      this.proposingWarnedAt = initialHeight - 1;
    }

    this.runtime = new BftRuntime({
      peerManager: config.peerManager,
      validatorSet: config.validatorSet,
      localValidator: config.localValidator,
      initialHeight,
      proposerSeedFor: (h) => {
        // The seed for height h is the seed block h-1 left: its proposer's
        // VRF output (core/consensus/block-vrf.ts; the genesis hash for
        // h = 1). Every node agrees because they all have block h-1
        // committed before they start consensus on height h. Not the parent
        // hash: a proposer can try out block contents until the hash picks
        // the next proposer it wants, but cannot change its VRF output.
        const parent = h <= 1 ? (latest ?? blockStore(this.db).findByNumber(0)) : blockStore(this.db).findByNumber(h - 1);
        return parent ? blockSeed(parent) : '';
      },
      // Who proposes: a draw from the epoch's roster, fixed two epochs
      // earlier (proposer-roster.ts), so nothing in block h-1 changes who
      // proposes h. The same rule the vote gate checks (blockVrfProblem).
      proposerFor: (h, r) => {
        const parent = blockStore(this.db).findByNumber(h - 1);
        return parent ? scheduledProposer(this.db, this.validatorSet, h, blockSeed(parent), r) : null;
      },
      blockProviderFor: (h, r, lockedHash, olderLock) => this.provideBlock(h, r, lockedHash, olderLock),
      // Content-validation gate (Session 45). The stash holds the only
      // local view of a candidate block's content (timestamp, txs, etc).
      // If a hash isn't in the stash the controller votes NIL — same
      // behavior as if validation actively failed. Once Session 44's
      // timestamp pre-filter ran, only timestamp-valid blocks made it
      // into the stash, so a stash-presence check IS the content check
      // for now. Future content invariants would extend this.
      validateBlockContent: (hash, round) => this.validateStashedBlock(hash, round),
      onCommit: (h, hash, cert) => this.onCommit(h, hash, cert),
      onApplyFailed: config.onApplyFailed,
      onEquivocation: config.onEquivocation,
      timeouts: config.timeouts,
      clock: config.clock,
      startupDelayMs: config.startupDelayMs,
      blockIntervalMs: config.blockIntervalMs,
      skipPause: () => this.letsSomeoneGo(),
      chainDomain: this.chainDomain,
      signerGuard: config.signerGuard,
      keepLockedBlock: config.lockedBlockStore ? (lock) => this.keepLockedBlock(lock) : undefined,
      holdResendMs: config.holdResendMs,
      extraSigners: (h) => this.signersAt(h),
    });
  }

  /** This node's validator credentials right now. */
  private get localValidator(): LocalValidator | undefined {
    return localValidatorNow(this.localValidatorSource);
  }

  private localVrfPublicKey(secret: string | undefined): string | null {
    if (this.localVrfKey?.secret !== secret || this.localVrfKey === null) {
      this.localVrfKey = { secret, publicKey: vrfPublicKeyOf(secret) };
    }
    return this.localVrfKey.publicKey;
  }

  /** Write the block this node is about to lock on, with the votes for it, to disk. Throws if it cannot. */
  private keepLockedBlock(lock: Omit<LockedBlock, 'block'>): void {
    const payload = this.stash.get(lock.blockHash)?.payload;
    if (!payload) throw new Error('its content is not here');
    this.lockedBlockStore!.save({ ...lock, block: serializeBlock(payload as unknown as Record<string, unknown>) });
  }

  /**
   * After a restart in the middle of a height: take back the block this node
   * was locked on and the votes for it (keepLockedBlock). Checked like a
   * candidate from a peer; the votes go through the gossip gate.
   */
  private recallLockedBlock(): void {
    const kept = this.lockedBlockStore?.load();
    if (!kept || kept.height !== this.runtime.getCurrentHeight()) return;
    const payload = kept.block as unknown as IncomingBlockPayload;
    const head = getLatestBlock(this.db);
    try {
      if (payload.hash !== kept.blockHash || payload.number !== kept.height) return;
      const integrity = checkBlockContentIntegrity(payload);
      const seal = integrity.valid ? checkParentCertificateSeal(payload) : integrity;
      const problem = seal.valid ? this.admissionProblem(payload, head?.hash ?? null, head?.number ?? 0) : seal.error;
      if (problem) {
        logger.warn('bft', `The block kept from before the restart cannot be used: ${problem}`);
        return;
      }
      this.runtime.recallVotes(kept.prevotes);
      this.addToStash(payload, 'self', true, blockContentDigest(payload));
    } catch (err) {
      logger.warn('bft', `The block kept from before the restart cannot be used: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    logger.info('bft', `h=${kept.height}: took back block ${kept.blockHash.slice(0, 12)}…, voted on before the restart`);
  }

  /**
   * Is this timestamp one to vote for now? Close to this node's clock, or of a
   * block 2/3 of the validators already agreed on when it was new
   * (BftDriver.wasAgreedOn): after an outage such a block is old, and a
   * validator locked on it can vote for no other. Never one from the future.
   */
  private checkCandidateTime(hash: string, timestamp: number): { valid: boolean; error?: string } {
    const now = Math.floor(Date.now() / 1000);
    const recent = validateBlockTimestamp(timestamp, now, DEFAULT_MAX_TIMESTAMP_DRIFT_SEC);
    return !recent.valid && timestamp < now && this.runtime.wasAgreedOn(hash) ? { valid: true } : recent;
  }

  /** Is this node waiting for other validators? See BftDriver.getQuorumStatus. */
  getQuorumStatus(): QuorumStatus {
    return this.runtime.getQuorumStatus();
  }

  /**
   * Validators that may sign at `height` besides the live set, for the gossip
   * gate. For a decided height: the set recorded with that block (a validator
   * that left in it still signed its late precommits). Past the height being
   * decided: the computers standing by, and the ones a candidate for that height
   * puts on duty, when the proposer selected for its round named it (or it is our
   * own). Any of them may vote on the next height if it commits. A node one
   * block behind thereby still passes on a new validator's votes.
   */
  private signersAt(height: number): Array<{ accountId: string; nodePublicKey: string }> {
    const headNumber = getLatestBlock(this.db)?.number ?? 0;
    if (height <= headNumber) {
      const snap = blockStore(this.db).findValidatorSnapshot(height) ?? [];
      return snap.filter((v) => v.isActive).map((v) => ({ accountId: v.accountId, nodePublicKey: v.nodePublicKey }));
    }
    if (height <= headNumber + 1) return [];
    // One standing by may be voting as soon as that block is applied.
    const out = seatsOnDuty(this.db).map((s) => ({ accountId: s.accountId, nodePublicKey: s.nodePublicKey }));
    for (const [hash, e] of this.stash) {
      if (e.payload.number !== headNumber + 1) continue;
      if (!this.ownCandidates.has(hash) && !this.namedBlocks.get(hash)?.byExpectedProposer) continue;
      for (const c of e.payload.validatorChanges ?? []) {
        if (c?.type === 'on' && typeof c.accountId === 'string' && typeof c.nodePublicKey === 'string') {
          out.push({ accountId: c.accountId, nodePublicKey: c.nodePublicKey });
        }
      }
    }
    return out;
  }

  /** Is the network letting a computer go that is shutting down? See handoverWaiting. */
  private letsSomeoneGo(): boolean {
    return handoverWaiting(this.db);
  }

  /** A duty message was queued on this node: end the pause between blocks if a computer waits to be let go. */
  hurry(): void {
    if (this.letsSomeoneGo()) this.runtime.endPause();
  }

  /**
   * A precommit for the newest block that arrived after this node had its
   * certificate: kept for the certificate the next block seals (see
   * withLatePrecommits). One per validator.
   */
  private onPrecommitSeen(data: unknown): void {
    const height = (data as { height?: unknown } | null)?.height;
    const head = getLatestBlock(this.db);
    if (!head || height !== head.number) return;
    if (this.latePrecommitsFor !== head.hash) {
      this.latePrecommits.clear();
      this.latePrecommitsFor = head.hash;
    }
    const verdict = this.runtime.admit('precommit', data);
    if (!verdict.ok) return;
    const vote = verdict.message as Vote;
    if (vote.blockHash === head.hash) this.latePrecommits.set(vote.validatorAccountId, vote);
  }

  /** The certificate for this node's newest block, with the precommits that came in since. Null when it has none. */
  private parentCertificate(parent: Block): CommitCertificate | null {
    const store = blockStore(this.db);
    const cert = store.findCommitCertificate(parent.number);
    if (!cert || this.latePrecommitsFor !== parent.hash || this.latePrecommits.size === 0) return cert;
    const recorded = store.findValidatorSnapshot(parent.number);
    return recorded ? withLatePrecommits(cert, this.latePrecommits.values(), new SnapshotValidatorSet(recorded)) : cert;
  }

  start(): void {
    this.shutDown = false;
    // Subscribe to incoming block content so non-proposer nodes also
    // populate their stash.
    //
    // Session 44: validate the block timestamp against local clock
    // before stashing. A block stamped far in the future (or far in
    // the past) doesn't enter the stash, so onCommit can't apply it
    // even if BFT consensus somehow finalizes a cert over its hash.
    // This is apply-time defense; it doesn't prevent the cert from
    // forming if quorum signs blindly. Future work: gate prevote on
    // content validation inside RoundController.
    //
    // peer.ts passes (data, senderId, senderPublicKey, relay); the sender is
    // the peer that handed us this copy, which may be a relay rather than the
    // block's producer (the payload does not name its producer). relay() passes
    // the copy on to our other peers, once: called for the content of a
    // certified block at once, and for a candidate this node holds only once a
    // proposal names it (relayWhenNamed), so junk stops at the first honest
    // node instead of crossing the network under honest nodes' names.
    //
    // Proposals name blocks. This listener is registered before the round
    // driver's, so a block a proposal names is passed on just ahead of the
    // proposal itself, and the next node holds the content when the proposal
    // reaches it.
    this.proposalHandler = (data: unknown) => this.onProposalSeen(data);
    this.peerManager.on('proposal:received', this.proposalHandler);
    this.precommitHandler = (data: unknown) => this.onPrecommitSeen(data);
    this.peerManager.on('precommit:received', this.precommitHandler);

    this.incomingBlockHandler = (
      data: unknown,
      _senderId?: unknown,
      senderPublicKey?: unknown,
      relay?: unknown,
      reportInvalid?: unknown,
    ) => {
      const payload = data as IncomingBlockPayload;
      if (typeof payload?.hash !== 'string') return;
      if (typeof payload?.timestamp !== 'number') return;
      const relayOnce = typeof relay === 'function' ? (relay as () => void) : () => {};
      // A copy whose contents are not what its hash commits to (or that is
      // over the size limit) is invalid on every honest node's view, and no
      // honest node relays one: peer.ts counts it against the sender.
      const invalid = typeof reportInvalid === 'function' ? (reportInvalid as (reason: string) => void) : () => {};
      // Only the heights consensus can be working on: the next block, or one
      // past it if a peer is a round ahead. Anything older is already decided
      // and anything further out cannot be voted on yet (sync fetches it).
      // Cheapest check first: junk at other heights costs nothing.
      const head = getLatestBlock(this.db);
      const headNumber = head?.number ?? 0;
      if (typeof payload.number !== 'number' || payload.number <= headNumber || payload.number > headNumber + 2) {
        return;
      }
      let digest: string;
      try {
        digest = blockContentDigest(payload);
      } catch {
        return; // nested too deep to serialize: not a block
      }
      const relayer = typeof senderPublicKey === 'string' && senderPublicKey ? senderPublicKey : 'unknown';
      const fromValidator =
        typeof senderPublicKey === 'string' && this.isActiveValidator(senderPublicKey);

      // A copy of a block already held. The same copy (typically a locked
      // re-proposal under a later round tag) is passed on; a different copy
      // never replaces the one held (first copy wins, see addToStash), unless
      // the held one failed this node's vote gate.
      const held = this.stash.get(payload.hash);
      if (held && (held.digest === digest || held.relayer === 'self' || !held.failedValidation)) {
        if (held.digest === digest && this.addToStash(payload, relayer, fromValidator, digest)) {
          this.relayWhenNamed(payload.hash, relayOnce);
        }
        return;
      }

      // A block we already hold a commit certificate for: the certificate is
      // the proof, so the clock-drift and admission checks below do not apply.
      const awaited = this.awaitingContent?.hash === payload.hash;
      if (!awaited) {
        if (!this.checkCandidateTime(payload.hash, payload.timestamp).valid) {
          // Telemetry only; no throw. The block is silently dropped from
          // this validator's view. If the rest of the network agrees the
          // block is bad, no cert forms; if Byzantine quorum forces a
          // cert, this validator falls behind and recovers via sync.
          return;
        }
      }
      const verdictKey = `${payload.hash}:${digest}`;
      // Not cached for a certified block: admission does not apply to it.
      let problem = awaited ? undefined : this.admissionVerdicts.get(verdictKey);
      if (problem === undefined) {
        // The contents must be the ones the hash commits to before they are
        // filed under that hash. Otherwise a proposer could hand different
        // validators different transactions under one hash, they would all
        // vote for "the same" block, and each would apply something else.
        const integrity = checkBlockContentIntegrity(payload);
        const seal = integrity.valid ? checkParentCertificateSeal(payload) : integrity;
        problem = seal.valid
          ? awaited
            ? null
            : this.admissionProblem(payload, head?.hash ?? null, headNumber)
          : seal.error ?? 'invalid block';
        if (!awaited) {
          if (this.admissionVerdicts.size >= 512) {
            this.admissionVerdicts.clear();
            this.provablyInvalid.clear();
          }
          this.admissionVerdicts.set(verdictKey, problem);
          if (!seal.valid) this.provablyInvalid.add(verdictKey);
        }
        if (problem && !seal.valid) {
          logger.warn('bft', `Ignoring block ${payload.hash.slice(0, 12)}…: ${problem}`);
          invalid(problem);
        }
      } else if (problem && this.provablyInvalid.has(verdictKey)) {
        invalid(problem);
      }
      if (problem) {
        logger.debug('bft', `Not stashing block ${payload.hash.slice(0, 12)}…: ${problem}`);
        return;
      }
      if (awaited) {
        this.addToStash(payload, relayer, fromValidator, digest);
        if (this.applyAwaitedContent()) relayOnce();
        return;
      }
      if (this.addToStash(payload, relayer, fromValidator, digest)) this.relayWhenNamed(payload.hash, relayOnce);
    };
    this.peerManager.on('block:received', this.incomingBlockHandler);

    this.recallLockedBlock();
    this.runtime.start();
  }

  /**
   * A proposal arrived. If the gossip gate admits it, the block it names may
   * be passed on: now if this node holds it, else as soon as it arrives.
   */
  private onProposalSeen(data: unknown): void {
    const verdict = this.runtime.admit('proposal', data);
    if (!verdict.ok) return;
    const p = verdict.message as { height: number; blockHash: string };
    const headNumber = getLatestBlock(this.db)?.number ?? 0;
    if (p.height <= headNumber) return;
    const prior = this.namedBlocks.get(p.blockHash);
    const byExpectedProposer = verdict.expectedProposer === true || prior?.byExpectedProposer === true;
    this.namedBlocks.delete(p.blockHash);
    this.namedBlocks.set(p.blockHash, { height: p.height, byExpectedProposer });
    if (this.namedBlocks.size > BftBlockProducer.MAX_NAMED) {
      const oldest = this.namedBlocks.keys().next().value;
      if (oldest !== undefined) this.namedBlocks.delete(oldest);
    }
    const entry = this.stash.get(p.blockHash);
    if (entry?.pendingRelay) this.relayHeld(p.blockHash, entry);
  }

  /** Pass a held candidate on now if a proposal has named it, else keep the relay for when one does. */
  private relayWhenNamed(hash: string, relay: () => void): void {
    const entry = this.stash.get(hash);
    if (!entry) return;
    if (this.namedBlocks.has(hash)) {
      entry.pendingRelay = relay;
      this.relayHeld(hash, entry);
    } else if (!entry.pendingRelay) {
      entry.pendingRelay = relay;
    }
  }

  /**
   * Relay a named candidate, unless it is a copy this node would not vote
   * for. At head+1 the copy is checked in full first (the vote gate's check,
   * cached): a proposal names a hash, and a hash does not cover transaction
   * bodies, so a forged copy filed under the real hash must stop here.
   * Further ahead it cannot be checked against state this node lacks.
   */
  private relayHeld(hash: string, entry: StashEntry): void {
    const relay = entry.pendingRelay;
    if (!relay) return;
    const headNumber = getLatestBlock(this.db)?.number ?? 0;
    if (entry.payload.number === headNumber + 1 && !this.validateStashedBlock(hash).valid) return;
    entry.pendingRelay = undefined;
    relay();
  }

  stop(): void {
    this.shutDown = true;
    this.runtime.stop();
    if (this.incomingBlockHandler) {
      this.peerManager.off('block:received', this.incomingBlockHandler);
      this.incomingBlockHandler = null;
    }
    if (this.proposalHandler) {
      this.peerManager.off('proposal:received', this.proposalHandler);
      this.proposalHandler = null;
    }
    if (this.precommitHandler) {
      this.peerManager.off('precommit:received', this.precommitHandler);
      this.precommitHandler = null;
    }
    this.latePrecommits.clear();
    this.namedBlocks.clear();
    this.stash.clear();
    this.dryRunCache.clear();
    this.stateRootVerdicts.clear();
    this.ownCandidates.clear();
    this.parentCertVerified.clear();
    this.admissionVerdicts.clear();
    this.provablyInvalid.clear();
    this.awaitingContent = null;
  }

  /**
   * Why a gossiped candidate should not be stashed, or null to stash it. Runs
   * after the content-integrity and seal checks, so the hash already commits
   * to everything read here.
   *
   * head+1: it must extend our head and, past block 1, carry a parent
   * certificate that verifies against the validators recorded for the head.
   * The vote gate checks the same thing later; doing it here means junk built
   * on a forged or missing certificate never takes a stash slot.
   *
   * head+2 (a peer one block ahead): it must seal a parent certificate, and
   * that certificate (for a head+1 block we do not have yet) must verify
   * against the live set, which is the set voting at head+1. Junk can only
   * reach this tier by copying a real certificate, i.e. after the network has
   * genuinely committed head+1, and even then it is evicted first.
   */
  private admissionProblem(payload: IncomingBlockPayload, headHash: string | null, headNumber: number): string | null {
    const cert = payload.parentCertificate;
    if (payload.number === headNumber + 1) {
      if (headHash !== null && payload.previousHash !== headHash) {
        return `does not extend our head ${headNumber}`;
      }
      if (payload.number === 1) return null; // block 1's parent is genesis: no certificate exists
      if (!cert) return 'carries no parent certificate';
      const snap = blockStore(this.db).findValidatorSnapshot(payload.number - 1);
      const signers = snap && snap.length > 0 ? new SnapshotValidatorSet(snap) : this.validatorSet;
      return this.parentCertVerifies(payload, signers) ? null : 'parent certificate does not verify';
    }
    // head+2
    if (!cert || !payload.prevCommitCertHash) return 'seals no parent certificate';
    return this.parentCertVerifies(payload, this.validatorSet) ? null : 'parent certificate does not verify';
  }

  /** verifyCommitCertificate on a block's (already seal-checked) parent certificate; successes cached. */
  private parentCertVerifies(payload: IncomingBlockPayload, signers: IValidatorSet): boolean {
    const cert = payload.parentCertificate!;
    // The seal check proved prevCommitCertHash === computeCertHash(cert), and
    // that hash is canonical: only this certificate has it.
    const key = `${payload.number - 1}:${payload.prevCommitCertHash}`;
    if (this.parentCertVerified.has(key)) return true;
    const ok = verifyCommitCertificate(cert, signers, {
      skipTimestampWindow: true,
      chainDomain: this.chainDomain,
    }).valid;
    if (ok) {
      if (this.parentCertVerified.size >= 256) this.parentCertVerified.clear();
      this.parentCertVerified.add(key);
    }
    return ok;
  }

  /** Same test BFTConsensus.validateBlockProducer applies: the node key of an active validator. */
  private isActiveValidator(nodePublicKey: string): boolean {
    return this.validatorSet.findByNodePublicKey(nodePublicKey)?.isActive === true;
  }

  /**
   * Hashes that must never be evicted: whatever the round state references at
   * the current height (accepted proposals, our votes, the lock, polkas), our
   * own candidates, and a certified block we are still waiting for.
   */
  private pinnedHashes(): Set<string> {
    const pinned = new Set<string>(this.runtime.getPinnedHashes());
    for (const h of this.ownCandidates) pinned.add(h);
    if (this.awaitingContent) pinned.add(this.awaitingContent.hash);
    return pinned;
  }

  /**
   * Stash a candidate block, then enforce the per-relayer cap and MAX_STASH.
   *
   * The old policy evicted the oldest entry whatever it was, so 64 junk blocks
   * from any peer flushed the real proposal: every round voted NIL, a node that
   * had precommitted could lose the payload before the certificate landed and
   * fail-stop, and a locked validator could lose the value it is obliged to
   * re-propose. Now pinned entries are never evicted, and among the rest the
   * least useful go first (see evictionRank).
   *
   * Each peer's deliveries form their own pool: a copy only one peer
   * delivered counts against that peer's MAX_STASH_PER_RELAYER, and when the
   * whole stash is full the entry evicted is one delivered only by the peer
   * holding the most such entries. So a flood, from one peer or many, evicts
   * the flooders' own junk, never a block an honest peer handed over (honest
   * peers pass a candidate on only once a proposal names it, so they do not
   * hand over junk). A per-relayer cap alone was not enough while honest
   * nodes relayed admissible junk: under an honest relay's name it evicted
   * the real block that relay had delivered before the proposal pinned it.
   */
  /**
   * First copy wins. A block hash does not cover everything a gossiped copy
   * carries (transaction bodies are checked by their signatures at replay, not
   * by the hash), and this used to overwrite whatever was held with each new
   * copy: a peer could let this node validate, and vote for, the real block,
   * then swap in a copy with altered transaction bodies under the same hash,
   * which the cached verdict waved through and the commit failed to apply,
   * halting the node. Now a different copy is refused, except that our own
   * candidate replaces anything, and a copy the vote gate refused when it last
   * looked may be replaced (the newcomer is validated from scratch). Returns whether `payload` is now the copy held.
   */
  private addToStash(payload: IncomingBlockPayload, relayer: string, fromValidator: boolean, digest: string): boolean {
    const existing = this.stash.get(payload.hash);
    if (existing && existing.digest !== digest) {
      const mayReplace = relayer === 'self' || (existing.failedValidation === true && existing.relayer !== 'self');
      if (!mayReplace) return false;
      this.dryRunCache.delete(payload.hash);
    }
    const sameCopy = existing !== undefined && existing.digest === digest;
    // A block already held keeps its best provenance: a validator's copy does
    // not become a stranger's because the stranger relayed it again.
    const keepOld = sameCopy && existing.fromValidator && !fromValidator;
    const deliverers = sameCopy ? existing.deliverers : new Set<string>();
    if (deliverers.size < BftBlockProducer.MAX_DELIVERERS) deliverers.add(relayer);
    const entry: StashEntry = {
      payload: sameCopy ? existing.payload : payload,
      relayer: keepOld ? existing.relayer : relayer,
      deliverers,
      fromValidator: fromValidator || (sameCopy && existing.fromValidator),
      digest,
      failedValidation: sameCopy ? existing.failedValidation : undefined,
      pendingRelay: sameCopy ? existing.pendingRelay : undefined,
    };
    this.stash.delete(payload.hash); // re-insert moves it to the newest slot
    this.stash.set(payload.hash, entry);

    const overCapacity = () => this.stash.size > BftBlockProducer.MAX_STASH;
    const onlyFrom = (e: StashEntry, peer: string) => e.deliverers.size === 1 && e.deliverers.has(peer);
    const soleCount = (pinned?: Set<string>) => {
      let n = 0;
      for (const [h, e] of this.stash) if (onlyFrom(e, relayer) && !pinned?.has(h)) n++;
      return n;
    };
    // Our own candidates are pinned and exempt from the per-relayer cap.
    const perRelayerApplies = relayer !== 'self' && soleCount() > BftBlockProducer.MAX_STASH_PER_RELAYER;
    if (!overCapacity() && !perRelayerApplies) return true;
    const pinned = this.pinnedHashes();
    const headNumber = getLatestBlock(this.db)?.number ?? 0;
    if (perRelayerApplies) {
      while (soleCount(pinned) > BftBlockProducer.MAX_STASH_PER_RELAYER) {
        const victim = this.pickEvictionVictim(pinned, headNumber, (e) => onlyFrom(e, relayer));
        if (!victim) break;
        this.stash.delete(victim);
      }
    }
    while (overCapacity()) {
      // The peer holding the most entries only it delivered pays first.
      const counts = new Map<string, number>();
      for (const [h, e] of this.stash) {
        if (pinned.has(h) || e.deliverers.size !== 1) continue;
        const [peer] = e.deliverers;
        if (peer === 'self') continue;
        counts.set(peer, (counts.get(peer) ?? 0) + 1);
      }
      let heaviest: string | undefined;
      let most = 0;
      for (const [peer, n] of counts) {
        if (n > most) {
          heaviest = peer;
          most = n;
        }
      }
      const victim =
        heaviest !== undefined
          ? this.pickEvictionVictim(pinned, headNumber, (e) => onlyFrom(e, heaviest))
          : this.pickEvictionVictim(pinned, headNumber, () => true);
      if (!victim) break; // only pinned entries left: a few rounds' worth (BftDriver.getPinnedHashes)
      this.stash.delete(victim);
    }
    return this.stash.has(payload.hash);
  }

  /**
   * Lower ranks are evicted first: head+2 (cannot be voted on yet), then head+1
   * relayed by a non-validator, then head+1 relayed by a validator; and
   * anything a proposal named outranks anything no proposal named. In a
   * validator mesh the real proposal arrives straight from its proposer, so a
   * non-validator flooding the next height cannot displace it.
   */
  private evictionRank(hash: string, e: StashEntry, headNumber: number): number {
    const named = this.namedBlocks.has(hash) ? 4 : 0;
    if (e.payload.number !== headNumber + 1) return named;
    return named + (e.fromValidator ? 2 : 1);
  }

  /** Oldest unpinned entry of the lowest rank matching `filter`, or undefined. */
  private pickEvictionVictim(
    pinned: Set<string>,
    headNumber: number,
    filter: (e: StashEntry) => boolean,
  ): string | undefined {
    let victim: string | undefined;
    let victimRank = Infinity;
    // Map iteration is insertion order, so the strict < keeps the oldest.
    for (const [h, e] of this.stash) {
      if (pinned.has(h) || !filter(e)) continue;
      const rank = this.evictionRank(h, e, headNumber);
      if (rank < victimRank) {
        victim = h;
        victimRank = rank;
      }
    }
    return victim;
  }

  /** Drop everything at or below `headNumber`; it can never commit now. */
  private pruneStash(headNumber: number): void {
    for (const [h, e] of this.stash) {
      if (typeof e.payload.number !== 'number' || e.payload.number <= headNumber) this.stash.delete(h);
    }
    for (const [h, n] of this.namedBlocks) {
      if (n.height <= headNumber) this.namedBlocks.delete(h);
    }
    this.ownCandidates.clear();
    // Verdicts were against the old state; and keeping them would grow forever.
    this.dryRunCache.clear();
    this.admissionVerdicts.clear();
    this.provablyInvalid.clear();
    this.stateRootVerdicts.clear();
  }

  /** Number of stashed candidate blocks. Useful for tests / metrics. */
  stashSize(): number {
    return this.stash.size;
  }

  /** True if content for this hash is stashed. Test / metrics hook. */
  hasStashed(blockHash: string): boolean {
    return this.stash.has(blockHash);
  }

  /** Height the consensus loop is working on. Test / observability hook. */
  getConsensusHeight(): number {
    return this.runtime.getCurrentHeight();
  }

  /** True while paused on a certified block whose content has not arrived. */
  isAwaitingContent(): boolean {
    return this.runtime.isAwaitingContent();
  }

  /**
   * Bring consensus up to the chain head after blocks were applied by another
   * path (catch-up sync). The driver's height used to be fixed at boot, so a
   * node that started behind never joined live rounds. Safe to call often and
   * redundantly: it only ever moves forward.
   */
  syncToChainHead(): void {
    if (this.syncConflictHalted) return;
    const headNumber = getLatestBlock(this.db)?.number ?? 0;
    if (headNumber + 1 <= this.runtime.getCurrentHeight()) return;
    const awaited = this.awaitingContent;
    if (awaited && awaited.height <= headNumber) {
      this.awaitingContent = null;
      // Sync applied the height this node holds a commit certificate for. It
      // must be the certified block: a different block there means two
      // certified blocks at one height, or a sync peer that fed us a fork.
      // Either way this node can no longer follow the chain it voted on, so
      // stop, exactly as for a certified block that will not apply.
      const applied = blockStore(this.db).findByNumber(awaited.height);
      if (applied?.hash !== awaited.hash) {
        const err = new Error(
          `Catch-up sync applied block ${applied?.hash.slice(0, 12) ?? '?'}… at height ${awaited.height}, ` +
            `but this node holds a commit certificate for ${awaited.hash.slice(0, 12)}… there.`,
        );
        logger.error('bft', `FATAL: ${err.message} Consensus is stopping.`);
        this.syncConflictHalted = true;
        this.runtime.failStop();
        this.onApplyFailed?.(awaited.height, awaited.hash, err);
        return;
      }
    }
    this.pruneStash(headNumber);
    this.runtime.advanceToHeight(headNumber + 1, this.pauseLeftAfter(getLatestBlock(this.db)));
    this.checkProposing(headNumber);
  }

  /**
   * The content of a block we already hold a commit certificate for has
   * arrived. Apply it with that certificate and resume consensus.
   */
  private applyAwaitedContent(): boolean {
    const awaited = this.awaitingContent;
    if (!awaited) return false;
    const payload = this.stash.get(awaited.hash)?.payload;
    if (!payload) return false;
    if (this.dropIfForgedCopy(awaited.height, awaited.hash, payload)) return false; // keep waiting
    try {
      this.applyCommittedBlock(awaited.height, awaited.hash, awaited.cert, payload);
    } catch (err) {
      // Same fail-stop the driver applies to a block it cannot apply: the
      // content is here and still will not apply, so local state disagrees.
      this.awaitingContent = null;
      this.runtime.failStop();
      this.onApplyFailed?.(awaited.height, awaited.hash, err);
      return false;
    }
    this.awaitingContent = null;
    logger.info('bft', `Applied late content for certified block ${awaited.height}; resuming consensus`);
    this.runtime.advanceToHeight(awaited.height + 1, this.pauseLeftAfter(getLatestBlock(this.db)));
    return true;
  }

  /**
   * How much of the block-interval pause the validators that committed
   * `head` (the block just applied) still have to run, judged from its
   * timestamp. A node that learned the block late (catch-up sync, late content)
   * waits only that long before the next round, so it lines up with them
   * instead of trailing a block behind for good. Undefined: no interval.
   */
  private pauseLeftAfter(head: { timestamp: number } | null): number | undefined {
    if (!this.blockIntervalMs || !head) return undefined;
    return Math.max(0, this.blockIntervalMs - (Date.now() - head.timestamp * 1000));
  }

  /**
   * The certificate proves a block's hash, not its transaction bodies, which
   * the hash does not cover. A held copy whose bodies do not match their
   * signatures is a forged copy, not a sign this node has drifted: drop it, so
   * the block is awaited (gossip or catch-up sync brings the real one) instead
   * of the node halting on it. True if the copy was dropped. Any other dry-run
   * failure is left to the apply step, which fail-stops as before.
   */
  private dropIfForgedCopy(height: number, hash: string, payload: IncomingBlockPayload): boolean {
    const rehearsal = this.dryRunTransactions(hash, payload);
    if (rehearsal.valid) return false;
    if (!/invalid (receiver countersignature|signature)|missing receiver countersignature/.test(rehearsal.error ?? '')) {
      return false;
    }
    logger.warn(
      'bft',
      `Dropping a copy of certified block ${height} (${hash.slice(0, 12)}…) whose transactions ` +
        `do not match their signatures: ${rehearsal.error}`,
    );
    this.stash.delete(hash);
    this.dryRunCache.delete(hash);
    return true;
  }

  /**
   * Content-validation gate the round controller calls before signing
   * a non-NIL prevote/precommit. Returns invalid if:
   *   - the hash isn't in the stash (we never received gossip for it,
   *     OR it was rejected by the receive-side timestamp pre-filter)
   *   - the stashed payload's timestamp is now out of window (paranoid
   *     re-check; the pre-filter already enforces this at receive time
   *     but the wall clock advances between receive and vote)
   *
   * "Missing" rejection is equally important as "invalid" rejection.
   * If the controller is asked to vote on a hash whose content we
   * can't see, voting NIL is strictly safer than voting blind.
   */
  private validateStashedBlock(blockHash: string, round?: number): { valid: boolean; error?: string } {
    const result = this.checkStashedBlock(blockHash, round);
    // Remember the verdict on the copy: only a refused copy may be replaced by
    // a different copy of the same hash (addToStash). One refused for its age
    // can pass later, once 2/3 are known to have agreed on it, and be voted
    // for: then it must stay.
    const entry = this.stash.get(blockHash);
    if (entry) entry.failedValidation = !result.valid;
    return result;
  }

  private checkStashedBlock(blockHash: string, round?: number): { valid: boolean; error?: string } {
    const payload = this.stash.get(blockHash)?.payload;
    if (!payload) {
      return { valid: false, error: `no stashed content for blockHash ${blockHash.slice(0, 12)}…` };
    }
    if (typeof payload.timestamp !== 'number') {
      return { valid: false, error: 'stashed payload has no timestamp' };
    }
    const timestampCheck = this.checkCandidateTime(blockHash, payload.timestamp);
    if (!timestampCheck.valid) return timestampCheck;

    // The block must be the one its hash names (stashing already checked
    // this; checking again here keeps the vote gate self-contained), it must
    // extend our chain head, and the parent certificate it seals must really
    // be signed by the validators we recorded for the parent's height.
    const integrity = checkBlockContentIntegrity(payload);
    if (!integrity.valid) return integrity;
    const seal = checkParentCertificateSeal(payload);
    if (!seal.valid) return seal;
    const head = getLatestBlock(this.db);
    if (head && (payload.number !== head.number + 1 || payload.previousHash !== head.hash)) {
      return { valid: false, error: `block ${payload.number} does not extend our head ${head.number}` };
    }
    // The proposer it names must be scheduled for a round of this height up
    // to the one being voted on, and its VRF proof over the parent's seed must
    // verify against its registered key (core/consensus/block-vrf.ts).
    const vrfProblem = blockVrfProblem(this.db, payload, { round, validatorSet: this.validatorSet });
    if (vrfProblem) return { valid: false, error: vrfProblem };
    // A block after the first must carry its parent's certificate. Catch-up
    // sync refuses a block without one, so voting one in would leave a block
    // in the chain that no new node could ever get past.
    if (payload.number >= 2 && !payload.parentCertificate) {
      return { valid: false, error: `block ${payload.number} carries no parent certificate` };
    }
    // Every signed operation must verify against its signer's key (accounts
    // registered in this same block count). Without this a proposer could
    // include operations nobody signed: deregister honest validators, or
    // register anyone holding enough points.
    const opSigs = checkBlockOperationSignatures(this.db, payload);
    if (!opSigs.valid) return opSigs;
    if (payload.parentCertificate) {
      const snap = blockStore(this.db).findValidatorSnapshot(payload.number - 1);
      const signers = snap && snap.length > 0 ? new SnapshotValidatorSet(snap) : this.validatorSet;
      const certCheck = verifyCommitCertificate(payload.parentCertificate, signers, {
        skipTimestampWindow: true,
        chainDomain: this.chainDomain,
      });
      if (!certCheck.valid) {
        return { valid: false, error: `parent certificate does not verify: ${certCheck.error}` };
      }
    }

    // Every payment must have been signed within the validity window of THIS
    // block's timestamp. Both numbers are in the block, so every validator
    // reaches the same verdict; a proposer that ships an expired payment gets
    // NIL votes and the round moves on without it.
    for (const tx of payload.transactions ?? []) {
      const problem = txTimestampProblem(tx.timestamp, payload.timestamp);
      if (problem) {
        logger.warn('bft', `Voting NIL on ${blockHash.slice(0, 12)}…: tx ${String(tx.id).slice(0, 12)}… ${problem}`);
        return { valid: false, error: `tx ${tx.id}: ${problem}` };
      }
    }

    // State-root agreement: the block must carry the root of the state this
    // node holds after the parent block (core/state-root.ts). A missing or
    // different root is a NIL vote, so no certificate forms for a block whose
    // parent state an honest validator does not share.
    const rootVerdict = this.parentStateRootVerdict(blockHash, payload);
    if (!rootVerdict.valid) return rootVerdict;

    return this.dryRunTransactions(blockHash, payload);
  }

  /**
   * Does the candidate carry this node's current state root as its parent
   * root? Accounts and every other registered table come only from committed
   * blocks, so honest nodes at the same head always agree; a mismatch means
   * one side's database was changed outside the chain (or a bug), and voting
   * for the block would certify state this node does not have. Cached per
   * block hash like the dry run.
   */
  private parentStateRootVerdict(
    blockHash: string,
    payload: IncomingBlockPayload,
  ): { valid: boolean; error?: string } {
    const cached = this.stateRootVerdicts.get(blockHash);
    if (cached) return cached;
    const mismatch = checkParentStateRoot(this.db, payload);
    const verdict = mismatch ? { valid: false, error: mismatch.message } : { valid: true };
    if (mismatch) {
      logger.warn(
        'bft',
        `Voting NIL on ${blockHash.slice(0, 12)}…: ${mismatch.message} Either the proposer or this node ` +
          'holds state the chain did not produce (a direct database edit such as scripts/dev-bump-ph.mjs, ' +
          'a seed script, an admin day advance or a hand-set param).',
      );
    }
    this.stateRootVerdicts.set(blockHash, verdict);
    return verdict;
  }

  /**
   * Replay a candidate block's transactions against local state and roll the
   * whole thing back, so a validator only ever votes for a block it could
   * actually apply.
   *
   * Until this existed, content validation was stash-presence plus timestamp —
   * the old comment here conceded "a stash-presence check IS the content check
   * for now". That meant a follower would happily prevote and precommit a block
   * guaranteed to throw on its own apply (a sender it has no account row for, a
   * balance its local state says is too low). The block then reached a valid
   * commit certificate and blew up at apply time, which is precisely the
   * situation the fail-stop in BftDriver now contains. Voting NIL up front is
   * better: the round fails cleanly, the network retries, and no certificate is
   * ever produced for a block that half the validators cannot apply.
   *
   * Rolled back via runTransaction, which is depth-aware, by throwing a
   * sentinel after the replays succeed. That forces ROLLBACK of everything the
   * dry run touched while still using the same nesting-safe helper the real
   * apply path uses. This requires that validation is NOT already inside a DB
   * transaction — it isn't; the round controller calls it from message
   * handling — because runTransaction would then defer the rollback to the
   * outer scope and leak dry-run state.
   *
   * Cached per block hash: the controller validates once before prevoting and
   * again before precommitting, and re-running a whole block twice per round is
   * wasted work. The cache is cleared with the stash.
   */
  private dryRunTransactions(
    blockHash: string,
    payload: IncomingBlockPayload,
  ): { valid: boolean; error?: string } {
    const cached = this.dryRunCache.get(blockHash);
    if (cached) return cached;

    const height = typeof payload.number === 'number' ? payload.number : 0;
    const outcome = dryRunBlockTransactions(
      this.db,
      payload.transactions ?? [],
      height,
      payload.accountRegistrations ?? [],
      payload.timestamp,
    );
    const result = outcome.valid
      ? outcome
      : { valid: false, error: `block ${blockHash.slice(0, 12)}… ${outcome.error}` };

    if (!result.valid) {
      logger.warn('bft', `Voting NIL: ${result.error}`);
    }
    this.dryRunCache.set(blockHash, result);
    return result;
  }

  // ── Internals ────────────────────────────────────────────────────────

  /**
   * Called when this node is the proposer for the next round. Pulls
   * pending transactions, builds the block, stashes + broadcasts the
   * content, returns the hash to the round controller for inclusion
   * in the proposal.
   */
  /**
   * Choose what block to propose for (height, round): the value this node is
   * LOCKED on if it holds a lock, otherwise a fresh candidate.
   *
   * This is the missing half of Tendermint's locking rule (audit #1). The vote
   * side already downgrades a prevote/precommit to NIL whenever the proposed
   * hash differs from the lock, but the PROPOSE side ignored the lock and always
   * built a fresh block - and buildCandidateBlock stamps a new Date.now()
   * timestamp, so every round produced a different hash. A locked validator then
   * voted NIL on every proposal forever, no prevote quorum could form on any
   * value, the sole unlock path (a polka at a higher round) was unreachable, and
   * the height deadlocked in silence. That is the 3-node LAN "all nodes quiet for
   * 90s" flake.
   *
   * Re-proposing the locked value is always safe: a lock is only ever taken on a
   * value that already saw a prevote quorum (a polka), i.e. a value 2/3 of the
   * set found valid. Re-serving it can only help THAT value commit; it can never
   * cause a different value to commit, so it cannot fork.
   *
   * Two nodes locked on different values across rounds settle on the newer one:
   * the driver asks for the block of the newest polka it knows (`lockedHash`,
   * with the block it is locked on as `olderLock` if that is another one) and
   * sends the votes behind it along, which frees the node with the older lock.
   */
  private provideBlock(height: number, round: number, lockedHash?: string, olderLock?: string): string | null {
    if (lockedHash && olderLock && !this.stash.has(lockedHash) && this.stash.has(olderLock)) lockedHash = olderLock;
    if (lockedHash) {
      const payload = this.stash.get(lockedHash)?.payload;
      if (payload) {
        // Re-broadcast the stashed content so any peer that evicted it can
        // still validate and prevote, then propose the same hash. Tagged with
        // this round: peers de-duplicate gossip on (hash, round), so a copy
        // they saw in an earlier round no longer blocks this one.
        this.broadcastBlock(payload, round);
        logger.info(
          'bft',
          `re-proposing agreed block ${lockedHash.slice(0, 10)}… at height ${height} instead of a fresh candidate`,
        );
        return lockedHash;
      }
      // Locked on a hash we cannot serve (should not happen - we stash every
      // candidate we see). Building fresh is safer than proposing a hash no
      // peer can validate from us.
      logger.warn(
        'bft',
        `should propose ${lockedHash.slice(0, 10)}… again but its payload is not stashed; building a fresh candidate`,
      );
    }
    // A fresh block needs this validator's VRF proof. Without a key that
    // matches its seat (vrfKeyStartProblem), it proposes nothing: the round
    // controller prevotes NIL at once and the next round draws again.
    const local = this.localValidator;
    if (local && !canProveForSeat(this.validatorSet.findByAccountId(local.accountId), local.vrfSecretKey)) {
      logger.error('bft', `drawn to propose block ${height} round ${round} but has no VRF key matching its seat: proposing nothing`);
      // Running live rounds at the head: if it is the only active validator,
      // stop now (after this round's callback returns, not inside it).
      if (this.proposingProblem(this.validatorSet)?.fatal) queueMicrotask(() => this.checkProposing(height - 1));
      return null;
    }
    return this.buildCandidateBlock(height, round);
  }

  /**
   * Gossip a candidate block. `proposalRound` rides outside the block hash and
   * only feeds peer.ts's de-duplication key (hash, round): without it, a
   * locked re-proposal of a block peers saw in an earlier round was dropped by
   * every peer's seen-set and never reached the ones that had lost it. Each
   * (hash, round) is still relayed at most once per node, so no loop.
   */
  private broadcastBlock(payload: IncomingBlockPayload, round: number): void {
    this.peerManager.broadcast('new_block', {
      ...serializeBlock(payload as unknown as Record<string, unknown>),
      proposalRound: round,
    } as Record<string, unknown>);
  }

  /**
   * This node's proposer fields for a fresh candidate at `height`, first
   * proposed in `round`: its id, the round, its VRF proof, and for a block
   * after round 0 the parent's seed (core/consensus/block-vrf.ts). Null
   * without a VRF key.
   */
  private proveCandidate(height: number, parent: Block | null, round: number): BlockVrf | null {
    const local = this.localValidator;
    if (!local?.vrfSecretKey) {
      logger.error('bft', `cannot prove block ${height}: this validator has no VRF secret key loaded; validators will vote NIL on it`);
      return null;
    }
    const parentSeed = parent ? blockSeed(parent) : '';
    // This runs on a consensus timer: a throw here (a key file edited after
    // start, say) would reach the process's uncaught-exception handler and
    // stop the node every time it proposed. A block without a proof only
    // gets NIL; the round moves on.
    try {
      return {
        proposerId: local.accountId,
        proposerRound: round,
        vrfProof: proveBlockVrf(local.vrfSecretKey, chainDomainFor(this.db), height, round, parentSeed),
        parentSeed: leavesNeutralSeed(round) ? parentSeed : null,
      };
    } catch (err) {
      logger.error('bft', `cannot prove block ${height}: ${err instanceof Error ? err.message : String(err)}; validators will vote NIL on it`);
      return null;
    }
  }

  private buildCandidateBlock(height: number, round: number): string {
    const latest = getLatestBlock(this.db);
    const previousHash = latest?.hash ?? '0'.repeat(64);
    // Drop transactions that cannot apply after the ones ahead of them. Under
    // commit-time execution the pending set can hold genuine conflicts (the
    // same points promised twice, submitted to two validators at once), and
    // shipping both would produce a block that no node — including this one —
    // can apply.
    //
    // The block timestamp is fixed first because it decides which payments are
    // still valid: a payment signed more than an hour before the block cannot
    // go in (validators vote NIL on a block that carries one), and expired
    // ones are cleared from this node's pending pool so they stop being
    // re-tried every round and counted against their sender's balance.
    const timestamp = Math.floor(Date.now() / 1000);
    dropExpiredPendingTransactions(this.db, timestamp);
    // Every lane takes what fits of its queue, in this order, and the rest
    // waits for a later block (core/block-size.ts): validators vote NIL on a
    // block over MAX_BLOCK_BYTES, which could not cross the network in one
    // message. The court lane and the payments each leave room for the
    // lanes after them.
    //
    // Each failed round halves the room, down to 1/32: the round may have
    // failed because the block could not cross somebody's slow connection in
    // the time a round gives it, and a full one would fail again every time.
    const room = this.blockBuildBudgetBytes >> Math.min(round, MAX_BLOCK_HALVINGS);
    const budget = new BlockByteBudget(room - BLOCK_HEADER_ALLOWANCE_BYTES);
    const courtOperations: CourtOperation[] = budget.fit(
      this.pendingCourtOperations ? this.pendingCourtOperations(timestamp) : [],
      { reserve: Math.floor(room / 2) },
    );
    const courtDefendants = new Set(courtOperations.flatMap((op) => (op.type === 'court_file' ? [op.defendantId] : [])));
    const applicableTxs = selectApplicableTransactions(
      this.db,
      transactionStore(this.db)
        .findUnblockedTransactions()
        .map(txRowToWire)
        .filter((t) => isTxTimestampValidForBlock(t.timestamp, timestamp))
        .filter((t) => !(t.pointType === 'earned' && courtDefendants.has(t.from))),
      height,
    );
    const txs = budget.fit(applicableTxs, {
      reserve: Math.floor(room / 3),
      // Each payment is in the block twice: its body and its id.
      cost: (t) => jsonBytes(t) + jsonBytes(t.id) + 2,
    });
    const txIds = txs.map((t) => t.id);
    const merkleRoot = computeMerkleRoot(txIds);

    // Promote the parent cert into this block's hash. For block 1 (parent
    // is genesis, no cert) and the first BFT block after an Authority-era
    // chain, parentCert will be null and prevCommitCertHash stays null —
    // backward-compatible with the legacy 5-arg hash form.
    const parentCert = latest && latest.number >= 1 ? this.parentCertificate(latest) : null;
    const prevCommitCertHash = parentCert ? computeCertHash(parentCert) : null;

    // Session 48: pull pending validator changes for inclusion. The
    // proposer's queue is opaque to this class; we just call the
    // configured callback. Empty array (or no callback) = no changes
    // this block. The signatures inside each change were created by
    // the affected accounts before they ever reached the queue, so
    // we don't sign anything here.
    const validatorChanges: ValidatorChange[] = budget.fit(
      this.pendingValidatorChanges ? this.pendingValidatorChanges() : [],
    );

    // Session 52: fold the changes hash into the block hash so a
    // tampered changes list (swap register/deregister, drop entries,
    // reorder) breaks block hash verification on every receiver.
    // null when the block carries no changes — preserves the legacy
    // hash for the common no-changes case.
    const validatorChangesHash =
      validatorChanges.length > 0 ? computeValidatorChangesHash(validatorChanges) : null;

    // New accounts waiting in our queue (submitted here or gossiped to us).
    // Same shape as the validator-change queue: only our own queue feeds a
    // block, and every node writes the rows from the payload. Never more than
    // the per-block cap: validators refuse a block that carries more. Judged at
    // this block's timestamp (the difficulty validators will ask), not later.
    const accountRegistrations: AccountRegistration[] = budget.fit(
      (this.pendingAccountRegistrations ? this.pendingAccountRegistrations(timestamp) : []).slice(
        0,
        maxRegistrationsPerBlock(this.db),
      ),
    );
    const accountRegistrationsHash =
      accountRegistrations.length > 0
        ? computeAccountRegistrationsHash(accountRegistrations)
        : null;

    // Signed vouch operations queued since our last proposal. Same queue shape
    // and hash-folding as the two above; null hash for the empty case keeps the
    // legacy block hash.
    const vouchOperations: VouchOperation[] = budget.fit(
      this.pendingVouchOperations ? this.pendingVouchOperations() : [],
    );
    const vouchOperationsHash =
      vouchOperations.length > 0 ? computeVouchOperationsHash(vouchOperations) : null;

    const minerOperations: MinerOperation[] = budget.fit(
      this.pendingMinerOperations ? this.pendingMinerOperations() : [],
    );
    const minerOperationsHash =
      minerOperations.length > 0 ? computeMinerOperationsHash(minerOperations) : null;

    const panelOperations: PanelOperation[] = budget.fit(
      this.pendingPanelOperations ? this.pendingPanelOperations(timestamp) : [],
    );
    const panelOperationsHash =
      panelOperations.length > 0 ? computePanelOperationsHash(panelOperations) : null;

    const taggingOperations: TaggingOperation[] = budget.fit(
      this.pendingTaggingOperations ? this.pendingTaggingOperations() : [],
    );
    const taggingOperationsHash =
      taggingOperations.length > 0 ? computeTaggingOperationsHash(taggingOperations) : null;

    const standingOperations: StandingOperation[] = budget.fit(this.pendingStandingOperations?.(timestamp) ?? []);
    const standingOperationsHash = standingOperations.length > 0 ? computeStandingOperationsHash(standingOperations) : null;
    const humanOperations: HumanOperation[] = budget.fit(this.pendingHumanOperations?.(timestamp, height) ?? []);
    const humanOperationsHash = humanOperations.length > 0 ? computeHumanOperationsHash(humanOperations) : null;
    // A switch to newer rules, once the computers on duty can follow it.
    const rulesUpgrade = this.rulesUpgradeToPropose?.() ?? null;

    // Double-sign evidence for earlier heights, and approved parameter
    // changes. Same queue-and-fold pattern as the lanes above.
    const evidence: EquivocationEvidence[] = budget.fit(this.pendingEvidence ? this.pendingEvidence(height) : []);
    const evidenceListHash = evidence.length > 0 ? computeEvidenceListHash(evidence) : null;
    const paramChanges: ParamChange[] = budget.fit(this.pendingParamChanges ? this.pendingParamChanges() : []);
    const paramChangesHash = paramChanges.length > 0 ? computeParamChangesHash(paramChanges) : null;
    const courtOperationsHash = courtOperations.length > 0 ? computeCourtOperationsHash(courtOperations) : null;

    // State as of the END of the parent block (its day cycle included), i.e.
    // before this block applies. The parent's state rather than this block's:
    // every receiver already holds it, so checking it needs no prediction of
    // post-apply effects. Folded into the hash; validators recompute it and
    // vote NIL on a mismatch (core/state-root.ts). The per-table digests ride
    // alongside, outside the hash, so a node that disagrees can say which
    // table differs.
    const parentStateTables = computeStateTableDigests(this.db);
    const parentStateRoot = stateRootFromTableDigests(parentStateTables)!;

    // This node's VRF proof over the seed the parent left, and the round: the
    // new block's seed is the proof's output in round 0, else a neutral seed
    // (core/consensus/block-vrf.ts). Without the key the block cannot be
    // proven and validators will vote NIL on it; the round moves on.
    const vrf = this.proveCandidate(height, latest, round);

    const hash = computeBlockHash(
      height,
      previousHash,
      timestamp,
      merkleRoot,
      this.day,
      prevCommitCertHash,
      validatorChangesHash,
      accountRegistrationsHash,
      vouchOperationsHash,
      minerOperationsHash,
      panelOperationsHash,
      taggingOperationsHash,
      evidenceListHash,
      paramChangesHash,
      parentStateRoot,
      courtOperationsHash,
      vrf,
      standingOperationsHash,
      rulesUpgrade,
      humanOperationsHash,
    );

    // Session 53 fix: include parentCertificate in the gossip payload.
    // Every block N >= 2 must ship a valid parentCertificate. Without
    // shipping it, every gossiped block at height >= 2 fails validation
    // and the producer gets banned. (Phase 59 surfaced this — phase 49
    // didn't because that test ends after block 1.) The cert is pulled from
    // local storage where the previous block's commit wrote it.
    //
    // The parent validator snapshot used to ride along too. No receiver reads
    // it (the certificate is checked against the receiver's own snapshot),
    // gossip strips it (core/block-size.ts withoutUnreadBlockFields), and it
    // grew with the validator set, so it is no longer sent.

    const payload: IncomingBlockPayload = {
      number: height,
      day: this.day,
      timestamp,
      previousHash,
      hash,
      merkleRoot,
      transactionCount: txIds.length,
      rebaseEvent: null,
      prevCommitCertHash,
      txIds,
      transactions: txs,
      parentStateRoot,
      parentStateTables,
      ...(accountRegistrations.length > 0 ? { accountRegistrations } : {}),
      ...(validatorChanges.length > 0 ? { validatorChanges } : {}),
      ...(vouchOperations.length > 0 ? { vouchOperations } : {}),
      ...(minerOperations.length > 0 ? { minerOperations } : {}),
      ...(panelOperations.length > 0 ? { panelOperations } : {}),
      ...(taggingOperations.length > 0 ? { taggingOperations } : {}),
      ...(evidence.length > 0 ? { evidence } : {}),
      ...(paramChanges.length > 0 ? { paramChanges } : {}),
      ...(courtOperations.length > 0 ? { courtOperations } : {}),
      ...(standingOperations.length > 0 ? { standingOperations } : {}),
      ...(rulesUpgrade ? { rulesUpgrade } : {}),
      ...(humanOperations.length > 0 ? { humanOperations } : {}),
      ...(parentCert ? { parentCertificate: parentCert } : {}),
      ...(vrf
        ? { proposerId: vrf.proposerId, proposerRound: vrf.proposerRound, vrfProof: vrf.vrfProof, ...(vrf.parentSeed ? { parentSeed: vrf.parentSeed } : {}) }
        : {}),
    };

    this.ownCandidates.add(hash);
    this.addToStash(payload, 'self', true, blockContentDigest(payload));

    // Broadcast block content BEFORE the proposal goes out, so peers
    // have the bytes ready by the time they need to replay on commit.
    // (The proposal will go out via the round controller's broadcast-
    // proposal action, which fires right after blockProviderFor
    // returns.) See class doc — bundling into the proposal would
    // close the race definitively; for now we rely on ordered WS
    // frames + small block sizes.
    this.broadcastBlock(payload, round);

    return hash;
  }

  /**
   * Called by BftDriver when the round commits. Persists the stashed
   * block + replays transactions in one DB transaction.
   */
  /**
   * Whether this validator can propose right now: null on an observer, or
   * while its seat is inactive or registered with another node key (the
   * check does not apply then, see vrfKeyStartProblem). For GET /status.
   */
  proposingStatus(): ProposingStatus | null {
    const local = this.localValidator;
    if (!local) return null;
    const seat = this.validatorSet.findByAccountId(local.accountId);
    if (!seat || !seat.isActive || seat.nodePublicKey !== local.publicKey) return null;
    const problem = this.proposingProblem(this.validatorSet);
    return { canPropose: problem === null, problem: problem?.message ?? null, stopped: this.proposingStopped };
  }

  /** vrfKeyStartProblem for this node, with a fast path for the usual case (key matches the seat). */
  private proposingProblem(set: IValidatorSet): { fatal: boolean; message: string } | null {
    const local = this.localValidator;
    if (!local) return null;
    const seat = set.findByAccountId(local.accountId);
    if (!seat || !seat.isActive || seat.nodePublicKey !== local.publicKey) return null;
    const own = this.localVrfPublicKey(local.vrfSecretKey);
    if (own !== null && seat.vrfPublicKey === own) return null;
    return vrfKeyStartProblem(seat, local.publicKey, local.vrfSecretKey, set.listActive().length);
  }

  /**
   * After every block this node applies (live, or by catch-up sync), and when
   * it is drawn to propose without a key: a validator that cannot propose says
   * so again once an epoch while it lasts (every round that draws it fails
   * after the others wait out a propose timeout, and it is never removed for
   * being offline, since it votes). One that is the only active validator
   * stops consensus, since no block could be made, but only at the network
   * head: while a connected peer is ahead, the chain still to sync may have
   * registered this key file's keys (a database rebuilt from genesis replays
   * every old state), so it only warns. When the problem clears (a synced
   * block registered the keys, or another validator became active),
   * consensus starts again. Reads chain state, peers' reported heights and
   * this node's key file only.
   */
  private checkProposing(height: number): void {
    if (this.shutDown) return;
    const problem = this.proposingProblem(this.validatorSet);
    if (!problem?.fatal && this.proposingStopped) {
      this.proposingStopped = false;
      // Never after a fail-stop (a certified block that would not apply):
      // that halt is final.
      if (!this.syncConflictHalted && !this.runtime.isFailStopped()) {
        // Logged at the level of the stop, so whoever saw one sees the other.
        logger.error('bft', `Resuming consensus after block ${height}: this validator ${problem ? 'is no longer the only active one' : 'can propose again'}.`);
        this.runtime.resume();
      }
    }
    if (!problem) {
      this.proposingWarnedAt = null;
      return;
    }
    if (problem.fatal && this.proposingStopped) return;
    if (problem.fatal && !this.peerAhead()) {
      this.proposingStopped = true;
      logger.error('bft', `STOPPING CONSENSUS after block ${height}: ${problem.message}`);
      this.runtime.stop();
      return;
    }
    if (this.proposingWarnedAt === null || height - this.proposingWarnedAt >= PROPOSER_EPOCH_BLOCKS) {
      this.proposingWarnedAt = height;
      logger.error(
        'bft',
        `Still unable to propose at block ${height}. ${problem.message}` +
          (problem.fatal ? ' (Not stopping while a peer is ahead: the blocks still to sync may change this.)' : ''),
      );
    }
  }

  /**
   * Does a connected peer report a chain longer than this node's? (Not at the
   * network head.) A peer's reported height also moves when it gossips a
   * candidate block (network/sync.ts records the candidate's parent height),
   * so any peer can keep a keyless sole validator "behind" and running empty
   * rounds instead of stopping. No safety impact: it still never proposes.
   */
  private peerAhead(): boolean {
    const pm = this.peerManager as { getConnectedPeers?: () => Array<{ blockHeight: number }> };
    if (typeof pm.getConnectedPeers !== 'function') return false;
    const head = getLatestBlock(this.db)?.number ?? 0;
    return pm.getConnectedPeers().some((p) => p.blockHeight > head);
  }

  private onCommit(height: number, hash: string, cert: CommitCertificate): void {
    const head = getLatestBlock(this.db);
    if (head && head.number >= height) {
      // Catch-up sync applied this height first (it normally also moves the
      // driver past it, see syncToChainHead). Inserting again would throw on
      // the duplicate row and fail-stop an honest node; the same block is
      // already there, so there is nothing to do. A DIFFERENT block at this
      // height means two certified blocks, which no honest quorum produces:
      // halt.
      const existing = blockStore(this.db).findByNumber(height);
      if (existing?.hash === hash) {
        this.pruneStash(head.number);
        // Sync may have gone further than this height. The driver would only
        // step to height+1 and run rounds for a block that already exists,
        // so move it to the real next height (it then skips its own step).
        if (head.number > height) this.runtime.advanceToHeight(head.number + 1);
        return;
      }
      throw new Error(
        `Committed block ${height} (${hash.slice(0, 12)}…) conflicts with block ` +
          `${existing?.hash.slice(0, 12) ?? '?'}… already applied at that height.`,
      );
    }

    let payload = this.stash.get(hash)?.payload;
    // An observer has no vote gate, so the copy it holds was never rehearsed:
    // a forged one is dropped here and the block awaited like missing content.
    if (payload && this.dropIfForgedCopy(height, hash, payload)) payload = undefined;
    if (!payload) {
      // We hold a commit certificate for a block whose CONTENT never reached
      // us (audit #23): possible once a quorum can form without this node
      // (n >= 4) or on an observer, or after a flood evicted unpinned content.
      // Skipping the height would write a permanent hole in this chain, and
      // halting (the old behaviour) needed a restart even though nothing is
      // wrong locally. So pause: the driver stays at this height running no
      // rounds, and resumes when the block arrives, either by gossip
      // (applyAwaitedContent, using this certificate) or by catch-up sync
      // (syncToChainHead). Peers that committed it advertise the next height
      // as soon as they gossip a candidate, which is what triggers the sync.
      this.awaitingContent = { height, hash, cert };
      throw new BlockContentUnavailableError(height, hash);
    }

    this.applyCommittedBlock(height, hash, cert, payload);
  }

  /**
   * Apply a certified block: replay it and persist it in one DB transaction,
   * then run the post-commit hooks. Throws (and rolls back) if the block does
   * not apply; callers treat that as fail-stop.
   */
  private applyCommittedBlock(
    height: number,
    hash: string,
    cert: CommitCertificate,
    payload: IncomingBlockPayload,
  ): void {
    // The certificate names the hash and the hash commits to the height and
    // parent, so for an honest local chain these always hold. They are checked
    // because an observer commits without running the vote gate.
    const head = getLatestBlock(this.db);
    if (payload.number !== height || (head && payload.previousHash !== head.hash)) {
      throw new Error(
        `Committed block ${height} (${hash.slice(0, 12)}…) does not extend this node's head ` +
          `${head?.number ?? '?'}; local chain disagrees with the certified one.`,
      );
    }

    // The parent state root, checked again here because an observer commits
    // without running the vote gate, and because a quorum can certify a block
    // without this node. If the network committed a block whose parent state
    // this node does not hold, stop (fail-stop) rather than build on state
    // nobody else has: the driver halts consensus at height-1 and the runner
    // reports it (onApplyFailed).
    const rootMismatch = checkParentStateRoot(this.db, payload);
    if (rootMismatch) {
      const err = new StateRootMismatchError(
        rootMismatch,
        `The network committed block ${height} (${hash.slice(0, 12)}…) anyway.`,
      );
      logger.error('bft', `FATAL: ${err.message}`);
      throw err;
    }

    const block = payloadToBlock(payload);
    const txs = payload.transactions ?? [];

    // The parent certificate this block sealed replaces our own copy of it
    // (see below), but only once it verifies against the validators recorded
    // for the parent's height. The vote gate checks it before voting, but an
    // observer, or a node applying a certified block whose content arrived
    // late, commits without the vote gate, and overwriting a good certificate
    // with a bad one would have this node serve the bad one to every node
    // syncing from it.
    let sealedParentCert: CommitCertificate | null = null;
    if (payload.parentCertificate) {
      const snap = blockStore(this.db).findValidatorSnapshot(height - 1);
      const signers = snap && snap.length > 0 ? new SnapshotValidatorSet(snap) : this.validatorSet;
      const check = verifyCommitCertificate(payload.parentCertificate, signers, {
        skipTimestampWindow: true,
        chainDomain: this.chainDomain,
      });
      if (check.valid && payload.parentCertificate.blockHash === head?.hash) {
        sealedParentCert = payload.parentCertificate;
      } else {
        logger.warn(
          'bft',
          `Block ${height} seals a parent certificate that does not verify here (${check.error ?? 'wrong block'}); ` +
            `keeping this node's own certificate for block ${height - 1}`,
        );
      }
    }

    const validatorChanges: ValidatorChange[] = payload.validatorChanges ?? [];
    const vouchOperations: VouchOperation[] = payload.vouchOperations ?? [];
    const minerOperations: MinerOperation[] = payload.minerOperations ?? [];
    const panelOperations: PanelOperation[] = payload.panelOperations ?? [];
    const taggingOperations: TaggingOperation[] = payload.taggingOperations ?? [];
    const courtOperations: CourtOperation[] = payload.courtOperations ?? [];
    const evidence: EquivocationEvidence[] = payload.evidence ?? [];
    const paramChanges: ParamChange[] = payload.paramChanges ?? [];

    // Everything below is one DB transaction, so a throw anywhere rolls the
    // whole block back — the node keeps a consistent view of height N-1 rather
    // than a half-applied N. The catch re-throws after logging: BftDriver
    // treats a throw here as fail-stop, halting consensus at this height
    // instead of advancing past a block it could not apply. See
    // BftDriverConfig.onApplyFailed for why halting beats both alternatives.
    const accountRegistrations: AccountRegistration[] = payload.accountRegistrations ?? [];

    try {
      runTransaction(this.db, () => {
        // A chain's first block records the roster it starts with
        // (proposer-roster.ts); a no-op once a roster is stored.
        ensureProposerRoster(this.db, height);
        // Registrations FIRST. An account registered in this block starts
        // empty, so within this block it can only receive — and receiving
        // requires its row to exist before the transaction replays. Applying
        // these after the transactions would make a block that legitimately
        // onboards someone and pays them in one go fail on every node.
        applyBlockAccountRegistrations(this.db, accountRegistrations, block.timestamp, height);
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
            height,
          );
        }
        const store = blockStore(this.db);
        store.insert(block, /* isGenesis */ false);
        // Persist the commit cert alongside the block. ChainSync uses this
        // when replying to a sync request to ship the cert as the next
        // block's parentCertificate, enabling full cert-verified
        // multi-block catch-up.
        store.saveCommitCertificate(height, cert);
        // Replace our own copy of the PARENT's certificate with the one this
        // block sealed into its hash. Each node builds its own certificate
        // from the votes it happened to receive, so copies can list different
        // signers once there are four or more validators. The sealed copy is
        // the one everybody agrees on, and the one a node syncing from us
        // checks against this block's hash: serving our own copy instead got
        // honest nodes banned for a "prevCommitCertHash mismatch".
        if (sealedParentCert) {
          store.saveCommitCertificate(height - 1, sealedParentCert);
        }
        // Snapshot the validator set BEFORE applying this block's
        // validator changes. cert(N) was signed by validators voting
        // at the START of height N — i.e., the set as it was AT THE
        // END OF HEIGHT N-1, before any changes block N introduces.
        // A future verifier of cert(N) needs that pre-change set.
        // (Order with insert() above is irrelevant: this reads the validators
        // table, not the blocks table.) Only the voters: the others could not
        // sign, and there is a row for every miner that ever enrolled.
        store.saveValidatorSnapshot(height, this.validatorSet.listActive());
        // Session 48: apply validator changes AFTER tx replay AND after
        // snapshotting.
        // Snapshot before so cert(N) verifies against the set that
        // actually signed it. Then apply, mutating the set for height
        // N+1 onward. block.timestamp as `now` keeps timestamps
        // byte-identical across nodes.
        //
        // Then every other operation lane, in the fixed protocol order
        // (validator changes, vouches, miners, panels, tags). Each operation
        // runs in its own savepoint: one that cannot apply is skipped the same
        // way on every node instead of rolling back this whole committed block
        // and halting the chain. See apply-operations.ts.
        applyBlockOperations(
          this.db,
          {
            validatorChanges,
            evidence,
            vouchOperations,
            minerOperations,
            panelOperations,
            taggingOperations,
            courtOperations,
            standingOperations: payload.standingOperations ?? [],
            rulesUpgrade: payload.rulesUpgrade ?? null,
            humanOperations: payload.humanOperations ?? [],
            parentCertificate: payload.parentCertificate ?? null,
          },
          block.timestamp,
          height,
        );

        // Distribute the block's fees per WP economics. Idempotent — every
        // node (proposer + followers replaying via this same path) reaches
        // the same balances.
        commitBlockSideEffects(this.db, block.number, block.hash, block.timestamp);

        // Parameter changes after every operation lane and the fee
        // distribution, so none of them ran under a value the block itself
        // changed. The day cycle below runs after this and does see the new
        // value. Same position in catch-up sync.
        applyBlockParamChanges(this.db, paramChanges, block.timestamp, height);

        // Clear pending payments that can no longer go into any block, so a
        // node that never proposes still keeps its pending pool tidy. Pending
        // rows are node-local (not part of the state root), so this changes
        // nothing that nodes have to agree on.
        dropExpiredPendingTransactions(this.db, block.timestamp);

        // Chain-driven day cycle: expire, rebase and mint when this block's
        // timestamp crosses 08:59 UTC. Inside the block's transaction on
        // purpose. It used to run after the commit with errors only logged,
        // so a local failure (a busy or full disk) or a crash mid-cycle left
        // the cycle to the NEXT block, which re-ran it with a different
        // timestamp and after that block's operations: state no other node
        // had. Now a failure rolls the block back and halts this node at this
        // height, and a restart re-applies the block with the same timestamp.
        // A deterministic failure halts every node alike rather than letting
        // them drift apart. The sync path does the same (runner.ts).
        applyChainDayCycle(this.db, block.timestamp, block.number);

        // An epoch boundary records the roster later epochs draw proposers
        // from (proposer-roster.ts). After the day cycle, before the root.
        recordProposerRoster(this.db, height);

        // Fingerprint the resulting state, last of all and inside the same
        // transaction: after the day cycle (a block that crosses 08:59 UTC
        // expires, rebases and mints), and so a block is never stored without
        // its root. The next block must carry this value as its parent root.
        recordStateRoot(this.db, block.number);
      });
    } catch (err) {
      logger.error(
        'bft',
        `FATAL: could not apply committed block ${height} (${hash.slice(0, 12)}…, ` +
          `${txs.length} tx): ${err instanceof Error ? err.message : String(err)}. ` +
          `Consensus is halting at height ${height - 1} rather than diverging. ` +
          `This node's local state disagrees with the proposer's — the usual cause ` +
          `is a direct SQL write such as scripts/dev-bump-ph.mjs or a dev seed script ` +
          `run on some nodes but not all.`,
        err,
      );
      throw err;
    }

    // Session 48: notify the wrapping layer that validator changes
    // have been applied. Used by the proposer to drain matching
    // entries from its pending queue. Followers that didn't queue
    // any of these changes can no-op — the implementation should be
    // idempotent (delete-by-id, ignore missing).
    if (validatorChanges.length > 0 && this.onValidatorChangesApplied) {
      try {
        this.onValidatorChangesApplied(validatorChanges);
      } catch (err) {
        // Telemetry only; consensus continues regardless.
        void err;
      }
    }

    // Same for account registrations: drain the proposer's queue now the
    // entries are on-chain. Queue bookkeeping, never consensus-critical, so a
    // failure here must not disturb the chain.
    if (accountRegistrations.length > 0 && this.onAccountRegistrationsApplied) {
      try {
        this.onAccountRegistrationsApplied(accountRegistrations);
      } catch (err) {
        void err;
      }
    }

    // Drain the proposer's vouch-operation queue now they are on-chain. Queue
    // bookkeeping only; a failure here must not disturb consensus.
    if (vouchOperations.length > 0 && this.onVouchOperationsApplied) {
      try {
        this.onVouchOperationsApplied(vouchOperations);
      } catch (err) {
        void err;
      }
    }

    if (minerOperations.length > 0 && this.onMinerOperationsApplied) {
      try {
        this.onMinerOperationsApplied(minerOperations);
      } catch (err) {
        void err;
      }
    }

    if (panelOperations.length > 0 && this.onPanelOperationsApplied) {
      try {
        this.onPanelOperationsApplied(panelOperations);
      } catch (err) {
        void err;
      }
    }

    if (taggingOperations.length > 0 && this.onTaggingOperationsApplied) {
      try {
        this.onTaggingOperationsApplied(taggingOperations);
      } catch (err) {
        void err;
      }
    }
    if (courtOperations.length > 0 && this.onCourtOperationsApplied) {
      try {
        this.onCourtOperationsApplied(courtOperations);
      } catch (err) {
        void err;
      }
    }

    if (evidence.length > 0 && this.onEvidenceApplied) {
      try {
        this.onEvidenceApplied(evidence);
      } catch (err) {
        void err;
      }
    }

    if (paramChanges.length > 0 && this.onParamChangesApplied) {
      try {
        this.onParamChangesApplied(paramChanges);
      } catch (err) {
        void err;
      }
    }

    // Money has now actually moved. Under commit-time execution this is the
    // only point at which that is true, so it is the only honest moment to
    // tell a connected wallet to refresh. Notification only — never let it
    // disturb consensus.
    if (txs.length > 0 && this.onTransactionsApplied) {
      try {
        this.onTransactionsApplied(txs);
      } catch (err) {
        void err;
      }
    }

    // Drain the stash: this block, and every candidate at this height or
    // below (other rounds' proposals, forks), which can never commit now.
    this.pruneStash(height);

    this.onBlockCommitted?.(block, cert);
    this.checkProposing(height);
  }
}
