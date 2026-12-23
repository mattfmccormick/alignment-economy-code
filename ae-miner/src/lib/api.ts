import { randomNonce, signRequest } from './request-signing';
import type { ChainDomain, SeatConsent } from './crypto';
import type { ComputerStatus } from './computer';
import type { ChainProgress } from './chain';
import { computeVoteCommitment, deriveVoteSalt, signCourtOp, type JuryVote, type UnsignedCourtOp } from './court-ops';
import type { Check, Flag, FlagDetail, FlagStatus, HumanAccount, HumanOp, HumanStatus, LeakReport } from './human-ops';
import {
  EVIDENCE_FETCH_TIMEOUT_MS,
  EVIDENCE_MAX_FILE_BYTES,
  readBodyWithLimit,
  safeEvidenceHost,
} from './evidence-host';
import {
  buildAccountRegistration,
  DEFAULT_REGISTRATION_POW_BITS,
  deriveAccountId,
  type AccountRegistration,
  type AccountType,
  type RegistrationStage,
} from './registration';

// Resolution order (mirrors src/lib/websocket.ts):
//   1. VITE_API_URL — explicit override, wins everywhere.
//   2. file:// origin (packaged Electron) — the miner's bundled ae-node on
//      3001 (the wallet's bundled node uses 3000; both installed = two
//      independent nodes, no port collision).
//   3. Browser dev — same-origin '/api/v1' so Vite's proxy forwards to the
//      dev node on 3000. (Hardcoding 3001 here made every dev API call
//      connection-refused and left the proxy config dead.)
const API_URL =
  import.meta.env.VITE_API_URL ||
  (window.location.protocol === 'file:' ? 'http://localhost:3001/api/v1' : '/api/v1');

export interface ApiResponse<T = unknown> {
  success: boolean;
  data: T;
  error?: { code: string; message: string; details?: unknown };
  meta?: { timestamp: number };
}

/** Thrown on any non-2xx answer. `code` is the node's error code when it sent one. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  /** The node's error object, when it sent one (e.g. { code, message, pending }). */
  readonly error: Record<string, unknown> | undefined;
  constructor(message: string, status: number, code: string | undefined, error?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.error = error;
  }
}

/**
 * What to show a person when a call fails: the node's own sentence when it
 * sent one ("fewer than 3 miners could sit on a jury..."), not the raw
 * "API POST /court/challenges failed (400): {...}" the error carries for logs.
 */
export function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    const said = e.error?.message;
    return typeof said === 'string' && said.trim() !== '' ? said : fallback;
  }
  if (e instanceof TypeError) return 'Could not reach the node. Check it is running and try again.';
  return e instanceof Error && e.message ? e.message : fallback;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  try {
    const out = await fetchJson<T>(method, path, body, extraHeaders);
    if (method === 'GET' && path === '/status') watchStatus((out as { data?: unknown }).data);
    return out;
  } catch (err) {
    if (err instanceof ApiError) {
      const message = typeof err.error?.message === 'string' ? err.error.message : undefined;
      if (isSignatureRefused({ code: err.code, message })) resetNetworkId();
    }
    throw err;
  }
}

async function fetchJson<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const opts: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) },
  };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(`${API_URL}${path}`, opts);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let code: string | undefined;
    let error: Record<string, unknown> | undefined;
    try {
      error = (JSON.parse(text) as { error?: Record<string, unknown> }).error;
      code = typeof error?.code === 'string' ? error.code : undefined;
    } catch { /* not JSON */ }
    throw new ApiError(`API ${method} ${path} failed (${res.status}): ${text}`, res.status, code, error);
  }
  const json = await res.json();
  // Some routes return the standard { success, data } envelope; others return
  // the payload directly. Wrap the bare ones so every callsite can `.success`
  // and `.data` without per-route casing.
  if (json && typeof json === 'object' && typeof (json as { success?: unknown }).success === 'boolean') {
    return json as T;
  }
  return { success: true, data: json } as T;
}

// --- Signed requests (ae-request-v3) ---
//
// Every auth-gated route needs a signature over the network id, the genesis
// hash, the method,
// the path, the account, the time, a single-use nonce and the payload (see
// request-signing.ts). Pages hand the wallet and the payload to an api.*
// method; signedRequest builds and signs the envelope.

/** Anything that can sign: the loaded miner wallet satisfies this. */
export interface Signer {
  accountId: string;
  privateKey: string;
}

// The node's network id, read from GET /status and folded into every
// signature. A failed read is not cached.
//
// When the cache is dropped (December 2026, second pass): a node can be moved
// to another network, or restarted on a fresh chain with the same name (a new
// genesis block). Before, only an AUTH_INVALID answer reset the cache, and
// ops signed over a chain domain never get that answer, so after a fresh
// genesis every score, sign-up and court step was refused until the app
// restarted. Now the cache is dropped when any /status answer names another
// network or genesis block, when the node refuses any signature, and in any
// case once it is CHAIN_CACHE_MS old.
let networkIdPromise: Promise<string> | null = null;
let networkIdAt = 0;
let cachedNetworkId: string | null = null;

/** How long the network id and chain are trusted before /status is read again. */
const CHAIN_CACHE_MS = 60_000;

/** The codes a node answers with when a signature does not verify. */
const SIGNATURE_REFUSED_CODES = new Set(['AUTH_INVALID', 'INVALID_SIGNATURE', 'INVALID_OP_SIGNATURE', 'INVALID_COUNTERSIGNATURE']);

/** Did the node refuse a signature? One cause is a cached chain that is out of date. */
export function isSignatureRefused(error: { code?: string; message?: string } | undefined): boolean {
  if (!error) return false;
  return SIGNATURE_REFUSED_CODES.has(error.code ?? '') || /signature does not verify/i.test(error.message ?? '');
}

