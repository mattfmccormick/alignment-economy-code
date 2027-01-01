import type {
  AccountData,
  AccountDetail,
  TransactionData,
  CourtCaseData,
  MyCaseData,
  CaseDetailData,
  CaseAttachment,
  CaseOffer,
  CourtOpReceipt,
  CourtCaseStatus,
  CaseArgumentData,
  JurorData,
  MinerStatus,
  NetworkStatus,
  BlockSummary,
  BlockContents,
  ContactData,
  VouchData,
  VouchRequestData,
  ProductData,
  SpaceData,
  SupportiveTagData,
  AmbientTagData,
  AccountSearchResult,
  RecurringTransferData,
  StandingOperation,
  StandingOrders,
  PanelSummary,
  EvidenceFile,
  MyEvidence,
  CallMessage,
  SuccessResponse,
  ScoreBreakdownData,
  SharePoint,
  BalanceDay,
} from './types';
import { computeVoteCommitment, deriveVoteSalt, signCourtOp, type JuryVote, type UnsignedCourtOp } from './court-ops';
import type { Bounty, CaseStatus, CaseStep, Drawing, Invite, Lead, PeopleAccount, PeopleCase, PeopleOp, PeopleStatus } from './people';
import { randomNonce, signRequest } from './request-signing';
import { setChain } from './chain';
import { deriveAccountId, type ChainDomain, type SeatConsent } from './crypto';
import type { ComputerStatus } from './computer';
import {
  EVIDENCE_FETCH_TIMEOUT_MS,
  EVIDENCE_MAX_FILE_BYTES,
  readBodyWithLimit,
  safeEvidenceHost,
} from './evidence-host';
import {
  buildAccountRegistration,
  DEFAULT_REGISTRATION_POW_BITS,
  type AccountRegistration,
  type AccountType,
  type RegistrationStage,
} from './registration';

// Pick the right backend URL for the current runtime:
//   - Vite dev server: same-origin '/api/v1' (proxied to localhost:3000 by vite.config)
//   - Production browser at app.alignmenteconomy.org: relative '/api/v1' served by reverse proxy
//   - Electron desktop (file:// origin): absolute http://localhost:3000/api/v1 unless VITE_API_URL is set at build time
const API_URL =
  (import.meta.env.VITE_API_URL as string | undefined) ||
  (typeof window !== 'undefined' && window.location.protocol === 'file:'
    ? 'http://localhost:3000/api/v1'
    : '/api/v1');

export interface ApiResponse<T = unknown> {
  success: boolean;
  data: T;
  error?: { code: string; message: string; details?: unknown };
  meta?: { timestamp: number };
}

// ─── Two ways to be told about a failure ─────────────────────────────────
//
// `api` answers every call with { success, data, error }: a refusal, or a node
// that cannot be reached, comes back as success: false with the node's error.
// The wallet's pages are written that way.
//
// `strictApi` (further down) is the same calls, but a failure THROWS an
// ApiError instead. The Mining pages came from the miner app, which was
// written that way (try/catch, errorText), so they use strictApi.

/** Thrown by strictApi on any failure. `code` is the node's error code when it sent one. */
export class ApiError extends Error {
  /** The HTTP status; 0 when the node could not be reached at all. */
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
 * technical message the error carries for logs.
 */
export function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    const said = e.error?.message;
    return typeof said === 'string' && said.trim() !== '' ? said : fallback;
  }
  if (e instanceof TypeError) return 'Could not reach the node. Check it is running and try again.';
  return e instanceof Error && e.message ? e.message : fallback;
}

// The HTTP status of each answer fetchJson made, so a failure can be turned
// into an ApiError with it. Kept beside the answer, not in it, so the answers
// the wallet's pages read are unchanged.
const answerStatus = new WeakMap<object, { status: number; method: string; path: string }>();

function noted<T>(res: ApiResponse<T>, status: number, method: string, path: string): ApiResponse<T> {
  answerStatus.set(res, { status, method, path });
  return res;
}

/** Throw an ApiError when the answer is a failure; otherwise hand it back. */
export function orThrow<T>(res: ApiResponse<T>): ApiResponse<T> {
  if (!res || typeof res !== 'object' || res.success !== false) return res;
  const seen = answerStatus.get(res);
  // A bare failure with no error object ({ error: 'Account not found' }).
  const bare = (res.data as { error?: unknown } | undefined)?.error;
  const error: Record<string, unknown> | undefined =
    res.error ?? (typeof bare === 'string' ? { message: bare } : undefined);
  const status = seen?.status ?? (res.error?.code === 'NODE_UNREACHABLE' || res.error?.code === 'OFFLINE' ? 0 : 400);
  const where = seen ? `API ${seen.method} ${seen.path} failed (${seen.status})` : 'API call failed';
  const said = typeof error?.message === 'string' ? error.message : '';
  throw new ApiError(said ? `${where}: ${said}` : where, status, typeof error?.code === 'string' ? error.code : undefined, error);
}

/** Is this one of the answers above that failed? (registerAccount's own result is not.) */
function isFailedAnswer(v: unknown): v is ApiResponse<unknown> {
  if (!v || typeof v !== 'object') return false;
  const r = v as { success?: unknown; error?: unknown };
  return r.success === false && (answerStatus.has(v) || (typeof r.error === 'object' && r.error !== null));
}

// Track the last failure mode so the UI can decide whether to show a
// banner ("Local node not running") vs an inline error. Updated on every
// request; consumers can subscribe via subscribeNodeStatus() below.
type NodeStatus = 'ok' | 'offline' | 'node-down' | 'unknown';
let lastNodeStatus: NodeStatus = 'unknown';
const nodeStatusListeners = new Set<(s: NodeStatus) => void>();

