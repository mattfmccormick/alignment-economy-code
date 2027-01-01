// All balance values are stored as bigint in fixed-precision (hundredths).
// 144000n = 1440.00 points. This prevents floating-point drift.

// Type-only import to avoid runtime circular deps with consensus modules.
import type { ValidatorChange } from './consensus/validator-change.js';
import type { AccountRegistration } from './account-registration.js';
import type { VouchOperation } from '../verification/vouch-operation.js';
import type { MinerOperation } from '../mining/miner-operation.js';
import type { PanelOperation } from '../verification/panel-operation.js';
import type { TaggingOperation } from '../tagging/tagging-operation.js';
import type { StandingOperation } from './standing-order.js';
import type { HumanOperation } from '../human/operations.js';
import type { EquivocationEvidence } from './consensus/vote-aggregator.js';
import type { ParamChange } from './consensus/param-change.js';
import type { CourtOperation } from '../court/court-operation.js';

export type AccountType = 'individual' | 'company' | 'government' | 'ai_bot';
export type PointType = 'active' | 'supportive' | 'ambient' | 'earned';

export interface Account {
  id: string;                          // first 20 bytes of SHA-256(publicKey), hex
  publicKey: string;                   // hex-encoded Ed25519 public key
  type: AccountType;
  earnedBalance: bigint;
  activeBalance: bigint;
  supportiveBalance: bigint;
  ambientBalance: bigint;
  lockedBalance: bigint;               // points locked in vouch stakes
  percentHuman: number;                // 0-100 integer
  joinedDay: number;
  isActive: boolean;
  protectionWindowEnd: number | null;
  createdAt: number;                   // unix timestamp
  /**
   * Last unix timestamp this account took an outbound action (sent a tx,
   * registered a validator, etc.). Used by the dead-man-switch inheritance
   * flow to decide when an account is "abandoned." Updated on every state
   * change initiated by this account. Null until the first such action.
   */
  lastActivityAt: number | null;
  /**
   * Inheritance config for this account, if the owner set one. When the
   * account has been inactive for >= deadManSwitchDays, beneficiaries can
   * submit a claim that, if signed by `threshold` of them, drains the
   * account's earned balance into their accounts (split equally).
   * Null = no inheritance configured (legacy default; the rebase target
   * still includes this account until it's manually deactivated).
   */
  inheritance: AccountInheritance | null;
}

export interface AccountInheritance {
  /** Account ids of the beneficiaries authorized to claim. */
  beneficiaries: string[];
  /** How many beneficiaries must sign a claim. 1 <= threshold <= beneficiaries.length. */
  threshold: number;
  /** Days of inactivity before the dead-man-switch arms. Min 30 to prevent abuse. */
  deadManSwitchDays: number;
  /** Unix seconds the config was set. Used for audit + future "config-grace" rules. */
  configuredAt: number;
}

export interface AccountCreationResult {
  account: Account;
  publicKey: string;
  privateKey: string;                  // returned ONCE, never stored
}

export type ChangeType =
  | 'tx_send'
  | 'tx_receive'
  | 'fee'
  | 'mint'
  | 'rebase'
  | 'burn_expire'
  | 'burn_unverified'
  | 'vouch_lock'
  | 'vouch_unlock'
  | 'vouch_burn'
  | 'bounty'
  | 'court_burn'
  // A court fee (a withdrawal, or a case no jury could be seated for) paid
  // into the fee pool. Not a burn: the points stay in supply and go to miners,
  // so it is kept apart from court_burn for supply audits.
  | 'court_fee_to_fee_pool'
  | 'court_compensation'
  | 'jury_reward'
  | 'fee_distribution'
  // Proof of human (human/ledger.ts): a flag's deposit locked, returned to the
  // flagger, or paid to the account it flagged; a finder's share of block fees;
  // and what a two-key proof burns.
  | 'flag_deposit_lock'
  | 'flag_deposit_return'
  | 'flag_deposit_award'
  | 'finder_reward'
  | 'same_owner_burn'
  // The add chain (people/ledger.ts): the node bonus, the daily drawing's
  // prize and even split, a finder's bounty from the finder pot, and what a
  // fake account (or one nobody added back) burns when it closes.
  | 'node_bonus'
  | 'drawing_prize'
  | 'drawing_even'
  | 'finder_bounty'
  | 'fake_burn';

