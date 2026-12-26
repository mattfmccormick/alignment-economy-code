// Wallet-side shapes for the API responses the wallet consumes. These mirror
// the ae-node serializers: camelCase fields, with bigint balances serialized as
// base-unit strings (formatting helpers accept string | bigint | number).
//
// Part of the D5 burn-down: replacing `any` in the API client with real types,
// starting with the account (the money-critical entity most pages read).

/** A bare acknowledgement returned by mutation routes that carry no payload. */
export interface SuccessResponse {
  success: boolean;
}

/** The percent-human score breakdown (ae-node's `ScoreBreakdown`). */
export interface ScoreBreakdownData {
  totalScore: number;
  breakdown: { tierA: number; tierB: number; tierC: number };
  evidenceDetails: Array<{ typeId: string; value: number }>;
  decayApplied: boolean;
  nextDecayDate: number | null;
}

export interface AccountData {
  id: string;
  type: string;
  publicKey: string;
  earnedBalance: string;
  activeBalance: string;
  supportiveBalance: string;
  ambientBalance: string;
  lockedBalance: string;
  percentHuman: number;
  joinedDay: number;
  isActive: boolean;
  /** Frozen by an open court case against this account: earned points cannot leave. */
  isEscrowed: boolean;
  protectionWindowEnd: number | null;
  createdAt: number;
}

/**
 * What `GET /accounts/:id` returns: the serialized account plus the derived
 * route computes on the fly. `POST /accounts` returns the plain `AccountData` only for an account that already exists.
 * route computes on the fly. `createAccount` returns the plain `AccountData`.
 */
export interface AccountDetail extends AccountData {
  percentOfEconomy: number;
}

/**
 * A settled transaction as returned by `GET /accounts/:id/transactions`
 * (ae-node's `rowToTransaction`). CamelCase; amounts are base-unit strings.
 * Note: this is the transaction record, distinct from the snake_case
 * `transaction_log` audit rows the ledger endpoint returns.
 */
export interface TransactionData {
  id: string;
  from: string;
  to: string;
  amount: string;
  fee: string;
  netAmount: string;
  pointType: string;
  isInPerson: boolean;
  recipientIsHuman: boolean;
  memo: string;
  // Never returned: the API strips both signatures (see ae-node public-tx.ts).
  signature?: string;
  receiverSignature?: string | null;
  timestamp: number;
  blockNumber: number | null;
}

// ─── Court ───────────────────────────────────────────────────────────────

// The court runs on chain (ae-node/src/court). These mirror the court routes'
// reads of the chain tables (ae-node/src/api/routes/court.ts).

export type CourtCaseStatus =
  | 'arbitration'
  | 'jury_pending'
  | 'voting'
  | 'revealing'
  | 'verdict_pending'
  | 'withdrawn'
  | 'dismissed'
  | 'settled';

export type CourtVerdict = 'guilty' | 'innocent';

/** A case on chain. Times are unix seconds; stakes are base-unit strings. */
export interface CourtCaseData {
  id: string;
  type: 'not_human' | 'duplicate_account';
  challengerId: string;
  defendantId: string;
  counterpartId: string | null;
  challengerStake: string;
  challengerStakePercent: number;
  /** Case detail only: what the challenger would stake to appeal now (base units), or null. */
  challengerAppealStake?: string | null;
  status: CourtCaseStatus;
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
  firstVerdict: CourtVerdict | null;
  firstVerdictAt: number | null;
  appealDeadline: number | null;
  appealedBy: string | null;
  appealStake: string;
  appealStakePercent: number;
  finalVerdict: CourtVerdict | null;
  outcome: string | null;
  outcomeReason: string | null;
  closedAt: number | null;
  closedHeight: number | null;
}

/** A case in the "my cases" list, with the viewer's part in it. */
export interface MyCaseData extends CourtCaseData {
  role: 'challenger' | 'defendant' | 'counterpart';
}

/** A seat on a case's jury. The vote stays sealed (null) until the juror reveals it. */
export interface JurorData {
  round: number;
  seat: number;
  jurorAccountId: string;
  minerId: string;
  stake: string;
  seatedAt: number;
  committed: boolean;
  revealed: boolean;
  /** The sealed vote's hash (public); null until the juror votes. */
  commitment: string | null;
  vote: 'human' | 'not_human' | null;
}

/** An entry in a case's append-only argument log. */
export interface CaseArgumentData {
  id: string;
  caseId: string;
  seq: number;
  submitterId: string;
  role: 'challenger' | 'defendant';
  text: string;
  /** Files backing the post: name + SHA-256. The file stays with its owner. */
  attachments: CaseAttachment[];
  /** Other ways the poster offers to prove themselves. */
  offers: CaseOffer[];
  createdAt: number;
  height: number;
}

/** GET /court/cases/:id */
export interface CaseDetailData {
  case: CourtCaseData;
  arguments: CaseArgumentData[];
  jury: JurorData[];
}

