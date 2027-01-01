// Typed HTTP client for the ae-node API. Wraps `fetch` so consumers can
// just call `client.getAccount(id)` and get back a typed Account without
// hand-rolling URL construction or response unwrapping.
//
// Conventions:
//   - Bigints round-trip as base-10 strings on the wire (matches ae-node's
//     own JSON encoding).
//   - Display amounts (what humans see in a UI) are converted to base
//     units (PRECISION = 10^8) before signing. The signing helpers in
//     this module take bigints directly — callers can use BigInt(Math.round(...)).
//   - Each method returns the parsed `data` field from the API's
//     {success, data, error} envelope. On failure we throw so callers
//     get exception-style flow instead of having to check success on
//     every call.
//   - Auth-gated calls are signed with ae-request-v3 (see signing.ts): the
//     signature covers the node's network id and genesis hash, the method,
//     the path, the account, the time, a single-use nonce and the payload.
//     The client reads both from GET /status once and caches them.

import {
  randomNonce,
  signRequest,
  signTransactionPayload,
  signVouchCreate,
  type ChainDomain,
} from './signing.js';
import {
  DEFAULT_REGISTRATION_POW_BITS,
  signAccountRegistration,
  type AccountRegistration,
  type RegistrationProgress,
} from './registration.js';
import { deriveAccountId } from './crypto.js';
import type {
  Account,
  ApiResponse,
  Block,
  CourtCase,
  CourtCaseDetail,
  JuryAssignment,
  MyCourtCase,
  MinerStatus,
  NetworkStatus,
  Product,
  Space,
  Transaction,
  TransactionPayload,
  VouchesForAccount,
} from './types.js';

export interface ClientOptions {
  /** Base URL pointing at the API root, e.g. http://localhost:3000/api/v1 */
  baseUrl: string;
  /** Optional fetch override for non-browser environments / testing. */
  fetch?: typeof globalThis.fetch;
}

