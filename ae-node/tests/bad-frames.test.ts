// One malformed WebSocket frame must not stop the node. `ws` reports it as an
// 'error' event on the socket; a socket without a listener for that throws,
// and the node exits on an uncaught exception (node/cli.ts). Both places that
// accept sockets had one without: the apps' live updates (/ws), and the peer
// port once 64 connections were waiting for their handshake. Anyone who could
// reach the port could do it.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';

import { setupWebSocket } from '../src/api/websocket.js';
import { PeerManager } from '../src/network/peer.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { freshValidatorDb, makeValidator } from './helpers/bft-chain.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

// Two reserved bits set, which no extension here uses.
const BAD_FRAME = Buffer.from([0xff, 0xff, 0, 0, 0, 0]);

async function listening(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** An open WebSocket connection, held at the level of bytes. */
function open(port: number, path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    s.on('error', reject);
    s.once('data', () => {
      s.on('error', () => {});
      resolve(s);
    });
    cleanups.push(() => s.destroy());
  });
}

function closed(s: Socket): Promise<void> {
  if (s.closed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new Error('the connection was not closed')), 5000);
    s.once('close', () => {
      clearTimeout(late);
      resolve();
    });
  });
}

/** What nothing caught while `run` was going on. */
async function uncaughtDuring(run: () => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const before = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', (e) => seen.push(e.message));
  try {
    await run();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    process.removeAllListeners('uncaughtException');
    for (const l of before) process.on('uncaughtException', l);
  }
  return seen;
}

describe('a malformed frame', () => {
  it('on the live updates closes that connection only', async () => {
    const { db } = freshValidatorDb(makeValidator('validator-1'));
    const server = createServer();
    const wss = setupWebSocket(server, db);
    cleanups.push(() => wss.close());
    const port = await listening(server);

    const uncaught = await uncaughtDuring(async () => {
      const s = await open(port, '/ws');
      s.write(BAD_FRAME);
      await closed(s);
      // Nor does one that claims to be larger than any message an app sends:
      // it is refused on its size, before its content is taken in.
      const big = await open(port, '/ws');
      const head = Buffer.alloc(14);
      head.writeUInt16BE(0x81ff, 0);
      head.writeBigUInt64BE(50n * 1024n * 1024n, 2);
      big.write(head);
      await closed(big);
    });
    assert.deepEqual(uncaught, []);

    const app = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    cleanups.push(() => app.terminate());
    app.on('open', () => app.send(JSON.stringify({ type: 'subscribe' })));
    const reply = await new Promise<string>((r) => app.once('message', (d) => r(String(d))));
    assert.match(reply, /subscribe:error/, 'it still answers');
  });

  it('on the peer port closes that connection only, also when many wait for their handshake', async () => {
    const pm = new PeerManager(generateNodeIdentity(), 'a', 'g', 'ae-test');
    cleanups.push(() => pm.disconnectAll());
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws, req) => pm.handleIncomingConnection(ws, req.socket.remoteAddress ?? ''));
    cleanups.push(() => wss.close());
    const port = await listening(server);

    const uncaught = await uncaughtDuring(async () => {
      const first = await open(port, '/');
      first.write(BAD_FRAME);
      await closed(first);
      for (let i = 0; i < 64; i++) await open(port, '/');
      const last = await open(port, '/');
      last.write(BAD_FRAME);
      await closed(last);
    });
    assert.deepEqual(uncaught, []);
  });
});

describe('connections that never shake hands', () => {
  it('do not keep others out: the newest gets a place, at the cost of the address that holds the most', async () => {
    const pm = new PeerManager(generateNodeIdentity(), 'a', 'g', 'ae-test');
    cleanups.push(() => pm.disconnectAll());
    const server = createServer();
    const wss = new WebSocketServer({ server });
    const from: string[] = [];
    wss.on('connection', (ws) => pm.handleIncomingConnection(ws, from.shift()!));
    cleanups.push(() => wss.close());
    const port = await listening(server);
    const dial = (address: string) => {
      from.push(address);
      return open(port, '/');
    };

    const slow = await dial('10.0.0.1');
    const silent: Socket[] = [];
    for (let i = 0; i < 80; i++) silent.push(await dial('10.0.0.9'));
    await closed(silent[16]);
    const stillOpen = silent.filter((s) => !s.closed).length;
    assert.equal(stillOpen, 63, 'no more than 64 at once');
    assert.equal(silent[79].closed, false);
    assert.equal(slow.closed, false, 'the one from elsewhere kept its place, though it came first');
  });
});
