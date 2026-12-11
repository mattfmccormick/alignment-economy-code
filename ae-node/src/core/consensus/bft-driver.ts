// BFT driver — the runtime glue between the pure RoundController and the
// real world (timers + network). It manages the round lifecycle:
//
//   - On 'start', builds the first RoundController and fires 'start' on it.
//   - Subscribes to the transport for incoming proposals and votes,
//     routes them as events into the controller.
//   - For each action the controller emits:
//       broadcast-proposal → transport.broadcastProposal
//       broadcast-vote     → transport.broadcastVote
//       set-timeout        → clock.setTimeout, fires *-timeout event
//       commit-block       → onCommit callback, then build round 0 of
//                            height+1
//       advance-round      → build same height, round+1
//
// Tested against injectable IBftTransport + IBftClock so the lifecycle
// logic can be exercised without WebSocket / real setTimeout. Wiring to
// the actual PeerManager is a thin adapter step that doesn't add new
// state-machine code.

import type { IValidatorSet, ValidatorInfo } from './IValidatorSet.js';
import type { Vote } from './votes.js';
import type { Proposal } from './proposal.js';
import type { CommitCertificate } from './commit-certificate.js';
import type { EquivocationEvidence } from './vote-aggregator.js';
import type { ISignerGuard } from './signer-state.js';
import { verifyProposal } from './proposal.js';
import { selectProposer } from './proposer-selection.js';
import { logger } from '../../node/logger.js';
import {
  RoundController,
  type LocalValidator,
  type LockState,
  type Phase,
  type PolkaState,
  type RoundAction,
  type RoundEvent,
  type TimeoutConfig,
  type TimeoutScaling,
} from './round-controller.js';

const DEFAULT_TIMEOUT_SCALING: TimeoutScaling = {
  proposeStep: 1000,
  prevoteStep: 500,
  precommitStep: 500,
};

const DEFAULT_BASE_TIMEOUTS: TimeoutConfig = {
  propose: 3000,
  // Prevote/precommit raised from 1000ms (audit #1 residual). At startup nodes
  // enter round 0 staggered (they boot sequentially, and their startup-delay
  // timers fire at different wall-clock moments). With a 1000ms prevote timeout
  // the FIRST node to start times out and precommits NIL before the slower nodes
  // have prevoted, so it never sees the polka and never locks - the asymmetric
  // lock the re-propose fix then has to recover from, sometimes past the
  // deadline. A longer window lets the staggered prevotes land first, so all
  // nodes see the same polka and lock together on round 0, the clean path the
  // chain already takes on every later height. The cost is paid only when a
  // round genuinely fails (rare after startup), and 2500ms is still small
  // against the 10s block interval.
  prevote: 2500,
  precommit: 2500,
};

/**
 * Transport abstraction. The driver doesn't know whether it's talking
 * to PeerManager, an in-memory test bus, or a tracing harness. The
 * adapter that wires it to the real wire layer is a separate session.
 */
export interface IBftTransport {
  /** Broadcast a proposal to peers. */
  broadcastProposal(p: Proposal): void;
  /** Broadcast a (signed) prevote or precommit to peers. */
  broadcastVote(v: Vote): void;
  /** Register a handler called whenever a proposal arrives. */
  onProposal(handler: (p: Proposal) => void): void;
  /** Register a handler called whenever a vote arrives. */
  onVote(handler: (v: Vote) => void): void;
}

/** Opaque token returned by the clock for cancellation. */
export type TimerId = number | object;

/**
 * Clock abstraction. Tests pass a manual clock; production passes a
 * thin wrapper over Node's setTimeout/clearTimeout.
 */
export interface IBftClock {
  setTimeout(callback: () => void, durationMs: number): TimerId;
  clearTimeout(id: TimerId): void;
}

/**
 * Thrown by an onCommit implementation that holds a valid commit certificate
 * but not the block it certifies (the content never reached this node). Unlike
 * any other onCommit error this is NOT a fail-stop: nothing local disagrees
 * with the network, the bytes are simply missing. The driver pauses at the
 * height instead of halting, and resumes when the wrapper calls
 * advanceToHeight() after the block arrives (late gossip or catch-up sync).
 */
export class BlockContentUnavailableError extends Error {
  constructor(
    readonly height: number,
    readonly blockHash: string,
  ) {
    super(`committed block ${height} (${blockHash.slice(0, 12)}…) has no local content yet`);
    this.name = 'BlockContentUnavailableError';
  }
}

/** Concrete IBftClock backed by real setTimeout/clearTimeout. */
export class RealClock implements IBftClock {
  setTimeout(callback: () => void, durationMs: number): TimerId {
    return setTimeout(callback, durationMs);
  }
  clearTimeout(id: TimerId): void {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  }
}

