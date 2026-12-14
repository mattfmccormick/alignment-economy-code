import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage, Server } from 'http';
import { EventEmitter } from 'events';
import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../core/account.js';
import { getNetworkId } from '../core/network-id.js';
import { getGenesisHash } from '../core/chain-domain.js';
import {
  SIGNATURE_WINDOW_SECONDS,
  isWellFormedNonce,
  verifySubscribeSignature,
} from '../core/request-signing.js';
import { consumeNonce, nonceSeen } from './middleware/nonce-cache.js';
import { DESKTOP_TOKEN_HEADER, buildOriginPolicy, isOriginAllowed } from './origin-policy.js';
import { publicBlockEvent } from './public-block.js';
import { logger } from '../node/logger.js';

export const eventBus = new EventEmitter();

interface ClientInfo {
  ws: WebSocket;
  accountId: string | null;
  role: 'participant' | 'miner' | null;
}

const clients: ClientInfo[] = [];

const SUBSCRIBE_ROLES = new Set(['participant', 'miner']);

// Authenticate a subscribe handshake. The client signs
//   ae-ws-subscribe-v3\n<networkId>\n<genesisHash>\n<accountId>\n<role>\n<timestamp>\n<nonce>
// (subscribeSigningString in core/request-signing.ts) with their account key.
// The tag differs from HTTP requests, so a subscribe signature can never
// authorize an API call and an API signature can never open a subscription.
// The network id and genesis hash stop a handshake captured on one chain from
// working on another, and the nonce makes each handshake single-use. Without this, anyone
// who guesses an account ID could read someone else's live balances and case
// notifications.
function verifySubscribe(
  db: DatabaseSync,
  msg: Record<string, unknown>,
): { ok: true; accountId: string; role: 'participant' | 'miner' } | { ok: false; reason: string } {
  const { accountId, timestamp, nonce, signature } = msg;
  const role = msg.role ?? 'participant';
  if (!accountId || !timestamp || !signature || !nonce) {
    return { ok: false, reason: 'missing accountId, timestamp, nonce, or signature (ae-ws-subscribe-v3)' };
  }
  if (
    typeof accountId !== 'string' ||
    typeof signature !== 'string' ||
    typeof timestamp !== 'number' ||
    !Number.isSafeInteger(timestamp) ||
    !isWellFormedNonce(nonce) ||
    typeof role !== 'string' ||
    !SUBSCRIBE_ROLES.has(role)
  ) {
    return { ok: false, reason: 'malformed subscribe message' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > SIGNATURE_WINDOW_SECONDS) {
    return { ok: false, reason: 'timestamp outside 5-minute window' };
  }
  if (nonceSeen(db, 'ws', accountId, nonce)) {
    return { ok: false, reason: 'subscribe handshake already used' };
  }
  const account = getAccount(db, accountId);
  if (!account) {
    return { ok: false, reason: 'account not found' };
  }
  const valid = verifySubscribeSignature(
    { networkId: getNetworkId(db), genesisHash: getGenesisHash(db), accountId, role, timestamp, nonce },
    signature,
    account.publicKey,
  );
  if (!valid) {
    return { ok: false, reason: 'invalid signature' };
  }
  const used = consumeNonce(db, 'ws', accountId, nonce, timestamp);
  if (used !== 'ok') {
    return { ok: false, reason: used === 'replay' ? 'subscribe handshake already used' : 'node busy, retry shortly' };
  }
  return { ok: true, accountId, role: role as 'participant' | 'miner' };
}

/** The apps send one kind of message, the signed subscribe (about 7 kB). The default is 100 MiB. */
const MAX_CLIENT_MESSAGE_BYTES = 64 * 1024;

// `db` is required: without it we cannot verify the subscribe signature,
// and accepting an unverified `accountId` from the client would let
// anyone tap any account's event stream. Every real call site (api/server.ts
// and the WS tests in phase7 / phase65) already passes it; this signature
// just makes that contract explicit.
//
// `allowedOrigins` applies the same browser-origin rule as the HTTP API
// (corsMiddleware in server.ts, both built on api/origin-policy.ts). Browsers
// do not apply CORS to WebSockets, so without this any web page could open a
// socket to the local node. "null" / "file://" (the desktop apps, but also
// sandboxed iframes on any web page) connect only when the upgrade request
// carries the desktop app's per-launch token (`desktopToken`) in
// X-AE-Desktop-Token. Clients that send no Origin (Node scripts, tests) are
// unaffected. Omitted means no origin check, which only hand-built test
// servers do.
export function setupWebSocket(
  server: Server,
  db: DatabaseSync,
  allowedOrigins?: readonly string[],
  desktopToken?: string | null,
): WebSocketServer {
  const policy = allowedOrigins ? buildOriginPolicy(allowedOrigins, desktopToken) : null;
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
    verifyClient: (info: { origin?: string; req: IncomingMessage }) =>
      !policy ||
      !info.origin ||
      isOriginAllowed(policy, info.origin, info.req.headers[DESKTOP_TOKEN_HEADER.toLowerCase()]),
  });

  wss.on('connection', (ws) => {
    const client: ClientInfo = { ws, accountId: null, role: null };
    clients.push(client);

    // A malformed or oversized frame, or a connection that breaks off. The
    // socket closes by itself; but with no listener here the error is thrown,
    // and the node exits on an uncaught exception.
    ws.on('error', (err) => {
      logger.warn('api', `live updates connection failed: ${err.message}`);
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'subscribe') {
          const result = verifySubscribe(db, msg);
          if (!result.ok) {
            ws.send(JSON.stringify({ type: 'subscribe:error', reason: result.reason }));
            return;
          }
          client.accountId = result.accountId;
          client.role = result.role;
          ws.send(JSON.stringify({ type: 'subscribed', accountId: client.accountId, role: client.role }));
        }
      } catch {
        // ignore malformed messages
      }
    });

    ws.on('close', () => {
      const idx = clients.indexOf(client);
      if (idx >= 0) clients.splice(idx, 1);
    });
  });

  // General events: broadcast to all, signed in or not. block:new carries only
  // the header and per-lane counts: the emitters hand over the whole block,
  // tag entries (who was where, for how long) included. See public-block.ts.
  eventBus.on('block:new', (data) => {
    broadcast({ type: 'block:new', data: publicBlockEvent(data) });
  });
  for (const evt of ['rebase:complete', 'network:day-change']) {
    eventBus.on(evt, (data) => {
      broadcast({ type: evt, data });
    });
  }

  // Account-specific events
  for (const evt of [
    'balance:updated', 'transaction:received', 'transaction:sent',
    'allocation:minted', 'allocation:expired', 'score:changed',
    'vouch:received', 'vouch:withdrawn', 'verification:call-message',
    'court:filed-against', 'court:verdict', 'court:argument',
    'court:appeal', 'court:withdrawn', 'court:trial-demanded',
  ]) {
    eventBus.on(evt, (data: { accountId: string; [key: string]: unknown }) => {
      sendToAccount(data.accountId, { type: evt, data });
    });
  }

  // Miner-specific events
  for (const evt of [
    'verification:assigned', 'jury:called',
    'miner:tier-changed', 'miner:fee-earned', 'miner:bounty-earned',
  ]) {
    eventBus.on(evt, (data: { accountId: string; [key: string]: unknown }) => {
      sendToAccount(data.accountId, { type: evt, data });
    });
  }

  return wss;
}

function broadcast(message: unknown): void {
  const str = JSON.stringify(message);
  for (const client of clients) {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(str);
    }
  }
}

function sendToAccount(accountId: string, message: unknown): void {
  const str = JSON.stringify(message);
  for (const client of clients) {
    if (client.accountId === accountId && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(str);
    }
  }
}

export function getConnectedClients(): number {
  return clients.filter((c) => c.ws.readyState === WebSocket.OPEN).length;
}
