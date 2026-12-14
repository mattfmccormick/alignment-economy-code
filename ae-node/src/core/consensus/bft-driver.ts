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
// Staying together. A round only works when a quorum of validators is in it
// at the same time, so the driver also keeps this node in step with the
// others, as the Tendermint paper does:
//
//   - Everything validators say at this height is kept, whatever its round
//     (consensus-log.ts). Votes that arrive a moment before this node enters
//     their round are waiting there when it does.
//   - More validators than can be faulty are in a later round: join them
//     there (joinOthers). Skipping rounds is always safe: the lock and the
//     newest polka carry over, and the double-sign guard refuses any slot at
//     or before the last one signed.
//   - A round does not fail while fewer than a quorum of validators are here
//     (hold). Running rounds nobody can finish is what pulled machines apart:
//     with two of four off, the two left counted rounds up on their own
//     clocks, every message for another round was dropped, and the network
//     stayed frozen after all four were back. Now they wait, sending their
//     votes again every couple of seconds, and go on the moment a quorum is
//     back.
//   - 2/3 prevoting a block (a polka) counts whatever round it happened in,
//     and is sent along with a proposal that relies on it, so two validators
//     locked on different blocks can settle on the newer one.
//   - 2/3 precommitting a block decides it, whatever round that was in and
//     however late the votes get here (commitIfDecided). A node that has those
//     votes but not the block passes the votes on while it waits for it.
//
// Tested against injectable IBftTransport + IBftClock so the lifecycle
// logic can be exercised without WebSocket / real setTimeout. Wiring to
// the actual PeerManager is a thin adapter step that doesn't add new
// state-machine code.