export interface BftDriverConfig {
  transport: IBftTransport;
  clock: IBftClock;
  validatorSet: IValidatorSet;
  /**
   * Height the driver tries to commit FIRST when started. Typically
   * (chain head + 1).
   */
  initialHeight: number;
  /**
   * Per-height seed for proposer selection. Updated on each commit
   * via the onCommit callback's return-value flow (driver re-reads
   * config.proposerSeedFor(height)).
   */
  proposerSeedFor: (height: number) => string;
  /**
   * Who proposes (height, round), or null when that round has no proposer.
   * The node supplies the chain's rule (core/consensus/proposer-roster.ts
   * scheduledProposer: a draw from the epoch's fixed roster). Without it,
   * the draw is from the live active set with proposerSeed (unit tests that
   * run consensus over an in-memory validator set).
   */
  proposerFor?: (height: number, round: number) => ValidatorInfo | null;
  /**
   * Local validator credentials. Omit for follower-only mode (track
   * commits, never propose or vote).
   */
  localValidator?: LocalValidator;
  /**
   * When this node is the proposer at a given height, returns the
   * blockHash to put up for vote. The driver invokes this on every
   * round where local is selected as proposer.
   */
  // The third argument is the hash this node is currently LOCKED on at this
  // height, if any. A locked proposer must re-propose its lock rather than mint
  // a fresh block, or the height can deadlock (audit #1). Undefined when not
  // locked.
  blockProviderFor?: (height: number, round: number, lockedHash?: string) => string | null;
  /**
   * Optional content-validation gate (Session 45). Forwarded to each
   * round's RoundController. When set, validators downgrade to NIL on
   * any prevote/precommit whose blockHash can't be content-validated
   * locally — closes the Session 44 gap where RoundController votes
   * blind on hashes without inspecting content.
   */
  validateBlockContent?: (blockHash: string, round: number) => { valid: boolean; error?: string };
  /**
   * Session 54: delay first round start by this many ms after start().
   * Why this exists: when two validators boot at slightly different
   * times, the one that starts first races through round 0 alone
   * (broadcasts to zero peers, prevote-timeout, NIL precommit, advance
   * to round 1) before the other is connected. The other validator
   * then enters round 0 LATE, propose-timeouts at 3s, advances. The
   * two are now permanently out of sync because RoundController
   * drops votes/proposals from non-current rounds. Without
   * fast-forward, they never converge.
   *
   * The delay gives peers time to connect before round 0 fires.
   * Default 0 (no delay) preserves existing test behavior; production
   * runners should set ~2000ms.
   */
  startupDelayMs?: number;
  /**
   * Base per-phase timeout durations (applied at round 0 of each height).
   * Subsequent rounds at the same height add `timeoutScaling.*Step *
   * round` to each phase, growing the budget after every NIL-advance.
   */
  timeouts?: Partial<TimeoutConfig>;
  /**
   * How much each round's timeouts grow vs. round 0 of the same height.
   * Defaults: propose +1000ms/round, prevote +500ms/round, precommit
   * +500ms/round. Pass {0,0,0} to disable scaling entirely.
   */
  timeoutScaling?: Partial<TimeoutScaling>;
  /**
   * Called when consensus commits a block. The driver advances to
   * height+1 right after; persistence and chain-head update happen
   * in the callback (or whatever wraps the driver).
   */
  onCommit: (
    height: number,
    blockHash: string,
    certificate: CommitCertificate,
  ) => void;
  /**
   * Called when a round fails (advance-round). Default behavior is
   * just to bump the round; this hook lets the wrapper log / metrics.
   */
  onRoundFailed?: (height: number, round: number) => void;
  /**
   * Called when `onCommit` throws, i.e. this node reached a valid commit
   * certificate for a block it cannot apply locally. The driver has already
   * stopped itself by the time this fires and will NOT advance the height.
   *
   * This is a fail-stop, and deliberately so. The alternatives are both worse:
   * advancing past an unapplied block leaves the node silently diverged from
   * the rest of the network (blocks carry no state root, so nothing would ever
   * detect it), and letting the throw escape unwinds through the transport
   * into a raw WebSocket message handler with no catch, taking the process
   * down without a usable log line.
   *
   * The usual cause is local state that disagrees with the proposer's:
   * `Replay: sender account not found` when an account exists only on the
   * node that created it, or `Replay: insufficient <type> balance` after a
   * direct SQL write such as scripts/dev-bump-ph.mjs on one node only.
   */
  onApplyFailed?: (height: number, blockHash: string, err: unknown) => void;
  /**
   * Fired when a round sees two conflicting votes signed by one validator.
   * The node queues the pair as slashing evidence. Must not throw into
   * consensus; failures are logged and ignored.
   */
  onEquivocation?: (evidence: EquivocationEvidence) => void;
  /**
   * Minimum wall-clock gap between committing one block and starting the round
   * for the next. 0 (the default) restores the previous behaviour of starting
   * the next round immediately.
   *
   * BFT had no pacing at all: onCommit advanced the height and called
   * startRound() straight away, so a healthy two-node network produced a block
   * roughly every 2.7 seconds whether or not anything had happened. Measured on
   * the real chain: 30,932 blocks carrying 4 transactions, 64 MB on disk, and
   * ~32,400 blocks a day. `blockIntervalMs` in node/config.ts looks like the
   * knob for this but was only read by the retired single-authority producer.
   *
   * That is not merely wasteful. A joining node has to replay every block, so
   * if sync runs slower than blocks are produced, a node that falls behind can
   * never catch up. The gap widens every day, which makes it the one problem
   * that cannot be deferred.
   *
   * EVERY VALIDATOR MUST USE THE SAME VALUE. The pause is deliberately
   * unconditional rather than "skip it when transactions are waiting": nodes
   * decide that independently, so one would start proposing while another was
   * still paused, and the early proposer's prevote timeout would fire before
   * the paused node ever voted. Uniform pacing keeps every validator entering
   * the round together. The cost is that a transaction waits up to one interval
   * — the same trade Bitcoin makes at 10 minutes and Ethereum at 12 seconds.
   */
  blockIntervalMs?: number;
  /** Injectable wallclock-seconds for the controllers (replay window). */
  nowSec?: () => number;
  /**
   * The chain votes and proposals are signed for (chainDomainFor in
   * chain-domain.ts). Forwarded to every round. Defaults to
   * DEFAULT_CHAIN_DOMAIN, for tests that run consensus without a chain.
   */
  chainDomain?: string;
  /**
   * Double-sign guard (signer-state.ts). Asked before every signature, and
   * on entering a height for the round to start at (one past the last round
   * this key signed there) and the lock to carry, so a restarted validator
   * never signs a second, different message for a slot it already signed.
   * Omitted: no guard (tests, observers).
   */
  signerGuard?: ISignerGuard;
  /**
   * Admission check for a message about to be BUFFERED for a coming round
   * (BftRuntime passes the gossip gate, gossip-gate.ts: height window, signer
   * in the validator set for that height, signature). Messages for the live
   * round go to the round controller, which checks them itself. Omitted: no
   * check beyond shape (tests that drive the driver directly).
   */
  admitBuffered?: (type: 'proposal' | 'prevote' | 'precommit', msg: Proposal | Vote) => boolean;
}