// A /status answer that names another network or genesis block drops the
// cached chain, so the next signature uses the node's current one.
function watchStatus(data: unknown): void {
  const d = data as { networkId?: unknown; genesisHash?: unknown } | undefined;
  const networkId = typeof d?.networkId === 'string' ? d.networkId : null;
  const genesisHash = typeof d?.genesisHash === 'string' ? d.genesisHash : null;
  const idMoved = networkId !== null && cachedNetworkId !== null && networkId !== cachedNetworkId;
  const chainMoved =
    cachedDomain !== null &&
    ((networkId !== null && networkId !== cachedDomain.networkId) ||
      (genesisHash !== null && genesisHash !== cachedDomain.genesisHash));
  if (idMoved || chainMoved) resetNetworkId();
}

export function getNetworkId(): Promise<string> {
  if (networkIdPromise && Date.now() - networkIdAt > CHAIN_CACHE_MS) networkIdPromise = null;
  if (!networkIdPromise) {
    networkIdAt = Date.now();
    const p: Promise<string> = request<{ networkId?: string }>('GET', '/status').then((res) => {
      // request() wraps the bare /status JSON as { success, data }.
      const id = (res as unknown as { data?: { networkId?: string } }).data?.networkId;
      if (typeof id !== 'string' || id.length === 0) {
        if (networkIdPromise === p) networkIdPromise = null;
        throw new Error('Could not read the network id from the node');
      }
      if (networkIdPromise === p) cachedNetworkId = id;
      return id;
    }, (err) => {
      if (networkIdPromise === p) networkIdPromise = null;
      throw err;
    });
    networkIdPromise = p;
  }
  return networkIdPromise;
}

/** Forget the cached network id and chain (the node may have switched networks or chains). */
export function resetNetworkId(): void {
  networkIdPromise = null;
  chainDomainPromise = null;
  cachedNetworkId = null;
  cachedDomain = null;
}

// The chain this node is on: its network id and genesis block hash, from GET
// /status. Every operation that rides a block (miner sign-up, review scores)
// is signed over both (crypto.ts ChainDomain), so an op signed for one chain
// is worthless on another. Cached like the id.
let chainDomainPromise: Promise<ChainDomain> | null = null;
let chainDomainAt = 0;
let cachedDomain: ChainDomain | null = null;

export function getChainDomain(): Promise<ChainDomain> {
  if (chainDomainPromise && Date.now() - chainDomainAt > CHAIN_CACHE_MS) chainDomainPromise = null;
  if (!chainDomainPromise) {
    chainDomainAt = Date.now();
    const p: Promise<ChainDomain> = request<{ networkId?: string; genesisHash?: string }>('GET', '/status').then((res) => {
      const data = (res as unknown as { data?: { networkId?: string; genesisHash?: string } }).data;
      const networkId = data?.networkId;
      const genesisHash = data?.genesisHash;
      if (typeof networkId !== 'string' || !networkId || typeof genesisHash !== 'string' || !genesisHash) {
        if (chainDomainPromise === p) chainDomainPromise = null;
        throw new Error('Could not read which chain this node is on');
      }
      const domain = { networkId, genesisHash };
      if (chainDomainPromise === p) cachedDomain = domain;
      return domain;
    }, (err) => {
      if (chainDomainPromise === p) chainDomainPromise = null;
      throw err;
    });
    chainDomainPromise = p;
  }
  return chainDomainPromise;
}

// The path the node sees: always rooted at /api/v1, normalised the way fetch()
// will send it.
function signedPathFor(path: string): string {
  const u = new URL('/api/v1' + path, 'http://localhost');
  return u.pathname + u.search;
}

function sendSigned<T>(method: string, path: string, signer: Signer, payload: object, domain: ChainDomain): Promise<T> {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomNonce();
  const signature = signRequest(
    { ...domain, method, path: signedPathFor(path), accountId: signer.accountId, timestamp, nonce, payload },
    signer.privateKey,
  );
  if (method === 'GET') {
    return request<T>(method, path, undefined, {
      'X-AE-Account': signer.accountId,
      'X-AE-Timestamp': String(timestamp),
      'X-AE-Nonce': nonce,
      'X-AE-Signature': signature,
    });
  }
  return request<T>(method, path, { accountId: signer.accountId, timestamp, nonce, signature, payload });
}

/**
 * Sign and send one request. If the node rejects the signature, check whether
 * its chain changed (the desktop app can switch from solo to a real network)
 * and, if so, sign once more for the new chain.
 */
export async function signedRequest<T>(method: string, path: string, signer: Signer, payload: object = {}): Promise<T> {
  const domain = await getChainDomain();
  try {
    return await sendSigned<T>(method, path, signer, payload, domain);
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== 'AUTH_INVALID') throw err;
    resetNetworkId();
    const fresh = await getChainDomain().catch(() => domain);
    if (fresh.networkId === domain.networkId && fresh.genesisHash === domain.genesisHash) throw err;
    return sendSigned<T>(method, path, signer, payload, fresh);
  }
}

// --- Type definitions ---

export interface MinerStatus {
  isMiner: boolean;
  // Backend sends the Miner row camelCase; registeredAt is unix SECONDS.
  // (This was once declared snake_case, which silently rendered every miner
  // as "Inactive / Registered --" — the shape is now pinned by ae-node's
  // api-shape-contract.test.ts.)
  miner: {
    id: string;
    accountId: string;
    tier: number;
    isActive: boolean;
    registeredAt: number;
    deactivatedAt: number | null;
  } | null;
}

/** One saved contact, as GET /contacts/:ownerId returns it (snake_case rows). */
export interface ContactRow {
  id: string;
  contact_account_id: string;
  nickname: string;
  is_favorite: number;
}

/** One row of GET /accounts (the All Accounts page). Balances are base-unit strings. */
export interface AccountListRow {
  id: string;
  type: string;
  percentHuman: number;
  /** False once a court verdict closed it. */
  isActive: boolean;
  createdAt: number;
  earnedBalance: string;
  lockedBalance: string;
  isMiner: boolean;
  minerTier: 1 | 2 | null;
  /** Has a computer enrolled to keep the record. */
  hasComputer: boolean;
  /** A court case is open against it. */
  onTrial: boolean;
}

export type AccountListSort = 'joined' | 'human' | 'earned';
export type AccountListFilter = 'all' | 'verified' | 'partly' | 'unverified' | 'miners' | 'closed';