import type { IValidatorSet, ValidatorInfo } from './IValidatorSet.js';
import type { Vote } from './votes.js';
import type { Proposal } from './proposal.js';
import { buildCommitCertificate, type CommitCertificate } from './commit-certificate.js';
import { VoteSet, type EquivocationEvidence } from './vote-aggregator.js';
import type { ISignerGuard, SignedSlot } from './signer-state.js';
import { verifyProposal } from './proposal.js';
import { verifyVote } from './votes.js';
import { ConsensusLog } from './consensus-log.js';
import { selectProposer } from './proposer-selection.js';
import { logger } from '../../node/logger.js';
import {
  RoundController,
  localValidatorNow,
  type LocalValidator,
  type LocalValidatorSource,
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
 * Round timeouts grow with the round number up to this round, then stay: at
 * the defaults no round waits longer than 15 s for a proposal and 8.5 s for
 * each vote. Without a limit, a network that reached round 40 waited a minute
 * and a half for every round that failed. A block too large to cross the
 * slowest link in that time does not stop the height: blocks first proposed in
 * later rounds are smaller (BftBlockProducer.buildCandidateBlock).
 */
export const MAX_TIMEOUT_GROWTH_ROUNDS = 12;

/**
 * Most rounds skipped after a failed one to meet a validator waiting in a later
 * round (roundAfterFailure). An honest one gets ahead a round per restart, so
 * this reaches it in one step or a few. A faulty one naming a far round takes
 * the others no further than this per failed round: they would never get to the
 * last round a block may name (MAX_PROPOSER_ROUND), past which nobody could
 * vote any more.
 */
export const MAX_ROUND_JUMP = 100;

/**
 * How far one validator alone can take the others on a network of two or three
 * before another round has failed (roundOfTheOthers). More than the failed
 * rounds and restarts of a day can bring, so an honest one is joined at once.
 * Not a limit per vote: a validator signing one vote after another, each a
 * little less than this past the last, would be followed to the last round
 * there is in minutes.
 */
export const MAX_LONE_JOIN = 10_000;

/** A proposal's block is kept safe for at most this many rounds before its round (pinBufferedProposal). */
const PIN_ROUNDS_AHEAD = 8;

/** And for this many rounds after it, unless 2/3 prevoted it or this node is locked on it (getPinnedHashes). */
const PIN_ROUNDS_BEHIND = 16;

/** How often a validator waiting for the others sends its votes again. */
export const DEFAULT_HOLD_RESEND_MS = 2000;

/**
 * In this many resends, the votes behind the newest polka and the newest votes
 * of every other validator go along once too.
 */
const RESENDS_PER_TURN = 5;

/**
 * Whether this node is waiting for other validators to come back: fewer than a
 * quorum of them are taking part, so no block can be made.
 */
export interface QuorumStatus {
  waiting: boolean;
  /** Validators taking part, this node included if it is one. Counted only while waiting. */
  present: number;
  /** Validators needed to make a block. */
  needed: number;
  /** Validators there are. */
  total: number;
}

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
   * commits, never propose or vote). A function is asked again at every
   * height and round: a computer goes on and off duty while it runs.
   */
  localValidator?: LocalValidatorSource;
  /**
   * When this node is the proposer at a given height, returns the
   * blockHash to put up for vote. The driver invokes this on every
   * round where local is selected as proposer.
   */
  // The third argument is the block to propose AGAIN, if there is one: the one
  // in the newest polka this node knows of at this height, or the one it is
  // LOCKED on. Proposing a fresh block instead can deadlock the height (audit
  // #1). The fourth is the block it is locked on when that is a different,
  // older one: what to fall back to when it does not hold the first.
  blockProviderFor?: (height: number, round: number, lockedHash?: string, olderLock?: string) => string | null;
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
   *
   * (The driver joins the others' round now, see the top of this file. The
   * delay still saves the first round.)
   */
  startupDelayMs?: number;
  /** How often a validator waiting for the others sends its votes again. Default DEFAULT_HOLD_RESEND_MS. */
  holdResendMs?: number;
  /**
   * Base per-phase timeout durations (applied at round 0 of each height).
   * Subsequent rounds at the same height add `timeoutScaling.*Step *
   * round` to each phase, growing the budget after every NIL-advance, up to
   * MAX_TIMEOUT_GROWTH_ROUNDS.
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
  /**
   * Asked after a block was applied: start the next height without the pause?
   * True while a computer that is shutting down is being let go (see endPause).
   * Every node has to answer alike, so it goes by the chain and by messages
   * that are passed on to all.
   */
  skipPause?: () => boolean;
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
   * Called just before this node precommits (and locks on) a block, with the
   * prevotes that justify it. The block producer writes the block and those
   * votes to disk (locked-block-store.ts): the double-sign guard remembers the
   * lock across a restart, and a validator locked on a block it no longer has
   * could vote for nothing else. Best effort: a failure is logged and the vote
   * still goes out.
   */
  keepLockedBlock?: (lock: { height: number; round: number; blockHash: string; prevotes: Vote[] }) => void;
  /**
   * Admission check for a message about to be KEPT: replayed into the round it
   * is for, and counted as a sign of which round its signer is in (BftRuntime
   * passes the gossip gate, gossip-gate.ts: height window, signer in the
   * validator set for that height, signature). The live round's controller
   * checks what it counts itself as well. Omitted (tests that drive the driver
   * directly): the signature, against the live validator set.
   */
  admitBuffered?: (type: 'proposal' | 'prevote' | 'precommit', msg: Proposal | Vote) => boolean;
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
   * CURRENT height, in any round: from the round controller's
   * 'observed-polka' action, or from the kept prevotes of a round this node
   * was not in (notePolkas). Cleared on chain advance. When it is for a later
   * round than the lock and a different hash, the controller "unlocks" —
   * follows the polka instead of the stale lock. Tendermint liveness recovery.
   */
  private latestPolka: PolkaState | null = null;
  /**
   * The prevotes behind latestPolka, to send along when others may not have
   * them (sendPolka). May be short of a quorum when the round controller
   * counted a vote the log does not have; then they are not sent.
   */
  private latestPolkaVotes: Vote[] = [];
  /** Every block 2/3 prevoted at this height, in any round. See wasAgreedOn. */
  private readonly polkaHashes = new Set<string>();
  /**
   * What every validator said at this height and the next two, whatever the
   * round (consensus-log.ts). Messages that arrive while no round is running
   * (startup delay, block-interval pause) or for a later round or height are
   * replayed from here when their round starts.
   */
  private readonly log = new ConsensusLog();
  /**
   * The active validators (account → node key) and their quorum. Only a block
   * changes them, so they are read once per height and again at every round
   * start, not for every message.
   */
  private validators = new Map<string, string>();
  private quorum = 0;
  /** This node's validator credentials at this height, read along with them. Undefined while it does not vote. */
  private local: LocalValidator | undefined;
  /**
   * True while the round's last timeout has run out but fewer than a quorum of
   * validators are here. See hold().
   */
  private holding = false;
  private holdTimer: TimerId | null = null;
  private resends = 0;
  /** The round this height was entered in, or the one after the last failed round. See roundOfTheOthers. */
  private joinBase = 0;
  /** Where passOnVotes goes on: its place in the list of the other validators. */
  private passOnFrom = 0;
  /** Wallclock ms of the last "still waiting" log line. */
  private holdLoggedAt = 0;
  /**
   * How many dispatch()/startRound() calls are on the stack. While any is, a
   * message that would move this node to another round is only noted
   * (heardWhileBusy) and acted on when the outermost one returns: the calls on
   * the stack still have actions of the old round to carry out.
   */
  private depth = 0;
  private heardWhileBusy = false;
  /** A block 2/3 precommitted at this height, going by the log. See commitIfDecided. */
  private decided: { round: number; blockHash: string } | null = null;
  /**
   * Block hashes of kept proposals that verified (signature, and signed by
   * the proposer expected for their height and round), one per (height,
   * round). Pinned in the producer's stash like hashes the live round accepted:
   * otherwise a flood arriving between the proposal and the start of its round
   * could evict the real block before the round replays the proposal.
   */
  private readonly bufferedProposalPins = new Map<Proposal, string>();
  /**
   * Every block hash the round state has referenced at the CURRENT height:
   * accepted proposals, hashes this node prevoted or precommitted, locks and
   * polkas, with the newest round each came up in (Infinity for a block that may
   * still be decided: precommitted, locked on or with a polka). Cleared on
   * every height change. The block producer pins these in its stash: evicting
   * one of them can cost the node a vote it is entitled to, or the content of
   * a block it already precommitted.
   */
  private readonly heightReferencedHashes = new Map<string, number>();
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
    const others = this.roundOfTheOthers();
    if (delay <= 0 || others > this.currentRound) {
      this.currentRound = Math.max(this.currentRound, others);
      this.startRound();
      return;
    }
    this.pacingTimer = this.config.clock.setTimeout(() => {
      this.pacingTimer = null;
      if (this.running) this.startRound();
    }, delay);
  }

  /**
   * End the pause between two blocks now, if that is what this node is in. Used
   * when a computer that is shutting down waits to be let go: every node hears
   * its message, so they all cut the pause short together
   * (BftBlockProducer.hurry). One that did not hear it starts the round when its
   * own pause ends.
   */
  endPause(): void {
    if (!this.running || this.pacingTimer === null || this.controller !== null || this.awaitingContent) return;
    this.config.clock.clearTimeout(this.pacingTimer);
    this.pacingTimer = this.config.clock.setTimeout(() => {
      this.pacingTimer = null;
      if (this.running) this.startRound();
    }, 0);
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
    const all = new Set(this.bufferedProposalPins.values());
    // A height can take many failed rounds, each with a new block: those
    // nobody got behind are let go after a while. One proposed again comes
    // with its content again.
    for (const [hash, round] of this.heightReferencedHashes) {
      if (round >= this.currentRound - PIN_ROUNDS_BEHIND) all.add(hash);
    }
    return all;
  }

  private reference(hash: string, round: number): void {
    this.heightReferencedHashes.set(hash, Math.max(round, this.heightReferencedHashes.get(hash) ?? 0));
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
    logger.info('bft', `advancing h=${this.currentHeight} → h=${height} (chain moved without this driver's commit)`);
    // One height up is the ordinary case (a certified block arrived late, or
    // sync applied the block this node was working on): peers that committed
    // it themselves are in their block-interval pause, so wait out what is
    // left of it rather than racing into round 0 ahead of them. The caller
    // knows how much is left (`pauseMs`, from the block's timestamp); waiting
    // the whole interval again would keep a node that learned the block late
    // exactly one block behind for good. A bigger jump is a catch-up; start at
    // once.
    const interval = this.config.blockIntervalMs ?? 0;
    let delay =
      height === this.currentHeight + 1 ? Math.min(interval, Math.max(0, pauseMs ?? interval)) : 0;
    this.cancelAllTimers();
    this.currentHeight = height;
    // The others are past the pause already: no point in sitting it out.
    if (this.enterHeight(height) || this.config.skipPause?.()) delay = 0;
    this.awaitingContent = false;
    this.controller = null;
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
   *
   * What was already kept for this height counts from the start. Returns true
   * when there is no point in pausing before it: it is decided already, or the
   * others are in a later round, and this node with them.
   */
  private enterHeight(height: number): boolean {
    const guard = this.config.signerGuard;
    this.currentRound = guard ? guard.startRoundFor(height) : 0;
    this.joinBase = this.currentRound;
    this.currentLock = guard?.lockFor(height) ?? null;
    this.latestPolka = null;
    this.latestPolkaVotes = [];
    this.polkaHashes.clear();
    this.log.dropBelow(height);
    this.readValidators();
    this.heightReferencedHashes.clear();
    if (this.currentLock) this.reference(this.currentLock.blockHash, Infinity);
    if (this.currentRound > 0) {
      logger.info(
        'bft',
        `h=${height}: this key already signed in round ${this.currentRound - 1}; starting at round ${this.currentRound}` +
          (this.currentLock ? `, locked on ${this.currentLock.blockHash.slice(0, 10)}…` : ''),
      );
    }
    for (const round of this.log.roundsWith('prevote', height)) this.notePolkas(round);
    this.decided = null;
    for (const round of this.log.roundsWith('precommit', height)) this.noteDecision(round);
    const others = this.roundOfTheOthers();
    if (others <= this.currentRound) return this.decided !== null;
    logger.info('bft', `h=${height}: the other validators are already in round ${others}; starting there`);
    this.currentRound = others;
    return true;
  }

  private readValidators(): void {
    this.validators = new Map(this.config.validatorSet.listActive().map((v) => [v.accountId, v.nodePublicKey]));
    this.quorum = this.config.validatorSet.quorumCount();
    this.local = localValidatorNow(this.config.localValidator);
  }

  /**
   * Is this a block 2/3 of the validators prevoted at this height (in any
   * round), or the one this node is locked on (the same thing, remembered
   * across a restart)? Its age no longer matters then: they checked its
   * timestamp when it was new. Refusing it for being old later, when a
   * validator locked on it can vote for nothing else, would stop the chain for
   * good after any outage longer than the allowed clock drift.
   */
  wasAgreedOn(blockHash: string): boolean {
    return this.currentLock?.blockHash === blockHash || this.polkaHashes.has(blockHash);
  }

  /** Is this node waiting for other validators to come back? See hold(). */
  getQuorumStatus(): QuorumStatus {
    return {
      waiting: this.holding,
      present: this.holding ? this.validatorsHere() : this.quorum,
      needed: this.quorum,
      total: this.validators.size,
    };
  }

  /**
   * Take back votes this node kept on disk (locked-block-store.ts): checked
   * and kept like any that arrive. Call before start().
   */
  recallVotes(votes: Vote[]): void {
    for (const v of votes) this.keep(v);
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
    this.readValidators();
    if (this.commitIfDecided()) return;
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
      localValidator: this.local,
      blockProvider: this.config.blockProviderFor
        ? () => this.blockToPropose()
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
      beforeSign: this.config.signerGuard || this.config.keepLockedBlock ? (msg) => this.maySign(msg) : undefined,
    });
    // A round can now finish inside the call that starts it (startNextRound
    // explains why). Mark that window so the commit/advance it triggers defers
    // the following round instead of recursing into this function.
    const startedHeight = this.currentHeight;
    const startedRound = this.currentRound;
    this.startingRound = true;
    this.depth++;
    try {
      // First the votes that made the newest polka, in every round and from
      // every node. A validator locked on another block can vote for nothing
      // else until it has them, and one that was away does not know the block
      // was agreed on when it was new. When only proposers sent them, they
      // did not get through a node in between, which passes a vote on once;
      // and a validator seldom drawn to propose took an hour to share them.
      this.sendPolka();
      this.dispatch({ type: 'start' });

      // Replay what was kept for this round: messages that arrived before it
      // started (during the startup delay or the pause between blocks, or
      // while this node was still in an earlier round). Each goes through the
      // controller's own checks like one arriving now.
      //
      // Only while this round is still the live one: the start event may
      // already have finished it.
      const stillThisRound = () =>
        this.controller !== null &&
        this.currentHeight === startedHeight &&
        this.currentRound === startedRound;
      if (stillThisRound()) {
        // A replayed proposal the round accepts is pinned through the round
        // state from here on; pins for rounds already past have no more use.
        for (const p of [...this.bufferedProposalPins.keys()]) {
          if (p.height < this.currentHeight || (p.height === this.currentHeight && p.round <= this.currentRound)) {
            this.bufferedProposalPins.delete(p);
          }
        }
      }
      for (const m of this.log.messagesFor(startedHeight, startedRound)) {
        if (!stillThisRound()) break;
        // This node's own votes went into the round when it cast them.
        if (!('kind' in m)) this.dispatch({ type: 'received-proposal', proposal: m });
        else if (m.validatorAccountId !== this.local?.accountId) {
          this.dispatch({ type: 'received-vote', vote: m });
        }
      }
    } finally {
      this.startingRound = false;
      this.depth--;
    }
    this.afterBusy();
  }

  /**
   * The block to propose: again the one in the newest polka (2/3 wanted it, so
   * some validator may be locked on it or have seen it commit) or the one this
   * node is locked on, else a fresh one.
   */
  private blockToPropose(): string | null {
    const lock = this.currentLock;
    const polka = this.latestPolka;
    const again = polka && (!lock || polka.round >= lock.round) ? polka.blockHash : lock?.blockHash;
    const olderLock = lock && lock.blockHash !== again ? lock.blockHash : undefined;
    return this.config.blockProviderFor!(this.currentHeight, this.currentRound, again, olderLock);
  }

  /**
   * Ask the double-sign guard; before a precommit on a block, have the block
   * kept (keepLockedBlock). No vote if that fails: after a restart this node
   * would be locked on a block it does not have, and that may be a block
   * nobody else has either. The round goes by, and a later one tries again.
   */
  private maySign(msg: SignedSlot): boolean {
    if (msg.step === 'precommit' && msg.blockHash !== null && this.config.keepLockedBlock) {
      try {
        this.config.keepLockedBlock({
          height: msg.height,
          round: msg.round,
          blockHash: msg.blockHash,
          prevotes: this.controller?.getPrevotesFor(msg.blockHash) ?? [],
        });
      } catch (err) {
        logger.error(
          'bft',
          `Not voting to commit block ${msg.blockHash.slice(0, 12)}…: it could not be kept on disk first: ` +
            (err instanceof Error ? err.message : String(err)),
        );
        return false;
      }
    }
    return this.config.signerGuard?.approve(msg) ?? true;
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
   * loop. The controller is cleared meanwhile so anything that arrives for the
   * coming round waits in the log rather than going to a finished controller,
   * which would silently drop it.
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
   * `step * round` ms, up to MAX_TIMEOUT_GROWTH_ROUNDS. Reset on commit
   * (height advance) via the fact that this.currentRound resets to 0 in
   * onCommit.
   */
  private computeRoundTimeouts(): TimeoutConfig {
    const base = { ...DEFAULT_BASE_TIMEOUTS, ...this.config.timeouts };
    const scaling = { ...DEFAULT_TIMEOUT_SCALING, ...this.config.timeoutScaling };
    const growth = Math.min(this.currentRound, MAX_TIMEOUT_GROWTH_ROUNDS);
    return {
      propose: base.propose + scaling.proposeStep * growth,
      prevote: base.prevote + scaling.prevoteStep * growth,
      precommit: base.precommit + scaling.precommitStep * growth,
    };
  }

  private routeProposal(p: Proposal): void {
    const kept = this.keep(p);
    if (!this.running) return;
    if (this.controller && p.height === this.currentHeight && p.round === this.currentRound) {
      this.dispatch({ type: 'received-proposal', proposal: p });
    } else if (kept && (p.height > this.currentHeight || p.round >= this.currentRound)) {
      // For a round this node is not running yet: no controller during the
      // startup delay and the pause between blocks, or a later round or
      // height. startRound replays it. A node a block behind (it learns each
      // block by sync, just after the validators moved on) used to drop the
      // next height's proposal and votes because they came during its stale
      // round, so it never committed live and stayed a block behind for good.
      this.pinBufferedProposal(p);
    }
    if (kept) this.heard(p);
  }

  private routeVote(v: Vote): void {
    const kept = this.keep(v);
    // Sent again and kept before: the round has it, or gets it when it starts.
    // Or one more vote than is kept from a validator that voted for several
    // blocks: it counts for none of them, and the round has seen the double
    // vote. Anyone can send such a vote again and again, and looking at it
    // costs a signature check each time.
    if (!kept && v && typeof v === 'object' && (this.log.holds(v) || this.log.doubleVoted(v))) {
      // It does say that its validator still waits in a later round, and after
      // a failed round this node may go further toward it than before.
      const ahead = v.height === this.currentHeight && v.round > this.currentRound;
      if (ahead && this.validators.size === this.quorum) this.catchUpWithOthers();
      return;
    }
    if (!this.running) return;
    if (this.controller && v.height === this.currentHeight && v.round === this.currentRound) {
      this.dispatch({ type: 'received-vote', vote: v });
    }
    if (kept) this.heard(v);
  }

  /**
   * Put a message in the log, if this node can use it: for the height being
   * decided (any round) or the next two, a slot not filled yet, and past the
   * admission check, so junk and forgeries never take a slot. Kept while
   * stopped too: peers send each message once, and this node may be resumed.
   */
  private keep(m: Proposal | Vote): boolean {
    if (!m || typeof m !== 'object' || this.failStopped) return false;
    if (!this.isUseful(m.height) || !Number.isSafeInteger(m.round) || m.round < 0) return false;
    if (!this.log.wants(m)) return false;
    const type = 'kind' in m ? m.kind : 'proposal';
    if (!(this.config.admitBuffered ? this.config.admitBuffered(type, m) : this.verifies(m))) return false;
    if (!this.log.add(m)) return false;
    if ('kind' in m && m.height === this.currentHeight) {
      if (m.kind === 'prevote') this.notePolkas(m.round);
      else this.noteDecision(m.round);
    }
    return true;
  }

  /** Did 2/3 precommit a block in `round`, going by the kept votes? Then the height is decided: commitIfDecided(). */
  private noteDecision(round: number): void {
    for (const blockHash of this.log.blocksWith('precommit', this.currentHeight, round)) {
      if (this.precommitsFor(round, blockHash).length >= this.quorum) this.decided = { round, blockHash };
    }
  }

  private precommitsFor(round: number, blockHash: string): Vote[] {
    return this.log.votesFor('precommit', this.currentHeight, round, blockHash, this.isValidator);
  }

  /** The default admission check: signed by a validator in the live set. A vote's age does not matter (gossip-gate.ts). */
  private verifies(m: Proposal | Vote): boolean {
    const opts = { nowSec: m.timestamp, chainDomain: this.config.chainDomain };
    const vote = 'kind' in m;
    const v = this.config.validatorSet.findByAccountId(vote ? m.validatorAccountId : m.proposerAccountId);
    if (!v || !v.isActive || v.nodePublicKey !== (vote ? m.validatorPublicKey : m.proposerPublicKey)) return false;
    return vote ? verifyVote(m, opts) : verifyProposal(m, opts);
  }

  /**
   * Only messages for a height still to be decided are worth keeping: while
   * awaiting content the current height is decided too, so only later ones
   * qualify. Nothing more than two heights out, which no round this node can
   * run soon would use.
   */
  private isUseful(height: number): boolean {
    if (typeof height !== 'number' || !Number.isSafeInteger(height)) return false;
    if (height > this.currentHeight + 2) return false;
    return this.awaitingContent ? height > this.currentHeight : height >= this.currentHeight;
  }

  // ── Staying in step with the other validators ────────────────────────

  private readonly isValidator = (accountId: string, publicKey: string): boolean =>
    this.validators.get(accountId) === publicKey;

  /** A message was kept. Only news about where the others are at this height can change what this node does. */
  private heard(m: Proposal | Vote): void {
    if (m.height !== this.currentHeight) return;
    if (m.round > this.currentRound || this.holding || this.decided) this.catchUpWithOthers();
  }

  /**
   * Join the others if enough of them are in a later round, or go on with the
   * round being held if a quorum is here now.
   */
  private catchUpWithOthers(): void {
    if (!this.running || this.awaitingContent) return;
    if (this.depth > 0) {
      this.heardWhileBusy = true;
      return;
    }
    if (this.commitIfDecided()) return;
    const others = this.roundOfTheOthers();
    if (others > this.currentRound) {
      this.joinOthers(others);
      return;
    }
    if (this.holding && this.quorumIsHere()) {
      logger.info('bft', `h=${this.currentHeight} r=${this.currentRound}: enough validators are here now; going on`);
      this.stopHolding();
      // They have just arrived in this round: give them its last timeout again.
      this.scheduleTimeout('precommit', this.computeRoundTimeouts().precommit);
    }
  }

  /** Act on what arrived while dispatch()/startRound() were busy, once nothing is on the stack. */
  private afterBusy(): void {
    if (this.depth > 0 || !this.heardWhileBusy) return;
    this.heardWhileBusy = false;
    this.catchUpWithOthers();
  }

  /**
   * 2/3 precommitted a block, in a round this node has left, is not in yet, or
   * did not follow: that decides the height, so commit it now. (When it
   * happens in the live round the round controller normally gets there first,
   * and this finds the height gone.) The votes are checked again, and make the
   * certificate, in a VoteSet of their own. Their age does not matter: a
   * precommit can be sent again long after it was made (hold).
   */
  private commitIfDecided(): boolean {
    const d = this.decided;
    if (!d) return false;
    this.decided = null;
    const votes = new VoteSet('precommit', this.currentHeight, d.round, this.config.validatorSet, {
      replayWindowSec: Infinity,
      chainDomain: this.config.chainDomain,
    });
    for (const v of this.precommitsFor(d.round, d.blockHash)) votes.addVote(v);
    const cert = buildCommitCertificate(votes);
    if (!cert || cert.blockHash !== d.blockHash) return false;
    logger.info(
      'bft',
      `h=${this.currentHeight}: 2/3 voted to commit ${d.blockHash.slice(0, 10)}… in round ${d.round} ` +
        `(this node is in round ${this.currentRound}); committing it`,
    );
    this.cancelAllTimers();
    if (this.startupTimer !== null) {
      this.config.clock.clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.controller = null;
    this.onCommit(d.blockHash, cert);
    return true;
  }

  /**
   * While this node waits for the content of a block it knows is decided: pass
   * on the votes that decided it. The validators that cast them have the
   * block, but may each be short of another's vote, and with one of them gone
   * they would wait for this node, which says nothing else meanwhile. Once one
   * of them commits, this node gets the block from it.
   */
  private sendDecision(cert: CommitCertificate): void {
    for (const v of cert.precommits) this.config.transport.broadcastVote(v);
    this.holdTimer = this.config.clock.setTimeout(() => {
      this.holdTimer = null;
      if (this.running && this.awaitingContent) this.sendDecision(cert);
    }, this.config.holdResendMs ?? DEFAULT_HOLD_RESEND_MS);
  }

  /**
   * The latest round that more validators than can be faulty (n - quorum + 1,
   * this node not counted) have reached, or -1. At least one of them is
   * honest, so the round is real: one faulty validator claiming round a
   * million moves nobody on a network big enough to tolerate one (four).
   *
   * On a network of two or three every validator is needed, so one's word is
   * enough, but only for MAX_LONE_JOIN rounds until the next round fails.
   * Beyond that the other one of three decides, if it is further still.
   */
  private roundOfTheOthers(): number {
    const rounds = this.newestRoundsOfOthers().sort((a, b) => b - a);
    const faulty = this.validators.size - this.quorum;
    const round = rounds[faulty] ?? -1;
    const furthest = this.joinBase + MAX_LONE_JOIN;
    if (faulty > 0 || round <= furthest) return round;
    return Math.max(rounds[1] ?? -1, furthest);
  }

  private newestRoundsOfOthers(): number[] {
    return this.log.newestRounds(this.currentHeight, this.isValidator, this.local?.accountId);
  }

  private isActiveHere(): boolean {
    return this.local !== undefined && this.isValidator(this.local.accountId, this.local.publicKey);
  }

  /** Validators heard in this round or a later one, this node included if it is one. */
  private validatorsHere(): number {
    const others = this.newestRoundsOfOthers().filter((r) => r >= this.currentRound).length;
    return others + (this.isActiveHere() ? 1 : 0);
  }

  private quorumIsHere(): boolean {
    return this.validatorsHere() >= this.quorum;
  }

  /** Leave the current round for a later one the others are in. */
  private joinOthers(round: number): void {
    logger.info(
      'bft',
      `h=${this.currentHeight}: the other validators are in round ${round}, this node was in round ` +
        `${this.currentRound}; joining them`,
    );
    this.cancelAllTimers();
    this.controller = null;
    this.currentRound = round;
    // Still inside the startup delay: that timer starts the round.
    if (this.startupTimer !== null) return;
    this.startRound();
  }

  /**
   * The round after a failed one. Usually the next. But when a validator that
   * is needed for a quorum waits in a later round (it restarted more often
   * than the others, and each restart costs it a round), no round before that
   * one can succeed, so go straight there: the lowest round in which a quorum
   * of the validators taking part can meet (MAX_ROUND_JUMP at a time). A
   * faulty one naming a far round moves nobody as long as a quorum takes part
   * without it, and when it is needed it could stop the round anyway; the
   * others still all end up in the same round.
   */
  private roundAfterFailure(): number {
    const rounds = this.newestRoundsOfOthers().filter((r) => r >= this.currentRound);
    if (this.isActiveHere()) rounds.push(this.currentRound);
    rounds.sort((a, b) => a - b);
    const meet = Math.min(rounds[this.quorum - 1] ?? 0, this.currentRound + MAX_ROUND_JUMP);
    return Math.max(this.currentRound + 1, meet);
  }

  /**
   * The round's last timeout ran out with fewer than a quorum of validators
   * here. Moving on would only take this node away from where the others will
   * look for it, so stay. The votes it cast in this round go out again every
   * holdResendMs: that is how validators that come back find the round, and
   * how one in another round learns where this node is. So do the newest votes
   * of the others (passOnVotes).
   */
  private hold(): void {
    if (!this.holding) {
      this.holding = true;
      this.resends = 0;
      this.holdLoggedAt = 0;
    }
    this.logHolding();
    this.resendVotes();
    this.holdTimer = this.config.clock.setTimeout(() => {
      this.holdTimer = null;
      if (this.running && this.holding) this.hold();
    }, this.config.holdResendMs ?? DEFAULT_HOLD_RESEND_MS);
  }

  /** Once when the wait starts, then once a minute. */
  private logHolding(): void {
    const now = Date.now();
    if (now - this.holdLoggedAt < 60_000) return;
    this.holdLoggedAt = now;
    logger.warn(
      'bft',
      `PAUSED at h=${this.currentHeight} r=${this.currentRound}: ${this.validatorsHere()} of ` +
        `${this.validators.size} validators are taking part and ${this.quorum} are needed. ` +
        'No new blocks until more are back.',
    );
  }

  private stopHolding(): void {
    this.holding = false;
    if (this.holdTimer !== null) {
      this.config.clock.clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  private resendVotes(): void {
    if (this.resends++ % RESENDS_PER_TURN === 0) this.sendPolka();
    if (this.local) {
      for (const v of this.log.votesBy(this.currentHeight, this.currentRound, this.local.accountId)) {
        this.config.transport.broadcastVote(v);
      }
    }
    this.passOnVotes();
  }

  /**
   * Send the newest votes of the other validators too, some of them with each
   * resend. Two validators may have no direct connection (both behind home
   * routers, say), only a node between them, and that node passes each vote on
   * once, when it first arrives. If one of them was cut off at that moment it
   * never hears it, however often the other sends it again. A node that is no
   * validator waits here as well, so it does the same.
   */
  private passOnVotes(): void {
    const votes = this.log.newestVotes(this.currentHeight, this.isValidator, this.local?.accountId);
    for (let i = 0; i < votes.length / RESENDS_PER_TURN; i++) {
      for (const v of votes[this.passOnFrom++ % votes.length]) this.config.transport.broadcastVote(v);
    }
  }

  /** Send the prevotes that made the newest polka, for validators that were not there. Peers drop what they have seen. */
  private sendPolka(): void {
    if (this.latestPolkaVotes.length < this.quorum) return;
    for (const v of this.latestPolkaVotes) this.config.transport.broadcastVote(v);
  }

  /** Did 2/3 prevote a block in `round`, going by the kept votes? */
  private notePolkas(round: number): void {
    for (const hash of this.log.blocksWith('prevote', this.currentHeight, round)) {
      const votes = this.log.votesFor('prevote', this.currentHeight, round, hash, this.isValidator);
      if (votes.length >= this.quorum) this.recordPolka({ round, blockHash: hash }, votes);
    }
  }

  private recordPolka(polka: PolkaState, votes: Vote[]): void {
    // Every polka hash is pinned (2/3 prevoted it, so it may yet commit), not
    // only the highest-round one tracked for unlocking.
    this.reference(polka.blockHash, Infinity);
    this.polkaHashes.add(polka.blockHash);
    const newer = !this.latestPolka || polka.round > this.latestPolka.round;
    if (!newer && (polka.round !== this.latestPolka?.round || votes.length <= this.latestPolkaVotes.length)) return;
    this.latestPolka = { round: polka.round, blockHash: polka.blockHash };
    this.latestPolkaVotes = votes;
    if (newer && polka.round !== this.currentRound) this.controller?.notePriorPolka(this.latestPolka);
  }

  /**
   * Pin a buffered proposal's block once it checks out: a valid signature for
   * this chain from the proposer selected for its height and round. Only the
   * first such proposal per (height, round) is pinned, only for the next few
   * rounds, and only when the proposer can be worked out (the seed for that
   * height, the VRF output its parent block left, is known), so a flood cannot
   * pin anything, and a faulty validator no more than its turns in those few
   * rounds. See bufferedProposalPins.
   */
  private pinBufferedProposal(p: Proposal): void {
    const from = p.height === this.currentHeight ? this.currentRound : 0;
    if (p.round > from + PIN_ROUNDS_AHEAD) return;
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
    this.depth++;
    try {
      const actions = controller.handle(event);
      const proposed = controller.getProposalHash();
      if (proposed && controller.height === this.currentHeight) this.reference(proposed, controller.round);
      this.executeActions(actions);
    } finally {
      this.depth--;
    }
    this.afterBusy();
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
            this.reference(action.vote.blockHash, action.vote.kind === 'precommit' ? Infinity : action.vote.round);
          }
          // Our own votes are kept too: to send again (resendVotes), and as
          // part of the polka or the decision they may complete. The round
          // controller does not always see the latter: it counts one vote per
          // validator, the log each of them.
          if (action.vote.height === this.currentHeight && this.log.add(action.vote)) {
            if (action.vote.kind === 'prevote') this.notePolkas(action.vote.round);
            else {
              this.noteDecision(action.vote.round);
              if (this.decided) this.heardWhileBusy = true;
            }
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
          this.reference(action.lockState.blockHash, Infinity);
          logger.info(
            'bft',
            `locked h=${this.currentHeight} r=${this.currentRound} on ${action.lockState.blockHash.slice(0, 10)}…`,
          );
          break;
        case 'observed-polka':
          // Multiple rounds at this height may have polkas; the most recent
          // is tracked so the lock-bypass condition (polka.round >
          // lock.round) uses the freshest data.
          this.recordPolka(
            { round: action.round, blockHash: action.blockHash },
            this.log.votesFor('prevote', this.currentHeight, action.round, action.blockHash, this.isValidator),
          );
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
    // The round fails here, unless too few validators are around for it to
    // have had a chance: see hold().
    if (phase === 'precommit' && this.controller.getPhase() === 'precommit' && !this.quorumIsHere()) {
      this.hold();
      return;
    }
    this.dispatch({ type: eventType } as RoundEvent);
  }

  private cancelAllTimers(): void {
    this.stopHolding();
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
        this.sendDecision(cert);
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
    // The round is over: nothing to wait for any more, least of all others (hold).
    this.cancelAllTimers();
    // Advance to height+1, round 0. Clear the lock AND the polka — both
    // are scoped to the height we just left.
    this.currentHeight += 1;
    const late = this.enterHeight(this.currentHeight);

    // Pace the next round if an interval is configured.
    //
    // Only after a COMMIT. onAdvance (a failed round) still restarts
    // immediately — a round that failed means something is already wrong and
    // waiting would compound it.
    //
    // Clearing the controller first is what makes the pause safe: messages
    // that arrive while no controller exists wait in the log, so a peer that
    // starts its round marginally earlier does not have its proposal dropped
    // on the floor. startRound() replays them. When this height is decided or
    // the others are in a later round of it, the pause is over for everyone.
    const interval = late || this.config.skipPause?.() ? 0 : (this.config.blockIntervalMs ?? 0);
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
    const next = this.roundAfterFailure();
    logger.warn(
      'bft',
      `round FAILED h=${this.currentHeight} r=${this.currentRound} → r=${next}` +
        (this.currentLock
          ? `; still locked on ${this.currentLock.blockHash.slice(0, 10)}… — if this repeats every round the height is deadlocked`
          : ' (no lock)'),
    );
    // A round nobody was scheduled to propose (proposer-roster.ts) failed
    // because of the draw, not because of anything a retry would repeat.
    const noProposer = this.controller !== null && this.controller.getExpectedProposer() === null;
    this.config.onRoundFailed?.(this.currentHeight, this.currentRound);
    if (!this.running) return;
    // Same height, a later round
    this.currentRound = next;
    this.joinBase = next;
    // A round that fails inside its own start (a solo validator that cannot
    // vote for its own proposal) would otherwise retry in a tight loop. Hold
    // it for one prevote timeout, which is what the round waited before a
    // validator evaluated its own vote. Not after a round with no proposer:
    // the next round draws from the live set, so it always has an active one, so that loop is bounded and holding it would
    // put back the wait the immediate NIL prevote removed.
    this.startNextRound(noProposer ? 0 : this.computeRoundTimeouts().prevote);
  }
}
