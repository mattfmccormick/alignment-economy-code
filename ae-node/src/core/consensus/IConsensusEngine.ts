// Consensus protocol interface.
//
// The consensus engine answers three questions for the block producer:
//   1. May I produce the next block? (canProduceBlock)
//   2. Is a block I received from a peer signed by a valid producer? (validateBlockProducer)
//   3. When two chains diverge, which one wins? (resolveConflict)
// Plus three observability questions for clients and validators:
//   4. What height is finalized (irreversible)?
//   5. Who is in the validator set right now?
//   6. What's the minimum vote count for a block to be considered finalized?
//
// The one implementation is BFTConsensus: N validators, weighted proposer
// selection, finality by 2/3+ signed precommits. (A single-authority engine
// lived beside it until December 2026; it was removed with that mode.)

export interface IConsensusEngine {
  /** Can this local node produce the next block right now? */
  canProduceBlock(): boolean;

  /**
   * Validate that the producer of a received block is allowed under current consensus.
   *
   * @param blockProducerId  the friendly nodeId claimed in the block's transport envelope
   * @param producerPublicKey  the cryptographic publicKey that signed the transport
   *                           envelope. It must match the key the validator registered,
   *                           defeating "spoof the nodeId string" attacks.
   */
  validateBlockProducer(blockProducerId: string, producerPublicKey?: string): boolean;

  /** When two chains have diverged, return which side wins ('A' or 'B'). */
  resolveConflict(heightA: number, heightB: number): 'A' | 'B';

  /**
   * The latest block height that consensus considers final (cannot be reverted).
   * Lags the head by however long it takes for 2/3+ precommits to land.
   */
  finalizedHeight(): number;

  /** The current active validator set, as account ids. */
  validatorSet(): string[];

  /** Minimum number of validator signatures for a block to commit: floor(2N/3)+1. */
  quorumSize(): number;

  /** True iff this local node is an active validator (its registered node key matches ours). */
  isLocalValidator(): boolean;

  /** The proposer for the next block height, or '' when the set is empty. */
  getNextProposerId(): string;
}
