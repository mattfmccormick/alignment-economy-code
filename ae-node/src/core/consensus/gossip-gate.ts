// Admission check for gossiped consensus messages (proposals and votes),
// run BEFORE a node passes one on or buffers it.
//
// Proposals and votes used to be relayed straight after de-duplication, and
// the round state checked them only afterwards. So anything that parsed was
// passed on by every node: junk varying by one byte got a fresh digest each
// time, crossed the whole network, filled the driver's buffer for coming
// heights, and drained the per-peer rate budget of whichever honest node
// relayed it, so that node's real votes were dropped.
//
// Now a message is relayed (and buffered) only when this node can tell it is
// a message the network may need:
//   - well formed (provably junk otherwise: an honest node never sends one);
//   - for a height near the one this node is deciding (one behind, so a peer
//     still finishing that height gets the late precommits; up to two ahead,
//     so a node one block behind still passes on the height it is catching up
//     to) and a round a block may name;
//   - signed by a validator of that height: the live set, the set recorded
//     for a decided height, or the set after the block being decided (a
//     validator that block registers);
//   - with a signature that verifies (provably junk otherwise);
//   - not from the future by this node's clock and, for a proposal, not old
//     either (the replay window the round state uses);
//   - for a proposal at the height being decided, from the proposer selected
//     for its round.
//
// A vote may be old. A validator that waits out a long outage sends the votes
// it cast at the start of it again (bft-driver.ts hold), and one locked on a
// block sends the votes that made it so. The others need them to learn which
// round it is in and what was agreed before they came back. A signed vote
// names its chain, height and round, so an old one can never pass for
// anything but what it is; the round state still counts only recent ones.
//
// Signature verdicts are cached, so a copy arriving from every peer costs one
// check. A refusal says whether it is provable (bad shape, bad signature from
// a known validator) or could be valid on another honest node's view (another
// height, another clock, a validator set this node does not hold yet): only
// the first kind may count against the peer that sent it.

import type { IValidatorSet, ValidatorInfo } from './IValidatorSet.js';
import {
  DEFAULT_CHAIN_DOMAIN,
  canonicalVoteBytes,
  normalizeVote,
  verifyVote,
  voteShapeProblem,
  type Vote,
} from './votes.js';
import {
  canonicalProposalBytes,
  normalizeProposal,
  proposalShapeProblem,
  verifyProposal,
  type Proposal,
} from './proposal.js';
import { selectProposer } from './proposer-selection.js';
import { MAX_PROPOSER_ROUND } from './block-vrf.js';

export type ConsensusGossipType = 'proposal' | 'prevote' | 'precommit';

/** A validator identity: the account and the node key it signs consensus messages with. */
export interface ConsensusSigner {
  accountId: string;
  nodePublicKey: string;
}

export type ConsensusGossipVerdict =
  | {
      ok: true;
      /** The message with only its own (signed) fields: what is relayed and handed on. */
      message: Proposal | Vote;
      /** Who signed it: rate limits for consensus traffic are keyed on this, not on the relaying peer. */
      signer: string;
      /** A proposal checked against the proposer selected for its round (the seed was known). */
      expectedProposer?: boolean;
    }
  | {
      ok: false;
      /** Provably invalid on any honest node's view (an honest peer never relays it). */
      invalid: boolean;
      reason: string;
    };

export interface ConsensusGossipGateConfig {
  validatorSet: IValidatorSet;
  /** Height this node is deciding (the driver's current height). */
  currentHeight: () => number;
  /** Seed for proposer selection at a height ('' when unknown: the parent is not held yet). */
  proposerSeedFor?: (height: number) => string;
  /** Who proposes (height, round) under the chain's rule (proposer-roster.ts); see BftDriverConfig.proposerFor. */
  proposerFor?: (height: number, round: number) => ValidatorInfo | null;
  /**
   * Validators admissible at `height` besides the live active set: the set
   * recorded for a decided height, or the ones the block being decided
   * registers. Asked only when the live set does not have the signer.
   */
  extraSigners?: (height: number) => Iterable<ConsensusSigner>;
  /** The chain signatures are checked for. Defaults to DEFAULT_CHAIN_DOMAIN. */
  chainDomain?: string;
  /** Wallclock seconds (injectable for tests). */
  nowSec?: () => number;
  /** Same window the round state applies. Default 600s. */
  replayWindowSec?: number;
}