/** One message per slot: a proposer's proposal for (height, round), a validator's vote of a kind there. */
function slotOf(m: Proposal | Vote): string {
  return 'kind' in m
    ? `${m.kind}:${m.height}:${m.round}:${m.validatorAccountId}`
    : `proposal:${m.height}:${m.round}:${m.proposerAccountId}`;
}

/**
 * Drives the BFT consensus loop. Construct, call start(), let it run.
 * Stop with stop() — cancels pending timers and unsubscribes.
 */
export class BftDriver {
  private readonly config: BftDriverConfig;
  private readonly proposalHandler: (p: Proposal) => void;
  private readonly voteHandler: (v: Vote) => void;

  private currentHeight: number;
  private currentRound = 0;
  private controller: RoundController | null = null;
  private pendingTimers = new Map<'propose' | 'prevote' | 'precommit', TimerId>();
  /**
   * Timer for the inter-block pause (blockIntervalMs). Held separately from
   * pendingTimers because that map is keyed by round phase and is cleared at
   * the start of every round — this one must survive until it fires, and must
   * still be cancellable by stop().
   */
  private pacingTimer: TimerId | null = null;
  private running = false;
  /**
   * Set by a fail-stop (a certified block this node could not apply, see
   * onCommit and failStop): local state disagrees with the network, so
   * nothing may start consensus again in this process. resume() refuses.
   */
  private failStopped = false;
  /**
   * The block-interval pause advanceToHeight computed while stopped (it
   * schedules no timer then); resume() waits it out before round 0, as a
   * running driver would have. At most one block interval.
   */
  private pauseOnResumeMs = 0;
  /** True while startRound() is on the stack. See startNextRound. */
  private startingRound = false;
  /**
   * Lock that carries across rounds at the CURRENT height. Set when the
   * round controller emits a 'set-lock' action (after precommitting a
   * real block). Cleared when the chain commits and advances to the
   * next height. Tendermint locking-on-precommit safety property.
   */
  private currentLock: LockState | null = null;
  /**
   * Highest-round polka (real-block prevote quorum) observed at the
   * CURRENT height. Set when the round controller emits an
   * 'observed-polka' action. Cleared on chain advance. When a later
   * round starts with priorLock + priorPolka where polka.round >
   * lock.round and different hash, the controller "unlocks" — follows
   * the polka instead of the stale lock. Tendermint liveness recovery.
   */
  private latestPolka: PolkaState | null = null;
  /**
   * Session 54: messages received BEFORE the first startRound() fires
   * are buffered here so the controller can process them once it
   * exists. Without this, two validators booting at slightly different
   * wall-clock times can have one runner's startup-delay fire AFTER
   * the other has already broadcast its proposal — the receiver's
   * controller doesn't exist yet, routeProposal/routeVote drop the
   * message, and the validators stay permanently desynced.
   *
   * Cleared on first startRound() invocation. Capped to prevent OOM
   * on a sustained pre-startup flood (which shouldn't happen in
   * practice — we drop the delay quickly).
   */
  private preStartupProposals: Proposal[] = [];
  private preStartupVotes: Vote[] = [];
  private static readonly MAX_PRESTARTUP_BUFFER = 256;
  /**
   * Block hashes of buffered proposals that verified (signature, and signed by
   * the proposer expected for their height and round), one per (height,
   * round). Pinned in the producer's stash like hashes the live round accepted:
   * otherwise a flood arriving between the proposal and the start of its round
   * could evict the real block before the round replays the proposal.
   */
  private readonly bufferedProposalPins = new Map<Proposal, string>();
  /**
   * Every block hash the round state has referenced at the CURRENT height:
   * accepted proposals (any round), hashes this node prevoted or precommitted,
   * locks and polkas. Cleared on every height change. The block producer pins
   * these in its stash: evicting one of them can cost the node a vote it is
   * entitled to, or the content of a block it already precommitted.
   */
  private readonly heightReferencedHashes = new Set<string>();
  /** Pending startup-delay timer, so advanceToHeight does not start a second round. */
  private startupTimer: TimerId | null = null;
  /**
   * True while paused at currentHeight holding a commit certificate for a block
   * whose content has not arrived (BlockContentUnavailableError). The height is
   * decided, so no round runs; advanceToHeight() resumes the loop.
   */
  private awaitingContent = false;

