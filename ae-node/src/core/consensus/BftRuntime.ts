// BftRuntime — single-node BFT consensus runtime.
//
// Wraps Session 20's BftDriver with Session 21's PeerManagerBftTransport
// + a real-setTimeout clock to give one node everything it needs to
// participate in consensus rounds. Construct one per AENode in BFT mode,
// call start(), let it run.
//
// What this class is intentionally NOT: it doesn't yet drive block
// production end-to-end (proposer builds + broadcasts the block content)
// or persist blocks on commit. Those wiring concerns live one layer up
// in the runner. This class delivers the consensus loop itself —
// proposals, votes, commits — running on a real network.
//
// What this enables: the multi-node end-to-end test (phase30) where 4
// instances of BftRuntime running in-process across 4 PeerManagers
// converge on the same onCommit event. That convergence is the core
// proof that BFT works.

import { BftDriver, RealClock, type BftDriverConfig, type IBftClock, type QuorumStatus } from './bft-driver.js';
import { PeerManagerBftTransport } from './PeerManagerBftTransport.js';
import type { IValidatorSet, ValidatorInfo } from './IValidatorSet.js';
import type { LocalValidatorSource, TimeoutConfig } from './round-controller.js';
import type { CommitCertificate } from './commit-certificate.js';
import type { EquivocationEvidence } from './vote-aggregator.js';
import type { PeerManager } from '../../network/peer.js';
import type { ISignerGuard } from './signer-state.js';
import type { Vote } from './votes.js';
import { ConsensusGossipGate, type ConsensusGossipType, type ConsensusGossipVerdict, type ConsensusSigner } from './gossip-gate.js';

export interface BftRuntimeConfig {
  peerManager: PeerManager;
  validatorSet: IValidatorSet;
  /** This node's validator credentials. Unset on an observer, which follows and commits but never votes or proposes. */
  localValidator?: LocalValidatorSource;
  /** Height the runtime tries to commit FIRST. Typically chain head + 1. */
  initialHeight: number;
  /** Per-height seed for proposer selection (typically previous block hash). */
  proposerSeedFor: (height: number) => string;
  /** Who proposes (height, round) under the chain's rule (proposer-roster.ts); see BftDriverConfig.proposerFor. */
  proposerFor?: (height: number, round: number) => ValidatorInfo | null;
  /** When local is the proposer, returns the blockHash to put up for vote. See BftDriverConfig.blockProviderFor. */
  blockProviderFor: (height: number, round: number, lockedHash?: string, olderLock?: string) => string | null;
  /**
   * Optional content-validation gate (Session 45). Forwarded to the
   * driver and on to each round's RoundController. Without it the
   * controller votes blind on hashes; with it, validators downgrade
   * to NIL whenever the local view of a hash's content fails to
   * validate.
   */
  validateBlockContent?: (blockHash: string, round: number) => { valid: boolean; error?: string };
  /** Called when consensus commits a block. */
  onCommit: (
    height: number,
    blockHash: string,
    certificate: CommitCertificate,
  ) => void;
  /** Optional callback fired on every NIL round. Useful for tests / metrics. */
  onRoundFailed?: (height: number, round: number) => void;
  /**
   * Fired when a committed block cannot be applied locally. The driver has
   * already fail-stopped and will not advance the height. See
   * BftDriverConfig.onApplyFailed for the rationale.
   */
  onApplyFailed?: (height: number, blockHash: string, err: unknown) => void;
  /** Two conflicting votes from one validator were seen. See BftDriverConfig.onEquivocation. */
  onEquivocation?: (evidence: EquivocationEvidence) => void;
  /** Per-phase timeouts. Defaults to BftDriver's defaults. */
  timeouts?: Partial<TimeoutConfig>;
  /** Inject a clock for deterministic tests. Defaults to RealClock. */
  clock?: IBftClock;
  /**
   * Session 54: delay first round start by this many ms. Lets peer
   * mesh establish before round 0 fires, so the first round is not lost
   * to validators that are not connected yet.
   */
  startupDelayMs?: number;
  /** Minimum gap between blocks. See BftDriverConfig.blockIntervalMs. */
  blockIntervalMs?: number;
  /** See BftDriverConfig.skipPause. */
  skipPause?: () => boolean;
  /** The chain signatures are made and checked for. See BftDriverConfig.chainDomain. */
  chainDomain?: string;
  /** Double-sign guard. See BftDriverConfig.signerGuard. */
  signerGuard?: ISignerGuard;
  /** Keep the block about to be locked on. See BftDriverConfig.keepLockedBlock. */
  keepLockedBlock?: BftDriverConfig['keepLockedBlock'];
  /** See BftDriverConfig.holdResendMs. */
  holdResendMs?: number;
  /**
   * Validators admissible at a height besides the live set (see
   * ConsensusGossipGateConfig.extraSigners): the block producer supplies the
   * set recorded for a decided height and the validators the block being
   * decided registers.
   */
  extraSigners?: (height: number) => Iterable<ConsensusSigner>;
}