function setNodeStatus(s: NodeStatus): void {
  if (s === lastNodeStatus) return;
  lastNodeStatus = s;
  for (const cb of nodeStatusListeners) {
    try { cb(s); } catch { /* listener should not break the request */ }
  }
}

export function getNodeStatus(): NodeStatus {
  return lastNodeStatus;
}

export function subscribeNodeStatus(cb: (s: NodeStatus) => void): () => void {
  nodeStatusListeners.add(cb);
  return () => nodeStatusListeners.delete(cb);
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<ApiResponse<T>> {
  const res = await fetchJson<T>(method, path, body, extraHeaders);
  watchChain(method, path, res);
  return res;
}

async function fetchJson<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<ApiResponse<T>> {
  const { res, status } = await fetchAnswer<T>(method, path, body, extraHeaders);
  return noted(res, status, method, path);
}

async function fetchAnswer<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ res: ApiResponse<T>; status: number }> {
  const opts: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) },
  };
  if (body) opts.body = JSON.stringify(body);

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, opts);
  } catch {
    // Distinguish "your machine is offline" from "the local ae-node we're
    // trying to talk to isn't responding." navigator.onLine is a coarse
    // signal but it's the only one available to a sandboxed renderer.
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (offline) {
      setNodeStatus('offline');
      return { status: 0, res: { success: false, data: {} as T, error: { code: 'OFFLINE', message: "You're offline. Check your internet connection." } } };
    }
    setNodeStatus('node-down');
    return {
      status: 0,
      res: {
        success: false,
        data: {} as T,
        error: {
          code: 'NODE_UNREACHABLE',
          message: 'Could not reach the local node. If you just restarted the app, give it a few seconds. If this keeps happening, the bundled node may have failed to start.',
        },
      },
    };
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    // A node that is up but older than this wallet: it has no such address yet.
    if (res.status === 404) {
      setNodeStatus('ok');
      return { status: 404, res: { success: false, data: {} as T, error: { code: 'OLDER_NODE', message: 'The node on this computer runs an older version. Restart it to get this.' } } };
    }
    setNodeStatus('node-down');
    return { status: res.status, res: { success: false, data: {} as T, error: { code: 'PARSE_ERROR', message: `Server returned ${res.status}` } } };
  }

  // Reaching here means the node responded with parseable JSON, regardless
  // of the wrapped success value. Treat that as "node alive".
  setNodeStatus('ok');

  // Some newer routes return plain JSON without the success wrapper.
  if (json && typeof json === 'object' && typeof (json as { success?: unknown }).success === 'boolean') {
    return { status: res.status, res: json as ApiResponse<T> };
  }
  // Wrap plain responses in the standard format.
  return { status: res.status, res: { success: res.ok, data: json as T } };
}

// ─── Signed requests (ae-request-v3) ─────────────────────────────────────
//
// Every auth-gated route needs a signature over the network id, the genesis
// hash, the method,
// the path, the account, the time, a single-use nonce and the payload (see
// request-signing.ts). Pages no longer build envelopes by hand: they hand the
// wallet and the payload to an api.* method, and signedRequest does the rest.

/** Anything that can sign: the loaded wallet satisfies this. */
export interface Signer {
  accountId: string;
  privateKey: string;
}

// The node's network id, read from GET /status and folded into every
// signature. Cached as a promise so concurrent first requests share one fetch.
// A failed fetch is not cached, so the next request tries again.
//
// When the cache is dropped (December 2026, second pass): a node can be moved
// to another network, or restarted on a fresh chain with the same name (a new
// genesis block). Before, only an AUTH_INVALID answer reset the cache, and
// ops signed over a chain domain never get that answer, so after a fresh
// genesis every vouch, review, tag and court step was refused until the app
// restarted. Now the cache is dropped when any /status answer names another
// network or genesis block, when the node refuses any signature (watchChain),
// and in any case once it is CHAIN_CACHE_MS old.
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