export interface AccountListQuery {
  sort?: AccountListSort;
  order?: 'asc' | 'desc';
  filter?: AccountListFilter;
  /** The start of an account ID. */
  q?: string;
  page?: number;
  limit?: number;
}

// --- Life-fingerprint reports (GET /insights/..., ae-node/src/insights/) ---
//
// Read-only reports a miner uses to decide whether to look closer at an
// account. Points are base-unit strings; shares run from 0 to 1. Every report
// is computed from the chain as of the newest block (asOf).

export type InsightDays = 30 | 90 | 180;

export interface InsightAsOf {
  height: number;
  timestamp: number;
  days: InsightDays;
  from: number;
  to: number;
}

export interface InsightAccount {
  id: string;
  type: string;
  percentHuman: number;
  isActive: boolean;
  createdAt: number;
  isMiner: boolean;
}

export interface InsightReview {
  accountId: string;
  panelId: string;
  score: number;
  scoredAt: number;
}

/** A court case that names the account (flags join this list later). */
export interface InsightFlag {
  kind: 'court_case';
  id: string;
  caseType: string;
  role: 'defendant' | 'counterpart';
  status: string;
  outcome: string | null;
  filedAt: number;
  open: boolean;
}

export interface AccountInsights {
  account: InsightAccount;
  asOf: InsightAsOf;
  ageDays: number;
  activeDays: number;
  lastActivityAt: number | null;
  sent: { count: number; amount: string; daily: string };
  received: { count: number; amount: string };
  uniqueRecipients: number;
  uniqueSenders: number;
  top1RecipientShare: number | null;
  top5RecipientShare: number | null;
  topRecipientId: string | null;
  reciprocalShare: number | null;
  daysAllDailyToOne: number;
  daysAllDailyToOneRecipientId: string | null;
  standingOrders: { paying: number; receiving: number };
  standingPayments: { sent: number; received: number };
  inPersonCount: number;
  inPersonCounterparties: number;
  humanTagsReceived: number;
  uniqueTaggers: number;
  humanTagsGiven: number;
  timedSends: number;
  /** Payments they signed, per hour of the week in UTC; index 0 is Sunday 00:00. */
  hourOfWeek: number[];
  sendTimeSpreadMinutes: number | null;
  shareWithin10MinOfMint: number | null;
  unusedDailyShare: number | null;
  distinctSpaces: number;
  topSpaceShare: number | null;
  cities: number;
  panels: number;
  reviewers: InsightReview[];
  vouchesReceived: number;
  vouchesGiven: number;
  flags: InsightFlag[];
}

export interface InsightOverlap {
  count: number;
  overlapRatio: number | null;
  aCount: number;
  bCount: number;
  top: Array<{ accountId: string; a: string; b: string }>;
}

export interface PairInsights {
  a: InsightAccount;
  b: InsightAccount;
  asOf: InsightAsOf;
  aToB: { count: number; amount: string };
  bToA: { count: number; amount: string };
  shareOfOutflow: { a: number | null; b: number | null };
  sharedRecipients: InsightOverlap;
  sharedSenders: InsightOverlap;
  sharedReviewers: string[];
  sharedVouchers: string[];
  vouchEachOther: boolean;
  sharedEvidenceFile: number;
  sharedSpaces: number;
  sameSpaceSameDay: number;
  createdGapSeconds: number;
  timedSends: { a: number; b: number };
  hourOfWeekCorrelation: number | null;
  nearSimultaneous: number;
  expectedNearSimultaneous: number;
  seenApart: number;
  seenTogether: number;
}

export interface RingFeeder {
  accountId: string;
  createdAt: number;
  ageDays: number;
  percentHuman: number;
  recipients: number;
  reviewers: string[];
  dailySpent: string;
  sentToCollector: string;
  shareToCollector: number;
}

export interface RingInsights {
  collector: InsightAccount;
  asOf: InsightAsOf;
  inflow: { count: number; amount: string };
  feeders: RingFeeder[];
  feederCount: number;
  feederShareOfInflow: number | null;
  feedersShareReviewer: Array<{ accountId: string; feeders: number }>;
  feedersCreatedWithinHours: number | null;
}

export type LeadSignalName =
  | 'directTransfer'
  | 'sharedRecipients'
  | 'sharedReviewers'
  | 'createdClose'
  | 'vouchEachOther'
  | 'sharedVouchers'
  | 'sharedEvidenceFile'
  | 'sameSpaceSameDay'
  | 'nearSimultaneous'
  | 'sameWeeklyPattern'
  | 'seenTogether';

export interface LeadSignal {
  signal: LeadSignalName;
  value: number;
  ratio?: number;
  expected?: number;
}

export interface PairLead {
  a: string;
  b: string;
  signals: LeadSignal[];
  signalCount: number;
  seenApart: number;
}

export interface RingLead {
  collectorId: string;
  feederCount: number;
  feederIds: string[];
}

export interface InsightLeads {
  asOf: InsightAsOf;
  pairs: PairLead[];
  pairLeadCount: number;
  rings: RingLead[];
  looked: { candidatePairs: number; popularRecipients: number; truncated: boolean };
}

export interface Account {
  id: string;
  type: string;
  publicKey?: string;
  percentHuman: number;
  isEscrowed?: boolean;
  // GET /accounts/:id returns FLAT balance fields (base-unit strings), not a
  // nested `balances` object. The Dashboard/Income screens previously read
  // `account.balances.active`, which is undefined here and crashed the page.
  activeBalance: string;
  supportiveBalance: string;
  ambientBalance: string;
  earnedBalance: string;
  lockedBalance: string;
  created_at?: string;
}

// GET /network/status. Field names are pinned by ae-node's
// api-shape-contract.test.ts; this once declared activeMinerCount / totalMiners
// / feePool, none of which the node sends, so those cells always read "--".
export interface NetworkStatus {
  participantCount: number;
  blockHeight: number;
  currentDay: number;
  minerCount: number;
  feePoolBalance?: string;
  transactionsToday?: number;
  /** Missing on a node older than December 2026. */
  chain?: ChainProgress;
}

