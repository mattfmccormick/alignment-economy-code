import { randomNonce, signRequest } from './request-signing';
import type { ChainDomain } from './crypto';
import { computeVoteCommitment, deriveVoteSalt, signCourtOp, type JuryVote, type UnsignedCourtOp } from './court-ops';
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

async function request<T>(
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

// --- Signed requests (ae-request-v2) ---
//
// Every auth-gated route needs a signature over the network id, the method,
// the path, the account, the time, a single-use nonce and the payload (see
// request-signing.ts). Pages hand the wallet and the payload to an api.*
// method; signedRequest builds and signs the envelope.

/** Anything that can sign: the loaded miner wallet satisfies this. */
export interface Signer {
  accountId: string;
  privateKey: string;
}

// The node's network id, read once from GET /status and folded into every
// signature. A failed read is not cached.
let networkIdPromise: Promise<string> | null = null;

export function getNetworkId(): Promise<string> {
  if (!networkIdPromise) {
    networkIdPromise = request<{ networkId?: string }>('GET', '/status').then((res) => {
      // request() wraps the bare /status JSON as { success, data }.
      const id = (res as unknown as { data?: { networkId?: string } }).data?.networkId;
      if (typeof id !== 'string' || id.length === 0) {
        networkIdPromise = null;
        throw new Error('Could not read the network id from the node');
      }
      return id;
    }, (err) => {
      networkIdPromise = null;
      throw err;
    });
  }
  return networkIdPromise;
}

/** Forget the cached network id and chain (the node may have switched networks). */
export function resetNetworkId(): void {
  networkIdPromise = null;
  chainDomainPromise = null;
}

// The chain this node is on: its network id and genesis block hash, from GET
// /status. Every operation that rides a block (miner sign-up, review scores)
// is signed over both (crypto.ts ChainDomain), so an op signed for one chain
// is worthless on another. Cached like the id.
let chainDomainPromise: Promise<ChainDomain> | null = null;

export function getChainDomain(): Promise<ChainDomain> {
  if (!chainDomainPromise) {
    chainDomainPromise = request<{ networkId?: string; genesisHash?: string }>('GET', '/status').then((res) => {
      const data = (res as unknown as { data?: { networkId?: string; genesisHash?: string } }).data;
      const networkId = data?.networkId;
      const genesisHash = data?.genesisHash;
      if (typeof networkId !== 'string' || !networkId || typeof genesisHash !== 'string' || !genesisHash) {
        chainDomainPromise = null;
        throw new Error('Could not read which chain this node is on');
      }
      return { networkId, genesisHash };
    }, (err) => {
      chainDomainPromise = null;
      throw err;
    });
  }
  return chainDomainPromise;
}

// The path the node sees: always rooted at /api/v1, normalised the way fetch()
// will send it.
function signedPathFor(path: string): string {
  const u = new URL('/api/v1' + path, 'http://localhost');
  return u.pathname + u.search;
}

function sendSigned<T>(method: string, path: string, signer: Signer, payload: object, networkId: string): Promise<T> {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomNonce();
  const signature = signRequest(
    { networkId, method, path: signedPathFor(path), accountId: signer.accountId, timestamp, nonce, payload },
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
 * its network id changed (the desktop app can switch from solo to a real
 * network) and, if so, sign once more with the new id.
 */
export async function signedRequest<T>(method: string, path: string, signer: Signer, payload: object = {}): Promise<T> {
  const networkId = await getNetworkId();
  try {
    return await sendSigned<T>(method, path, signer, payload, networkId);
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== 'AUTH_INVALID') throw err;
    resetNetworkId();
    const fresh = await getNetworkId().catch(() => networkId);
    if (fresh === networkId) throw err;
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
}

export interface NodeStatus {
  chain: {
    blockHeight: number;
    currentDay: number;
  };
  memory: {
    rss: number;
    heapUsed: number;
    heapTotal: number;
  };
  cycle: {
    phase: string;
    lastCycleAt: number;
  };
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
  /** withdrawn: the applicant took it back. expired: its deadline passed first. */
  panelStatus: 'pending' | 'in_progress' | 'complete' | 'withdrawn' | 'expired';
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
  const op = signCourtOp({ ...fields, accountId: signer.accountId, timestamp: Math.floor(Date.now() / 1000) } as UnsignedCourtOp, signer.privateKey, binding);
  return signedRequest<ApiResponse<CourtOpReceipt>>('POST', path, signer, { op });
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
  let networkId: string;
  try {
    networkId = await getNetworkId();
  } catch {
    return { ok: false, reason: 'error', message: 'Could not reach your own node to sign the request.' };
  }
  const path = `/evidence/panels/${encodeURIComponent(panelId)}/files/${encodeURIComponent(hash)}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomNonce();
  const signature = signRequest(
    { networkId, method: 'GET', path: signedPathFor(path), accountId: signer.accountId, timestamp, nonce, payload: {} },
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
    request<NodeStatus>('GET', '/status'),

  // Accounts
  getAccount: (id: string) =>
    request<ApiResponse<Account>>('GET', `/accounts/${id}`),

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
  getActiveCases: () =>
    request<ApiResponse<CaseHeader[]>>('GET', '/court/cases'),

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
  // to the defendant, the rest comes back.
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

const REGISTRATION_TIMEOUT_MESSAGE =
  'The Alignment Economy network has not added your account yet. Your node may still be ' +
  'starting up or catching up. Wait a minute, then try again. Trying again picks up where this left off.';

type Lookup = { found: true; account: Account } | { found: false; pending: boolean } | { error: string; message: string };

async function lookUpAccount(accountId: string): Promise<Lookup> {
  try {
    const res = await request<ApiResponse<Account>>('GET', `/accounts/${accountId}`);
    if (res.success && res.data?.id === accountId) return { found: true, account: res.data };
    return { found: false, pending: false };
  } catch (err) {
    if (err instanceof ApiError && err.code === 'NOT_FOUND') return { found: false, pending: err.error?.pending === true };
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
    /** Stop with REGISTRATION_DROPPED when the node says twice in a row it no longer holds the registration. */
    detectDrop?: boolean;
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
    if (opts.detectDrop && notHeld >= 2) {
      return { success: false, accountId, code: 'REGISTRATION_DROPPED', message: REGISTRATION_TIMEOUT_MESSAGE };
    }
    const waited = Date.now() - started;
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
      onTick: (secondsWaited) => args.onStage?.({ stage: 'waiting', secondsWaited }),
    });

  const existing = await lookUpAccount(accountId);
  if ('error' in existing) return fail(existing.error, existing.message);
  if (existing.found) return { success: true, accountId, account: existing.account };
  if (existing.pending) {
    args.onStage?.({ stage: 'waiting', secondsWaited: 0 });
    return wait();
  }

  // Up to three tries: if a busy hour raises the proof of work before the
  // registration lands, the node drops it, and a fresh one is made with the
  // number /status gives now.
  for (let attempt = 1; ; attempt++) {
    const result = await proveSendAndWait();
    if (result.success || result.code !== 'REGISTRATION_DROPPED' || attempt >= 3) {
      return result.success || result.code !== 'REGISTRATION_DROPPED'
        ? result
        : fail('REGISTRATION_TIMEOUT', REGISTRATION_TIMEOUT_MESSAGE);
    }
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
