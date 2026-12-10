import { Request, Response, NextFunction } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../../core/account.js';
import { getMinerByAccount } from '../../mining/registration.js';
import { getNetworkId } from '../../core/network-id.js';
import { getGenesisHash } from '../../core/chain-domain.js';
import {
  REQUEST_SIGNATURE_PREFIX,
  SIGNATURE_WINDOW_SECONDS,
  isWellFormedNonce,
  verifyRequestSignature,
} from '../../core/request-signing.js';
import { consumeNonce, nonceSeen } from './nonce-cache.js';

declare global {
  // Module augmentation of Express's Request is the standard pattern here;
  // it genuinely requires `namespace`, so the rule is disabled for this block.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      accountId?: string;
      minerId?: string;
    }
  }
}

/**
 * Header names for signed GET requests. A GET has no body, so its signature
 * travels in headers instead. Every other method carries the envelope in the
 * JSON body. The CORS middleware in server.ts allows these headers.
 */
const AUTH_HEADERS = {
  account: 'x-ae-account',
  timestamp: 'x-ae-timestamp',
  nonce: 'x-ae-nonce',
  signature: 'x-ae-signature',
} as const;

/**
 * Express app setting holding the public path prefix a reverse proxy puts in
 * front of /api/v1 ('' when there is none). createApp sets it; authMiddleware
 * reads it through req.app, so no route has to pass it along.
 */
export const API_PUBLIC_PATH_PREFIX_SETTING = 'ae.apiPublicPathPrefix';

/**
 * Check and tidy an operator's apiPublicPathPrefix. Returns '' for "no proxy
 * prefix" (unset, empty or "/"), otherwise a path that starts with "/" and has
 * no trailing "/", for example "/ae". Throws on anything else, so a typo stops
 * the node at startup instead of failing every signed request.
 */
export function normalizeApiPublicPathPrefix(raw: string | undefined): string {
  if (raw === undefined) return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (trimmed === '') return '';
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(trimmed) || trimmed.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new Error(
      `apiPublicPathPrefix ${JSON.stringify(raw)} is not a plain URL path. Use the part a reverse proxy puts ` +
        'in front of /api/v1, for example "/ae" when the public address is https://example.org/ae/api/v1.',
    );
  }
  // Express matches routes without regard to case, so compare the same way.
  const lower = trimmed.toLowerCase();
  if (lower === '/api/v1' || lower.startsWith('/api/v1/')) {
    throw new Error(
      `apiPublicPathPrefix ${JSON.stringify(raw)} starts with /api/v1, the node's own path. Give only the part ` +
        'in front of /api/v1, for example "/ae".',
    );
  }
  return trimmed;
}

function deny(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ success: false, error: { code, message } });
}

/**
 * Verify a v2 signed request (see core/request-signing.ts for the exact bytes).
 *
 * Where the envelope lives:
 *   - GET / HEAD: headers X-AE-Account, X-AE-Timestamp, X-AE-Nonce,
 *     X-AE-Signature. The signed payload is {}. The query string is part of
 *     the signed path, so query parameters are covered too.
 *   - everything else: JSON body { accountId, timestamp, nonce, signature,
 *     payload }. Route handlers read their parameters from `payload`, which is
 *     exactly what was signed.
 *
 * Version 1 envelopes (no nonce) are refused outright. Accepting them "for a
 * while" would keep the hole open for exactly as long, since an attacker simply
 * chooses the old format.
 */
