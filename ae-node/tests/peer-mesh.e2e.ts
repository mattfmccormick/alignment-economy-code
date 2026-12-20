// Losing one machine does not cut the others off from each other (December 2026).
//
// Four machines that all had the same one as their seed were connected to that
// one only: it had no way to tell the others where the rest listened. With it
// down, three machines of four, enough to make blocks, could not reach each
// other and the chain stopped until it was back. Restarting one of them did
// not help either: nothing was remembered.
//
// Real nodes over real sockets on this machine.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { networkInterfaces, tmpdir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

import { AENode } from '../src/network/node.js';
import { DEFAULT_CONFIG } from '../src/node/config.js';
import { PeerManager, CLOSE_FULL, MAX_UNANSWERED_PINGS } from '../src/network/peer.js';
import { buildHandshake, createMessage } from '../src/network/messages.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { freshValidatorDb, makeValidator, type TestValidator } from './helpers/bft-chain.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`not within ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A port nothing listens on right now. */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

interface Machine {
  v: TestValidator;
  port: number;
  node: AENode | null;
  start(): AENode;
  stop(): void;
  peers(): number;
}

/** This computer's address on its own network, as another computer there would dial it. */
const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((a) => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))?.address;

/**
 * `n` machines. Every one but the first is given only the first one's address.
 * `lan`: they listen the way a node does when nothing is set (every address it
 * has), and dial each other at this computer's address on its own network.
 */
async function network(n: number, opts: { maxPeers?: number[]; lan?: string } = {}): Promise<Machine[]> {
  const host = opts.lan ?? '127.0.0.1';
  const dir = mkdtempSync(join(tmpdir(), 'ae-mesh-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const ports = await Promise.all(Array.from({ length: n }, freePort));
  return ports.map((port, i) => {
    const v = makeValidator(`validator-${i + 1}`);
    const { db, set }: { db: DatabaseSync; set: ReturnType<typeof freshValidatorDb>['set'] } = freshValidatorDb(v);
    const m: Machine = {
      v,
      port,
      node: null,
      start() {
        const node = new AENode(db, {
          nodeId: v.accountId,
          genesisHash: 'mesh-genesis',
          networkId: 'ae-test',
          p2pPort: port,
          p2pHost: opts.lan ? DEFAULT_CONFIG.p2pHost : host,
          seedNodes: i === 0 ? [] : [{ host, port: ports[0] }],
          maxPeers: opts.maxPeers?.[i],
          identity: v.identity,
          validatorSet: set,
          knownPeersPath: join(dir, `node-${i}.known-peers`),
        });
        node.start();
        m.node = node;
        return node;
      },
      stop() {
        m.node?.stop();
        m.node = null;
      },
      peers: () => m.node?.peerManager.getPeerCount() ?? -1,
    };
    cleanup.push(() => {
      m.stop();
      db.close();
    });
    return m;
  });
}

describe('machines that were all given the same one as their seed', () => {
  it('connect to each other, stay connected without it, and find each other again after a restart', async () => {
    const all = await network(4);
    for (const m of all) m.start();
    await until('everyone connected to everyone', () => all.every((m) => m.peers() === 3));

    const [hub, a, b, c] = all;
    hub.stop();
    await until('the hub is gone', () => [a, b, c].every((m) => m.peers() === 2));

    // One of the three restarts while the hub, its only configured seed, is down.
    c.stop();
    await until('c is gone', () => a.peers() === 1 && b.peers() === 1);
    c.start();
    await until('c is back among the others', () => [a, b, c].every((m) => m.peers() === 2));

    // The hub has no seeds at all, and is found again all the same.
    hub.start();
    await until('the hub is back too', () => all.every((m) => m.peers() === 3));

    // One connection per pair, whoever dialed whom.
    for (const m of all) {
      const ids = m.node!.peerManager.getConnectedPeers().map((p) => p.id);
      assert.equal(new Set(ids).size, 3);
    }
  });

  // With the setting every real node has, 0.0.0.0, a node took its own listening
  // address for one only this machine can reach and told nobody its port. Three
  // computers in one house were connected to the first one only (December 20,
  // 2026). The test above could not see it: it listens on 127.0.0.1.
  it('also with the default settings and real network addresses', { skip: lanAddress ? false : 'no network' }, async () => {
    const all = await network(3, { lan: lanAddress });
    for (const m of all) m.start();
    await until('everyone connected to everyone', () => all.every((m) => m.peers() === 2));
    all[0].stop();
    await until('the other two still have each other', () => all[1].peers() === 1 && all[2].peers() === 1);
  });

  it('a machine that finds the seed full is sent on to the others', async () => {
    const all = await network(3, { maxPeers: [1, 20, 20] });
    all[0].start();
    all[1].start();
    await until('the seed has its one peer', () => all[0].peers() === 1 && all[1].peers() === 1);
    all[2].start();
    await until('the third is connected to the second', () => all[2].peers() === 1 && all[1].peers() === 2);
    assert.equal(all[0].peers(), 1);
  });
});

/** A socket stand-in: what is sent, and how it was closed. */
class FakeSocket {
  readyState = 1;
  sent: Array<{ type: string; data: unknown }> = [];
  closedWith: number | null = null;
  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as { type: string; data: unknown });
  }
  close(code?: number): void {
    this.closedWith = code ?? 1000;
  }
  terminate(): void {
    this.closedWith = 1006;
  }
}

describe('PeerManager and addresses', () => {
  const handle = (pm: PeerManager, raw: string, ws: FakeSocket, host: string) =>
    (pm as unknown as { onRawMessage: (ws: unknown, raw: Buffer, host: string, port: number) => void }).onRawMessage(
      ws,
      Buffer.from(raw),
      host,
      0,
    );
  const manager = (maxPeers = 20) => {
    const pm = new PeerManager(generateNodeIdentity(), 'self', 'g', 'ae-test', maxPeers);
    pm.setListenPort(9100);
    return pm;
  };
  /** Another node dials `pm` from `host`. */
  const join_ = (pm: PeerManager, nodeId: string, host: string, listenPort?: number, identity = generateNodeIdentity()) => {
    const ws = new FakeSocket();
    const hs = buildHandshake(identity, {
      nodeId,
      version: '0.1.0',
      blockHeight: 0,
      networkId: 'ae-test',
      genesisHash: 'g',
      nonce: '00'.repeat(16),
      listenPort,
    });
    handle(pm, createMessage('handshake', hs, nodeId, identity), ws, host);
    const ask = (type: 'get_peers' | 'pong') => handle(pm, createMessage(type, null, nodeId, identity), ws, host);
    return { ws, identity, ask };
  };
  const lastList = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'peers').at(-1)?.data as Array<{ host: string; port: number }>;

  it('records where a peer that dialed us listens, tells it where we do, and passes addresses on', () => {
    const pm = manager();
    const a = join_(pm, 'a', '10.0.0.1', 9000);
    const ack = a.ws.sent.find((m) => m.type === 'handshake_ack')!;
    assert.equal((ack.data as { listenPort?: number }).listenPort, 9100);
    const b = join_(pm, 'b', '::ffff:10.0.0.2', 9001);
    b.ask('get_peers');
    assert.deepEqual(lastList(b.ws).map(({ host, port }) => [host, port]), [['10.0.0.1', 9000]], 'the others, not itself');
  });

  it('works with a node of an older version, which does not say where it listens', () => {
    const pm = manager();
    const old = join_(pm, 'old', '10.0.0.1');
    assert.equal(pm.getPeerCount(), 1);
    assert.ok(old.ws.sent.some((m) => m.type === 'handshake_ack'));
    const b = join_(pm, 'b', '10.0.0.2', 9000);
    b.ask('get_peers');
    assert.deepEqual(lastList(b.ws), [], 'nothing to pass on');
  });

  it('a made-up listen port is ignored', () => {
    const pm = manager();
    for (const [i, port] of [-1, 0, 70_000, 1.5, '9000', null].entries()) {
      join_(pm, `n${i}`, '10.0.0.1', port as number);
    }
    assert.equal(pm.getPeerCount(), 6);
    assert.deepEqual(pm.getPeerList(), []);
  });

  it("this machine's own address is of no use to another machine", () => {
    const pm = manager();
    join_(pm, 'here', '127.0.0.1', 9000);
    const far = join_(pm, 'far', '10.0.0.2', 9000);
    far.ask('get_peers');
    assert.deepEqual(lastList(far.ws), []);
    const near = join_(pm, 'near', '127.0.0.1', 9001);
    near.ask('get_peers');
    assert.equal(lastList(near.ws).length, 2);

    // And is not believed when another machine sends it.
    const heard: unknown[] = [];
    pm.on('peers:discovered', (list: unknown[]) => heard.push(...list));
    const list = [
      { host: '127.0.0.1', port: 9000, nodeId: 'x' },
      { host: '10.0.0.5', port: 9000, nodeId: 'y' },
    ];
    handle(pm, createMessage('peers', list, 'far', far.identity), far.ws, '10.0.0.2');
    assert.deepEqual(heard, [list[1]]);
  });

  it('with no room left: answers, names others, and closes', () => {
    const pm = manager(1);
    join_(pm, 'a', '10.0.0.1', 9000);
    const b = join_(pm, 'b', '10.0.0.2', 9000);
    assert.deepEqual(b.ws.sent.map((m) => m.type), ['handshake_ack', 'peers']);
    assert.equal(lastList(b.ws).length, 1);
    assert.equal(b.ws.closedWith, CLOSE_FULL);
    assert.equal(pm.getPeerCount(), 1);
  });

  it('a peer that stopped answering is dropped, one that answers is not', () => {
    const pm = manager();
    const gone = join_(pm, 'gone', '10.0.0.1', 9000);
    const here = join_(pm, 'here', '10.0.0.2', 9000);
    const lost: string[] = [];
    pm.on('peer:disconnected', (p: { id: string }) => lost.push(p.id));
    for (let i = 0; i <= MAX_UNANSWERED_PINGS; i++) {
      assert.deepEqual(lost, []);
      pm.pingPeers();
      here.ask('pong');
    }
    assert.deepEqual(lost, ['gone']);
    assert.equal(gone.ws.closedWith, 1006);
    assert.equal(pm.getPeerCount(), 1);
  });

  it('a machine back from a lost connection is not turned away as a duplicate', () => {
    for (let i = 0; i < 8; i++) {
      // Random keys: the tiebreak between two live connections goes by them.
      const pm = manager();
      const first = join_(pm, 'a', '10.0.0.1', 9000);
      pm.pingPeers();
      pm.pingPeers();
      const again = join_(pm, 'a', '10.0.0.77', 9000, first.identity);
      assert.equal(again.ws.closedWith, null);
      assert.notEqual(first.ws.closedWith, null);
      assert.equal(pm.getConnectedPeers()[0].host, '10.0.0.77');
    }
  });
});
