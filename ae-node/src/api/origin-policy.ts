// Which browser origins may talk to this node, over HTTP (corsMiddleware in
// server.ts) and WebSocket (setupWebSocket in websocket.ts). One rule, one
// place, so the two cannot drift apart.
//
// THE DESKTOP APPS AND THE "null" ORIGIN
//
// The packaged wallet and miner load their pages from file://. Chromium sends
// such pages' requests with the Origin "null" (older Electron sent "file://").
// But a sandboxed iframe on ANY web page also sends "null". So allow-listing
// "null" for the desktop app's sake let every site the user visited read the
// public data of the node the app runs on 127.0.0.1.
//
// Now "null" and "file://" are never allowed by the allow-list alone. The
// desktop app's main process makes a random token at every launch, hands it to
// the node it spawns (env AE_DESKTOP_ORIGIN_TOKEN), and adds it as the
// X-AE-Desktop-Token header to every request its own window makes to that node
// (ae-app/electron/main.cjs, ae-miner/electron/main.cjs). A "null" or "file://"
// request is accepted only when that header matches. A web page never sees the
// token: it lives in the app's main process and the node's environment.
//
// Preflights. A browser asks permission (OPTIONS) before a request that carries
// custom headers, and the header the app adds may or may not ride on that
// preflight depending on where Electron inserts it. So OPTIONS from a desktop
// origin is answered whether or not the token is present. That is safe: a
// preflight runs no route and returns no data, and the request that follows
// still needs the token.
//
// '*' in the allow-list still allows every origin, "null" included. It is an
// explicit operator choice for a public read-only node.

import { timingSafeEqual } from 'node:crypto';

/** Request header that carries the per-launch desktop token. */
export const DESKTOP_TOKEN_HEADER = 'X-AE-Desktop-Token';

/** Origins a file:// page reports. Accepted only with the desktop token. */
const DESKTOP_ORIGINS: ReadonlySet<string> = new Set(['null', 'file://']);

/** A token shorter than this could be guessed; refuse to run with one. */
const MIN_DESKTOP_TOKEN_LENGTH = 32;

export interface OriginPolicy {
  readonly allowAll: boolean;
  readonly allowed: ReadonlySet<string>;
  readonly desktopToken: Buffer | null;
}

/**
 * Build the policy. `desktopToken` is the per-launch secret from the desktop
 * app (undefined or '' when this node was not started by one). Throws on a
 * token too short to be secret, so a misconfiguration stops the node at
 * startup.
 */
export function buildOriginPolicy(allowedOrigins: readonly string[], desktopToken?: string | null): OriginPolicy {
  let token: Buffer | null = null;
  if (desktopToken) {
    if (desktopToken.length < MIN_DESKTOP_TOKEN_LENGTH) {
      throw new Error(
        `AE_DESKTOP_ORIGIN_TOKEN must be at least ${MIN_DESKTOP_TOKEN_LENGTH} characters of random data ` +
          '(the desktop apps generate 64 hex characters at every launch).',
      );
    }
    token = Buffer.from(desktopToken, 'utf8');
  }
  return {
    allowAll: allowedOrigins.includes('*'),
    // Listing "null" or "file://" does not allow them; see the header comment.
    allowed: new Set(allowedOrigins.filter((o) => !DESKTOP_ORIGINS.has(o))),
    desktopToken: token,
  };
}

export function isDesktopOrigin(origin: string): boolean {
  return DESKTOP_ORIGINS.has(origin);
}

export function desktopTokenMatches(policy: OriginPolicy, presented: string | string[] | undefined): boolean {
  if (!policy.desktopToken || typeof presented !== 'string') return false;
  const given = Buffer.from(presented, 'utf8');
  return given.length === policy.desktopToken.length && timingSafeEqual(given, policy.desktopToken);
}

/**
 * May a request carrying this Origin header go ahead? `presentedToken` is the
 * request's X-AE-Desktop-Token header, if any. Requests with no Origin at all
 * (curl, scripts, other nodes) are the caller's business, not this function's.
 */
export function isOriginAllowed(
  policy: OriginPolicy,
  origin: string,
  presentedToken: string | string[] | undefined,
): boolean {
  if (policy.allowAll) return true;
  if (DESKTOP_ORIGINS.has(origin)) return desktopTokenMatches(policy, presentedToken);
  return policy.allowed.has(origin);
}