// The /evidence/score route returns `score` as the full breakdown object (not
// a bare number). Rendering `score` directly crashes React ("objects are not
// valid as a child") — read `score.totalScore`.
export interface ScoreBreakdown {
  totalScore: number;
  breakdown: { tierA: number; tierB: number; tierC: number };
  evidenceDetails?: Array<{ typeId: string; value: number }>;
  decayApplied?: boolean;
  nextDecayDate?: number | null;
}
export interface EvidenceScore {
  score: ScoreBreakdown;
  vouchCount: number;
}

export interface HealthCheck {
  status: string;
  timestamp: number;
}

// One row of the transaction_log audit trail (every balance change).
export interface LedgerEntry {
  id: string;
  account_id: string;
  change_type: string;   // tx_receive, fee_distribution, bounty, mint, burn_*, vouch_*, etc.
  point_type: string;
  amount: string;        // bigint serialized as string (base units)
  balance_before: string;
  balance_after: string;
  reference_id: string;
  timestamp: number;     // unix seconds
}

// A miner's verification-queue row (one applicant panel assigned to them).
export interface PanelAssignment {
  panelId: string;
  applicantAccountId: string;
  /**
   * withdrawn: the applicant took it back. expired: its deadline passed first.
   * refused: scores came in, but a file in it had already verified another
   * account, so it closed without changing anyone's percentHuman.
   */
  panelStatus: 'pending' | 'in_progress' | 'complete' | 'withdrawn' | 'expired' | 'refused';
  panelCreatedAt: number;
  panelCompletedAt: number | null;
  medianScore: number | null;
  assignedAt: number;
  deadline: number;
  myReviewSubmitted: boolean;
  missed: boolean;
}

// Full detail for one verification panel (evidence + prior reviews + live score).
export interface PanelDetail {
  panel: {
    id: string;
    accountId: string;
    status: string;
    createdAt: number;
    completedAt: number | null;
    medianScore: number | null;
    /** Scores after this (unix seconds) do not count. Older nodes omit it. */
    deadline?: number | null;
    /** sha256 of each photo or video the applicant committed to, on chain. */
    evidenceHashes?: string[];
    /** The node holding those files, where they are fetched from. */
    evidenceHost?: string | null;
  };
  evidence: Array<{ id: string; evidenceTypeId: string; evidenceHash: string; submittedAt: number }>;
  reviews: Array<{ id: string; minerId: string; score: number; submittedAt: number }>;
  assignedMiners: Array<{ miner_id: string; completed: number; missed: number }>;
  liveScore: { totalScore: number; breakdown: { tierA: number; tierB: number; tierC: number } };
}

// A miner's note to an applicant about a live call (usually a meeting link).
export interface CallMessage {
  id: string;
  panelId: string;
  fromId: string;
  toId: string;
  text: string;
  createdAt: number;
}

// Court. The court runs on chain (ae-node/src/court); these mirror the court
// routes' reads of the chain tables (ae-node/src/api/routes/court.ts).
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

/** Which cases the All Cases list shows. Open includes a case waiting on an appeal. */
export type CaseListStatus = 'all' | 'open' | 'closed';

export interface CaseListQuery {
  status?: CaseListStatus;
  page?: number;
  limit?: number;
}

/** GET /court/cases meta: the total for this status, the page, and the count of each status. */
export interface CaseListMeta {
  total: number;
  page: number;
  limit: number;
  counts: Record<CaseListStatus, number>;
}

export type CaseList = Omit<ApiResponse<CaseHeader[]>, 'meta'> & { meta: CaseListMeta };

