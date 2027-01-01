import express, { type Request, type Response, type NextFunction } from 'express';
import { createServer } from 'http';
import { DatabaseSync } from 'node:sqlite';
import { accountRoutes, type AccountBroadcaster } from './routes/accounts.js';
import { transactionRoutes, type TxBroadcaster } from './routes/transactions.js';
import { networkRoutes } from './routes/network.js';
import { healthRoutes, type NodeIdentitySummary } from './routes/health.js';
import { adminRoutes } from './routes/admin.js';
import { contactRoutes } from './routes/contacts.js';
import { minerRoutes } from './routes/miners.js';
import { recurringRoutes } from './routes/recurring.js';
import { verificationRoutes } from './routes/verification.js';
import { courtRoutes, type CourtOpBroadcaster } from './routes/court.js';
import { validatorRoutes } from './routes/validators.js';
import { seatRoutes, type SeatHost } from './routes/seat.js';
import type { ValidatorChange } from '../core/consensus/validator-change.js';
import { tagRoutes } from './routes/tags.js';
import { standingOrderRoutes, type StandingOrderHost } from './routes/standing-orders.js';
import { humanRoutes, leakRoute, type HumanHost } from './routes/human.js';
import { peopleRoutes } from './routes/people.js';
import { founderRoutes } from './routes/founder.js';
import { evidenceRoutes, EVIDENCE_OPEN_CORS_PREFIX } from './routes/evidence.js';
import type { EvidenceHostConfig } from '../verification/evidence-host.js';
import { governanceRoutes, type ParamChangeBroadcaster } from './routes/governance.js';
import { insightsRoutes } from './routes/insights.js';
import { rateLimitMiddleware } from './middleware/rateLimit.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { errorHandler } from './middleware/errorHandler.js';
import { setupWebSocket } from './websocket.js';
import { buildOpenApiSpec } from './openapi.js';
import { logger } from '../node/logger.js';
import { DEFAULT_CORS_ORIGINS } from '../node/config.js';
import { API_PUBLIC_PATH_PREFIX_SETTING, normalizeApiPublicPathPrefix } from './middleware/auth.js';
import { DESKTOP_TOKEN_HEADER, buildOriginPolicy, desktopTokenMatches, isDesktopOrigin, isOriginAllowed } from './origin-policy.js';

// Request headers a browser may send cross-origin. The X-AE-* four carry the
// signature on signed GET requests (see middleware/auth.ts); X-AE-Desktop-Token
// is the desktop app's per-launch token (origin-policy.ts); X-Admin-Secret
// gates /admin; X-Request-Id lets a client supply its own trace id.
const CORS_ALLOWED_HEADERS = [
  'Content-Type',
  'X-AE-Account',
  'X-AE-Timestamp',
  'X-AE-Nonce',
  'X-AE-Signature',
  DESKTOP_TOKEN_HEADER,
  'X-Admin-Secret',
  'X-Request-Id',
].join(', ');

/**
 * CORS with an allowlist instead of "*".
 *
 * With "*", any web page the user happened to open could call their local
 * node from the browser and read the answers. Now:
 *   - no Origin header (curl, scripts, node-to-node, same-origin GETs): allowed,
 *     exactly as before. CORS is a browser rule; these callers are not browsers.
 *   - Origin on the list: allowed, and the response names that one origin.
 *   - Origin "null" or "file://" (the desktop apps' pages, but also sandboxed
 *     iframes on any web page): allowed only with the desktop app's per-launch
 *     token in X-AE-Desktop-Token. See origin-policy.ts.
 *   - Any other Origin: refused with 403, before any route runs. Refusing
 *     (rather than only leaving the CORS header off) also stops a web page that
 *     re-points its own domain name at 127.0.0.1 (DNS rebinding) from driving
 *     the node with requests the browser treats as same-origin.
 * A list containing '*' allows every origin (operator opt-in).
 *
 * Open paths: GET (and its preflight) under a prefix in `openPathPrefixes` is
 * answered for any Origin. Used for evidence files, which a miner's wallet
 * attached to ANOTHER node fetches from the node that holds them. Safe because
 * those routes return nothing without a valid signature from an account the chain
 * allows to see the panel, and no cookie or ambient credential exists for a
 * hostile page to borrow.
 */