export class ConsensusGossipGate {
  /** Heights below the one being decided that are still passed on. */
  static readonly HEIGHTS_BEHIND = 1;
  /** Heights above the one being decided that are passed on (and buffered). */
  static readonly HEIGHTS_AHEAD = 2;
  /**
   * Highest round passed on: the last one a block may name. Not a distance
   * from the round this node is in: it has to hear the others however far they
   * got without it, or it could never join them. What is kept is bounded per
   * validator (consensus-log.ts).
   */
  static readonly MAX_ROUND = MAX_PROPOSER_ROUND;
  private static readonly MAX_SIG_VERDICTS = 8192;
  private static readonly MAX_PROPOSER_ENTRIES = 512;

  private readonly config: ConsensusGossipGateConfig;
  private readonly chainDomain: string;
  /** Signature verdicts by signed bytes + signature (insertion-ordered, oldest evicted). */
  private readonly sigVerdicts = new Map<string, boolean>();
  /** Expected proposer by height:round:seed ("accountId|nodePublicKey", or '' for none). */
  private readonly expectedProposers = new Map<string, string>();

  constructor(config: ConsensusGossipGateConfig) {
    this.config = config;
    this.chainDomain = config.chainDomain ?? DEFAULT_CHAIN_DOMAIN;
  }

  check(type: ConsensusGossipType, data: unknown): ConsensusGossipVerdict {
    return type === 'proposal' ? this.checkProposal(data) : this.checkVote(type, data);
  }

  // Both checks start with the full strict shape check (exact types, exact
  // lower-case hex, no unknown fields) and work only on the normalized copy
  // after it, so the signature cache key is built from validated fields alone.
  // A looser check let a proposal with blockHash ["<hash>"] build the same
  // signed bytes as the real one (the bytes join fields with '|'), fail
  // verification, and cache "invalid" under the real proposal's key.
  private checkVote(type: 'prevote' | 'precommit', data: unknown): ConsensusGossipVerdict {
    const shape = voteShapeProblem(data);
    if (shape) return refuse(true, shape);
    const vote = normalizeVote(data as Vote);
    if (vote.kind !== type) return refuse(true, `a ${vote.kind} sent as a ${type}`);
    const window = this.windowProblem(vote.height, vote.round);
    if (window) return refuse(false, window);
    if (!this.isSigner(vote.validatorAccountId, vote.validatorPublicKey, vote.height)) {
      return refuse(false, `${vote.validatorAccountId.slice(0, 16)} is not a validator this node knows at height ${vote.height}`);
    }
    const sigKey = `${canonicalVoteBytes(vote, this.chainDomain)}|${vote.signature}`;
    const sig = this.signatureVerdict(sigKey, () => verifyVote(vote, { nowSec: vote.timestamp, chainDomain: this.chainDomain }));
    // A strike only for a verdict reached on this message: one remembered from
    // an earlier copy says nothing new about this sender.
    if (!sig.ok) return refuse(!sig.cached, 'signature does not verify');
    if (this.secondsAhead(vote.timestamp) > this.window()) return refuse(false, 'from the future by this node\'s clock');
    return { ok: true, message: vote, signer: vote.validatorPublicKey };
  }