export function authMiddleware(db: DatabaseSync) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const isRead = req.method === 'GET' || req.method === 'HEAD';

    let accountId: unknown;
    let timestamp: unknown;
    let nonce: unknown;
    let signature: unknown;
    let payload: unknown;

    if (isRead) {
      accountId = req.get(AUTH_HEADERS.account);
      const ts = req.get(AUTH_HEADERS.timestamp);
      timestamp = ts !== undefined && /^\d{1,15}$/.test(ts) ? Number(ts) : ts;
      nonce = req.get(AUTH_HEADERS.nonce);
      signature = req.get(AUTH_HEADERS.signature);
      payload = {};
    } else {
      // Default to {} rather than destructuring req.body directly.
      //
      // express.json() leaves req.body undefined when there is no parseable
      // JSON body (no Content-Type, an empty body). Destructuring that threw a
      // TypeError, which the error handler turned into a 500, so the most
      // likely malformed request reported itself as a server fault instead of
      // the 401 it is.
      ({ accountId, timestamp, nonce, signature, payload } = req.body ?? {});
    }

    if (!accountId || !timestamp || !signature || !nonce) {
      deny(
        res,
        401,
        'AUTH_MISSING',
        `Missing accountId, timestamp, nonce, or signature. This node only accepts ${REQUEST_SIGNATURE_PREFIX} signed requests` +
          (isRead ? ' (for a GET, send them as X-AE-* headers)' : ''),
      );
      return;
    }

    // The payload must be PRESENT and an object, even when empty (audit #15).
    //
    // An absent payload used to be treated as a signature over {}, while route
    // handlers that read parameters out of req.body then acted on UNSIGNED
    // data. Requiring a present object means what the route sees is what was
    // signed. An empty payload is fine, but it must be sent as `payload: {}`.
    if (payload === undefined || payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      deny(
        res,
        401,
        'AUTH_MISSING_PAYLOAD',
        'Request must include a signed `payload` object (send {} if there are no parameters)',
      );
      return;
    }

    if (
      typeof accountId !== 'string' ||
      typeof signature !== 'string' ||
      typeof timestamp !== 'number' ||
      !Number.isSafeInteger(timestamp) ||
      !isWellFormedNonce(nonce)
    ) {
      deny(
        res,
        401,
        'AUTH_MALFORMED',
        'accountId and signature must be strings, timestamp an integer (unix seconds), nonce 32 to 128 lower-case hex characters',
      );
      return;
    }

    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > SIGNATURE_WINDOW_SECONDS) {
      deny(res, 401, 'AUTH_EXPIRED', 'Request timestamp is more than 5 minutes from the node clock');
      return;
    }

    // Cheap check first: a replay of a request we already accepted is refused
    // without spending a signature verification on it.
    if (nonceSeen(db, 'req', accountId, nonce)) {
      deny(res, 401, 'AUTH_REPLAY', 'This signed request was already used. Sign a fresh one.');
      return;
    }

    const account = getAccount(db, accountId);
    if (!account) {
      deny(res, 401, 'ACCOUNT_NOT_FOUND', `Account not found: ${accountId}`);
      return;
    }

    // req.originalUrl is the request target exactly as it arrived here (path
    // plus query string), before any router stripped its mount prefix. With
    // no proxy in between, that is the string the client signed.
    //
    // Behind a reverse proxy that serves the API under a prefix (the public
    // /ae/api/v1/x reaches this node as /api/v1/x), a client that signs the
    // URL it calls (the SDK, scripts) signed /ae/api/v1/x. The operator names
    // that prefix (apiPublicPathPrefix / AE_API_PUBLIC_PATH_PREFIX) and the
    // signature may then cover either form. The wallet and miner always sign
    // the path from /api/v1 on, which is what arrives here, so they keep
    // working too. Both forms name this one route: the prefix may not itself
    // start with /api/v1, so prefix + path can never read as another route.
    const signed = {
      networkId: getNetworkId(db),
      genesisHash: getGenesisHash(db),
      method: req.method,
      accountId,
      timestamp,
      nonce,
      payload,
    };
    const publicPrefix = req.app.get(API_PUBLIC_PATH_PREFIX_SETTING) as string | undefined;
    const valid =
      verifyRequestSignature({ ...signed, path: req.originalUrl }, signature, account.publicKey) ||
      (!!publicPrefix &&
        verifyRequestSignature({ ...signed, path: publicPrefix + req.originalUrl }, signature, account.publicKey));
    if (!valid) {
      // One code for every mismatch (wrong key, wrong route, wrong network,
      // altered payload): the signature simply does not cover this request.
      deny(res, 401, 'AUTH_INVALID', 'Invalid signature for this request');
      return;
    }

    const used = consumeNonce(db, 'req', accountId, nonce, timestamp);
    if (used === 'replay') {
      deny(res, 401, 'AUTH_REPLAY', 'This signed request was already used. Sign a fresh one.');
      return;
    }
    if (used === 'full') {
      res.set('Retry-After', '30');
      deny(res, 503, 'AUTH_BUSY', 'The node is handling too many signed requests right now. Try again shortly.');
      return;
    }

    req.accountId = accountId;
    next();
  };
}

/**
 * After authMiddleware: allow the request only when the account named in the
 * URL parameter is the signed-in account. Used on reads of private data
 * (contacts, recurring transfers, vouch-request messages, tag history), where
 * "only the owner may look" is the whole rule.
 */
export function requireSelf(param: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.accountId || req.params[param] !== req.accountId) {
      deny(res, 403, 'NOT_OWNER', 'You can only read your own records');
      return;
    }
    next();
  };
}

export function minerAuthMiddleware(db: DatabaseSync) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.accountId) {
      res.status(401).json({
        success: false,
        error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
      });
      return;
    }

    const miner = getMinerByAccount(db, req.accountId);
    if (!miner) {
      res.status(403).json({
        success: false,
        error: { code: 'NOT_A_MINER', message: 'Account is not an active miner' },
      });
      return;
    }

    req.minerId = miner.id;
    next();
  };
}
