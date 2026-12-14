// Who a node lets in, who it keeps, and how it finds the others again
// (network/peer.ts, network/discovery.ts). A whole network of real nodes:
// peer-mesh.e2e.ts.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { WebSocketServer } from 'ws';

import { PeerManager, CLOSE_DUPLICATE, CLOSE_FULL, MAX_UNANSWERED_PINGS, type PeerManagerOptions } from '../src/network/peer.js';
import { PeerDiscovery, type DiscoveryConfig } from '../src/network/discovery.js';
import { buildHandshake, createMessage } from '../src/network/messages.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import type { NetworkMessage } from '../src/network/types.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`not within ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A socket stand-in: what is sent, and how it was closed. */
class FakeSocket {
  readyState = 1;
  sent: Array<{ type: string; data: unknown }> = [];
  closedWith: number | null = null;
  _socket = { bytesRead: 0 };
  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as { type: string; data: unknown });
  }
  close(code = 1000, reason = ''): void {
    // As ws does.
    if (Buffer.byteLength(reason) > 123) throw new RangeError('The message must not be greater than 123 bytes');
    this.closedWith ??= code;
    this.readyState = 2;
  }
  terminate(): void {
    this.closedWith ??= 1006;
    this.readyState = 3;
  }
}

type Inside = {
  onRawMessage(ws: unknown, raw: Buffer, host: string, port: number): void;
  dropPeerOf(ws: unknown): void;
  outboundSockets: Map<unknown, { options: object; nonce: string; answered: boolean }>;
};
const inside = (pm: PeerManager) => pm as unknown as Inside;

function manager(maxPeers = 20, options: PeerManagerOptions = {}): PeerManager {
  const pm = new PeerManager(generateNodeIdentity(), 'self', 'g', 'ae-test', maxPeers, options);
  pm.setListenPort(9100);
  return pm;
}

/** Some node, as `pm` sees it over one connection. */
function visitor(pm: PeerManager, host = '10.0.0.1', identity = generateNodeIdentity()) {
  const ws = new FakeSocket();
  const say = (type: NetworkMessage['type'], data: unknown, as = identity) =>
    inside(pm).onRawMessage(ws, Buffer.from(createMessage(type, data, 'visitor', as)), host, 0);
  const handshake = (over: object = {}, as = identity, type: 'handshake' | 'handshake_ack' = 'handshake') =>
    say(
      type,
      buildHandshake(as, {
        nodeId: 'visitor',
        version: '0.1.0',
        blockHeight: 0,
        networkId: 'ae-test',
        genesisHash: 'g',
        nonce: '00'.repeat(16),
        ...over,
      }),
      as,
    );
  return { ws, identity, say, handshake };
}

describe('a handshake', () => {
  it('with a field of another kind or size than it should have is refused', () => {
    const pm = manager();
    const bad: object[] = [
      { nodeId: 5 },
      { nodeId: null },
      { nodeId: 'x'.repeat(129) },
      { version: {} },
      { version: 'x'.repeat(65) },
      { blockHeight: '7' },
      { blockHeight: -1 },
      { blockHeight: 1e300 },
      { nonce: 'x'.repeat(65) },
    ];
    for (const over of bad) {
      const v = visitor(pm);
      v.handshake(over);
      assert.equal(v.ws.closedWith, 4000, JSON.stringify(over).slice(0, 60));
      // The first of these used to become a peer, and end the process here.
      inside(pm).dropPeerOf(v.ws);
    }
    for (let i = 0; i <= MAX_UNANSWERED_PINGS; i++) pm.pingPeers();
    assert.equal(pm.getPeerCount(), 0);
  });

  it('is taken once per connection, so one connection is one peer', () => {
    const pm = manager();
    const v = visitor(pm);
    v.handshake();
    for (let i = 0; i < 25; i++) v.handshake({ nodeId: `n${i}` }, generateNodeIdentity());
    assert.equal(pm.getPeerCount(), 1);
    assert.equal(v.ws.sent.filter((m) => m.type === 'handshake_ack').length, 1);
  });

  it('is answered only by a node we dialed', () => {
    const pm = manager();
    const v = visitor(pm);
    v.handshake({}, v.identity, 'handshake_ack');
    assert.equal(pm.getPeerCount(), 0);
  });

  it("somebody using a validator's name does not keep the validator out", () => {
    const pm = manager();
    visitor(pm).handshake({ nodeId: 'validator-1' });
    const real = visitor(pm);
    real.handshake({ nodeId: 'validator-1' });
    assert.equal(real.ws.closedWith, null);
    assert.equal(pm.getPeerCount(), 2);
    const before = real.ws.sent.length;
    pm.sendTo(real.identity.publicKey, 'get_blocks', { fromHeight: 1, toHeight: 2 });
    assert.equal(real.ws.sent.length, before + 1, 'and what is meant for it goes to it');
  });
});

describe('places', () => {
  it('strangers leave some free, for nodes this one dials and for validators', () => {
    const validators = new Set<string>();
    const pm = manager(20, { isValidator: (k) => validators.has(k) });
    const strangers = Array.from({ length: 30 }, () => {
      const v = visitor(pm);
      v.handshake();
      return v;
    });
    assert.equal(pm.getPeerCount(), 12);
    assert.equal(strangers.filter((s) => s.ws.closedWith === CLOSE_FULL).length, 18);
    assert.equal(pm.getTrustedPeerCount(), 0);

    const join = () => {
      const v = visitor(pm);
      validators.add(v.identity.publicKey);
      v.handshake();
      return v.ws.closedWith;
    };
    for (let i = 0; i < 8; i++) assert.equal(join(), null);
    assert.deepEqual([pm.getPeerCount(), pm.getTrustedPeerCount()], [20, 8]);

    // Full. Another validator takes the place of a stranger, as long as there is one.
    for (let i = 0; i < 12; i++) assert.equal(join(), null);
    assert.deepEqual([pm.getPeerCount(), pm.getTrustedPeerCount()], [20, 20]);
    assert.ok(strangers.every((s) => s.ws.closedWith === CLOSE_FULL));
    assert.equal(join(), CLOSE_FULL);
  });
});

describe('two connections to one node', () => {
  it('both ends keep the one that was dialed later, in whatever order they arrive', () => {
    const now = Date.now();
    const nonce = (ms: number) => (now + ms).toString(16).padStart(12, '0') + 'ab'.repeat(10);
    const [first, second] = [nonce(0), nonce(1)];
    for (const order of [
      [first, second],
      [second, first],
    ]) {
      // The end that was dialed.
      const pm = manager();
      const identity = generateNodeIdentity();
      const conns = order.map((n) => {
        const v = visitor(pm, '10.0.0.1', identity);
        v.handshake({ nonce: n });
        return v.ws;
      });
      assert.deepEqual(conns.map((ws) => ws.closedWith), order.map((n) => (n === second ? null : CLOSE_DUPLICATE)));

      // The end that dialed.
      const dialer = manager();
      const acks = order.map((n) => {
        const v = visitor(dialer, '10.0.0.1', identity);
        inside(dialer).outboundSockets.set(v.ws, { options: {}, nonce: n, answered: false });
        v.handshake({}, identity, 'handshake_ack');
        return v.ws;
      });
      assert.deepEqual(acks.map((ws) => ws.closedWith), order.map((n) => (n === second ? null : CLOSE_DUPLICATE)));
    }
  });

  it('of an older version, which puts no time in the handshake, the last to arrive is kept as before', () => {
    const pm = manager();
    const identity = generateNodeIdentity();
    const [a, b] = ['ff'.repeat(16), '11'.repeat(16)].map((n) => {
      const v = visitor(pm, '10.0.0.1', identity);
      v.handshake({ nonce: n });
      return v.ws;
    });
    assert.deepEqual([a.closedWith, b.closedWith], [CLOSE_DUPLICATE, null]);
  });
});

describe('a connected peer', () => {
  it('is not taken for gone while a large message from it is still coming in', () => {
    const pm = manager();
    const v = visitor(pm);
    v.handshake();
    for (let i = 0; i < 20; i++) {
      v.ws._socket.bytesRead += 100_000;
      pm.pingPeers();
    }
    assert.equal(pm.getPeerCount(), 1);
    for (let i = 0; i <= MAX_UNANSWERED_PINGS; i++) pm.pingPeers();
    assert.equal(pm.getPeerCount(), 0);
  });

  it('is disconnected for a reason of any length', () => {
    const pm = manager();
    const v = visitor(pm);
    v.handshake();
    pm.banPeer(v.identity.publicKey, `bad sync block: ${'é'.repeat(200)}`);
    assert.deepEqual([v.ws.closedWith, pm.getPeerCount()], [4002, 0]);
  });

  it('is still heard after the clock was put back', () => {
    let now = 1_800_000_000_000;
    const pm = manager(20, { now: () => now });
    const v = visitor(pm);
    v.handshake();
    let got = 0;
    pm.on('prevote:received', () => got++);
    v.say('prevote', { n: 1 });
    now -= 3_600_000;
    v.say('prevote', { n: 2 });
    assert.equal(got, 2);
  });

  it('is told of, and believed about, only addresses that are of use where it is', () => {
    const pm = manager();
    visitor(pm, '192.168.1.5').handshake({ listenPort: 9000 });
    visitor(pm, '203.0.113.5').handshake({ listenPort: 9000 });
    const heard: string[] = [];
    pm.on('peers:discovered', (list: Array<{ host: string }>) => heard.push(...list.map((p) => p.host)));
    const far = visitor(pm, '203.0.113.9');
    far.handshake();
    far.say('get_peers', null);
    const list = far.ws.sent.at(-1)!.data as Array<{ host: string }>;
    assert.deepEqual(list.map((p) => p.host), ['203.0.113.5']);
    far.say('peers', ['2130706433', '0x7f.1', '::ffff:7f00:1', '0.0.0.0', '10.0.0.1', '203.0.113.77'].map((host) => ({ host, port: 80, nodeId: 'n' })));
    assert.deepEqual(heard, ['203.0.113.77']);
  });
});

// ── Over real connections, with everything that takes half a minute sped up ──

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

/** A peer manager that listens and looks for others. */
async function machine(name: string, config: Partial<DiscoveryConfig>, maxPeers = 20) {
  const port = await freePort();
  const pm = new PeerManager(generateNodeIdentity(), name, 'g', 'ae-test', maxPeers);
  const discovery = new PeerDiscovery(pm, { reconnectInterval: 150, peerExchangeInterval: 300, ...config });
  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  wss.on('connection', (ws, req) => pm.handleIncomingConnection(ws, req.socket.remoteAddress ?? ''));
  await new Promise<void>((r) => wss.once('listening', () => r()));
  pm.setListenPort(port);
  let up = true;
  const stop = () => {
    if (!up) return;
    up = false;
    discovery.stop();
    pm.disconnectAll();
    wss.close();
    for (const c of wss.clients) c.terminate();
  };
  cleanup.push(stop);
  return { name, port, pm, discovery, stop, peers: () => pm.getConnectedPeers().map((p) => p.id) };
}
const seed = (port: number) => ({ host: '127.0.0.1', port });

describe('discovery', () => {
  it('two halves that lost each other join up again, although each node has enough peers on its side', async () => {
    const first = await machine('first', { minPeers: 2 }, 8);
    first.discovery.start();
    const all: Array<Awaited<ReturnType<typeof machine>> & { side: string }> = [];
    for (const side of ['left', 'right']) {
      for (let i = 0; i < 4; i++) {
        const m = await machine(`${side}-${i}`, { minPeers: 2, stalled: () => true, seedNodes: [seed(first.port)] }, 8);
        all.push({ ...m, side });
      }
    }
    // A link between two places, which can be down.
    let down = false;
    const across = (port: number, side: string) => all.some((m) => m.port === port && m.side !== side);
    for (const m of all) {
      const dial = m.pm.connectToPeer.bind(m.pm);
      m.pm.connectToPeer = (host, port, options) => {
        if (down && across(port, m.side)) setTimeout(() => options?.onClosed?.(1006), 5);
        else dial(host, port, options);
      };
      m.discovery.start();
    }
    const links = () => all.reduce((n, m) => n + m.peers().filter((id) => id !== 'first' && !id.startsWith(m.side)).length, 0);
    const settled = () => all.every((m) => m.peers().filter((id) => id.startsWith(m.side)).length >= 2);
    await until('both halves are connected to each other', () => links() > 0 && settled());

    first.stop(); // their only seed, for good
    down = true;
    const cut = () => {
      for (const m of all) {
        for (const p of m.pm.getConnectedPeers()) {
          if (!p.id.startsWith(m.side)) (m.pm as unknown as { peers: Map<string, { ws: { terminate(): void } }> }).peers.get(p.publicKey)?.ws.terminate();
        }
      }
    };
    await until('the halves are apart, each in one piece', () => {
      cut(); // again: a connection may have been half made the first time
      return links() === 0 && settled();
    });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(links(), 0);
    down = false;
    await until('they are together again', () => links() > 0);
  });

  it('a node that is stopped while it dials leaves no connection behind', async () => {
    const hub = await machine('hub', {});
    hub.discovery.start();
    for (let i = 0; i < 5; i++) {
      const m = await machine(`n${i}`, { seedNodes: [seed(hub.port)] });
      m.discovery.start();
      await new Promise((r) => setTimeout(r, i * 2));
      m.stop();
    }
    await new Promise((r) => setTimeout(r, 300));
    await until('the hub is alone', () => hub.pm.getPeerCount() === 0, 2000);
  });

  it('several lost connections are all made again within seconds', async () => {
    const hub = await machine('hub', { reconnectInterval: 60_000 });
    const others = [await machine('a', {}), await machine('b', {}), await machine('c', {})];
    const book = (hub.discovery as unknown as { book: { addSeed(h: string, p: number): void } }).book;
    for (const m of others) book.addSeed('127.0.0.1', m.port);
    hub.discovery.start();
    await until('connected to all three', () => hub.pm.getPeerCount() === 3);
    // As if they had been connected for a while: those are dialed again soonest.
    const since = (hub.discovery as unknown as { connectedSince: Map<string, number> }).connectedSince;
    for (const key of since.keys()) since.set(key, Date.now() - 60_000);
    for (const m of others) m.pm.disconnectAll();
    await until('all three are gone', () => hub.pm.getPeerCount() === 0, 2000);
    await until('all three are back', () => hub.pm.getPeerCount() === 3, 5500);
  });
});
