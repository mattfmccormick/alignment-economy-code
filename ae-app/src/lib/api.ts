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
  MinerData,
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
import { signCourtOp, type UnsignedCourtOp } from './court-ops';
import type { Check, Flag, FlagDetail, FlagStatus, HumanAccount, HumanOp, HumanStatus } from './human-ops';
import { randomNonce, signRequest } from './request-signing';
import { setChain } from './chain';
import { deriveAccountId, type ChainDomain } from './crypto';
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
      return { success: false, data: {} as T, error: { code: 'OFFLINE', message: "You're offline. Check your internet connection." } };
    }
    setNodeStatus('node-down');
    return {
      success: false,
      data: {} as T,
      error: {
        code: 'NODE_UNREACHABLE',
        message: 'Could not reach the local node. If you just restarted the app, give it a few seconds. If this keeps happening, the bundled node may have failed to start.',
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
      return { success: false, data: {} as T, error: { code: 'OLDER_NODE', message: 'The node on this computer runs an older version. Restart it to get this.' } };
    }
    setNodeStatus('node-down');
    return { success: false, data: {} as T, error: { code: 'PARSE_ERROR', message: `Server returned ${res.status}` } };
  }

  // Reaching here means the node responded with parseable JSON, regardless
  // of the wrapped success value. Treat that as "node alive".
  setNodeStatus('ok');

  // Some newer routes return plain JSON without the success wrapper.
  if (json && typeof json === 'object' && typeof (json as { success?: unknown }).success === 'boolean') {
    return json as ApiResponse<T>;
  }
  // Wrap plain responses in the standard format.
  return { success: res.ok, data: json as T };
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
  registerMiner: (signer: Signer, payload: { op: unknown }) =>
    signedRequest<{ miner: MinerData }>('POST', '/miners/register', signer, payload),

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

  // Public: get full panel detail (evidence + reviews + assigned miners + live score).
  // Snake_case, deeply nested join; no consumer maps it yet, so it stays loose.
  getPanel: (panelId: string) =>
    request<Record<string, unknown>>('GET', `/verification/panels/${panelId}`),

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

  // Proof of human (rules 2026-12-23.1, lib/human-ops.ts). Reads are public,
  // like the chain. A write is an operation signed on this device; the node
  // checks and queues it (202), or says in plain words why not (400
  // HUMAN_OPERATION_REFUSED), and it counts once a block carries it.
  getHumanStatus: () =>
    request<HumanStatus>('GET', '/human/status'),

  getHumanAccount: (accountId: string) =>
    request<HumanAccount>('GET', `/human/accounts/${accountId}`),

  listFlags: (query: { status?: FlagStatus; account?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.status) params.set('status', query.status);
    if (query.account) params.set('account', query.account);
    const qs = params.toString();
    return request<{ flags: Flag[] }>('GET', `/human/flags${qs ? `?${qs}` : ''}`);
  },

  getFlag: (flagId: string) =>
    request<FlagDetail>('GET', `/human/flags/${flagId}`),

  getCheck: (subject: string) =>
    request<Check>('GET', `/human/checks/${encodeURIComponent(subject)}`),

  sendHumanOperation: (op: HumanOp) =>
    request<{ status: string }>('POST', '/human/operations', { op }),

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
};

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
  const all = Array.isArray(res.data) ? res.data : [];
  const isOpen = (c: CourtCaseData) => OPEN_STATUSES.has(c.status);
  const counts = { all: all.length, open: all.filter(isOpen).length, closed: all.filter((c) => !isOpen(c)).length };
  const status = query.status ?? 'all';
  const data = status === 'all' ? all : all.filter((c) => (status === 'open' ? isOpen(c) : !isOpen(c)));
  return { ...res, data, meta: { total: data.length, page: 1, limit: Math.max(data.length, 1), counts } };
}
