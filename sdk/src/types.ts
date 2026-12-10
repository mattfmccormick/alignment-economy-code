// Public types exposed by the SDK. Mirrors the shapes ae-node returns
// over /api/v1/* without depending on ae-node internals — that way the
// SDK can be published without bundling the entire backend, and a future
// ae-node refactor doesn't ripple into every consumer.

export type AccountType = 'individual' | 'company' | 'government' | 'ai_bot';
export type PointType = 'active' | 'supportive' | 'ambient' | 'earned';

export interface ApiResponse<T = unknown> {
  success: boolean;
  data: T;
  error?: { code: string; message: string; details?: unknown };
  meta?: { timestamp: number };
}

export interface Account {
  id: string;
  publicKey: string;
  type: AccountType;
  percentHuman: number;
  joinedDay: number;
  isActive: boolean;
  activeBalance: string;       // bigint serialized as base-10 string
  supportiveBalance: string;
  ambientBalance: string;
  earnedBalance: string;
  lockedBalance: string;
  protectionWindowEnd: number | null;
  createdAt: number;
}

export interface Transaction {
  id: string;
  from: string;
  to: string;
  amount: string;            // base-10 bigint
  fee: string;
  netAmount: string;
  pointType: PointType;
  isInPerson: boolean;
  /**
   * Never returned by the API: a published signature doubled as a replayable
   * login token (audit #2/#3), so every route strips both. Kept optional for
   * code that builds a Transaction locally.
   */
  receiverSignature?: string | null;
  memo: string;
  signature?: string;
  timestamp: number;
  blockNumber: number | null;
}

export interface NetworkStatus {
  currentDay: number;
  blockHeight: number;
  participantCount: number;
  minerCount: number;
  totalEarnedPool: string;
  targetTotal: string;
  transactionsToday: number;
  feePoolBalance: string;
}

/**
 * A block as GET /network/blocks returns it: the stored row, snake_case.
 * Who signed it is in commit_certificate (the validators' precommits), absent
 * for genesis and block 1.
 */
export interface Block {
  number: number;
  day: number;
  timestamp: number;
  hash: string;
  previous_hash: string;
  merkle_root: string;
  transaction_count: number;
  rebase_event: string | null;
  commit_certificate: string | null;
}

/** The transaction body the API expects on POST /transactions. */
export interface TransactionPayload {
  to: string;
  // Base-unit integer string (10^8 per point), the same value passed to
  // signTransaction as amountBaseUnits. The node rejects a JSON number.
  amount: string;
  pointType: PointType;
  isInPerson?: boolean;
  // Must match what was signed: the node verifies the signature over the
  // value sent here (missing means false).
  recipientIsHuman?: boolean;
  memo?: string;
  /** Required when isInPerson === true; rejected otherwise. */
  receiverSignature?: string;
}

// ─── Court ──────────────────────────────────────────────────────────────

// The court runs on chain (ae-node src/court). These mirror the read routes in
// ae-node src/api/routes/court.ts. Times are unix seconds (block time); points
// are base-10 strings of base units (8 decimals).

export type CaseType = 'not_human' | 'duplicate_account';
export type CaseStatus =
  | 'arbitration'
  | 'jury_pending'
  | 'voting'
  | 'revealing'
  | 'verdict_pending'
  | 'withdrawn'
  | 'dismissed'
  | 'settled';
/** guilty = found not human; innocent = found human. */
export type Verdict = 'guilty' | 'innocent' | null;

export interface CourtCase {
  id: string;
  type: CaseType;
  challengerId: string;
  defendantId: string;
  /** The earlier account of a duplicate_account case, else null. */
  counterpartId: string | null;
  challengerStake: string;
  challengerStakePercent: number;
  status: CaseStatus;
  /** 1, or 2 after an appeal. */
  round: number;
  filedAt: number;
  filedHeight: number;
  arbitrationDeadline: number;
  trialDemanded: boolean;
  jurySeedHeight: number | null;
  seatedAt: number | null;
  commitDeadline: number | null;
  revealDeadline: number | null;
  firstVerdict: Verdict;
  firstVerdictAt: number | null;
  appealDeadline: number | null;
  appealedBy: string | null;
  appealStake: string;
  appealStakePercent: number;
  finalVerdict: Verdict;
  outcome: string | null;
  outcomeReason: string | null;
  closedAt: number | null;
  closedHeight: number | null;
}

export interface CourtArgument {
  id: string;
  caseId: string;
  seq: number;
  submitterId: string;
  role: 'challenger' | 'defendant';
  text: string;
  /** Files stay with their owner; the chain keeps each file's SHA-256. */
  attachments: Array<{ name: string; hash: string }>;
  offers: Array<'call' | 'in_person'>;
  createdAt: number;
  height: number;
}

export interface CourtJurySeat {
  round: number;
  seat: number;
  jurorAccountId: string;
  minerId: string;
  stake: string;
  seatedAt: number;
  committed: boolean;
  revealed: boolean;
  commitment: string | null;
  vote: 'human' | 'not_human' | null;
}

export interface CourtCaseDetail {
  case: CourtCase & {
    /** What the challenger would stake to appeal now, or null when they have nothing to appeal or cannot cover it. */
    challengerAppealStake: string | null;
  };
  arguments: CourtArgument[];
  /** Seats of every round (round 2 is the appeal jury). */
  jury: CourtJurySeat[];
  heldVoucherStakes: Array<{ vouchId: string; accountId: string; amount: string }>;
  /** Per-juror settlement records once the case is settled. */
  jurorResults: Array<{ round: number; juror_account_id: string; no_show: number; matched_final: number; paid: string }>;
}

/** A seat this account holds on an open case (its current round). */
export interface JuryAssignment {
  caseId: string;
  round: number;
  seat: number;
  stake: string;
  status: CaseStatus;
  caseType: CaseType;
  defendantId: string;
  commitDeadline: number | null;
  revealDeadline: number | null;
  committed: boolean;
  revealed: boolean;
}

/** A case this account is a party to, with its part in it. */
export interface MyCourtCase extends CourtCase {
  role: 'challenger' | 'defendant' | 'counterpart';
}

// ─── Miners / Vouches ──────────────────────────────────────────────────

export interface MinerStatus {
  isMiner: boolean;
  miner?: {
    accountId: string;
    tier: number;
    stake: string;            // bigint base-10
    accuracy: number | null;
    casesHeard: number;
    registeredAt: number;
  };
}

export interface Vouch {
  id: string;
  voucherId: string;
  voucheeId: string;
  stakeAmount: string;        // bigint base-10
  status: string;             // 'active' | 'burned' | 'released'
  createdAt: number;
  releasedAt: number | null;
}

export interface VouchesForAccount {
  received: Vouch[];
  given: Vouch[];
}

// ─── Tags (durable goods + spaces) ─────────────────────────────────────

export interface Product {
  id: string;
  name: string;
  category: string;
  manufacturerId: string;
  createdBy: string;
  isActive: boolean;
  createdAt: number;
}

export interface Space {
  id: string;
  name: string;
  type: string;
  parentId: string | null;
  entityId: string | null;
  collectionRate: number;
  isActive: boolean;
  createdAt: number;
}