/** What a court route answers: the operation is queued and takes effect in a coming block. */
export interface CourtOpReceipt {
  status: 'pending';
  type: string;
  caseId: string;
  argumentId?: string;
}

export interface CaseAttachment {
  name: string;
  hash: string;
}

export type CaseOffer = 'call' | 'in_person';

/**
 * An account-search hit from `GET /contacts/search/accounts`. Snake_case —
 * the route returns raw DB columns.
 */
export interface AccountSearchResult {
  id: string;
  public_key: string;
  type: string;
  percent_human: number;
  earned_balance: string;
  is_active: number;
}

/**
 * A recurring-transfer row from `GET /recurring/:accountId`. Snake_case — the
 * route returns raw joined DB columns (`SELECT r.*, a.public_key …`).
 */
/** A recurring transfer on the chain: the network makes the payments by itself (ae-node core/standing-order.ts). */
export interface StandingOrder {
  id: string;
  from: string;
  to: string;
  /** A set amount, all daily points as they arrive, or the daily points left at the end of the day. */
  kind: 'amount' | 'all' | 'rest';
  pointType: 'active' | 'earned';
  /** Base units, for kind "amount" only. */
  amount: string | null;
  /** See schedule.ts. */
  schedule: string;
  createdAt: number;
  updatedAt: number;
  /** The chain's day it last came due, and 'paid' or why not. The result is null again after a change. */
  lastDay: number | null;
  lastResult: string | null;
}

export interface StandingOrderSet {
  type: 'standing_order_set';
  accountId: string;
  /** Null sets up a new one. */
  orderId: string | null;
  to: string;
  kind: StandingOrder['kind'];
  pointType: StandingOrder['pointType'];
  amount: string | null;
  schedule: string;
  timestamp: number;
}

export interface StandingOrderCancel {
  type: 'standing_order_cancel';
  accountId: string;
  orderId: string;
  timestamp: number;
}

export type StandingOperation = (StandingOrderSet | StandingOrderCancel) & { signature: string };

export interface StandingOrders {
  orders: StandingOrder[];
  /** Signed and waiting for a block. `newId` is the id a new order will have, so it can be stopped before it starts. */
  pending: Array<(StandingOrderSet & { newId?: string }) | StandingOrderCancel>;
  /** When the newest change the chain applied was signed. */
  lastChangeAt: number | null;
  currentDay: number;
  /** Whether the other computers have the update this needs: 'blocked' when too few do. */
  network: { state: 'open' | 'waiting' | 'blocked'; computers: number; outdated: number };
}

export interface RecurringTransferData {
  id: string;
  from_id: string;
  to_id: string;
  amount: string | number;
  point_type: string;
  schedule: string;
  is_active: number;
  created_at: number;
  to_public_key?: string;
  /**
   * Day this transfer last fired, or null if never. The wallet claims the
   * current day here BEFORE sending, so a reload mid-send — or a second device
   * opening the app the same morning — cannot pay the same person twice.
   */
  last_executed_day?: number | null;
}

// ─── Tagging (durable goods & spaces) ─────────────────────────────────────

/** A durable-good product (camelCase; mapped from DB rows by the route). */
export interface ProductData {
  id: string;
  name: string;
  category: string;
  manufacturerId: string | null;
  createdBy: string;
  isActive: boolean;
  createdAt: number;
}

/** A physical space. */
export interface SpaceData {
  id: string;
  name: string;
  type: string;
  parentId: string | null;
  entityId: string | null;
  collectionRate: number;
  isActive: boolean;
  createdAt: number;
}

/** A submitted supportive tag (durable-good minutes). Points as a string. */
export interface SupportiveTagData {
  id: string;
  accountId: string;
  day: number;
  productId: string;
  minutesUsed: number;
  pointsAllocated: string;
  status: string;
}

/** A submitted ambient tag (space-occupancy minutes). Points as a string. */
export interface AmbientTagData {
  id: string;
  accountId: string;
  day: number;
  spaceId: string;
  minutesOccupied: number;
  pointsAllocated: string;
  status: string;
}

/** A verification-panel summary (ae-node's `VerificationPanel`). */
export interface PanelSummary {
  id: string;
  accountId: string;
  /**
   * withdrawn: the applicant took it back. expired: its deadline passed first.
   * refused: scores came in, but a file in it had already verified another
   * account, so it closed without changing percentHuman.
   */
  status: 'pending' | 'in_progress' | 'complete' | 'withdrawn' | 'expired' | 'refused';
  createdAt: number;
  completedAt: number | null;
  medianScore: number | null;
  /** When miners can no longer score it (unix seconds). Older nodes omit it. */
  deadline?: number | null;
  /** sha256 of each evidence file the request committed to, on chain. */
  evidenceHashes?: string[];
  /** The node holding those files. */
  evidenceHost?: string | null;
}