export class AlignmentEconomyClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(opts: ClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  // The node's network id and chain, from GET /status, cached as promises so
  // concurrent first calls share one read (a failed read is not cached).
  //
  // When the cache is dropped (December 2026): a node can be restarted on a
  // fresh chain under the same network id (a new genesis block). The cache
  // used to live as long as the client, so every signed call after such a
  // relaunch failed until the caller knew to call resetNetworkId(). Now it is
  // dropped once it is CHAIN_CACHE_MS old, when the node refuses a signature,
  // and when any /status answer names another network or genesis block, the
  // same rules the wallet follows.
  private networkIdPromise: Promise<string> | null = null;
  private networkIdAt = 0;
  private cachedNetworkId: string | null = null;
  private chainDomainPromise: Promise<ChainDomain> | null = null;
  private chainDomainAt = 0;
  private cachedDomain: ChainDomain | null = null;

  /** A /status answer that names another network or genesis block than the cached ones drops the cache. */
  private watchStatus(data: unknown): void {
    const d = data as { networkId?: unknown; genesisHash?: unknown } | null;
    const networkId = typeof d?.networkId === 'string' ? d.networkId : null;
    const genesisHash = typeof d?.genesisHash === 'string' ? d.genesisHash : null;
    const idMoved = networkId !== null && this.cachedNetworkId !== null && networkId !== this.cachedNetworkId;
    const chainMoved =
      this.cachedDomain !== null &&
      ((networkId !== null && networkId !== this.cachedDomain.networkId) ||
        (genesisHash !== null && genesisHash !== this.cachedDomain.genesisHash));
    if (idMoved || chainMoved) this.resetNetworkId();
  }

  private async request<T>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
    const init: RequestInit = {
      method,
      headers: { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const url = `${this.baseUrl}${path}`;
    const res = await this.fetchImpl(url, init);
    let parsed: ApiResponse<T> | T;
    try {
      parsed = (await res.json()) as ApiResponse<T> | T;
    } catch {
      throw new SDKError(`Server returned non-JSON (${res.status})`, 'PARSE_ERROR', res.status);
    }
    // Error bodies are { success: false, error } with no data field, so look
    // at success first; otherwise the node's error code (AUTH_INVALID,
    // OP_NOT_APPLICABLE, ...) would be lost behind a generic HTTP_ERROR.
    if (
      typeof parsed === 'object' && parsed !== null && 'success' in parsed &&
      ('data' in parsed || (parsed as { success: unknown }).success === false)
    ) {
      const wrapped = parsed as ApiResponse<T>;
      if (!wrapped.success) {
        const err = wrapped.error;
        const code = err?.code ?? 'API_ERROR';
        // A refused signature may mean the node is on another chain now (a
        // fresh genesis); forget the cached one so the next call reads it.
        if (SIGNATURE_REFUSED_CODES.has(code) || /signature does not verify/i.test(err?.message ?? '')) this.resetNetworkId();
        throw new SDKError(
          err?.message ?? 'API request failed',
          code,
          res.status,
          err?.details,
          err as Record<string, unknown> | undefined,
        );
      }
      if (method === 'GET' && path === '/status') this.watchStatus(wrapped.data);
      return wrapped.data;
    }
    if (!res.ok) {
      throw new SDKError(`HTTP ${res.status}`, 'HTTP_ERROR', res.status);
    }
    if (method === 'GET' && path === '/status') this.watchStatus(parsed);
    return parsed as T;
  }

  // ─── Signing plumbing ───────────────────────────────────────────────

  /**
   * The node's network id (GET /status), cached for up to CHAIN_CACHE_MS
   * (see the note on the cache above). Every request signature and payment
   * signature includes it, so a signature made for one network is useless on
   * another. A failed read is not cached.
   */
  async getNetworkId(): Promise<string> {
    if (this.networkIdPromise && Date.now() - this.networkIdAt > CHAIN_CACHE_MS) this.networkIdPromise = null;
    if (!this.networkIdPromise) {
      this.networkIdAt = Date.now();
      const p: Promise<string> = this.request<{ networkId?: string }>('GET', '/status').then(
        (status) => {
          if (typeof status.networkId !== 'string' || status.networkId.length === 0) {
            throw new SDKError('Node did not report a network id on /status', 'NETWORK_ID_UNAVAILABLE', 0);
          }
          if (this.networkIdPromise === p) this.cachedNetworkId = status.networkId;
          return status.networkId;
        },
      );
      this.networkIdPromise = p;
      p.catch(() => {
        if (this.networkIdPromise === p) this.networkIdPromise = null;
      });
    }
    return this.networkIdPromise;
  }

  /** Forget the cached network id and chain, for example after pointing at another node. */
  resetNetworkId(): void {
    this.networkIdPromise = null;
    this.chainDomainPromise = null;
    this.cachedNetworkId = null;
    this.cachedDomain = null;
  }

  /**
   * The chain this node is on: its network id and genesis block hash (GET
   * /status), cached for up to CHAIN_CACHE_MS (see the note on the cache
   * above). Every operation that rides a block (vouches included) and every
   * account registration is signed over both.
   */
  async getChainDomain(): Promise<ChainDomain> {
    if (this.chainDomainPromise && Date.now() - this.chainDomainAt > CHAIN_CACHE_MS) this.chainDomainPromise = null;
    if (!this.chainDomainPromise) {
      this.chainDomainAt = Date.now();
      const p: Promise<ChainDomain> = this.request<{ networkId?: string; genesisHash?: string }>('GET', '/status').then(
        (status) => {
          if (typeof status.networkId !== 'string' || status.networkId.length === 0) {
            throw new SDKError('Node did not report a network id on /status', 'NETWORK_ID_UNAVAILABLE', 0);
          }
          if (typeof status.genesisHash !== 'string' || status.genesisHash.length === 0) {
            throw new SDKError('Node did not report a genesis hash on /status', 'GENESIS_HASH_UNAVAILABLE', 0);
          }
          const domain = { networkId: status.networkId, genesisHash: status.genesisHash };
          if (this.chainDomainPromise === p) this.cachedDomain = domain;
          return domain;
        },
      );
      this.chainDomainPromise = p;
      p.catch(() => {
        if (this.chainDomainPromise === p) this.chainDomainPromise = null;
      });
    }
    return this.chainDomainPromise;
  }

  /**
   * The path the node will see for `path`, which is what gets signed. This
   * assumes baseUrl reaches the node without a proxy rewriting the path.
   */
  private signedPath(path: string): string {
    const u = new URL(this.baseUrl + path);
    return u.pathname + u.search;
  }

  /**
   * Send an ae-request-v3 signed call. GETs carry the signature in X-AE-*
   * headers over an empty payload; other methods carry
   * { accountId, timestamp, nonce, signature, payload } in the body.
   */
  async signedRequest<T>(
    method: string,
    path: string,
    signer: { accountId: string; privateKey: string },
    payload: object = {},
  ): Promise<T> {
    const { networkId, genesisHash } = await this.getChainDomain();
    const upper = method.toUpperCase();
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = randomNonce();
    const signedPayload = upper === 'GET' ? {} : payload;
    const signature = signRequest(
      { networkId, genesisHash, method: upper, path: this.signedPath(path), accountId: signer.accountId, timestamp, nonce, payload: signedPayload },
      signer.privateKey,
    );
    if (upper === 'GET') {
      return this.request<T>(upper, path, undefined, {
        'X-AE-Account': signer.accountId,
        'X-AE-Timestamp': String(timestamp),
        'X-AE-Nonce': nonce,
        'X-AE-Signature': signature,
      });
    }
    return this.request<T>(upper, path, { accountId: signer.accountId, timestamp, nonce, signature, payload });
  }

  // ─── Health ─────────────────────────────────────────────────────────

  async getHealth(): Promise<{ status: string; timestamp: number }> {
    return this.request('GET', '/health');
  }

  /** Node status, including the networkId every signature must name. */
  async getStatus(): Promise<{ status: string; networkId: string; [key: string]: unknown }> {
    return this.request('GET', '/status');
  }

  // ─── Accounts ───────────────────────────────────────────────────────

  /**
   * Ask the network to create an account for a keypair you generated yourself
   * (generateKeyPair or mnemonicToKeypair). Signs the registration with the
   * private key and does the proof of work locally (about a second at the
   * default difficulty; onProgress reports it), then sends only the public
   * key, the signature and the nonce. The private key never leaves this
   * process.
   *
   * The account does not exist yet when this returns: the answer is
   * { accountId, pending: true } and a block adds the account shortly after.
   * Follow with waitForAccount(accountId). If the account already exists the
   * answer is { pending: false, alreadyRegistered: true, account } and no work
   * is done. Calling again with the same key is harmless.
   */
  async createAccount(
    type: Account['type'],
    publicKey: string,
    privateKey: string,
    opts: { onProgress?: (p: RegistrationProgress) => void; signal?: AbortSignal; inviteCode?: string | null } = {},
  ): Promise<CreateAccountResult> {
    const accountId = deriveAccountId(publicKey.toLowerCase());
    try {
      const account = await this.getAccount(accountId);
      return { accountId, publicKey: account.publicKey, pending: false, alreadyRegistered: true, account };
    } catch (err) {
      if (!(err instanceof SDKError && err.code === 'NOT_FOUND')) throw err;
    }
    // Fresh status every time: the difficulty rises in a busy hour.
    const status = await this.getStatus();
    const rules = (status as { accountRegistration?: { powBits?: number } }).accountRegistration;
    const reg = await signAccountRegistration({
      domain: await this.getChainDomain(),
      publicKey,
      privateKey,
      type,
      powBits: rules?.powBits ?? DEFAULT_REGISTRATION_POW_BITS,
      inviteCode: opts.inviteCode,
      onProgress: opts.onProgress,
      signal: opts.signal,
    });
    return this.submitAccountRegistration(reg);
  }

  /** Send an already-built registration (see signAccountRegistration). Same answer as createAccount. */
  async submitAccountRegistration(reg: AccountRegistration): Promise<CreateAccountResult> {
    return this.request('POST', '/accounts', {
      type: reg.type,
      publicKey: reg.publicKey,
      nonce: reg.nonce,
      signature: reg.signature,
      inviteId: reg.inviteId ?? null,
      inviteSignature: reg.inviteSignature ?? null,
    });
  }

  /**
   * Wait until a block has added the account, polling GET /accounts/:id.
   * Throws SDKError REGISTRATION_TIMEOUT after timeoutMs (default 90 seconds),
   * REGISTRATION_DROPPED as soon as the node says it let the registration go
   * (it waited too long, or a busy hour raised the proof of work: send a fresh
   * one), and, when repostAfterMs is given, REGISTRATION_STALE once the node
   * has held it that long with no block taking it. registerAccount handles
   * all three for you.
   */
  async waitForAccount(
    accountId: string,
    opts: { timeoutMs?: number; pollMs?: number; repostAfterMs?: number; signal?: AbortSignal } = {},
  ): Promise<Account> {
    const started = Date.now();
    const deadline = started + (opts.timeoutMs ?? 90_000);
    const pollMs = opts.pollMs ?? 1_000;
    for (;;) {
      if (opts.signal?.aborted) throw new SDKError('Stopped waiting for the account', 'CANCELLED', 0);
      try {
        return await this.getAccount(accountId);
      } catch (err) {
        if (!(err instanceof SDKError && err.code === 'NOT_FOUND')) throw err;
        const dropped = err.error?.dropped as { reason?: string; message?: string } | undefined;
        if (err.error?.pending !== true && dropped) {
          throw new SDKError(
            dropped.message ?? `The node let the registration for ${accountId} go. Send a fresh one.`,
            'REGISTRATION_DROPPED',
            0,
            { reason: dropped.reason },
          );
        }
        if (err.error?.pending === true && opts.repostAfterMs !== undefined && Date.now() - started >= opts.repostAfterMs) {
          throw new SDKError(
            `The registration for ${accountId} has waited a while with no block taking it. Send a fresh one.`,
            'REGISTRATION_STALE',
            0,
          );
        }
      }
      if (Date.now() >= deadline) {
        throw new SDKError(
          `Account ${accountId} was not added to the chain in time. The node may be catching up; call waitForAccount again.`,
          'REGISTRATION_TIMEOUT',
          0,
        );
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * createAccount and waitForAccount together, the way the Alignment Economy
   * wallet does it. If the node drops the registration, or it sits pending
   * longer than repostAfterMs (default 60 seconds, about six blocks at the
   * default pace: the validators may never have got it), a fresh registration
   * is made and sent, up to `attempts` times in all (default 3). The node
   * keeps the account's place in line and passes the fresh one to its peers.
   * Throws REGISTRATION_TIMEOUT when every attempt ran out.
   */
  async registerAccount(
    type: Account['type'],
    publicKey: string,
    privateKey: string,
    opts: {
      timeoutMs?: number;
      pollMs?: number;
      repostAfterMs?: number;
      attempts?: number;
      /** The invite code of the person adding this account. */
      inviteCode?: string | null;
      onProgress?: (p: RegistrationProgress) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<Account> {
    const attempts = Math.max(1, Math.floor(opts.attempts ?? 3));
    let accountId = deriveAccountId(publicKey.toLowerCase());
    for (let i = 0; i < attempts; i++) {
      const sent = await this.createAccount(type, publicKey, privateKey, { onProgress: opts.onProgress, signal: opts.signal, inviteCode: opts.inviteCode });
      if (sent.account) return sent.account;
      accountId = sent.accountId;
      try {
        return await this.waitForAccount(accountId, {
          timeoutMs: opts.timeoutMs,
          pollMs: opts.pollMs,
          signal: opts.signal,
          repostAfterMs: opts.repostAfterMs ?? 60_000,
        });
      } catch (err) {
        if (!(err instanceof SDKError && (err.code === 'REGISTRATION_DROPPED' || err.code === 'REGISTRATION_STALE'))) throw err;
      }
    }
    throw new SDKError(
      `Account ${accountId} was not added to the chain after ${attempts} registrations. The node may be catching up; try again later.`,
      'REGISTRATION_TIMEOUT',
      0,
    );
  }

  async getAccount(id: string): Promise<Account> {
    return this.request('GET', `/accounts/${encodeURIComponent(id)}`);
  }

  async getTransactions(
    id: string,
    opts: { page?: number; limit?: number } = {},
  ): Promise<{ transactions: Transaction[]; total: number }> {
    const page = opts.page ?? 1;
    const limit = opts.limit ?? 50;
    return this.request('GET', `/accounts/${encodeURIComponent(id)}/transactions?page=${page}&limit=${limit}`);
  }

  // ─── Transactions ───────────────────────────────────────────────────

  /**
   * Submit a signed transaction. Caller is responsible for building +
   * signing the payload with their account's private key. See
   * `signTransaction` below for the canonical helper (it needs the
   * chain from `getChainDomain()`).
   */
  async submitTransaction(opts: {
    accountId: string;
    timestamp: number;
    signature: string;
    payload: TransactionPayload;
  }): Promise<{ transaction: Transaction; fee: string; netAmount: string }> {
    return this.request('POST', '/transactions', opts);
  }

  /**
   * Look up a single transaction by id. Returns the full Transaction
   * (incl. receiverSignature on in-person txs and blockNumber once
   * committed). Throws SDKError with code='NOT_FOUND' (httpStatus=404)
   * for unknown ids.
   */
  async getTransaction(id: string): Promise<Transaction> {
    return this.request('GET', `/transactions/${encodeURIComponent(id)}`);
  }

  // ─── Network ────────────────────────────────────────────────────────

  async getNetworkStatus(): Promise<NetworkStatus> {
    return this.request('GET', '/network/status');
  }

  async getBlocks(opts: { page?: number; limit?: number } = {}): Promise<{ blocks: Block[]; total: number; page: number; limit: number }> {
    const page = opts.page ?? 1;
    const limit = opts.limit ?? 20;
    return this.request('GET', `/network/blocks?page=${page}&limit=${limit}`);
  }

  /**
   * Look up a single block by height. Throws SDKError with code='NOT_FOUND'
   * (httpStatus=404) for a height that doesn't exist yet.
   */
  async getBlock(number: number): Promise<Block> {
    return this.request('GET', `/network/blocks/${number}`);
  }

  // ─── Founder ────────────────────────────────────────────────────────

  /**
   * Ask the node to make a node identity key and a VRF key for a validator
   * THAT node will run. The node writes the private halves to a key file in its
   * own data folder (start it with AE_NODE_KEY_PATH pointing there) and returns
   * only the public keys. Call it on the validator's own node, never someone
   * else's.
   */
  async createValidatorKeys(): Promise<{ nodePublicKey: string; vrfPublicKey: string }> {
    return this.request('POST', '/founder/validator-keys', {});
  }

  /**
   * Build a genesis spec from the founding validators' PUBLIC keys: each one's
   * account key (from their own wallet) and node and VRF keys (from their own
   * node, see createValidatorKeys). Returns the public spec and its hash for
   * the out-of-band check. No private key is sent or returned; the node refuses
   * a request that carries one.
   *
   * Changed in 0.4.0: this used to take validatorCount / names and return every
   * validator's keystore, private keys included. The node now refuses that.
   */
  async generateGenesis(opts: {
    networkId: string;
    validators: Array<{ name: string; accountPublicKey: string; nodePublicKey: string; vrfPublicKey: string }>;
    initialEarnedDisplay?: number;
    stakeDisplay?: number;
    genesisTimestamp?: number;
  }): Promise<{
    spec: { networkId: string; accounts: Array<{ publicKey: string; validator?: unknown }> };
    specHash: string;
  }> {
    return this.request('POST', '/founder/generate-genesis', opts);
  }

  // ─── Court (read-only) ──────────────────────────────────────────────
  //
  // The node answers with plain lists; these keep the SDK's named shapes
  // ({ cases }, { assignments }) so callers can grow without a breaking change.

  /** Up to 200 cases, open ones first, newest first. */
  async getCases(): Promise<{ cases: CourtCase[] }> {
    const cases = await this.request<CourtCase[]>('GET', '/court/cases');
    return { cases };
  }

  /** One case: the case, its posts, every round's jury, held voucher stakes and juror results. */
  async getCase(id: string): Promise<CourtCaseDetail> {
    return this.request('GET', `/court/cases/${encodeURIComponent(id)}`);
  }

  /** Seats this account holds on open cases, with whether its vote is sealed and revealed. */
  async getJuryDuty(accountId: string): Promise<{ assignments: JuryAssignment[] }> {
    const assignments = await this.request<JuryAssignment[]>('GET', `/court/jury-duty/${encodeURIComponent(accountId)}`);
    return { assignments };
  }

  /** Cases this account is a party to (challenger, defendant, or the other account of a duplicate case). */
  async getMyCases(accountId: string): Promise<{ cases: MyCourtCase[] }> {
    const cases = await this.request<MyCourtCase[]>('GET', `/court/my-cases/${encodeURIComponent(accountId)}`);
    return { cases };
  }

  // ─── Miners / Vouches (read-only) ───────────────────────────────────

  /**
   * Whether an account is registered as a miner. Returns `{isMiner: false}`
   * for non-miner accounts, `{isMiner: true, miner: {...}}` otherwise.
   */
  async getMinerStatus(accountId: string): Promise<MinerStatus> {
    return this.request('GET', `/miners/status/${encodeURIComponent(accountId)}`);
  }

  /**
   * Active vouches received and given by this account. Each carries the
   * staked amount (bigint as base-10 string).
   */
  async getVouches(accountId: string): Promise<VouchesForAccount> {
    return this.request('GET', `/miners/vouches/${encodeURIComponent(accountId)}`);
  }

  /**
   * Vouch for another account (WP v2: percentage-based).
   * Locks `stakePercent`% of the voucher's total holdings.
   *
   * Two signatures: the vouch_create operation itself (it rides the chain and
   * every node re-checks it), and the ae-request-v3 signature on the HTTP
   * call. The node accepts the op and applies it when the next block commits,
   * so the answer means "queued", not "done".
   */
  async submitVouch(opts: {
    voucherId: string;
    voucherPrivateKey: string;
    vouchedId: string;
    stakePercent: number;
  }): Promise<{ status: string; vouchId: string }> {
    const timestamp = Math.floor(Date.now() / 1000);
    const op = signVouchCreate(
      opts.voucherId,
      opts.vouchedId,
      opts.stakePercent,
      timestamp,
      opts.voucherPrivateKey,
      await this.getChainDomain(),
    );
    return this.signedRequest('POST', '/miners/vouches', { accountId: opts.voucherId, privateKey: opts.voucherPrivateKey }, { op });
  }

  // ─── Tags (read-only) ───────────────────────────────────────────────

  /** All registered durable-good products eligible to receive supportive flow. */
  async getProducts(): Promise<{ products: Product[] }> {
    return this.request('GET', '/tags/products');
  }

  /** All registered physical spaces eligible to receive ambient flow. */
  async getSpaces(): Promise<{ spaces: Space[] }> {
    return this.request('GET', '/tags/spaces');
  }

  /** Current day number + cycle phase (idle / between_cycles / ...) */
  async getCurrentDay(): Promise<{ day: number; cyclePhase: string }> {
    return this.request('GET', '/tags/today');
  }
}

/** What POST /accounts answers. */
export interface CreateAccountResult {
  accountId: string;
  publicKey: string;
  type?: Account['type'];
  /** true until a block carries the registration; then use waitForAccount / getAccount. */
  pending: boolean;
  alreadyRegistered?: boolean;
  account?: Account;
}

/** How long the client trusts its cached network id and chain before reading /status again (as the wallet does). */
export const CHAIN_CACHE_MS = 60_000;

/** The codes a node answers with when a signature does not verify. */
const SIGNATURE_REFUSED_CODES = new Set(['AUTH_INVALID', 'INVALID_SIGNATURE', 'INVALID_OP_SIGNATURE', 'INVALID_COUNTERSIGNATURE']);

export class SDKError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly httpStatus: number,
    public readonly details?: unknown,
    /**
     * The node's error object as sent, for fields beyond code and message:
     * GET /accounts/:id answers NOT_FOUND with `pending` (a registration is
     * waiting for a block) and `dropped` ({ reason, message }: the node let
     * it go, send a fresh one).
     */
    public readonly error?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SDKError';
  }
}

/**
 * Helper: build the canonical signing payload + sign it with the user's
 * private key (ae-tx-v3). Returns `{ timestamp, signature }` ready to be
 * passed to `submitTransaction`. `domain` is the node's network id and
 * genesis hash from `client.getChainDomain()`: the signature names both so a
 * payment cannot be replayed on another chain. The receiver-side countersignature for
 * in-person transactions is the same signature made with the receiver's key
 * (pass `timestamp` so both parties sign the same moment); it has to be
 * obtained out-of-band (see whitepaper §6.3).
 */
export function signTransaction(opts: {
  from: string;
  to: string;
  amountBaseUnits: bigint;
  pointType: TransactionPayload['pointType'];
  isInPerson?: boolean;
  recipientIsHuman?: boolean;
  memo?: string;
  privateKey: string;
  domain: ChainDomain;
  timestamp?: number;
}): { timestamp: number; signature: string } {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  // Key set matters: the node rebuilds
  // { from, to, amount, pointType, isInPerson, recipientIsHuman, memo } and
  // verifies over that, so every field must carry the value sent on the wire
  // or the signature is rejected with INVALID_SIGNATURE.
  const payload = {
    from: opts.from,
    to: opts.to,
    amount: opts.amountBaseUnits.toString(),
    pointType: opts.pointType,
    isInPerson: opts.isInPerson ?? false,
    recipientIsHuman: opts.recipientIsHuman ?? false,
    memo: opts.memo ?? '',
  };
  const signature = signTransactionPayload(payload, timestamp, opts.privateKey, opts.domain);
  return { timestamp, signature };
}