export function corsMiddleware(
  allowedOrigins: readonly string[],
  desktopToken?: string | null,
  openPathPrefixes: readonly string[] = [],
) {
  const policy = buildOriginPolicy(allowedOrigins, desktopToken);
  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.get('origin');
    if (origin === undefined) {
      if (req.method === 'OPTIONS') { res.status(204).end(); return; }
      next();
      return;
    }
    if (
      (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') &&
      openPathPrefixes.some((prefix) => req.path.startsWith(prefix))
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', CORS_ALLOWED_HEADERS);
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After, Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.method === 'OPTIONS') { res.status(204).end(); return; }
      next();
      return;
    }
    // A desktop app's preflight is answered even without the token (it may not
    // ride on the preflight); the request that follows still needs it.
    const desktopPreflight = req.method === 'OPTIONS' && isDesktopOrigin(origin) && policy.desktopToken !== null;
    if (!desktopPreflight && !isOriginAllowed(policy, origin, req.get(DESKTOP_TOKEN_HEADER))) {
      res.status(403).json({
        success: false,
        error: {
          code: 'CORS_ORIGIN_DENIED',
          message: isDesktopOrigin(origin)
            ? `Origin ${origin} is accepted only from the desktop app that started this node.`
            : `Origin ${origin} is not allowed to call this node. ` +
              'The node operator can add it with AE_CORS_ORIGINS (or corsOrigins in the node config).',
        },
      });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', CORS_ALLOWED_HEADERS);
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After');
    // Signed GETs carry custom headers, so the browser preflights them. Let it
    // cache the answer for 10 minutes instead of asking before every read.
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  };
}