/** A case on chain. Times are unix seconds; stakes are base-unit strings. */
export interface CaseHeader {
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

// One entry in a case's append-only argument log.
export interface CaseArgument {
  id: string;
  caseId: string;
  seq: number;
  submitterId: string;
  role: 'challenger' | 'defendant';
  text: string;
  // Files (name + SHA-256; the file stays with its owner) and offers to meet.
  attachments: Array<{ name: string; hash: string }>;
  offers: Array<'call' | 'in_person'>;
  createdAt: number;
  height: number;
}

/** A seat on a case's jury. The vote stays sealed (null) until the juror reveals it. */
export interface JurorRow {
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

/** GET /court/cases/:id */
export interface CaseDetailData {
  case: CaseHeader;
  arguments: CaseArgument[];
  jury: JurorRow[];
}

// A seat this miner holds on an open case (jury-duty queue row).
export interface JuryAssignment {
  caseId: string;
  round: number;
  seat: number;
  stake: string;
  status: CourtCaseStatus;
  caseType: 'not_human' | 'duplicate_account';
  defendantId: string;
  commitDeadline: number | null;
  revealDeadline: number | null;
  committed: boolean;
  revealed: boolean;
}

// A row in "my cases": the case plus the viewer's part in it.
export interface MyCase extends CaseHeader {
  role: 'challenger' | 'defendant' | 'counterpart';
}

/** What a court route answers: the operation is queued and takes effect in a coming block. */
export interface CourtOpReceipt {
  status: 'pending';
  type: string;
  caseId: string;
  argumentId?: string;
}

type CourtOpFields = UnsignedCourtOp extends infer T ? (T extends unknown ? Omit<T, 'accountId' | 'timestamp'> : never) : never;

/** Sign a court operation on this device and post it to the court route that takes it. */
export async function sendCourtOp(signer: Signer, path: string, fields: CourtOpFields): Promise<ApiResponse<CourtOpReceipt>> {
  const binding = await getChainDomain();
  const send = (domain: ChainDomain) =>
    signedRequest<ApiResponse<CourtOpReceipt>>('POST', path, signer, {
      op: signCourtOp({ ...fields, accountId: signer.accountId, timestamp: Math.floor(Date.now() / 1000) } as UnsignedCourtOp, signer.privateKey, domain),
    });
  try {
    return await send(binding);
  } catch (err) {
    const message = err instanceof ApiError && typeof err.error?.message === 'string' ? err.error.message : undefined;
    if (!(err instanceof ApiError) || !isSignatureRefused({ code: err.code, message })) throw err;
    // The refusal dropped the cached chain. If the node is on another chain
    // now (a fresh genesis), sign once more for that one.
    const fresh = await getChainDomain().catch(() => binding);
    if (fresh.networkId === binding.networkId && fresh.genesisHash === binding.genesisHash) throw err;
    return send(fresh);
  }
}

/** Seal a vote: the commitment hides it until reveal; the salt comes from this miner's key, so nothing needs storing. */
export async function sealVote(signer: Signer, caseId: string, round: number, vote: JuryVote): Promise<ApiResponse<CourtOpReceipt>> {
  const binding = await getChainDomain();
  const salt = deriveVoteSalt(signer.privateKey, binding, caseId, round);
  const commitment = computeVoteCommitment(binding, caseId, round, signer.accountId, vote, salt);
  return sendCourtOp(signer, `/court/cases/${caseId}/vote-commit`, { type: 'court_vote_commit', caseId, round, commitment });
}

/** Reveal a sealed vote. The node checks it matches the seal. */
export async function revealVote(signer: Signer, caseId: string, round: number, vote: JuryVote): Promise<ApiResponse<CourtOpReceipt>> {
  const binding = await getChainDomain();
  const salt = deriveVoteSalt(signer.privateKey, binding, caseId, round);
  return sendCourtOp(signer, `/court/cases/${caseId}/vote-reveal`, { type: 'court_vote_reveal', caseId, round, vote, salt });
}

// --- API functions ---

export type EvidenceFetchResult =
  | { ok: true; bytes: ArrayBuffer; mimeType: string }
  | { ok: false; reason: 'unreachable' | 'closed' | 'forbidden' | 'missing' | 'too_large' | 'error'; message: string };

/**
 * Fetch one evidence file of a panel from the node holding it, which is
 * usually NOT this miner's own node: the applicant's node, named on chain in
 * the panel's evidenceHost. The request is signed as this miner (same network
 * id, path from /api/v1), so that node can check on chain that the signer is
 * an active miner and the panel is still open. The caller checks the bytes'
 * sha256 against the on-chain commitment; this function only fetches.
 */
export async function fetchEvidenceFile(
  host: string,
  panelId: string,
  hash: string,
  signer: Signer,
  opts: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<EvidenceFetchResult> {
  const hostUrl = safeEvidenceHost(host);
  if (!hostUrl) {
    return {
      ok: false,
      reason: 'error',
      message: 'The address given for these files is not a plain web address, so this app will not open it.',
    };
  }
  const base = hostUrl.href.replace(/\/+$/, '');
  const maxBytes = opts.maxBytes ?? EVIDENCE_MAX_FILE_BYTES;
  let domain: ChainDomain;
  try {
    domain = await getChainDomain();
  } catch {
    return { ok: false, reason: 'error', message: 'Could not reach your own node to sign the request.' };
  }
  const path = `/evidence/panels/${encodeURIComponent(panelId)}/files/${encodeURIComponent(hash)}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomNonce();
  const signature = signRequest(
    { ...domain, method: 'GET', path: signedPathFor(path), accountId: signer.accountId, timestamp, nonce, payload: {} },
    signer.privateKey,
  );
  // A slow or endless answer must not hang the review: give up after a while.
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), opts.timeoutMs ?? EVIDENCE_FETCH_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetch(`${base}/api/v1${path}`, {
        credentials: 'omit',
        signal: stop.signal,
        headers: {
          'X-AE-Account': signer.accountId,
          'X-AE-Timestamp': String(timestamp),
          'X-AE-Nonce': nonce,
          'X-AE-Signature': signature,
        },
      });
    } catch {
      return {
        ok: false,
        reason: 'unreachable',
        message: stop.signal.aborted
          ? 'The computer holding these files took too long to answer.'
          : 'Could not reach the computer holding these files.',
      };
    }
    if (res.ok) {
      let bytes: ArrayBuffer | null;
      try {
        bytes = await readBodyWithLimit(res, maxBytes);
      } catch {
        return {
          ok: false,
          reason: 'unreachable',
          message: stop.signal.aborted
            ? 'The file took too long to arrive, so it was not loaded.'
            : 'The file stopped arriving part way through.',
        };
      }
      if (!bytes) {
        return {
          ok: false,
          reason: 'too_large',
          message: 'This file is bigger than the 5 MB any real evidence file can be, so it was not loaded.',
        };
      }
      return { ok: true, bytes, mimeType: res.headers.get('content-type') ?? '' };
    }
    return await describeEvidenceFailure(res);
  } finally {
    clearTimeout(timer);
  }
}

async function describeEvidenceFailure(res: Response): Promise<EvidenceFetchResult> {
  let message = `The computer holding these files answered ${res.status}.`;
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (body.error?.message) message = body.error.message;
  } catch { /* not JSON */ }
  const reason =
    res.status === 410 ? 'closed' : res.status === 401 || res.status === 403 ? 'forbidden' : res.status === 404 ? 'missing' : 'error';
  return { ok: false, reason, message };
}

export const api = {
  // Health
  health: () =>
    request<HealthCheck>('GET', '/health'),

  // Node status
  nodeStatus: () =>
    request<ApiResponse>('GET', '/status'),

  // Accounts
  getAccount: (id: string) =>
    request<ApiResponse<Account>>('GET', `/accounts/${id}`),

  // Contacts: the names this account saved other accounts under (the same list
  // the wallet shows for the same account). Private, so every call is signed.
  getContacts: (signer: Signer) =>
    signedRequest<ApiResponse<{ contacts: ContactRow[] }>>('GET', `/contacts/${signer.accountId}`, signer),
  addContact: (signer: Signer, payload: { contactAccountId: string; nickname: string }) =>
    signedRequest<ApiResponse<{ id: string; contactAccountId: string; nickname: string }>>('POST', '/contacts', signer, payload),
  renameContact: (id: string, signer: Signer, payload: { nickname: string }) =>
    signedRequest<ApiResponse<{ success: boolean }>>('PUT', `/contacts/${id}`, signer, payload),

  // Every account on the chain, a page at a time. Public, like getAccount.
  listAccounts: (query: AccountListQuery = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params.set(key, String(value));
    }
    const qs = params.toString();
    return request<ApiResponse<{ accounts: AccountListRow[]; total: number; page: number; limit: number }>>(
      'GET',
      `/accounts${qs ? `?${qs}` : ''}`,
    );
  },

  // Life-fingerprint reports (public reads, like getAccount).
  getAccountInsights: (id: string, days: InsightDays = 90) =>
    request<ApiResponse<AccountInsights>>('GET', `/insights/accounts/${id}?days=${days}`),
  getPairInsights: (a: string, b: string, days: InsightDays = 90) =>
    request<ApiResponse<PairInsights>>('GET', `/insights/pairs/${a}/${b}?days=${days}`),
  getRingInsights: (id: string, days: InsightDays = 90) =>
    request<ApiResponse<RingInsights>>('GET', `/insights/rings/${id}?days=${days}`),
  getLeads: (days: InsightDays = 90) =>
    request<ApiResponse<InsightLeads>>('GET', `/insights/leads?days=${days}`),
  // Proven second accounts, a month at a time (two-key proofs).
  getLeak: () =>
    request<ApiResponse<LeakReport>>('GET', '/insights/leak'),

  // Proof of human (rules 2026-12-23.1, lib/human-ops.ts). Reads are public.
  // A write is an operation signed on this device: the node checks and queues
  // it (202) or says why not (400 HUMAN_OPERATION_REFUSED, thrown as ApiError).
  getHumanStatus: () =>
    request<ApiResponse<HumanStatus>>('GET', '/human/status'),
  getHumanAccount: (accountId: string) =>
    request<ApiResponse<HumanAccount>>('GET', `/human/accounts/${accountId}`),
  listFlags: (query: { status?: FlagStatus; account?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.status) params.set('status', query.status);
    if (query.account) params.set('account', query.account);
    const qs = params.toString();
    return request<ApiResponse<{ flags: Flag[] }>>('GET', `/human/flags${qs ? `?${qs}` : ''}`);
  },
  getFlag: (flagId: string) =>
    request<ApiResponse<FlagDetail>>('GET', `/human/flags/${flagId}`),
  getCheck: (subject: string) =>
    request<ApiResponse<Check>>('GET', `/human/checks/${encodeURIComponent(subject)}`),
  sendHumanOperation: (op: HumanOp) =>
    request<ApiResponse<{ status: string }>>('POST', '/human/operations', { op }),

  // The account's transaction_log (every balance change, newest first).
  // Powers the Income page. Paginated.
  getLedger: (accountId: string, page = 1, limit = 50) =>
    request<ApiResponse<{ entries: LedgerEntry[]; total: number; page: number; limit: number }>>(
      'GET', `/accounts/${accountId}/ledger?page=${page}&limit=${limit}`,
    ),

  // Client custody only: the keypair is made on this device (from the 12
  // words) and only the public key goes to the node, with a signature and a
  // proof of work (see registration.ts). The node answers "pending"; the
  // account exists once a block carries it. Most callers want registerAccount.
  createAccount: (reg: AccountRegistration) =>
    request<ApiResponse<CreateAccountResponse>>('POST', '/accounts', {
      type: reg.type,
      publicKey: reg.publicKey,
      nonce: reg.nonce,
      signature: reg.signature,
    }),

  registerAccount: (args: Parameters<typeof registerAccount>[0]) => registerAccount(args),
  waitForAccount: (accountId: string, opts?: Parameters<typeof waitForAccount>[1]) => waitForAccount(accountId, opts),

  // Miner
  getMinerStatus: (accountId: string) =>
    request<ApiResponse<MinerStatus>>('GET', `/miners/status/${accountId}`),

  // Auth-required: only the account being registered can register itself.
  registerMiner: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<ApiResponse<{ miner: MinerStatus['miner'] }>>('POST', '/miners/register', signer, payload),

  // The computer this app runs on (lib/computer.ts).
  getComputer: () => request<ApiResponse<ComputerStatus>>('GET', '/node/seat'),
  getComputerConsent: (accountId: string) =>
    request<ApiResponse<SeatConsent>>('POST', '/node/seat/consent', { accountId }),
  getComputerOf: (accountId: string) =>
    request<ApiResponse<{ accountId: string; nodePublicKey: string; duty: string }>>('GET', `/validators/${accountId}`),
  // Signed by the account and by the computer itself, so it needs no request signature.
  enrollComputer: (change: object) => request<ApiResponse<{ status: string }>>('POST', '/validators/enroll', { change }),

  // Verification panels (miner-facing).
  // Get the FIFO-assigned panels for a miner account. Public: the assignment
  // record is on-chain; only the score-submit action is auth-protected.
  getAssignedPanels: (minerAccountId: string) =>
    request<ApiResponse<{ minerRegistered: boolean; assignments: PanelAssignment[] }>>('GET', `/verification/miners/${minerAccountId}/assignments`),

  // Public: full panel detail with evidence, prior reviews, live auto-score.
  getPanel: (panelId: string) =>
    request<ApiResponse<PanelDetail>>('GET', `/verification/panels/${panelId}`),

  // Submit my %Human score for an open panel (signed panel_score op). Chain-
  // ordered: returns { status: 'pending', reviewId }; the review applies and the
  // median/percentHuman are written when the block commits.
  submitPanelScore: (panelId: string, signer: Signer, payload: { op: unknown }) =>
    signedRequest<ApiResponse<{ status: string; reviewId: string }>>(
      'POST', `/verification/panels/${panelId}/score`, signer, payload,
    ),

  // Live call. The platform only introduces the two people: the miner sets up
  // the call on their own tool and sends the applicant the link here.
  sendCallMessage: (panelId: string, signer: Signer, payload: { text: string }) =>
    signedRequest<ApiResponse<{ message: CallMessage }>>(
      'POST', `/verification/panels/${panelId}/call-messages`, signer, payload,
    ),

  // Signed read: only the two people on the call see the link.
  getMyCallMessages: (signer: Signer) =>
    signedRequest<ApiResponse<{ messages: CallMessage[] }>>('POST', '/verification/call-messages/mine', signer, {}),

  // Court. Reads come from the chain tables. Every write is a court
  // operation signed on this device; the node checks, queues and gossips it,
  // and it takes effect when a block carries it ("pending" until then).
  // Every case on the network, a page at a time (courts are public).
  listCases: (query: CaseListQuery = {}) => listCases(query),

  getCase: (caseId: string) =>
    request<ApiResponse<CaseDetailData>>('GET', `/court/cases/${caseId}`),

  // The network's settings (court windows, stakes and shares among them).
  getParams: () =>
    request<ApiResponse<{ params: Array<{ key: string; value: unknown }> }>>('GET', '/governance/params'),

  // Add to a case (challenger or defendant only).
  submitCaseArgument: (caseId: string, signer: Signer, post: { text: string; attachments: Array<{ name: string; hash: string }>; offers: Array<'call' | 'in_person'> }) =>
    sendCourtOp(signer, `/court/cases/${caseId}/arguments`, { type: 'court_argue', caseId, ...post }),

  // File a challenge (active miners only). The case id comes from the signature.
  fileChallenge: (signer: Signer, f: { defendantId: string; caseType: 'not_human' | 'duplicate_account'; counterpartId: string; stakePercent: number; text: string; attachments: Array<{ name: string; hash: string }> }) =>
    sendCourtOp(signer, '/court/challenges', { type: 'court_file', ...f }),

  // Drop a case during arbitration (challenger only). The minimum stake goes
  // to the network's fee pool, the rest comes back.
  withdrawCase: (caseId: string, signer: Signer) =>
    sendCourtOp(signer, `/court/cases/${caseId}/withdraw`, { type: 'court_withdraw', caseId }),

  // The losing side may appeal once, before the deadline. A challenger stakes
  // again (stakePercent); a defendant appeals free (0).
  appealCase: (caseId: string, signer: Signer, stakePercent: number) =>
    sendCourtOp(signer, `/court/cases/${caseId}/appeal`, { type: 'court_appeal', caseId, stakePercent }),

  // Cases this account filed or is defending.
  getMyCases: (accountId: string) =>
    request<ApiResponse<MyCase[]>>('GET', `/court/my-cases/${accountId}`),

  // Seats this miner holds on open cases.
  getJuryDuty: (accountId: string) =>
    request<ApiResponse<JuryAssignment[]>>('GET', `/court/jury-duty/${accountId}`),

  // Only the account being verified can submit its own evidence.
  submitEvidence: (signer: Signer, payload: { evidenceTypeId: string; evidenceHash: string }) =>
    signedRequest<ApiResponse<unknown>>('POST', '/miners/evidence', signer, payload),

  getEvidenceScore: (accountId: string) =>
    request<ApiResponse<EvidenceScore>>('GET', `/miners/evidence/score/${accountId}`),

  // Network
  getNetworkStatus: () =>
    request<ApiResponse<NetworkStatus>>('GET', '/network/status'),

};

// --- New accounts ---

/** What POST /accounts answers: pending until a block carries the account. */
export interface CreateAccountResponse {
  accountId: string;
  publicKey: string;
  type?: string;
  pending: boolean;
  alreadyRegistered?: boolean;
  account?: Account;
}

export type RegisterAccountResult =
  | { success: true; accountId: string; account: Account }
  | { success: false; accountId: string; code: string; message: string };

/**
 * How long a registration may sit pending on the node before the app makes a
 * fresh one: about six blocks at the default 10-second pace. The node keeps
 * the place in line and sends the fresh one to its peers, so a registration
 * the validators missed still gets to them.
 */
const REGISTRATION_REPOST_AFTER_MS = 60_000;

const REGISTRATION_TIMEOUT_MESSAGE =
  'The Alignment Economy network has not added your account yet. Your node may still be ' +
  'starting up or catching up. Wait a minute, then try again. Trying again picks up where this left off.';

type Lookup =
  | { found: true; account: Account }
  | { found: false; pending: boolean; dropped?: boolean }
  | { error: string; message: string };

async function lookUpAccount(accountId: string): Promise<Lookup> {
  try {
    const res = await request<ApiResponse<Account>>('GET', `/accounts/${accountId}`);
    if (res.success && res.data?.id === accountId) return { found: true, account: res.data };
    return { found: false, pending: false };
  } catch (err) {
    if (err instanceof ApiError && err.code === 'NOT_FOUND') {
      return { found: false, pending: err.error?.pending === true, dropped: Boolean(err.error?.dropped) };
    }
    return { error: err instanceof ApiError ? err.code ?? 'UNKNOWN' : 'NODE_UNREACHABLE', message: err instanceof Error ? err.message : String(err) };
  }
}

/** Poll until the account exists (a block carried it) or `timeoutMs` passes. */
async function waitForAccount(
  accountId: string,
  opts: {
    timeoutMs?: number;
    pollMs?: number;
    onTick?: (secondsWaited: number) => void;
    signal?: AbortSignal;
    /**
     * Stop with REGISTRATION_DROPPED when the node says it dropped the
     * registration (it waited too long, or a busier hour asks more work), or
     * says twice in a row it no longer holds it.
     */
    detectDrop?: boolean;
    /** Stop with REGISTRATION_STALE once the node has held it this long with no block taking it. */
    repostAfterMs?: number;
  } = {},
): Promise<RegisterAccountResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const pollMs = opts.pollMs ?? 2_000;
  let notHeld = 0;
  for (;;) {
    if (opts.signal?.aborted) return { success: false, accountId, code: 'CANCELLED', message: 'Account setup was cancelled.' };
    const found = await lookUpAccount(accountId);
    if ('found' in found && found.found) return { success: true, accountId, account: found.account };
    // The node drops a waiting registration whose proof of work fell below
    // what a busy hour now asks. The caller then makes a fresh one.
    notHeld = 'found' in found && !found.found && !found.pending ? notHeld + 1 : 0;
    const droppedNow = 'found' in found && !found.found && !found.pending && found.dropped === true;
    if (opts.detectDrop && (droppedNow || notHeld >= 2)) {
      return { success: false, accountId, code: 'REGISTRATION_DROPPED', message: REGISTRATION_TIMEOUT_MESSAGE };
    }
    const waited = Date.now() - started;
    const held = 'found' in found && !found.found && found.pending;
    if (held && opts.repostAfterMs !== undefined && waited >= opts.repostAfterMs) {
      return { success: false, accountId, code: 'REGISTRATION_STALE', message: REGISTRATION_TIMEOUT_MESSAGE };
    }
    if (waited >= timeoutMs) return { success: false, accountId, code: 'REGISTRATION_TIMEOUT', message: REGISTRATION_TIMEOUT_MESSAGE };
    opts.onTick?.(Math.floor(waited / 1000));
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * Create an account on the network for a keypair made on this device: return
 * it if it already exists, otherwise sign, do the proof of work in slices
 * (onStage reports progress), send, and wait for a block to carry it. Calling
 * again with the same keys is safe and resumes.
 */
async function registerAccount(args: {
  publicKey: string;
  privateKey: string;
  type?: AccountType;
  onStage?: (stage: RegistrationStage) => void;
  timeoutMs?: number;
  pollMs?: number;
  repostAfterMs?: number;
  signal?: AbortSignal;
}): Promise<RegisterAccountResult> {
  const publicKey = args.publicKey.toLowerCase();
  const accountId = deriveAccountId(publicKey);
  const fail = (code: string, message: string): RegisterAccountResult => ({ success: false, accountId, code, message });
  const wait = (detectDrop = false) =>
    waitForAccount(accountId, {
      timeoutMs: args.timeoutMs,
      pollMs: args.pollMs,
      signal: args.signal,
      detectDrop,
      repostAfterMs: args.repostAfterMs ?? REGISTRATION_REPOST_AFTER_MS,
      onTick: (secondsWaited) => args.onStage?.({ stage: 'waiting', secondsWaited }),
    });

  const existing = await lookUpAccount(accountId);
  if ('error' in existing) return fail(existing.error, existing.message);
  if (existing.found) return { success: true, accountId, account: existing.account };
  const makeFresh = (r: RegisterAccountResult) =>
    !r.success && (r.code === 'REGISTRATION_DROPPED' || r.code === 'REGISTRATION_STALE');
  if (existing.pending) {
    args.onStage?.({ stage: 'waiting', secondsWaited: 0 });
    const held = await wait(true);
    if (!makeFresh(held)) return held;
  }

  // Up to three tries: if a busy hour raises the proof of work, or no block
  // takes the registration for a while, a fresh one is made with the number
  // /status gives now.
  for (let attempt = 1; ; attempt++) {
    const result = await proveSendAndWait();
    if (!makeFresh(result)) return result;
    if (attempt >= 3) return fail('REGISTRATION_TIMEOUT', REGISTRATION_TIMEOUT_MESSAGE);
  }

  async function proveSendAndWait(): Promise<RegisterAccountResult> {
    let networkId: string;
    let genesisHash: string;
    let powBits = DEFAULT_REGISTRATION_POW_BITS;
    try {
      const status = await request<
        ApiResponse<{ networkId?: string; genesisHash?: string; accountRegistration?: { powBits?: number } }>
      >('GET', '/status');
      networkId = status.data?.networkId ?? '';
      genesisHash = status.data?.genesisHash ?? '';
      powBits = status.data?.accountRegistration?.powBits ?? DEFAULT_REGISTRATION_POW_BITS;
    } catch (err) {
      return fail('NODE_UNREACHABLE', err instanceof Error ? err.message : String(err));
    }
    if (!networkId) return fail('NO_NETWORK_ID', 'Could not read the network id from the node.');
    if (!genesisHash) return fail('NO_GENESIS_HASH', 'Could not read which chain this node is on. Update the node, then try again.');

    args.onStage?.({ stage: 'working', percent: 0 });
    let reg: AccountRegistration;
    try {
      reg = await buildAccountRegistration({
        networkId,
        genesisHash,
        publicKey,
        privateKey: args.privateKey,
        type: args.type,
        powBits,
        signal: args.signal,
        onProgress: (p) => args.onStage?.({ stage: 'working', percent: p.percent }),
      });
    } catch (err) {
      return fail('CANCELLED', err instanceof Error ? err.message : String(err));
    }

    args.onStage?.({ stage: 'sending' });
    try {
      await api.createAccount(reg);
    } catch (err) {
      const nodeMessage = err instanceof ApiError && typeof err.error?.message === 'string' ? err.error.message : undefined;
      return fail(err instanceof ApiError ? err.code ?? 'UNKNOWN' : 'NODE_UNREACHABLE', nodeMessage ?? (err instanceof Error ? err.message : String(err)));
    }
    args.onStage?.({ stage: 'waiting', secondsWaited: 0 });
    return wait(true);
  }
}

const OPEN_STATUSES: ReadonlySet<string> = new Set(['arbitration', 'jury_pending', 'voting', 'revealing', 'verdict_pending']);

/**
 * GET /court/cases. A node from before the filters (this computer between
 * `git pull` and its restart) ignores the query and sends the newest 200 with
 * no counts, so the filtering and counting happen here for it.
 */
async function listCases(query: CaseListQuery): Promise<CaseList> {
  const params = new URLSearchParams();
  if (query.status && query.status !== 'all') params.set('status', query.status);
  if (query.page) params.set('page', String(query.page));
  if (query.limit) params.set('limit', String(query.limit));
  const qs = params.toString();
  const res = await request<Omit<ApiResponse<CaseHeader[]>, 'meta'> & { meta?: Partial<CaseListMeta> }>('GET', `/court/cases${qs ? `?${qs}` : ''}`);
  if (res.meta?.counts) return res as CaseList;
  const all = Array.isArray(res.data) ? res.data : [];
  const isOpen = (c: CaseHeader) => OPEN_STATUSES.has(c.status);
  const counts = { all: all.length, open: all.filter(isOpen).length, closed: all.filter((c) => !isOpen(c)).length };
  const status = query.status ?? 'all';
  const data = status === 'all' ? all : all.filter((c) => (status === 'open' ? isOpen(c) : !isOpen(c)));
  return { ...res, data, meta: { total: data.length, page: 1, limit: Math.max(data.length, 1), counts } };
}