  private checkProposal(data: unknown): ConsensusGossipVerdict {
    const shape = proposalShapeProblem(data);
    if (shape) return refuse(true, shape);
    const proposal = normalizeProposal(data as Proposal);
    // A proposal for a decided height is of no use to anyone: its block is
    // settled, and what a lagging peer needs from it is the precommits.
    const h = this.config.currentHeight();
    if (proposal.height < h) return refuse(false, `proposal for decided height ${proposal.height}`);
    const window = this.windowProblem(proposal.height, proposal.round);
    if (window) return refuse(false, window);
    if (!this.isSigner(proposal.proposerAccountId, proposal.proposerPublicKey, proposal.height)) {
      return refuse(false, `${proposal.proposerAccountId.slice(0, 16)} is not a validator this node knows at height ${proposal.height}`);
    }
    const sigKey = `${canonicalProposalBytes(proposal, this.chainDomain)}|${proposal.signature}`;
    const sig = this.signatureVerdict(sigKey, () =>
      verifyProposal(proposal, { nowSec: proposal.timestamp, chainDomain: this.chainDomain }),
    );
    if (!sig.ok) return refuse(!sig.cached, 'signature does not verify');
    if (Math.abs(this.secondsAhead(proposal.timestamp)) > this.window()) {
      return refuse(false, 'outside the replay window by this node\'s clock');
    }
    // At the height being decided the seed (the parent's VRF output) is known and
    // so is the validator set, so only the selected proposer's proposal is
    // news. Further ahead this node cannot tell yet; membership has to do.
    let expectedProposer = false;
    if (proposal.height === h) {
      const expected = this.expectedProposerAt(proposal.height, proposal.round);
      if (expected !== undefined) {
        if (expected !== `${proposal.proposerAccountId}|${proposal.proposerPublicKey}`) {
          return refuse(false, `not the proposer selected for height ${proposal.height} round ${proposal.round}`);
        }
        expectedProposer = true;
      }
    }
    return { ok: true, message: proposal, signer: proposal.proposerPublicKey, expectedProposer };
  }

  /** Why (height, round) is outside what this node passes on, or null. */
  private windowProblem(height: number, round: number): string | null {
    const h = this.config.currentHeight();
    if (height < h - ConsensusGossipGate.HEIGHTS_BEHIND || height > h + ConsensusGossipGate.HEIGHTS_AHEAD) {
      return `height ${height} is outside ${h - ConsensusGossipGate.HEIGHTS_BEHIND}..${h + ConsensusGossipGate.HEIGHTS_AHEAD}`;
    }
    return round > ConsensusGossipGate.MAX_ROUND ? `no height gets to round ${round}` : null;
  }

  /** A validator of `height` as far as this node can tell (see extraSigners). */
  private isSigner(accountId: string, nodePublicKey: string, height: number): boolean {
    const v = this.config.validatorSet.findByAccountId(accountId);
    if (v && v.isActive && v.nodePublicKey === nodePublicKey) return true;
    const extra = this.config.extraSigners?.(height);
    if (!extra) return false;
    for (const s of extra) {
      if (s.accountId === accountId && s.nodePublicKey === nodePublicKey) return true;
    }
    return false;
  }

  /** Does the signature verify, and was that answer remembered from an earlier copy? */
  private signatureVerdict(key: string, verify: () => boolean): { ok: boolean; cached: boolean } {
    const cached = this.sigVerdicts.get(key);
    if (cached !== undefined) return { ok: cached, cached: true };
    const ok = verify();
    if (this.sigVerdicts.size >= ConsensusGossipGate.MAX_SIG_VERDICTS) {
      const oldest = this.sigVerdicts.keys().next().value;
      if (oldest !== undefined) this.sigVerdicts.delete(oldest);
    }
    this.sigVerdicts.set(key, ok);
    return { ok, cached: false };
  }

  /** How far `timestamp` is ahead of this node's clock (negative: in the past). */
  private secondsAhead(timestamp: number): number {
    return timestamp - (this.config.nowSec?.() ?? Math.floor(Date.now() / 1000));
  }

  private window(): number {
    return this.config.replayWindowSec ?? 600;
  }

  /** "accountId|nodePublicKey" of the proposer for (height, round), '' for none, undefined if the seed is unknown. */
  private expectedProposerAt(height: number, round: number): string | undefined {
    const seed = this.config.proposerSeedFor?.(height) ?? '';
    if (!seed) return undefined;
    const key = `${height}:${round}:${seed}`;
    const cached = this.expectedProposers.get(key);
    if (cached !== undefined) return cached;
    const p = this.config.proposerFor
      ? this.config.proposerFor(height, round)
      : selectProposer(this.config.validatorSet.listActive(), height, seed, round);
    const value = p ? `${p.accountId}|${p.nodePublicKey}` : '';
    if (this.expectedProposers.size >= ConsensusGossipGate.MAX_PROPOSER_ENTRIES) this.expectedProposers.clear();
    this.expectedProposers.set(key, value);
    return value;
  }
}

function refuse(invalid: boolean, reason: string): ConsensusGossipVerdict {
  return { ok: false, invalid, reason };
}