export class BftRuntime {
  private readonly driver: BftDriver;
  private readonly gate: ConsensusGossipGate;

  constructor(config: BftRuntimeConfig) {
    const transport = new PeerManagerBftTransport(config.peerManager);
    const clock = config.clock ?? new RealClock();

    // The check every proposal and vote passes before this node relays it or
    // buffers it for a coming round (gossip-gate.ts). Installed on the peer
    // manager here, so every node running consensus has it.
    this.gate = new ConsensusGossipGate({
      validatorSet: config.validatorSet,
      currentHeight: () => this.driver.getCurrentHeight(),
      proposerSeedFor: config.proposerSeedFor,
      proposerFor: config.proposerFor,
      extraSigners: config.extraSigners,
      chainDomain: config.chainDomain,
    });
    // A stand-in peer manager in tests may not have it.
    if (typeof config.peerManager.setConsensusAdmission === 'function') {
      config.peerManager.setConsensusAdmission(this.gate);
    }

    this.driver = new BftDriver({
      admitBuffered: (type, msg) => this.gate.check(type, msg).ok,
      transport,
      clock,
      validatorSet: config.validatorSet,
      initialHeight: config.initialHeight,
      proposerSeedFor: config.proposerSeedFor,
      proposerFor: config.proposerFor,
      localValidator: config.localValidator,
      blockProviderFor: config.blockProviderFor,
      validateBlockContent: config.validateBlockContent,
      onCommit: config.onCommit,
      onRoundFailed: config.onRoundFailed,
      onApplyFailed: config.onApplyFailed,
      onEquivocation: config.onEquivocation,
      timeouts: config.timeouts,
      startupDelayMs: config.startupDelayMs,
      blockIntervalMs: config.blockIntervalMs,
      skipPause: config.skipPause,
      chainDomain: config.chainDomain,
      signerGuard: config.signerGuard,
      keepLockedBlock: config.keepLockedBlock,
      holdResendMs: config.holdResendMs,
    });
  }

  start(): void {
    this.driver.start();
  }

  stop(): void {
    this.driver.stop();
  }

  /** Start again after stop() (see BftDriver.resume); never after a fail-stop. */
  resume(): void {
    this.driver.resume();
  }

  /** End the pause between two blocks now. See BftDriver.endPause. */
  endPause(): void {
    this.driver.endPause();
  }

  /** Stop for good: a certified block will not apply (see BftDriver.failStop). */
  failStop(): void {
    this.driver.failStop();
  }

  /** Did a fail-stop end consensus in this process? */
  isFailStopped(): boolean {
    return this.driver.isFailStopped();
  }

  getCurrentHeight(): number {
    return this.driver.getCurrentHeight();
  }

  /** Is this node waiting for other validators, and how many are there? See BftDriver.getQuorumStatus. */
  getQuorumStatus(): QuorumStatus {
    return this.driver.getQuorumStatus();
  }

  /** Did 2/3 already prevote this block at the current height? See BftDriver.wasAgreedOn. */
  wasAgreedOn(blockHash: string): boolean {
    return this.driver.wasAgreedOn(blockHash);
  }

  /** Votes kept on disk from before a restart. Call before start(). See BftDriver.recallVotes. */
  recallVotes(votes: Vote[]): void {
    this.driver.recallVotes(votes);
  }

  getCurrentRound(): number {
    return this.driver.getCurrentRound();
  }

  /** Hashes the round state references at the current height. See BftDriver.getPinnedHashes. */
  getPinnedHashes(): ReadonlySet<string> {
    return this.driver.getPinnedHashes();
  }

  /** Move to a later height after the chain advanced by another path. See BftDriver.advanceToHeight. */
  advanceToHeight(height: number, pauseMs?: number): void {
    this.driver.advanceToHeight(height, pauseMs);
  }

  /** True while paused on a certified block whose content has not arrived. */
  isAwaitingContent(): boolean {
    return this.driver.isAwaitingContent();
  }

  /** The gossip gate's verdict on a proposal or vote (signature checks cached). See gossip-gate.ts. */
  admit(type: ConsensusGossipType, data: unknown): ConsensusGossipVerdict {
    return this.gate.check(type, data);
  }
}