export interface CreateAppOptions {
  /**
   * Optional callback fired after a successful tx submission. The runner
   * provides it to gossip the tx to every validator. Hand-built test apps
   * omit it.
   */
  txBroadcaster?: TxBroadcaster;
  /**
   * Optional callback fired after an account is created. The runner provides
   * it so the new account reaches every peer; without it the account exists
   * only on this node and blocks carrying its transactions fail to replay
   * elsewhere. Hand-built test apps omit it.
   */
  accountBroadcaster?: AccountBroadcaster;
  /**
   * Who this node is, surfaced on GET /api/v1/status: whose computer it is and
   * whether it is voting.
   */
  nodeIdentity?: NodeIdentitySummary;
  /**
   * How many P2P peers this node currently has, surfaced on GET /status and
   * /metrics. Deferred (a getter) because the P2P node is constructed after the
   * API server. Hand-built test apps omit it.
   */
  getPeerCount?: () => number;
  /**
   * Gossip a signed vouch operation to peers so every node queues it for the
   * next block (audit #4/#16). Runner provides it in BFT mode; omitted otherwise.
   */
  vouchOpBroadcaster?: (op: unknown) => void;
  /** Gossip a signed miner operation to peers (audit #5/#6/#7). */
  minerOpBroadcaster?: (op: unknown) => void;
  /** Gossip a signed panel operation to peers (the last percentHuman writer). */
  panelOpBroadcaster?: (op: unknown) => void;
  /** Gossip a signed tagging operation to peers (audit #16). */
  taggingOpBroadcaster?: (op: unknown) => void;
  /** Gossip a signed court operation (already checked and queued here) to peers. */
  courtOpBroadcaster?: CourtOpBroadcaster;
  /** Standing orders (core/standing-order.ts): gossip, and whether blocks carry them yet. */
  standingOrders?: StandingOrderHost;
  /** Proof of human (human/): gossip for operations sent here. */
  human?: HumanHost;
  /** Gossip an approved protocol parameter change so every node queues it. */
  paramChangeBroadcaster?: ParamChangeBroadcaster;
  /** Gossip a computer's enrollment so every node queues it. */
  validatorChangeBroadcaster?: (change: ValidatorChange) => void;
  /** What this computer's own part in keeping the record is (node/seat-duty.ts). Hand-built test apps omit it. */
  seat?: SeatHost;
  /**
   * Browser origins allowed to call the API. See corsMiddleware above and
   * AENodeConfig.corsOrigins. Defaults to DEFAULT_CORS_ORIGINS (the local Vite
   * dev servers).
   */
  corsOrigins?: readonly string[];
  /**
   * The desktop app's per-launch token (see origin-policy.ts): with it, the
   * "null" / "file://" origin of the app's own window is accepted when the
   * request carries the token in X-AE-Desktop-Token. Defaults to the
   * AE_DESKTOP_ORIGIN_TOKEN environment variable, which the desktop apps set
   * on the node they spawn. Unset means those origins are always refused.
   */
  desktopOriginToken?: string;
  /**
   * The path a reverse proxy puts in front of /api/v1, for example '/ae' when
   * the public address is https://example.org/ae/api/v1. Signed requests may
   * then cover either the public path or the path this node sees (see
   * middleware/auth.ts). Defaults to AE_API_PUBLIC_PATH_PREFIX; see also
   * AENodeConfig.apiPublicPathPrefix.
   */
  apiPublicPathPrefix?: string;
  /**
   * Where this node tells miners to fetch evidence files it holds: the
   * operator's public API base URL (apiPublicUrl / AE_API_PUBLIC_URL) and, for
   * a one-validator chain, this node's local address. See
   * verification/evidence-host.ts. Hand-built test apps may omit it; the
   * address a request arrived on is then used on a solo chain.
   */
  evidenceHost?: EvidenceHostConfig;
  /**
   * Folder for the validator key files POST /founder/validator-keys writes.
   * Defaults to AE_VALIDATOR_KEY_DIR, else `validator-keys` next to the
   * database file (see routes/founder.ts).
   */
  validatorKeyDir?: string;
  /**
   * Express 'trust proxy' setting, for a node behind a reverse proxy: 'true',
   * a hop count, 'loopback', or a list of proxy addresses. Unset means the
   * node trusts no X-Forwarded-For header, which is right when clients
   * connect directly. Behind a proxy without it, every client shares the
   * proxy's address, so the rate limiter puts the whole public in one bucket.
   * Defaults to AE_TRUST_PROXY.
   */
  trustProxy?: string;
}

/** Turn a trust-proxy string into the value Express expects. */
export function parseTrustProxy(raw: string | undefined): boolean | number | string | undefined {
  const v = raw?.trim();
  if (!v || v === 'false') return undefined;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

/**
 * Is this request from this computer, with no proxy in between? A proxy on
 * the same machine also connects from 127.0.0.1, so any forwarding header
 * counts as remote.
 */
export function isDirectLocalRequest(req: Request): boolean {
  if (req.headers['x-forwarded-for'] || req.headers['forwarded'] || req.headers['x-real-ip']) return false;
  const addr = req.socket.remoteAddress ?? '';
  return addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.');
}

/**
 * The founder ceremony (making validator keys, writing the genesis file) is
 * for the operator at this computer. Anyone else who could reach it could use
 * up the key-file cap and block the real ceremony. AE_FOUNDER_ROUTES_REMOTE=1
 * opens it to other machines for an operator who runs the ceremony remotely.
 */
function founderLocalOnly(req: Request, res: Response, next: NextFunction): void {
  if (process.env.AE_FOUNDER_ROUTES_REMOTE === '1' || isDirectLocalRequest(req)) return next();
  res.status(403).json({
    success: false,
    error: {
      code: 'FOUNDER_LOCAL_ONLY',
      message: 'Network setup can only be run on the computer this node runs on.',
    },
  });
}

/**
 * Only a program on this computer may have the computer agree to be enrolled for
 * an account (routes/seat.ts). A web page open in a browser here is not such a
 * program: its origin has to be listed by name, and '*' lists none.
 */
function seatConsentLocalOnly(allowedOrigins: readonly string[], desktopToken?: string) {
  const policy = buildOriginPolicy(allowedOrigins.filter((o) => o !== '*'), desktopToken);
  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.get('origin');
    const mayAsk = origin === undefined || isOriginAllowed(policy, origin, req.get(DESKTOP_TOKEN_HEADER));
    if (mayAsk && isDirectLocalRequest(req)) return next();
    res.status(403).json({
      success: false,
      error: {
        code: 'SEAT_LOCAL_ONLY',
        message: mayAsk
          ? 'Open Mining in the wallet on the computer that runs the node to register that computer.'
          : `Pages from ${origin} may not register this computer. The node operator can list that address by name in corsOrigins.`,
      },
    });
  };
}