// Every answer passes through here: a refused signature, or a /status that
// names another network or genesis block, drops the cached chain so the next
// signature uses the node's current one.
function watchChain(method: string, path: string, res: ApiResponse<unknown>): void {
  if (!res.success) {
    if (isSignatureRefused(res.error)) resetNetworkId();
    return;
  }
  if (method !== 'GET') return;
  if (path === '/network/status') {
    setChain((res.data as NetworkStatus | undefined)?.chain ?? null);
    return;
  }
  if (path !== '/status') return;
  const d = res.data as { networkId?: unknown; genesisHash?: unknown } | undefined;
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
      const id = res.data?.networkId;
      if (!res.success || typeof id !== 'string' || id.length === 0) {
        if (networkIdPromise === p) networkIdPromise = null;
        throw new Error(res.error?.message ?? 'Could not read the network id from the node');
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
// /status. Every operation that rides a block (vouches, miner sign-up,
// verification requests, tags) is signed over both (crypto.ts ChainDomain), so
// an op signed for one chain is worthless on another. Cached like the id.
let chainDomainPromise: Promise<ChainDomain> | null = null;
let chainDomainAt = 0;
let cachedDomain: ChainDomain | null = null;

export function getChainDomain(): Promise<ChainDomain> {
  if (chainDomainPromise && Date.now() - chainDomainAt > CHAIN_CACHE_MS) chainDomainPromise = null;
  if (!chainDomainPromise) {
    chainDomainAt = Date.now();
    const p: Promise<ChainDomain> = request<{ networkId?: string; genesisHash?: string }>('GET', '/status').then((res) => {
      const networkId = res.data?.networkId;
      const genesisHash = res.data?.genesisHash;
      if (!res.success || typeof networkId !== 'string' || !networkId || typeof genesisHash !== 'string' || !genesisHash) {
        if (chainDomainPromise === p) chainDomainPromise = null;
        throw new Error(res.error?.message ?? 'Could not read which chain this node is on.');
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

// The path the node sees: always rooted at /api/v1 (the node's mount point),
// whatever base URL this build talks to, normalised the way fetch() will send
// it (percent-encoding, query string kept).
function signedPathFor(path: string): string {
  const u = new URL('/api/v1' + path, 'http://localhost');
  return u.pathname + u.search;
}

async function sendSigned<T>(
  method: string,
  path: string,
  signer: Signer,
  payload: object,
  domain: ChainDomain,
): Promise<ApiResponse<T>> {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomNonce();
  const signature = signRequest(
    { ...domain, method, path: signedPathFor(path), accountId: signer.accountId, timestamp, nonce, payload },
    signer.privateKey,
  );
  if (method === 'GET') {
    // A GET has no body, so the envelope rides in headers and signs {}.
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
 * Sign and send one request. If the node says the signature is invalid, check
 * whether its chain changed under us (the desktop app can switch from a solo
 * network to a real one) and, if so, sign again once for the new chain.
 */
export async function signedRequest<T>(
  method: string,
  path: string,
  signer: Signer,
  payload: object = {},
): Promise<ApiResponse<T>> {
  let domain: ChainDomain;
  try {
    domain = await getChainDomain();
  } catch (err) {
    return {
      success: false,
      data: {} as T,
      error: { code: 'NETWORK_ID_UNAVAILABLE', message: err instanceof Error ? err.message : 'Could not reach the node' },
    };
  }
  const res = await sendSigned<T>(method, path, signer, payload, domain);
  if (res.success || res.error?.code !== 'AUTH_INVALID') return res;
  resetNetworkId();
  let fresh: ChainDomain;
  try {
    fresh = await getChainDomain();
  } catch {
    return res;
  }
  if (fresh.networkId === domain.networkId && fresh.genesisHash === domain.genesisHash) return res;
  return sendSigned<T>(method, path, signer, payload, fresh);
}

/** What POST /accounts answers: pending until a block carries the account. */
export interface CreateAccountResponse {
  accountId: string;
  publicKey: string;
  type?: string;
  pending: boolean;
  alreadyRegistered?: boolean;
  account?: AccountData;
}

export type RegisterAccountResult =
  | { success: true; accountId: string; account: AccountDetail }
  | { success: false; accountId: string; code: string; message: string };

/**
 * How long a registration may sit pending on the node before the wallet makes
 * a fresh one: about six blocks at the default 10-second pace. The node keeps
 * the place in line and sends the fresh one to its peers, so a registration
 * the validators missed still gets to them.
 */
const REGISTRATION_REPOST_AFTER_MS = 60_000;

const REGISTRATION_TIMEOUT_MESSAGE =
  'The Alignment Economy network has not added your account yet. Your node may still be ' +
  'starting up or catching up. Wait a minute, then try again. Trying again picks up where this left off.';

/**
 * Poll GET /accounts/:id until the account exists (a block carried it) or
 * `timeoutMs` passes. Reports the seconds waited on each check.
 */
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
    if (opts.signal?.aborted) {
      return { success: false, accountId, code: 'CANCELLED', message: 'Account setup was cancelled.' };
    }
    const res = await request<AccountDetail>('GET', `/accounts/${accountId}`);
    if (res.success && res.data?.id === accountId) return { success: true, accountId, account: res.data };
    // The node drops a waiting registration whose proof of work fell below
    // what a busy hour now asks. The caller then makes a fresh one.
    const answer = res.error as { pending?: boolean; dropped?: unknown } | undefined;
    const held = answer?.pending;
    notHeld = res.error?.code === 'NOT_FOUND' && held === false ? notHeld + 1 : 0;
    const droppedNow = res.error?.code === 'NOT_FOUND' && held === false && Boolean(answer?.dropped);
    if (opts.detectDrop && (droppedNow || notHeld >= 2)) {
      return { success: false, accountId, code: 'REGISTRATION_DROPPED', message: REGISTRATION_TIMEOUT_MESSAGE };
    }
    const waited = Date.now() - started;
    if (held === true && opts.repostAfterMs !== undefined && waited >= opts.repostAfterMs) {
      return { success: false, accountId, code: 'REGISTRATION_STALE', message: REGISTRATION_TIMEOUT_MESSAGE };
    }
    if (waited >= timeoutMs) {
      return { success: false, accountId, code: 'REGISTRATION_TIMEOUT', message: REGISTRATION_TIMEOUT_MESSAGE };
    }
    opts.onTick?.(Math.floor(waited / 1000));
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * Create an account on the network for a keypair made on this device.
 *
 * 1. If the account already exists, return it (a restore, or a retry after it
 *    landed). If this node already holds its registration, wait for it.
 * 2. Otherwise sign the registration and do the proof of work, in slices so
 *    the page stays responsive (onStage reports progress).
 * 3. Send it, then wait for a block to carry it.
 * 4. If the node drops it, or it sits pending longer than repostAfterMs (the
 *    validators may never have got it), make a fresh one and send that, up to
 *    three times in all.
 *
 * Only the public key, the signature and the proof leave this device.
 * Calling this again with the same keys is safe and resumes.
 */
async function registerAccount(args: {
  publicKey: string;
  privateKey: string;
  type?: AccountType;
  /** The invite code of the person adding this account (lib/people.ts). */
  inviteCode?: string;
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

  const existing = await request<AccountDetail>('GET', `/accounts/${accountId}`);
  if (existing.success && existing.data?.id === accountId) return { success: true, accountId, account: existing.data };
  const notFound = existing.error?.code === 'NOT_FOUND';
  if (!notFound) return fail(existing.error?.code ?? 'UNKNOWN', existing.error?.message ?? 'Could not reach the node.');
  const makeFresh = (r: RegisterAccountResult) =>
    !r.success && (r.code === 'REGISTRATION_DROPPED' || r.code === 'REGISTRATION_STALE');
  if ((existing.error as { pending?: boolean } | undefined)?.pending) {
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
    const status = await request<{
      networkId?: string;
      genesisHash?: string;
      accountRegistration?: { powBits?: number };
    }>('GET', '/status');
    const networkId = status.data?.networkId;
    const genesisHash = status.data?.genesisHash;
    if (!status.success || typeof networkId !== 'string' || networkId.length === 0) {
      return fail(status.error?.code ?? 'NO_NETWORK_ID', status.error?.message ?? 'Could not read the network id from the node.');
    }
    if (typeof genesisHash !== 'string' || genesisHash.length === 0) {
      return fail('NO_GENESIS_HASH', 'Could not read which chain this node is on. Update the node, then try again.');
    }
    const powBits = status.data?.accountRegistration?.powBits ?? DEFAULT_REGISTRATION_POW_BITS;

    args.onStage?.({ stage: 'working', percent: 0 });
    let reg: AccountRegistration;
    try {
      reg = await buildAccountRegistration({
        networkId,
        genesisHash,
        publicKey,
        privateKey: args.privateKey,
        type: args.type,
        inviteCode: args.inviteCode,
        powBits,
        signal: args.signal,
        onProgress: (p) => args.onStage?.({ stage: 'working', percent: p.percent }),
      });
    } catch (e) {
      return fail('CANCELLED', e instanceof Error ? e.message : String(e));
    }

    args.onStage?.({ stage: 'sending' });
    const sent = await api.createAccount(reg);
    if (!sent.success) return fail(sent.error?.code ?? 'UNKNOWN', sent.error?.message ?? 'The node did not accept the new account.');
    args.onStage?.({ stage: 'waiting', secondsWaited: 0 });
    return wait(true);
  }
}

/**
 * A signed GET that returns bytes (an evidence photo or video) instead of
 * JSON. null when the node refuses or cannot be reached; the caller shows a
 * placeholder rather than an error for a preview.
 */
type CourtOpFields = UnsignedCourtOp extends infer T ? (T extends unknown ? Omit<T, 'accountId' | 'timestamp'> : never) : never;

/** Sign a court operation here and post it to the court route that takes it. */
export async function sendCourtOp(signer: Signer, path: string, fields: CourtOpFields): Promise<ApiResponse<CourtOpReceipt>> {
  let binding: ChainDomain;
  try {
    binding = await getChainDomain();
  } catch (err) {
    return { success: false, data: {} as CourtOpReceipt, error: { code: 'NETWORK_ERROR', message: err instanceof Error ? err.message : 'Could not reach the node' } };
  }
  const send = (domain: ChainDomain) =>
    signedRequest<CourtOpReceipt>('POST', path, signer, {
      op: signCourtOp({ ...fields, accountId: signer.accountId, timestamp: Math.floor(Date.now() / 1000) } as UnsignedCourtOp, signer.privateKey, domain),
    });
  const res = await send(binding);
  if (res.success || !isSignatureRefused(res.error)) return res;
  // The refusal dropped the cached chain. If the node is on another chain now
  // (a fresh genesis), sign once more for that one.
  let fresh: ChainDomain;
  try {
    fresh = await getChainDomain();
  } catch {
    return res;
  }
  if (fresh.networkId === binding.networkId && fresh.genesisHash === binding.genesisHash) return res;
  return send(fresh);
}

export async function signedBlob(path: string, signer: Signer): Promise<Blob | null> {
  try {
    const domain = await getChainDomain();
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = randomNonce();
    const signature = signRequest(
      { ...domain, method: 'GET', path: signedPathFor(path), accountId: signer.accountId, timestamp, nonce, payload: {} },
      signer.privateKey,
    );
    const res = await fetch(`${API_URL}${path}`, {
      headers: {
        'X-AE-Account': signer.accountId,
        'X-AE-Timestamp': String(timestamp),
        'X-AE-Nonce': nonce,
        'X-AE-Signature': signature,
      },
    });
    return res.ok ? await res.blob() : null;
  } catch {
    return null;
  }
}


// ─── Mining (the pages that came from the miner app) ─────────────────────
//
// The names the Mining pages use for shapes the wallet already has.
export type Account = AccountDetail;
export type CaseHeader = CourtCaseData;
export type CaseArgument = CaseArgumentData;
export type JurorRow = JurorData;
export type MyCase = MyCaseData;
export type ScoreBreakdown = ScoreBreakdownData;
export type { CallMessage, MinerStatus, NetworkStatus };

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


// The juror's sealed vote. Each answers like any court operation: success
// false when the node refuses (Mining pages pass the answer through orThrow).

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
  // Accounts
  // Client custody only: the keypair is made on this device (from the 12
  // words) and only the public key goes to the node, with a signature and a
  // proof of work (see registration.ts). The node answers "pending"; the
  // account exists once a block carries it. Most callers want registerAccount,
  // which does the whole thing.
  createAccount: (reg: AccountRegistration) =>
    request<CreateAccountResponse>('POST', '/accounts', {
      type: reg.type,
      publicKey: reg.publicKey,
      nonce: reg.nonce,
      signature: reg.signature,
      inviteId: reg.inviteId,
      inviteSignature: reg.inviteSignature,
    }),

  registerAccount,
  waitForAccount,

  getAccount: (id: string) =>
    request<AccountDetail>('GET', `/accounts/${id}`),

  getTransactions: (id: string, page = 1, limit = 50) =>
    request<{ transactions: TransactionData[]; total: number; page: number; limit: number }>('GET', `/accounts/${id}/transactions?page=${page}&limit=${limit}`),

  getShareHistory: (id: string) =>
    request<{ points: SharePoint[]; currentDay: number; joinedDay: number }>('GET', `/accounts/${id}/share-history`),

  getBalanceHistory: (id: string) =>
    request<{ days: BalanceDay[]; currentDay: number; joinedDay: number }>('GET', `/accounts/${id}/balance-history`),

  // Transactions
  // `pending` is true when the node defers a transaction's balance effect to
  // block commit (the default). The send is accepted, but nothing has moved
  // yet, so the UI must not claim it has.
  sendTransaction: (body: unknown) =>
    request<{ transaction: TransactionData; newBalance: string; pending?: boolean }>(
      'POST',
      '/transactions',
      body,
    ),

  // Contacts. Every contact route is signed: the address book is private, so
  // even reading it needs the owner's signature (a signed GET).
  getContacts: (signer: Signer) =>
    signedRequest<{ contacts: ContactData[] }>('GET', `/contacts/${signer.accountId}`, signer),

  // The signed account is the contact owner.
  addContact: (signer: Signer, payload: { contactAccountId: string; nickname: string }) =>
    signedRequest<{ id: string; ownerId: string; contactAccountId: string; nickname: string }>('POST', '/contacts', signer, payload),

  // Ownership-checked: only the contact's owner can modify.
  updateContact: (id: string, signer: Signer, payload: { nickname: string }) =>
    signedRequest<SuccessResponse>('PUT', `/contacts/${id}`, signer, payload),

  toggleFavorite: (id: string, signer: Signer, payload: { isFavorite: boolean }) =>
    signedRequest<SuccessResponse>('PUT', `/contacts/${id}/favorite`, signer, payload),

  deleteContact: (id: string, signer: Signer) =>
    signedRequest<SuccessResponse>('DELETE', `/contacts/${id}`, signer, {}),

  searchAccounts: (query: string) =>
    request<{ accounts: AccountSearchResult[] }>('GET', `/contacts/search/accounts?q=${encodeURIComponent(query)}`),

  // Recurring Transfers. Private like contacts: reads are signed GETs.
  // The older kind, which the wallet sends itself (lib/recurring.ts). New ones are
  // standing orders, below.
  getRecurring: (signer: Signer) =>
    signedRequest<{ transfers: RecurringTransferData[] }>('GET', `/recurring/${signer.accountId}`, signer),

  // Ownership-checked: only the recurring-transfer creator can modify.
  updateRecurring: (id: string, signer: Signer, payload: { amount?: number | string; pointType?: string; schedule?: string; isActive?: boolean; lastExecutedDay?: number }) =>
    signedRequest<SuccessResponse>('PUT', `/recurring/${id}`, signer, payload),

  deleteRecurring: (id: string, signer: Signer) =>
    signedRequest<SuccessResponse>('DELETE', `/recurring/${id}`, signer, {}),

  // Recurring transfers the network makes by itself. Public, like everything on
  // the chain. A change is an operation the account signed (lib/standing.ts).
  getStandingOrders: (accountId: string) =>
    request<StandingOrders>('GET', `/standing-orders/${accountId}`),

  sendStandingOperation: (op: StandingOperation) =>
    request<{ status: string }>('POST', '/standing-orders', { op }),

  // Miners
  // Only the account being registered can register itself. The payload
  // carries the separately signed miner_register chain operation.
  // The node queues it ({ status: 'pending', minerId }); it counts once a block
  // carries it. An account that is a miner already gets a bare 409.
  registerMiner: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ status: string; minerId: string }>('POST', '/miners/register', signer, payload),

  getMinerStatus: (accountId: string) =>
    request<MinerStatus>('GET', `/miners/status/${accountId}`),

  // Only the account being verified can submit its own evidence.
  submitEvidence: (signer: Signer, payload: { evidenceTypeId: string; evidenceHash: string }) =>
    signedRequest<{ evidence: unknown; score: ScoreBreakdownData }>('POST', '/miners/evidence', signer, payload),

  getEvidenceScore: (accountId: string) =>
    request<{ score: ScoreBreakdownData; vouchCount: number }>('GET', `/miners/evidence/score/${accountId}`),

  // Vouches (WP v2: percentage-based). The payload carries a signed
  // vouch_create chain operation; the backend computes the locked amount from
  // the voucher's total holdings when the block commits.
  createVouch: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ vouch: VouchData }>('POST', '/miners/vouches', signer, payload),

  getVouches: (accountId: string) =>
    request<{ received: VouchData[]; given: VouchData[] }>('GET', `/miners/vouches/${accountId}`),

  // Withdraw a vouch you gave (WP §7.2: vouchers may withdraw at any time).
  // Returns your locked stake AND immediately drops the vouched account's
  // percentHuman by this vouch's weight, so the UI must state that cost before
  // calling it. Auth-gated server-side to the voucher. The payload carries a
  // signed vouch_withdraw chain operation (crypto.ts signVouchWithdraw); the
  // route refuses anything else with 400 INVALID_OP. Like a vouch, the
  // withdrawal is queued and applies when the next block commits.
  withdrawVouch: (vouchId: string, signer: Signer, payload: { op: unknown }) =>
    signedRequest<{
      status: string;
      withdrawn: string;
      vouchedId: string;
      returnedStake: string;
      percentHumanReduction: number;
    }>('POST', `/miners/vouches/${vouchId}/withdraw`, signer, payload),

  // Vouch Requests
  // The requestor (signed account) is the fromId.
  createVouchRequest: (signer: Signer, payload: { toId: string; message: string }) =>
    signedRequest<{ id: string; fromId: string; toId: string; status: string }>('POST', '/miners/vouch-requests', signer, payload),

  // Private: the messages are between two people, so this is a signed GET.
  getVouchRequests: (signer: Signer) =>
    signedRequest<{ incoming: VouchRequestData[]; outgoing: VouchRequestData[] }>('GET', `/miners/vouch-requests/${signer.accountId}`, signer),

  // Only the request's recipient (toId) can respond.
  updateVouchRequest: (id: string, signer: Signer, payload: { status: 'accepted' | 'declined' }) =>
    signedRequest<SuccessResponse>('PUT', `/miners/vouch-requests/${id}`, signer, payload),

  // Verification panels (the real proof-of-human flow)
  // Participant requests a panel for their own account (signed panel_create op).
  // Chain-ordered: returns { status: 'pending', panelId } and the panel appears
  // once the block commits.
  requestPanel: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ status: string; panelId: string }>('POST', '/verification/panels', signer, payload),

  // The applicant takes back their own open review (signed panel_withdraw op).
  // The node deletes the review's photos and video once the withdrawal is
  // recorded in a block; filesToDelete says how many it holds for it.
  withdrawPanel: (panelId: string, signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ status: string; panelId: string; filesToDelete: number }>(
      'POST',
      `/verification/panels/${panelId}/withdraw`,
      signer,
      payload,
    ),

  // Verification photos and video. They are kept on this node, never on the
  // public record; only each file's sha256 goes on chain with a review request.
  // data is the file as base64.
  uploadEvidence: (signer: Signer, payload: { mimeType: string; data: string }) =>
    signedRequest<{ file: EvidenceFile; host: string }>('POST', '/evidence/uploads', signer, payload),

  // Signed read: this account's files on the node, where they would be served
  // from, and the size and type limits.
  getMyEvidence: (signer: Signer) =>
    signedRequest<MyEvidence>('GET', '/evidence/uploads/mine', signer),

  // Remove a file that is not yet part of a review.
  deleteEvidence: (hash: string, signer: Signer) =>
    signedRequest<{ deleted: string }>('DELETE', `/evidence/uploads/${hash}`, signer, {}),

  // The bytes of one of this account's own files, for a preview.
  getMyEvidenceFile: (hash: string, signer: Signer) => signedBlob(`/evidence/uploads/mine/${hash}`, signer),

  // Signed read: notes miners sent this account about a live call (usually a
  // meeting link). Only the two people on the call see the link.
  getMyCallMessages: (signer: Signer) =>
    signedRequest<{ messages: CallMessage[] }>('POST', '/verification/call-messages/mine', signer, {}),

  // Submit verification evidence on the participant's own account (signed).
  submitVerificationEvidence: (signer: Signer, payload: { evidenceTypeId: string; evidenceHash: string }) =>
    signedRequest<{ evidence: unknown }>('POST', '/verification/evidence', signer, payload),

  // Public: full panel detail (evidence, prior reviews, assigned miners, live
  // score). Mining, Reviews reads it.
  getPanel: (panelId: string) =>
    request<PanelDetail>('GET', `/verification/panels/${panelId}`),

  // Public: list all panels filed for an account (history).
  getAccountPanels: (accountId: string) =>
    request<{ panels: PanelSummary[] }>('GET', `/verification/accounts/${accountId}/panels`),

  // Court. Reads come from the chain tables. Every write is a court
  // operation signed on this device (lib/court-ops.ts); the node checks,
  // queues and gossips it, and it takes effect when a block carries it, so a
  // write answers "pending" and the case updates a few seconds later.
  // Every case on the network, a page at a time (courts are public).
  listCases: (query: CaseListQuery = {}) => listCases(query),

  getCase: (caseId: string) =>
    request<CaseDetailData>('GET', `/court/cases/${caseId}`),

  // The network's settings (court windows, stakes and shares among them).
  getParams: () =>
    request<{ params: Array<{ key: string; value: unknown }> }>('GET', '/governance/params'),

  getMyCases: (accountId: string) =>
    request<MyCaseData[]>('GET', `/court/my-cases/${accountId}`),

  // Add to a case (challenger or defendant).
  submitCaseArgument: (caseId: string, signer: Signer, post: { text: string; attachments: CaseAttachment[]; offers: CaseOffer[] }) =>
    sendCourtOp(signer, `/court/cases/${caseId}/arguments`, { type: 'court_argue', caseId, ...post }),

  // The challenger may withdraw during arbitration (the minimum stake goes to
  // the network's fee pool, the rest comes back).
  withdrawCase: (caseId: string, signer: Signer) =>
    sendCourtOp(signer, `/court/cases/${caseId}/withdraw`, { type: 'court_withdraw', caseId }),

  // The defendant may skip the rest of arbitration and go straight to a jury.
  demandTrial: (caseId: string, signer: Signer) =>
    sendCourtOp(signer, `/court/cases/${caseId}/demand-trial`, { type: 'court_demand_trial', caseId }),

  // Only the side that lost may appeal, once, before the appeal deadline. The
  // defendant appeals free (stakePercent 0); a challenger stakes again.
  appealCase: (caseId: string, signer: Signer, stakePercent = 0) =>
    sendCourtOp(signer, `/court/cases/${caseId}/appeal`, { type: 'court_appeal', caseId, stakePercent }),

  // The add chain (lib/people.ts, docs/add-chain-plan.md). Reads are public,
  // like the chain. A write is an operation signed on this device; the node
  // checks and queues it (202) or says in plain words why not (400
  // OPERATION_REFUSED), and it counts once a block carries it.
  getPeopleStatus: () =>
    request<PeopleStatus>('GET', '/people/status'),

  getPeopleAccount: (accountId: string) =>
    request<PeopleAccount>('GET', `/people/accounts/${accountId}`),

  getInvitesOf: (accountId: string) =>
    request<{ invites: Invite[] }>('GET', `/people/accounts/${accountId}/invites`),

  getInvite: (inviteId: string) =>
    request<{ invite: Invite; inviterCanAdd: string | null }>('GET', `/people/invites/${inviteId}`),

  listPeopleCases: (query: { accountId?: string; status?: CaseStatus } = {}) => {
    const params = new URLSearchParams();
    if (query.accountId) params.set('accountId', query.accountId);
    if (query.status) params.set('status', query.status);
    const qs = params.toString();
    return request<{ cases: PeopleCase[] }>('GET', `/people/cases${qs ? `?${qs}` : ''}`);
  },

  getPeopleCase: (caseId: string) =>
    request<{ case: PeopleCase; steps: CaseStep[] }>('GET', `/people/cases/${caseId}`),

  getPeopleLeads: () =>
    request<{ over: number; leads: Lead[] }>('GET', '/people/leads'),

  getBounties: (hunterId?: string) =>
    request<{ bounties: Bounty[] }>('GET', `/people/bounties${hunterId ? `?hunterId=${hunterId}` : ''}`),

  getDrawings: () =>
    request<{ drawings: Drawing[] }>('GET', '/people/drawings'),

  sendPeopleOperation: (op: PeopleOp) =>
    request<{ status: string }>('POST', '/people/operations', { op }),

  // Network
  getNetworkStatus: () =>
    request<NetworkStatus>('GET', '/network/status'),

  // Newest first. The raw rows carry the commit certificate and validator
  // snapshot too; the block list only reads the summary fields.
  getBlocks: (limit = 20) =>
    request<{ blocks: BlockSummary[]; total: number }>('GET', `/network/blocks?limit=${limit}`),

  getBlockContents: (number: number) =>
    request<BlockContents>('GET', `/network/blocks/${number}/contents`),

  // Any transaction on the chain, not only the caller's own.
  getTransaction: (id: string) =>
    request<TransactionData>('GET', `/transactions/${encodeURIComponent(id)}`),

  getFeePool: () =>
    request<Record<string, unknown>>('GET', '/network/fee-pool'),

  // Admin
  advanceDay: () =>
    request<Record<string, unknown>>('POST', '/admin/advance-day'),

  // Tags — the durable goods (products) and physical spaces a user occupies.
  // Submitting a tag set replaces today's set for that account; rebases at the
  // 4am EST cycle boundary distribute the supportive/ambient mints to
  // manufacturers and space entities by minute share.
  getProducts: () =>
    request<{ products: ProductData[] }>('GET', '/tags/products'),

  getMyProducts: (ownerId: string) =>
    request<{ products: ProductData[] }>('GET', `/tags/products/mine/${ownerId}`),

  // Auth-required. Registration rides the chain now (audit #16): the payload
  // carries a signed product_register op; the row appears via getProducts once
  // the block commits, so the response is a pending acknowledgement.
  registerProduct: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ status: string; productId: string }>('POST', '/tags/products', signer, payload),

  getSpaces: () =>
    request<{ spaces: SpaceData[] }>('GET', '/tags/spaces'),

  // Auth-required. Chain-ordered like registerProduct; pending response.
  registerSpace: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ status: string; spaceId: string }>('POST', '/tags/spaces', signer, payload),

  // Owner only (signed GET): which belongings someone used, and for how long.
  getSupportiveTags: (signer: Signer, day: number) =>
    signedRequest<{ tags: SupportiveTagData[] }>('GET', `/tags/supportive/${signer.accountId}/${day}`, signer),

  // Auth-required. The payload carries a signed supportive_tag_submit op; the
  // tag rows and their pointsAllocated appear via getSupportiveTags once the
  // block commits (the UI shows a live local preview until then).
  submitSupportiveTags: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ status: string }>('POST', '/tags/supportive', signer, payload),

  // Owner only (signed GET): where someone was, and for how long.
  getAmbientTags: (signer: Signer, day: number) =>
    signedRequest<{ tags: AmbientTagData[] }>('GET', `/tags/ambient/${signer.accountId}/${day}`, signer),

  // Auth-required. Mirrors submitSupportiveTags; pending response.
  submitAmbientTags: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ status: string }>('POST', '/tags/ambient', signer, payload),

  getTodayDay: () =>
    request<{ day: number; cyclePhase: string }>('GET', '/tags/today'),

  // Founder ceremony. No private key travels in either call.
  //
  // createValidatorKeys asks the node this wallet talks to (in the desktop app,
  // the one running on this computer) to make a node key and a VRF key for a
  // validator it will run. The node keeps the private halves in a key file in
  // its own data folder and returns only the public keys.
  createValidatorKeys: () =>
    request<{ nodePublicKey: string; vrfPublicKey: string }>('POST', '/founder/validator-keys', {}),

  // generateGenesis builds the public network spec from every founding
  // validator's public keys (see lib/validator-card.ts) and returns it with the
  // spec hash operators compare out-of-band.
  generateGenesis: (body: {
    networkId: string;
    validators: Array<{ name: string; accountPublicKey: string; nodePublicKey: string; vrfPublicKey: string }>;
    initialEarnedDisplay?: number;
    stakeDisplay?: number;
    genesisTimestamp?: number;
  }) =>
    request<{ spec: unknown; specHash: string }>('POST', '/founder/generate-genesis', body),

  // ─── Mining (from the miner app) ───────────────────────────────────────

  health: () =>
    request<HealthCheck>('GET', '/health'),

  // GET /status: the network id, the genesis hash, the rules and more.
  nodeStatus: () =>
    request<Record<string, unknown>>('GET', '/status'),

  // Every account on the chain, a page at a time. Public, like getAccount.
  listAccounts: (query: AccountListQuery = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params.set(key, String(value));
    }
    const qs = params.toString();
    return request<{ accounts: AccountListRow[]; total: number; page: number; limit: number }>('GET', `/accounts${qs ? `?${qs}` : ''}`);
  },

  // Life-fingerprint reports (public reads, ae-node/src/insights/).
  getAccountInsights: (id: string, days: InsightDays = 90) =>
    request<AccountInsights>('GET', `/insights/accounts/${id}?days=${days}`),
  getPairInsights: (a: string, b: string, days: InsightDays = 90) =>
    request<PairInsights>('GET', `/insights/pairs/${a}/${b}?days=${days}`),
  getRingInsights: (id: string, days: InsightDays = 90) =>
    request<RingInsights>('GET', `/insights/rings/${id}?days=${days}`),
  getLeads: (days: InsightDays = 90) =>
    request<InsightLeads>('GET', `/insights/leads?days=${days}`),
  // The account's transaction_log (every balance change, newest first).
  // Powers the Income page. Paginated.
  getLedger: (accountId: string, page = 1, limit = 50) =>
    request<{ entries: LedgerEntry[]; total: number; page: number; limit: number }>('GET', `/accounts/${accountId}/ledger?page=${page}&limit=${limit}`),

  // The computer this app runs on (lib/computer.ts).
  getComputer: () =>
    request<ComputerStatus>('GET', '/node/seat'),
  getComputerConsent: (accountId: string) =>
    request<SeatConsent>('POST', '/node/seat/consent', { accountId }),
  getComputerOf: (accountId: string) =>
    request<{ accountId: string; nodePublicKey: string; duty: string }>('GET', `/validators/${accountId}`),
  // Signed by the account and by the computer itself, so it needs no request signature.
  enrollComputer: (change: object) =>
    request<{ status: string }>('POST', '/validators/enroll', { change }),

  // Verification panels, miner side. The assignment record is on chain, so it
  // is public; only scoring is signed.
  getAssignedPanels: (minerAccountId: string) =>
    request<{ minerRegistered: boolean; assignments: PanelAssignment[] }>('GET', `/verification/miners/${minerAccountId}/assignments`),

  // Submit my %Human score for an open panel (signed panel_score op). Chain-
  // ordered: returns { status: 'pending', reviewId }; the review applies and the
  // median/percentHuman are written when the block commits.
  submitPanelScore: (panelId: string, signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ status: string; reviewId: string }>('POST', `/verification/panels/${panelId}/score`, signer, payload),

  // Live call. The platform only introduces the two people: the miner sets up
  // the call on their own tool and sends the applicant the link here.
  sendCallMessage: (panelId: string, signer: Signer, payload: { text: string }) =>
    signedRequest<{ message: CallMessage }>('POST', `/verification/panels/${panelId}/call-messages`, signer, payload),

  // File a challenge (active miners only; before the switch to flags). The
  // case id comes from the signature.
  fileChallenge: (
    signer: Signer,
    f: { defendantId: string; caseType: 'not_human' | 'duplicate_account'; counterpartId: string; stakePercent: number; text: string; attachments: CaseAttachment[] },
  ) => sendCourtOp(signer, '/court/challenges', { type: 'court_file', ...f }),

  // Seats this miner holds on open cases.
  getJuryDuty: (accountId: string) =>
    request<JuryAssignment[]>('GET', `/court/jury-duty/${accountId}`),
};

/**
 * The same calls as `api`, but a failure throws an ApiError (see the note at
 * the top). The Mining pages use these: `const r = await strictApi.getLeads()`
 * gives a successful answer or throws, and errorText(e, ...) says why.
 */
export const strictApi: typeof api = Object.fromEntries(
  Object.entries(api).map(([name, call]) => [
    name,
    (...args: unknown[]) =>
      Promise.resolve((call as (...a: unknown[]) => unknown)(...args)).then((answer) =>
        isFailedAnswer(answer) ? orThrow(answer) : answer,
      ),
  ]),
) as typeof api;

// ─── All court cases ─────────────────────────────────────────────────────

/** Which cases the All cases list shows. Open includes a case waiting on an appeal. */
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

export type CaseList = Omit<ApiResponse<CourtCaseData[]>, 'meta'> & { meta: CaseListMeta };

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
  const res = (await request<CourtCaseData[]>('GET', `/court/cases${qs ? `?${qs}` : ''}`)) as Omit<ApiResponse<CourtCaseData[]>, 'meta'> & {
    meta?: Partial<CaseListMeta>;
  };
  if (res.meta?.counts) return res as CaseList;
  // A failure goes back as it came (strictApi turns it into an ApiError).
  if (!res.success) return res as CaseList;
  const all = Array.isArray(res.data) ? res.data : [];
  const isOpen = (c: CourtCaseData) => OPEN_STATUSES.has(c.status);
  const counts = { all: all.length, open: all.filter(isOpen).length, closed: all.filter((c) => !isOpen(c)).length };
  const status = query.status ?? 'all';
  const data = status === 'all' ? all : all.filter((c) => (status === 'open' ? isOpen(c) : !isOpen(c)));
  return { ...res, data, meta: { total: data.length, page: 1, limit: Math.max(data.length, 1), counts } };
}