  constructor(config: BftDriverConfig) {
    this.config = config;
    this.currentHeight = config.initialHeight;
    this.enterHeight(config.initialHeight);
    this.proposalHandler = (p) => this.routeProposal(p);
    this.voteHandler = (v) => this.routeVote(v);
  }

  /**
   * Begin the consensus loop at the configured initial height.
   *
   * Session 54: respect `startupDelayMs` if configured. The transport
   * handlers register IMMEDIATELY so any votes/proposals already in
   * flight when this runner came online are buffered into the round
   * once it starts. Only `startRound()` is delayed.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.config.transport.onProposal(this.proposalHandler);
    this.config.transport.onVote(this.voteHandler);
    const delay = this.config.startupDelayMs ?? 0;
    if (delay > 0) {
      this.startupTimer = this.config.clock.setTimeout(() => {
        this.startupTimer = null;
        if (this.running) this.startRound();
      }, delay);
    } else {
      this.startRound();
    }
  }

  /**
   * Start again after stop(), at the current height (advanceToHeight keeps it
   * current while stopped). The transport handlers stay registered from start().
   */
  resume(): void {
    if (this.running || this.failStopped) return;
    this.running = true;
    const delay = this.pauseOnResumeMs;
    this.pauseOnResumeMs = 0;
    if (delay <= 0) {
      this.startRound();
      return;
    }
    this.pacingTimer = this.config.clock.setTimeout(() => {
      this.pacingTimer = null;
      if (this.running) this.startRound();
    }, delay);
  }

  /**
   * Stop for good: a certified block this node holds will not apply, so its
   * state disagrees with the network (onCommit, and the late-content path in
   * BftBlockProducer). resume() refuses afterwards.
   */
  failStop(): void {
    this.failStopped = true;
    this.stop();
  }

  /** Did a fail-stop end consensus in this process? */
  isFailStopped(): boolean {
    return this.failStopped;
  }