/** Body size limit for POST /founder/generate-genesis (50 validators with room to spare). */
const FOUNDER_GENESIS_BODY_LIMIT = '512kb';
// An approved parameter change carries one ML-DSA signature (about 6.6 KB of
// hex) per approving validator, up to MAX_APPROVALS_PER_CHANGE (256).
const PARAM_CHANGE_BODY_LIMIT = '2mb';

/**
 * Body size limit for POST /evidence/uploads: one 5 MB file as base64 (about
 * 6.7 MB) plus the signed envelope. The route still checks the decoded bytes.
 */
const EVIDENCE_UPLOAD_BODY_LIMIT = '7mb';

/** Desktop token from the options, else from the environment. */
function desktopOriginTokenFor(opts: CreateAppOptions): string | undefined {
  return opts.desktopOriginToken ?? process.env.AE_DESKTOP_ORIGIN_TOKEN;
}

export interface StartServerOptions extends CreateAppOptions {
  /**
   * Network interface to listen on. Defaults to '127.0.0.1' (this computer
   * only). Pass '0.0.0.0' to accept connections from other machines. See
   * AENodeConfig.apiHost.
   */
  host?: string;
}

export function createApp(db: DatabaseSync, opts: CreateAppOptions = {}) {
  const app = express();

  // Read by authMiddleware through req.app. Validated here so a bad value
  // stops the node at startup rather than failing every signed request.
  app.set(
    API_PUBLIC_PATH_PREFIX_SETTING,
    normalizeApiPublicPathPrefix(opts.apiPublicPathPrefix ?? process.env.AE_API_PUBLIC_PATH_PREFIX),
  );

  // Middleware. requestId runs first so every later step (and the error
  // handler) can log and return a stable request id. CORS runs before body
  // parsing so a refused origin costs the node nothing.
  const trustProxy = parseTrustProxy(opts.trustProxy ?? process.env.AE_TRUST_PROXY);
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy);

  app.use(requestIdMiddleware);
  app.use(
    corsMiddleware(opts.corsOrigins ?? DEFAULT_CORS_ORIGINS, desktopOriginTokenFor(opts), [EVIDENCE_OPEN_CORS_PREFIX]),
  );
  // The rate limiter runs before any body is read, so a flood of large
  // bodies is refused before the node spends memory parsing them.
  app.use(rateLimitMiddleware());
  app.use('/api/v1/founder', founderLocalOnly);
  app.use('/api/v1/node/seat/consent', seatConsentLocalOnly(opts.corsOrigins ?? DEFAULT_CORS_ORIGINS, desktopOriginTokenFor(opts)));
  // A genesis request carries each founding validator's ML-DSA public key
  // (about 4 KB of hex), so 50 validators pass the default 100 KB limit. Only
  // this path gets more room; the parser below skips a body already parsed.
  app.use('/api/v1/founder/generate-genesis', express.json({ limit: FOUNDER_GENESIS_BODY_LIMIT }));
  // An evidence upload is one photo or short video as base64; same pattern.
  app.use('/api/v1/evidence/uploads', express.json({ limit: EVIDENCE_UPLOAD_BODY_LIMIT }));
  app.use('/api/v1/governance/param-changes', express.json({ limit: PARAM_CHANGE_BODY_LIMIT }));
  app.use(express.json());

  // Routes
  // The add chain (docs/add-chain-plan.md) took the place of proof of human,
  // vouches, verification reviews and the court: their old doors refuse new
  // work. What they recorded can still be read.
  const gone: express.RequestHandler = (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    res.status(410).json({
      success: false,
      error: { code: 'SWITCHED_OFF', message: 'This is switched off: people join by being added, and flags go up the add chain (/api/v1/people).' },
    });
  };
  app.use('/api/v1/human', gone);
  app.use('/api/v1/verification', gone);
  app.use('/api/v1/court', gone);
  app.use(['/api/v1/miners/vouches', '/api/v1/miners/vouch-requests'], gone);
  app.use('/api/v1/accounts', accountRoutes(db, opts.accountBroadcaster));
  app.use(
    '/api/v1/transactions',
    transactionRoutes(db, opts.txBroadcaster),
  );
  app.use('/api/v1/network', networkRoutes(db, opts.nodeIdentity));
  const desktopPolicy = buildOriginPolicy([], desktopOriginTokenFor(opts));
  app.use(
    '/api/v1',
    healthRoutes(db, opts.nodeIdentity, opts.getPeerCount, (t) => desktopTokenMatches(desktopPolicy, t)),
  );
  app.use(
    '/api/v1/admin',
    adminRoutes(db, { localAccountId: opts.nodeIdentity?.accountId, getPeerCount: opts.getPeerCount }),
  );
  app.use('/api/v1/contacts', contactRoutes(db));
  app.use('/api/v1/miners', minerRoutes(db, opts.vouchOpBroadcaster, opts.minerOpBroadcaster));
  app.use('/api/v1/recurring', recurringRoutes(db));
  app.use('/api/v1/standing-orders', standingOrderRoutes(db, opts.standingOrders));
  app.use('/api/v1/people', peopleRoutes(db, opts.human));
  app.use('/api/v1/human', humanRoutes(db, opts.human));
  app.get('/api/v1/insights/leak', leakRoute(db));
  app.use('/api/v1/verification', verificationRoutes(db, opts.panelOpBroadcaster, opts.evidenceHost));
  app.use('/api/v1/evidence', evidenceRoutes(db, opts.evidenceHost));
  app.use('/api/v1/court', courtRoutes(db, opts.courtOpBroadcaster));
  app.use('/api/v1/validators', validatorRoutes(db, opts.validatorChangeBroadcaster));
  app.use('/api/v1/node', seatRoutes(opts.seat, isDirectLocalRequest));
  app.use('/api/v1/tags', tagRoutes(db, opts.taggingOpBroadcaster));
  app.use('/api/v1/governance', governanceRoutes(db, opts.paramChangeBroadcaster));
  // Life-fingerprint reports for miners: read-only, computed from the chain on demand.
  app.use('/api/v1/insights', insightsRoutes(db));
  app.use(
    '/api/v1/founder',
    founderRoutes(db, { validatorKeyDir: opts.validatorKeyDir ?? process.env.AE_VALIDATOR_KEY_DIR }),
  );

  // Machine-readable API contract, generated from the same zod schemas the
  // write routes validate against.
  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json(buildOpenApiSpec());
  });

  // Error handler (must be last)
  app.use(errorHandler);

  return app;
}

export function startServer(
  db: DatabaseSync,
  port: number = 3000,
  opts: StartServerOptions = {},
) {
  const app = createApp(db, opts);
  const server = createServer(app);
  const wss = setupWebSocket(server, db, opts.corsOrigins ?? DEFAULT_CORS_ORIGINS, desktopOriginTokenFor(opts));

  // The host used to be ignored (server.listen(port) binds every interface),
  // so a node meant for one computer was reachable by anyone on the same
  // network. Local only unless the operator says otherwise.
  const host = opts.host ?? '127.0.0.1';
  server.listen(port, host, () => {
    logger.info('api', 'AE Node API listening', { host, port });
  });

  return { app, server, wss };
}