export interface TransactionLogEntry {
  id: string;
  accountId: string;
  changeType: ChangeType;
  pointType: PointType;
  amount: bigint;
  balanceBefore: bigint;
  balanceAfter: bigint;
  referenceId: string;
  timestamp: number;
}

export interface Transaction {
  id: string;
  from: string;
  to: string;
  amount: bigint;                      // in fixed-precision
  fee: bigint;
  netAmount: bigint;
  pointType: PointType;
  isInPerson: boolean;
  recipientIsHuman: boolean;
  memo: string;
  signature: string;
  /**
   * Receiver's countersignature. Required (non-null) on isInPerson
   * transactions per the whitepaper's dual-signature requirement; both
   * parties must consent to the in-person attestation, otherwise a
   * malicious sender could spam isInPerson=true txs to inflate either
   * party's percent-human score. Null on regular transactions.
   */
  receiverSignature: string | null;
  timestamp: number;
  blockNumber: number | null;
}

export interface FeePool {
  totalAccumulated: bigint;
  totalDistributed: bigint;
  currentBalance: bigint;
}

export interface Block {
  number: number;
  day: number;
  timestamp: number;
  previousHash: string;
  hash: string;
  merkleRoot: string;
  transactionCount: number;
  rebaseEvent: RebaseEvent | null;
  /**
   * Hash of the commit certificate for this block's parent (block N-1).
   * Folded into this block's canonical hash so a tampered cert cannot ride
   * alongside an otherwise-valid block: change one byte of the parent cert
   * and the resulting child block hash no longer matches.
   *
   * null in three cases:
   *   - genesis (no parent)
   *   - block 1 in BFT mode (parent is genesis, which has no cert)
   *   - any block from the removed single-authority mode (old databases)
   *
   * Set by BftBlockProducer for blocks N >= 2 under BFT consensus, and
   * verified by validateIncomingBlock against `parentCertificate` on the
   * receive side.
   */
  prevCommitCertHash: string | null;
  /**
   * Validator-set changes carried by this block (Session 51). Persisted
   * so a node syncing past blocks can re-apply them and arrive at the
   * correct CURRENT validator set — without this, a late joiner only
   * sees the genesis set plus whatever changes happened after they
   * connected.
   *
   * Empty list (or `null` for legacy/Authority blocks) means no changes
   * rode this block. Each entry is a fully-signed ValidatorChange whose
   * signature was verified by validateIncomingBlock at receive time.
   */
  validatorChanges: ValidatorChange[] | null;
  /**
   * Accounts that joined the ledger in this block (schema v13). Persisted for
   * the same reason validatorChanges are: a node syncing past blocks has to
   * arrive at the correct CURRENT account set.
   *
   * Without this, accounts existed only on the node whose API created them.
   * Gossip covers every node that is online at the time; carrying them in the
   * block is what covers a node that was offline then and catches up later,
   * which otherwise fail-stops on the first block referencing an account it
   * has never heard of.
   *
   * Applied BEFORE this block's transactions: a newly registered account
   * starts empty, so within this block it can only receive, and receiving
   * requires its row to already exist.
   *
   * `null` rather than `[]` on the overwhelming majority of blocks, which
   * carry no registrations — and null hashes as empty, so those blocks keep
   * exactly the digest they always had.
   */
  accountRegistrations: AccountRegistration[] | null;

  /**
   * Signed vouch operations carried by this block (schema v17). Same lifecycle
   * as validatorChanges / accountRegistrations: the proposer drains its queue,
   * the set is folded into the block hash, and every node applies it at commit.
   * `null` on blocks that carry none — and null hashes as empty, so those
   * blocks keep exactly the digest they always had.
   */
  vouchOperations: VouchOperation[] | null;

  /**
   * Signed miner register/deregister operations carried by this block (schema
   * v18). Same lifecycle as vouchOperations. `null` when none.
   */
  minerOperations: MinerOperation[] | null;