  /** Stop. Cancels timers, leaves transport handlers registered (transport owns its own teardown). */
  stop(): void {
    this.running = false;
    this.cancelAllTimers();
    if (this.startupTimer !== null) {
      this.config.clock.clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
  }

  getCurrentHeight(): number {
    return this.currentHeight;
  }

  /** Block hashes the round state references at the current height. See heightReferencedHashes. */
  getPinnedHashes(): ReadonlySet<string> {
    if (this.bufferedProposalPins.size === 0) return this.heightReferencedHashes;
    const all = new Set(this.heightReferencedHashes);
    for (const h of this.bufferedProposalPins.values()) all.add(h);
    return all;
  }

  /** True while paused on a certified block whose content has not arrived. */
  isAwaitingContent(): boolean {
    return this.awaitingContent;
  }

  /**
   * Jump to `height`, round 0, because the chain advanced by a path other than
   * this driver's own commit: catch-up sync applied blocks, or a certified
   * block's content arrived after the commit. The driver's height used to be
   * fixed at boot and only move on its own commits, so a node that started
   * behind kept running rounds for a height the network had long left: it
   * followed only through the sync poll and never voted again, and a validator
   * that synced and then registered stalled the chain.
   *
   * Never moves backward. Everything scoped to the old height (round state,
   * lock, polka, timers, pinned hashes, buffered messages for older heights)
   * is dropped: the height is decided, so none of it can matter. Messages
   * already buffered for the new height are kept and replayed.
   *
   * The round itself starts on a zero-delay timer, so a sync batch that
   * applies a hundred blocks in one go starts one round, not one per block.
   * The validator set is read afresh by the next round, so whether this node
   * votes at the new height reflects any validator changes just applied.
   */
  advanceToHeight(height: number, pauseMs?: number): void {
    if (height <= this.currentHeight) return;
    const local = this.config.localValidator;
    const inSet = local ? this.config.validatorSet.findByAccountId(local.accountId)?.isActive === true : false;
    logger.info(
      'bft',
      `advancing h=${this.currentHeight} → h=${height} (chain moved without this driver's commit); ` +
        (inSet ? 'voting' : local ? 'not in the validator set yet, following only' : 'observer'),
    );
    // One height up is the ordinary case (a certified block arrived late, or
    // sync applied the block this node was working on): peers that committed
    // it themselves are in their block-interval pause, so wait out what is
    // left of it rather than racing into round 0 ahead of them. The caller
    // knows how much is left (`pauseMs`, from the block's timestamp); waiting
    // the whole interval again would keep a node that learned the block late
    // exactly one block behind for good. A bigger jump is a catch-up; start at
    // once.
    const interval = this.config.blockIntervalMs ?? 0;
    const delay =
      height === this.currentHeight + 1 ? Math.min(interval, Math.max(0, pauseMs ?? interval)) : 0;
    this.cancelAllTimers();
    this.currentHeight = height;
    this.enterHeight(height);
    this.awaitingContent = false;
    this.controller = null;
    this.preStartupProposals = this.preStartupProposals.filter((p) => p.height >= height);
    this.preStartupVotes = this.preStartupVotes.filter((v) => v.height >= height);
    for (const p of [...this.bufferedProposalPins.keys()]) {
      if (p.height < height) this.bufferedProposalPins.delete(p);
    }
    if (!this.running) {
      // resume() waits this out (see pauseOnResumeMs).
      this.pauseOnResumeMs = delay;
      return;
    }
    // Still inside the startup delay: that timer starts the round, at the new height.
    if (this.startupTimer !== null) return;
    this.pacingTimer = this.config.clock.setTimeout(() => {
      this.pacingTimer = null;
      if (this.running) this.startRound();
    }, delay);
  }

  /**
   * Reset the per-height state for `height` (already set as currentHeight).
   * Round and lock come from the double-sign guard when there is one: a
   * validator restarted mid-height starts one round past the last it signed
   * in, still locked on what it precommitted.
   */
  private enterHeight(height: number): void {
    const guard = this.config.signerGuard;
    this.currentRound = guard ? guard.startRoundFor(height) : 0;
    this.currentLock = guard?.lockFor(height) ?? null;
    this.latestPolka = null;
    this.heightReferencedHashes.clear();
    if (this.currentLock) this.heightReferencedHashes.add(this.currentLock.blockHash);
    if (this.currentRound > 0) {
      logger.info(
        'bft',
        `h=${height}: this key already signed in round ${this.currentRound - 1}; starting at round ${this.currentRound}` +
          (this.currentLock ? `, locked on ${this.currentLock.blockHash.slice(0, 10)}…` : ''),
      );
    }
  }

  getCurrentRound(): number {
    return this.currentRound;
  }

  getCurrentPhase(): Phase | null {
    return this.controller?.getPhase() ?? null;
  }

  /**
   * Current lock state at this height (null if we haven't precommitted
   * a real block yet at this height, or if we just advanced height).
   * Test/observability hook.
   */
  getCurrentLock(): LockState | null {
    return this.currentLock;
  }

  /**
   * Highest-round polka observed at the current height. Test hook —
   * used to verify the polka-unlock data flow.
   */
  getLatestPolka(): PolkaState | null {
    return this.latestPolka;
  }

  // ── Internals ────────────────────────────────────────────────────────

  private startRound(): void {
    this.cancelAllTimers();
    logger.info(
      'bft',
      `round start h=${this.currentHeight} r=${this.currentRound}` +
        (this.currentLock ? ` (locked on ${this.currentLock.blockHash.slice(0, 10)}…)` : ''),
    );
    this.controller = new RoundController({
      validatorSet: this.config.validatorSet,
      height: this.currentHeight,
      round: this.currentRound,
      proposerSeed: this.config.proposerSeedFor(this.currentHeight),
      proposerFor: this.config.proposerFor,
      localValidator: this.config.localValidator,
      blockProvider: this.config.blockProviderFor
        ? () =>
            this.config.blockProviderFor!(
              this.currentHeight,
              this.currentRound,
              this.currentLock?.blockHash,
            )
        : undefined,
      timeouts: this.computeRoundTimeouts(),
      nowSec: this.config.nowSec,
      // Carry the lock from prior rounds at this height. Cleared when
      // chain advances to the next height (see onCommit below).
      priorLock: this.currentLock ?? undefined,
      // Carry the latest polka — used for polka-unlock when this round
      // is locked on an older hash than the polka.
      priorPolka: this.latestPolka ?? undefined,
      // Content-validation gate (Session 45) — forwarded as-is.
      validateBlockContent: this.config.validateBlockContent,
      chainDomain: this.config.chainDomain,
      beforeSign: this.config.signerGuard ? (msg) => this.config.signerGuard!.approve(msg) : undefined,
    });
    // A round can now finish inside the call that starts it (startNextRound
    // explains why). Mark that window so the commit/advance it triggers defers
    // the following round instead of recursing into this function.
    const startedHeight = this.currentHeight;
    const startedRound = this.currentRound;
    this.startingRound = true;
    try {
      this.dispatch({ type: 'start' });

      // Session 54: drain pre-startup buffers. Messages received before
      // startRound() fires (during the startup-delay window) are
      // replayed here. Each message goes through the same height/round
      // check inside the controller's onReceivedProposal/onReceivedVote
      // — wrong-height/wrong-round messages are silently dropped, which
      // is the correct behavior for buffered messages whose round has
      // since advanced.
      //
      // Only replayed while this round is still the live one. If the start
      // event already finished the round, the buffers are left untouched for
      // the round that replaces it.
      const stillThisRound = () =>
        this.controller !== null &&
        this.currentHeight === startedHeight &&
        this.currentRound === startedRound;
      if (!stillThisRound()) return;
      const bufferedProposals = this.preStartupProposals;
      const bufferedVotes = this.preStartupVotes;
      // Messages for a later height stay buffered for that height's round
      // (see routeProposal); everything else is replayed now or dropped.
      this.preStartupProposals = bufferedProposals.filter((p) => p.height > this.currentHeight);
      this.preStartupVotes = bufferedVotes.filter((v) => v.height > this.currentHeight);
      // A replayed proposal the round accepts is pinned through the round
      // state from here on; the rest are dropped with the buffer.
      for (const p of [...this.bufferedProposalPins.keys()]) {
        if (p.height <= this.currentHeight) this.bufferedProposalPins.delete(p);
      }
      for (const p of bufferedProposals) {
        if (stillThisRound() && p.height === this.currentHeight && p.round === this.currentRound) {
          this.dispatch({ type: 'received-proposal', proposal: p });
        }
      }
      for (const v of bufferedVotes) {
        if (stillThisRound() && v.height === this.currentHeight && v.round === this.currentRound) {
          this.dispatch({ type: 'received-vote', vote: v });
        }
      }
    } finally {
      this.startingRound = false;
    }
  }

  /**
   * Start the next round, never re-entrantly.
   *
   * A round used to need at least one message from the network or one timer
   * to make progress, so "round finished → start the next" always ran on a
   * fresh stack. That stopped being true once a validator evaluates quorum on
   * its own vote: a single-validator network reaches quorum alone, so the
   * 'start' event can return commit-block (or advance-round) directly.
   * Calling startRound() from there recurses one frame per block with no I/O
   * in between. On a solo node with no block interval that is an unbounded
   * stack.
   *
   * Going through the clock breaks the recursion and yields to the event
   * loop. The controller is cleared meanwhile so routeProposal/routeVote
   * BUFFER anything that arrives for the coming round rather than feeding it
   * to a finished controller, which would silently drop it.
   */
  private startNextRound(delayIfReentrantMs: number): void {
    if (!this.startingRound) {
      this.startRound();
      return;
    }
    this.controller = null;
    if (this.pacingTimer !== null) this.config.clock.clearTimeout(this.pacingTimer);
    this.pacingTimer = this.config.clock.setTimeout(() => {
      this.pacingTimer = null;
      if (this.running) this.startRound();
    }, delayIfReentrantMs);
  }

  /**
   * Compute the timeouts for the current round. Round 0 uses base
   * timeouts; later rounds at the same height grow each phase by
   * `step * round` ms. Reset on commit (height advance) via the
   * fact that this.currentRound resets to 0 in onCommit.
   */
  private computeRoundTimeouts(): TimeoutConfig {
    const base = { ...DEFAULT_BASE_TIMEOUTS, ...this.config.timeouts };
    const scaling = { ...DEFAULT_TIMEOUT_SCALING, ...this.config.timeoutScaling };
    return {
      propose: base.propose + scaling.proposeStep * this.currentRound,
      prevote: base.prevote + scaling.prevoteStep * this.currentRound,
      precommit: base.precommit + scaling.precommitStep * this.currentRound,
    };
  }

  private routeProposal(p: Proposal): void {
    if (!this.running) return;
    // Session 54: buffer messages that arrive between BFT.start() and
    // startRound() (during the startup delay window). Without this,
    // a runner whose startup-delay fires later than its peer's loses
    // the peer's pre-startup proposals/votes and the BFT loop never
    // converges. See preStartupProposals comment for rationale.
    if (!this.controller || p.height > this.currentHeight) {
      // No round running (startup delay, block-interval pause), or for a
      // later height while a round here is still running: keep it for that
      // height's round. A node a block behind (it learns each block by sync,
      // just after the validators moved on) used to drop the next height's
      // proposal and votes because they came during its stale round, so it
      // never committed live and stayed a block behind for good.
      if (this.bufferMessage(p, this.preStartupProposals)) this.pinBufferedProposal(p);
      return;
    }
    if (p.height !== this.currentHeight || p.round !== this.currentRound) return;
    this.dispatch({ type: 'received-proposal', proposal: p });
  }

  private routeVote(v: Vote): void {
    if (!this.running) return;
    if (!this.controller || v.height > this.currentHeight) {
      this.bufferMessage(v, this.preStartupVotes); // see routeProposal
      return;
    }
    if (v.height !== this.currentHeight || v.round !== this.currentRound) return;
    this.dispatch({ type: 'received-vote', vote: v });
  }

  /**
   * Buffer a message for the round that will start at its height, if that
   * round could use it. The buffer is replayed only into the round a height
   * starts in (startRound), so anything for another round would only take a
   * slot; one message per slot (kind, height, round, signer) is kept, a
   * second for the same slot being either a copy or a double-sign the live
   * round would catch; and every message must pass admitBuffered (the gossip
   * gate). Junk used to fill the capped buffer during the block-interval
   * pause and crowd out the next height's real proposal and votes.
   */
  private bufferMessage<T extends Proposal | Vote>(msg: T, buffer: T[]): boolean {
    if (!msg || typeof msg !== 'object') return false;
    if (!this.isBufferable(msg.height)) return false;
    if (msg.round !== this.startRoundAt(msg.height)) return false;
    if (buffer.length >= BftDriver.MAX_PRESTARTUP_BUFFER) return false;
    const slot = slotOf(msg);
    if (buffer.some((m) => slotOf(m) === slot)) return false;
    const type = 'kind' in msg ? msg.kind : 'proposal';
    if (this.config.admitBuffered && !this.config.admitBuffered(type, msg)) return false;
    buffer.push(msg);
    return true;
  }

  /** The round this driver will start `height` in (see enterHeight). */
  private startRoundAt(height: number): number {
    if (height === this.currentHeight) return this.currentRound;
    return this.config.signerGuard?.startRoundFor(height) ?? 0;
  }

  /**
   * Only messages that a coming round could use are worth buffering. Ones for
   * a decided height would just fill the capped buffer and crowd out the next
   * height's proposal: while awaiting content the current height is decided
   * too, so only later heights qualify.
   */
  private isBufferable(height: number): boolean {
    if (typeof height !== 'number' || !Number.isSafeInteger(height)) return false;
    // Nothing more than two heights out: no round this node can run soon would
    // use it, and a flood of far-future messages would crowd the capped buffer.
    if (height > this.currentHeight + 2) return false;
    return this.awaitingContent ? height > this.currentHeight : height >= this.currentHeight;
  }

  /**
   * Pin a buffered proposal's block once it checks out: a valid signature for
   * this chain from the proposer selected for its height and round. Only the
   * first such proposal per (height, round) is pinned, and only when the
   * proposer can be worked out (the seed for that height, the VRF output its
   * parent block left, is known), so a flood cannot pin anything. See bufferedProposalPins.
   */
  private pinBufferedProposal(p: Proposal): void {
    try {
      for (const q of this.bufferedProposalPins.keys()) {
        if (q.height === p.height && q.round === p.round) return;
      }
      if (!verifyProposal(p, { nowSec: this.config.nowSec?.(), chainDomain: this.config.chainDomain })) return;
      const seed = this.config.proposerSeedFor(p.height);
      if (!seed) return;
      const expected = this.config.proposerFor
        ? this.config.proposerFor(p.height, p.round)
        : selectProposer(this.config.validatorSet.listActive(), p.height, seed, p.round);
      if (!expected || expected.accountId !== p.proposerAccountId || expected.nodePublicKey !== p.proposerPublicKey) return;
      this.bufferedProposalPins.set(p, p.blockHash);
    } catch {
      // Pinning is best effort; a proposal that cannot be checked is just buffered.
    }
  }

  /**
   * Feed one event to the current controller, remember any proposal it has now
   * accepted (see heightReferencedHashes), and carry out the actions.
   */
  private dispatch(event: RoundEvent): void {
    const controller = this.controller;
    if (!controller) return;
    const actions = controller.handle(event);
    const proposed = controller.getProposalHash();
    if (proposed && controller.height === this.currentHeight) this.heightReferencedHashes.add(proposed);
    this.executeActions(actions);
  }

  private executeActions(actions: RoundAction[]): void {
    for (const action of actions) {
      switch (action.type) {
        case 'broadcast-proposal':
          this.config.transport.broadcastProposal(action.proposal);
          break;
        case 'broadcast-vote':
          // A hash we voted for must stay servable: we may be asked to
          // precommit it, or be locked on it, or see it certified.
          if (action.vote.blockHash !== null && action.vote.height === this.currentHeight) {
            this.heightReferencedHashes.add(action.vote.blockHash);
          }
          this.config.transport.broadcastVote(action.vote);
          break;
        case 'set-timeout':
          this.scheduleTimeout(action.phase, action.durationMs);
          break;
        case 'set-lock':
          // Record the lock so it carries into round+1 of the same
          // height. Cleared in onCommit when we move to height+1.
          this.currentLock = action.lockState;
          this.heightReferencedHashes.add(action.lockState.blockHash);
          logger.info(
            'bft',
            `locked h=${this.currentHeight} r=${this.currentRound} on ${action.lockState.blockHash.slice(0, 10)}…`,
          );
          break;
        case 'observed-polka':
          // Every polka hash is pinned (2/3 prevoted it, so it may yet commit),
          // not only the highest-round one tracked for unlocking.
          this.heightReferencedHashes.add(action.blockHash);
          // Track the highest-round polka. Multiple rounds at this
          // height may emit polkas; we keep the most recent so the
          // lock-bypass condition (polka.round > lock.round) uses
          // the freshest data.
          if (
            !this.latestPolka ||
            action.round > this.latestPolka.round
          ) {
            this.latestPolka = { round: action.round, blockHash: action.blockHash };
          }
          break;
        case 'commit-block':
          this.onCommit(action.blockHash, action.certificate);
          break;
        case 'advance-round':
          this.onAdvance();
          break;
        case 'equivocation':
          try {
            this.config.onEquivocation?.(action.evidence);
          } catch (err) {
            logger.warn(
              'bft',
              `Could not record double-sign evidence: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          break;
      }
    }
  }

  private scheduleTimeout(phase: 'propose' | 'prevote' | 'precommit', ms: number): void {
    // Cancel any previous timer for this phase (defensive — controller
    // shouldn't ask twice per phase, but explicit cancel is safer).
    const existing = this.pendingTimers.get(phase);
    if (existing !== undefined) this.config.clock.clearTimeout(existing);

    const id = this.config.clock.setTimeout(() => {
      this.pendingTimers.delete(phase);
      this.fireTimeout(phase);
    }, ms);
    this.pendingTimers.set(phase, id);
  }

  private fireTimeout(phase: 'propose' | 'prevote' | 'precommit'): void {
    if (!this.running || !this.controller) return;
    const eventType =
      phase === 'propose'
        ? 'propose-timeout'
        : phase === 'prevote'
          ? 'prevote-timeout'
          : 'precommit-timeout';
    this.dispatch({ type: eventType } as RoundEvent);
  }

  private cancelAllTimers(): void {
    for (const id of this.pendingTimers.values()) {
      this.config.clock.clearTimeout(id);
    }
    this.pendingTimers.clear();
    // The inter-block pause has to die with the driver too, or a stopped node
    // wakes an interval later and starts a round it has no business in.
    if (this.pacingTimer !== null) {
      this.config.clock.clearTimeout(this.pacingTimer);
      this.pacingTimer = null;
    }
  }

  private onCommit(blockHash: string, cert: CommitCertificate): void {
    // Fail-stop. onCommit persists the block and replays its transactions; if
    // that throws, this node has a certified block it cannot apply. Advancing
    // the height anyway would diverge it from the network permanently and
    // undetectably (no state root in the block hash), and letting the throw
    // escape would unwind into the transport's raw ws.on('message') handler,
    // which has no catch, killing the process. So: stop cleanly, stay at this
    // height, and hand the error to the operator.
    const committedHeight = this.currentHeight;
    try {
      this.config.onCommit(committedHeight, blockHash, cert);
    } catch (err) {
      if (err instanceof BlockContentUnavailableError) {
        // Not a disagreement, just missing bytes: pause at this height rather
        // than halt. No round runs (the height is decided); the wrapper calls
        // advanceToHeight() once the block is applied by another path.
        this.cancelAllTimers();
        this.controller = null;
        this.awaitingContent = true;
        logger.warn(
          'bft',
          `paused at h=${this.currentHeight}: certified block ${blockHash.slice(0, 12)}… has not reached ` +
            `this node yet; resuming when it arrives by gossip or catch-up sync`,
        );
        return;
      }
      this.failStop();
      this.config.onApplyFailed?.(this.currentHeight, blockHash, err);
      return;
    }
    if (!this.running) return; // onCommit may have called stop()
    // onCommit may also have moved us itself (advanceToHeight): the chain was
    // already past this height, applied by catch-up sync. Incrementing again
    // would skip a height.
    if (this.currentHeight !== committedHeight) return;
    // Advance to height+1, round 0. Clear the lock AND the polka — both
    // are scoped to the height we just left.
    this.currentHeight += 1;
    this.enterHeight(this.currentHeight);

    // Pace the next round if an interval is configured.
    //
    // Only after a COMMIT. onAdvance (a failed round) still restarts
    // immediately — a round that failed means something is already wrong and
    // waiting would compound it.
    //
    // Clearing the controller first is what makes the pause safe: routeProposal
    // and routeVote buffer messages whenever no controller exists, so a peer
    // that starts its round marginally earlier does not have its proposal
    // dropped on the floor. The buffer is replayed by startRound().
    const interval = this.config.blockIntervalMs ?? 0;
    if (interval > 0) {
      this.controller = null;
      this.pacingTimer = this.config.clock.setTimeout(() => {
        this.pacingTimer = null;
        if (this.running) this.startRound();
      }, interval);
      return;
    }

    this.startNextRound(0);
  }

  private onAdvance(): void {
    logger.warn(
      'bft',
      `round FAILED h=${this.currentHeight} r=${this.currentRound} → r=${this.currentRound + 1}` +
        (this.currentLock
          ? `; still locked on ${this.currentLock.blockHash.slice(0, 10)}… — if this repeats every round the height is deadlocked`
          : ' (no lock)'),
    );
    // A round nobody was scheduled to propose (proposer-roster.ts) failed
    // because of the draw, not because of anything a retry would repeat.
    const noProposer = this.controller !== null && this.controller.getExpectedProposer() === null;
    this.config.onRoundFailed?.(this.currentHeight, this.currentRound);
    if (!this.running) return;
    // Same height, round+1
    this.currentRound += 1;
    // A round that fails inside its own start (a solo validator that cannot
    // vote for its own proposal) would otherwise retry in a tight loop. Hold
    // it for one prevote timeout, which is what the round waited before a
    // validator evaluated its own vote. Not after a round with no proposer:
    // the next round draws again, and from PROPOSER_LIVE_ROUND on it always
    // draws an active validator, so that loop is bounded and holding it would
    // put back the wait the immediate NIL prevote removed.
    this.startNextRound(noProposer ? 0 : this.computeRoundTimeouts().prevote);
  }
}