/** One verification photo or video the signed-in account has on its node. */
export interface EvidenceFile {
  hash: string;
  mimeType: string;
  sizeBytes: number;
  /** null while it is waiting to be sent with a review request. */
  panelId: string | null;
  createdAt: number;
}

export interface EvidenceHostStatus {
  /** false when the node cannot take uploads yet (no public address set). */
  ready: boolean;
  url: string | null;
  localOnly?: boolean;
  code?: string;
  message?: string;
}

export interface EvidenceLimits {
  maxFileBytes: number;
  maxApplicationBytes: number;
  maxFiles: number;
  mediaTypes: string[];
}

export interface MyEvidence {
  files: EvidenceFile[];
  host: EvidenceHostStatus;
  limits: EvidenceLimits;
}

/** A miner's note about a live verification call, usually a meeting link. */
export interface CallMessage {
  id: string;
  panelId: string;
  fromId: string;
  toId: string;
  text: string;
  createdAt: number;
}

// ─── Vouching ────────────────────────────────────────────────────────────

/** A vouch (WP v2: percentage-based). API stringifies the bigint stake. */
export interface VouchData {
  id: string;
  voucherId: string;
  vouchedId: string;
  stakeAmount: string;
  stakedPercentage: number;
  isActive: boolean;
  createdAt: number;
  withdrawnAt: number | null;
}

/** A pending vouch request between two accounts. */
export interface VouchRequestData {
  id: string;
  fromId: string;
  toId: string;
  status: 'pending' | 'accepted' | 'declined';
  message: string;
  createdAt: number;
  respondedAt: number | null;
}

// ─── Miners & network ────────────────────────────────────────────────────

/** A miner record (ae-node's `Miner`). */
export interface MinerData {
  id: string;
  accountId: string;
  tier: 1 | 2;
  isActive: boolean;
  registeredAt: number;
  deactivatedAt: number | null;
}

/** `GET /miners/status/:id`: whether the account is a miner, and the record. */
export interface MinerStatus {
  isMiner: boolean;
  /** null (or left out) when the account is not a miner. */
  miner?: MinerData | null;
}

/**
 * A contacts-list row from `GET /contacts/:ownerId`. This one is snake_case —
 * the route returns raw joined DB columns (`SELECT c.*, a.public_key, …`)
 * rather than a camelCase serializer, so consumers must map it.
 */
export interface ContactData {
  id: string;
  owner_id: string;
  contact_account_id: string;
  nickname: string;
  is_favorite: number;
  created_at: number;
  public_key: string;
  percent_human: number;
  account_type: string;
}

/** `GET /network/status`: network-wide counters (bigint pools as strings). */
export interface NetworkStatus {
  currentDay: number;
  blockHeight: number;
  participantCount: number;
  minerCount: number;
  totalEarnedPool: string;
  targetTotal: string;
  transactionsToday: number;
  feePoolBalance: string;
  /** Missing on a node older than December 2026. */
  chain?: ChainProgress;
}

/** Whether blocks are being made (ae-node api/chain-progress.ts). */
export interface ChainProgress {
  state: 'running' | 'starting' | 'catching-up' | 'paused' | 'cut-off' | 'halted';
  secondsSinceBlock: number | null;
  validatorsPresent: number | null;
  validatorsNeeded: number | null;
  validatorsTotal: number | null;
}

/** A row from GET /network/blocks (snake_case, straight from the table). */
export interface BlockSummary {
  number: number;
  day: number;
  timestamp: number;
  hash: string;
  transaction_count: number;
}

/** A non-transfer operation a block carried (GET /network/blocks/:n/contents). */
export interface BlockOperation {
  // Tags are never listed (they say where someone was); see BlockContents.tagActivity.
  kind: 'account' | 'vouch' | 'miner' | 'verification' | 'validator';
  type: string;
  accountId: string | null;
}

export interface BlockContents {
  number: number;
  day: number;
  timestamp: number;
  hash: string;
  previousHash: string;
  stateRoot: string | null;
  transactionCount: number;
  transactions: TransactionData[];
  operations: BlockOperation[];
  /** How many tagging operations the block carried, by kind. Older nodes omit it. */
  tagActivity?: {
    productRegistrations: number;
    spaceRegistrations: number;
    supportiveSubmissions: number;
    ambientSubmissions: number;
  };
}

// One point on the "share of the economy" line chart: the account's percent of
// the total economy at the close of a given protocol day.
export interface SharePoint {
  day: number;
  date: string; // YYYY-MM-DD (UTC)
  percentOfEconomy: number;
}

// One day of an account's earned points, like a line on a bank statement.
// Amounts are base-unit strings; `changes` always add up to end - start.
export interface BalanceDay {
  day: number;
  date: string; // YYYY-MM-DD (UTC)
  start: string;
  end: string;
  changes: Array<{ type: string; amount: string }>;
}