  /**
   * Signed verification-panel operations (panel_create / panel_score) carried by
   * this block (schema v19). Same lifecycle as vouchOperations. Panel completion
   * writes percentHuman (the median of the scores), so this lane makes
   * percentHuman a pure function of the chain. `null` when none.
   */
  panelOperations: PanelOperation[] | null;

  /**
   * Signed tagging operations carried by this block (schema v20): product and
   * space registrations, and supportive/ambient tag submissions. Same lifecycle
   * as the lanes above. These carry the rows day-boundary finalization reads, so
   * this lane makes tag finalization consensus-consistent. `null` when none.
   */
  taggingOperations: TaggingOperation[] | null;

  /**
   * Double-sign evidence carried by this block (schema v25): pairs of
   * conflicting votes from one validator. Every node verifies each against the
   * validator's key at the evidence height, then takes the computer off duty
   * and bars its owner for a month (equivocation-evidence.ts). Optional and null/absent when none, so blocks
   * without it keep their hash.
   */
  evidence?: EquivocationEvidence[] | null;

  /**
   * Protocol parameter changes carried by this block (schema v25), each with
   * approvals from more than two thirds of the people whose computers keep the
   * record (param-change.ts). Applied as the block's last lane. Optional and
   * null/absent when none.
   */
  paramChanges?: ParamChange[] | null;

  /**
   * State root of the chain after the PARENT block applied (schema v27, see
   * core/state-root.ts), folded into this block's hash. Every block after
   * genesis carries one; null/absent only on genesis and legacy test blocks.
   */
  parentStateRoot?: string | null;

  /**
   * Signed court operations carried by this block (schema v30): filings,
   * arguments, withdrawals, trial demands, sealed votes and reveals, appeals
   * (court/court-operation.ts). Applied in shipped order after double-sign
   * evidence. Optional and null/absent when none.
   */
  courtOperations?: CourtOperation[] | null;
  /** Standing orders set, changed or stopped in this block (core/standing-order.ts). */
  standingOperations?: StandingOperation[] | null;
  /** The rules this block switches the chain to (core/rules-upgrade.ts). Almost always absent. */
  rulesUpgrade?: string | null;
  /** Proof-of-human operations: flags, re-checks, meetings, test cases, two-key proofs (human/operations.ts). */
  humanOperations?: HumanOperation[] | null;

  /**
   * The validator that proposed this block and its ECVRF proof over the seed
   * the parent block left (schema v34, core/consensus/block-vrf.ts). Folded
   * into the hash; the proof's output is this block's seed, which picks the
   * next proposer and seeds jury draws. Every block after genesis carries both.
   */
  proposerId?: string | null;
  /** The round the block was first proposed in (core/consensus/block-vrf.ts). */
  proposerRound?: number | null;
  vrfProof?: string | null;
  /** On a block first proposed after round 0 only: the seed its parent left. */
  parentSeed?: string | null;
}

export interface RebaseEvent {
  day: number;
  participantCount: number;
  preRebaseTotal: bigint;
  targetTotal: bigint;
  rebaseMultiplier: number;            // stored as float for display; math uses bigint
  postRebaseTotal: bigint;
}

// White-paper cycle phases anchored to UTC time:
//   active        normal operating state, all transactions allowed
//   expiring      08:59 UTC: zeroing daily balances. Daily-point txs blocked.
//   rebasing      08:59 UTC: applying daily rebase multiplier. Daily-point txs blocked.
//   between_cycles after expire+rebase, before advance+mint. The "blackout minute."
//                 Daily-point txs blocked. Earned-point txs still allowed.
//   minting       09:00 UTC: minting fresh allocations on the new day.
//   idle          legacy initial state (pre-first-cycle); equivalent to 'active'.
export type CyclePhase = 'idle' | 'expiring' | 'rebasing' | 'between_cycles' | 'minting' | 'active';

export interface DayCycleState {
  currentDay: number;
  cyclePhase: CyclePhase;
  phaseStartedAt: number;
}
