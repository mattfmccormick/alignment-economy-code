// Validator set interface: the computers that propose and vote on blocks. A
// one-computer chain is the same thing with a set of one. How they come and go
// is in seats.ts.
//
// Why three keys per seat:
//   - accountId     : the person's account (ML-DSA-65), whose computer it is.
//   - nodePublicKey : Ed25519. Identifies the computer on the network and signs
//                     its votes.
//   - vrfPublicKey  : proves its blocks (block-vrf.ts). Apart from the node key
//                     so one can change without the other.

/** One seat, as the voting code sees it. */
export interface ValidatorInfo {
  accountId: string;
  nodePublicKey: string;
  vrfPublicKey: string;
  /**
   * Weight in the draw for who proposes a block: the person's verification
   * accuracy, 1 to 100 (white paper §8.4: by accuracy, "not on capital staked").
   * Filled in by the live set (SqliteValidatorSet); left out (a snapshot, a test
   * fixture) it counts as 100.
   */
  proposerWeight?: bigint;
  /** Votes on blocks. */
  isActive: boolean;
  registeredAt: number;
  deregisteredAt: number | null;
}

/** Inputs to seat a computer directly (registration.ts). */
export interface ValidatorRegistration {
  accountId: string;
  nodePublicKey: string;
  vrfPublicKey: string;
  registeredAt: number;
  /** The block that seats it (0 for genesis): it signs from the next one on. Defaults to 0. */
  seatedHeight?: number;
}

export interface IValidatorSet {
  /** Seat a computer. Throws if its keys are another seat's. */
  insert(info: ValidatorRegistration): void;

  /** Take a seat out of the voting. */
  markInactive(accountId: string, deregisteredAt: number): void;

  /** Put it back in. */
  markActive(accountId: string): void;

  /** Look up by account id. Returns null if no record exists. */
  findByAccountId(accountId: string): ValidatorInfo | null;

  /** Look up by node key. */
  findByNodePublicKey(publicKey: string): ValidatorInfo | null;

  /** Every voting seat, sorted ascending by accountId for determinism. */
  listActive(): ValidatorInfo[];

  /** Every record, for audit / observability. */
  listAll(): ValidatorInfo[];

  /** How many of the voting seats must sign for a block to commit (quorum.ts quorumOf). */
  quorumCount(): number;
}
