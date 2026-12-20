// The windows people see at home, in plain English: the node's
// (node/plain-log.ts) and the wallet's and miner app's (scripts/app-window.mjs).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PlainLog } from '../src/node/plain-log.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

function plain(start = Date.UTC(2026, 11, 20, 14)) {
  const clock = { now: start };
  const log = new PlainLog(() => clock.now);
  /** What it shows, without the time in front. */
  const say = (level: 'info' | 'warn' | 'error', tag: string, msg: string, detail?: string) =>
    log.line(level, tag, msg, detail)?.replace(/^\s*\d+:\d\d:\d\d [AP]M {2}/, '') ?? null;
  return { clock, log, say };
}

describe('PlainLog', () => {
  it('says what happens in everyday words, and leaves the inner workings out', () => {
    const { say, log } = plain();
    assert.match(log.title, /^Node - press Ctrl\+C here/);
    assert.equal(say('info', 'blocks', 'BFT committed block 465 (0 txs)'), 'Block 465 added (0 payments)');
    assert.equal(say('info', 'blocks', 'BFT committed block 466 (1 txs)'), 'Block 466 added (1 payment)');
    assert.match(log.title, /^Node - block 466 - press Ctrl\+C here/);
    assert.equal(say('info', 'p2p', 'peer connected 0265833aa7… (192.168.1.5:9000, height 3); 2 peer(s) total'), 'Connected to 2 other computers');
    assert.equal(say('info', 'p2p', 'peer disconnected 0265833aa7… (192.168.1.5:9000); 1 peer(s) left'), 'A computer left. Connected to 1 other computer');
    assert.equal(say('info', 'p2p', 'peer disconnected 0265833aa7… (192.168.1.5:9000); 0 peer(s) left'), 'A computer left. Not connected to any other computer');
    assert.equal(say('info', 'bft', 'Block 12: 0265833aa707… votes now; 57e129346f36… votes now. 3 voting.'), '3 computers sign blocks now');
    assert.equal(say('warn', 'bft', 'round FAILED h=447 r=0 → r=1 (no lock)'), 'Block 447 is taking longer than usual. Trying again');
    for (const msg of ['round start h=466 r=0', 'locked h=465 r=0 on 0b555139f8…']) assert.equal(say('info', 'bft', msg), null);
    assert.equal(say('info', 'node', '========================================'), null);
  });

  it('says when the network is paused, and how many computers it takes', () => {
    const text = plain().say('warn', 'bft', 'PAUSED at h=9 r=4: 1 of 3 validators are taking part and 2 are needed. No new blocks until more are back.');
    assert.equal(text, 'The network is paused: 1 of the 3 computers that sign blocks is here, and it takes 2. It goes on by itself when more are back');
  });

  it('never leaves out what went wrong, also when it has no words for it', () => {
    const { say, clock } = plain();
    assert.equal(say('error', 'cli', 'Failed to start node', 'Config file not found: x.json'), 'PROBLEM: Failed to start node: Config file not found: x.json');
    assert.equal(say('warn', 'some-new-tag', 'something odd'), 'Note: something odd');
    assert.equal(say('warn', 'some-new-tag', 'something odd'), null, 'once a minute');
    clock.now += 60_000;
    assert.equal(say('warn', 'some-new-tag', 'something odd'), 'Note: something odd');
    clock.now -= 3_600_000;
    assert.equal(say('warn', 'some-new-tag', 'something odd'), 'Note: something odd', 'also after the clock was put back');
  });

  it('while catching up, shows where it is every few seconds, not every block', () => {
    const { say, clock, log } = plain();
    const synced = (n: number) => say('info', 'blocks', `Synced historical block ${n} (0 txs replayed, 0 validator changes applied)`);
    assert.equal(synced(1), 'Catching up: at block 1');
    assert.equal(synced(2), null);
    assert.match(log.title, /block 2 /);
    clock.now += 2_000;
    assert.equal(synced(300), 'Catching up: at block 300');
  });
});

/** Start a program, and collect what its window would show. */
function run(args: string[], cwd: string, env: Record<string, string>) {
  const child: ChildProcess = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let shown = '';
  child.stdout!.on('data', (d) => (shown += d));
  child.stderr!.on('data', (d) => (shown += d));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  cleanup.push(async () => {
    child.kill();
    await exited;
  });
  const until = async (pattern: RegExp, seconds = 30) => {
    const end = Date.now() + seconds * 1000;
    while (!pattern.test(shown)) {
      if (Date.now() > end || child.exitCode !== null) assert.match(shown, pattern);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { until, exited, shown: () => shown };
}
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ae-window-'));
  cleanup.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return d;
}
const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => r(port));
    });
  });

describe("the node's window", () => {
  // The rules above match the text of log messages. This fails when one of the important ones is reworded.
  it('a real node: starts, signs, adds blocks', async () => {
    const dir = tempDir();
    const node = run(['--import', 'tsx', 'src/node/cli.ts'], resolve('.'), {
      AE_LOG_STYLE: 'plain',
      AE_DB_PATH: join(dir, 'node.db'),
      AE_API_PORT: String(await freePort()),
      AE_P2P_PORT: String(await freePort()),
      AE_P2P_HOST: '127.0.0.1',
      AE_BLOCK_INTERVAL_MS: '300',
      AE_BFT_STARTUP_DELAY_MS: '100',
    });
    await node.until(/Block 2 added \(0 payments\)/);
    assert.match(node.shown(), /The node is running\. Keep this window open/);
    assert.match(node.shown(), /This computer signs blocks now/);
    assert.doesNotMatch(node.shown(), /^\{|"level"|round start|PROBLEM/m);
  });

  it('a node that cannot start says why', async () => {
    const node = run(['--import', 'tsx', 'src/node/cli.ts', '--config=no-such-file.json'], resolve('.'), { AE_LOG_STYLE: 'plain' });
    assert.equal(await node.exited, 1);
    assert.match(node.shown(), /PROBLEM: Failed to start node: Config file not found: .*no-such-file\.json/);
  });
});

describe("the wallet's and the miner app's window", () => {
  const script = resolve('../scripts/app-window.mjs');
  /** An app folder whose web server is `code`. */
  const app = (code: string) => {
    const dir = tempDir();
    mkdirSync(join(dir, 'node_modules/vite/bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/vite/bin/vite.js'), code);
    return dir;
  };
  const server = `require('node:http').createServer((q, r) => r.end('ok')).listen(Number(process.argv[process.argv.indexOf('--port') + 1]), 'localhost'); process.stdin.on('end', () => process.exit()).resume();`;

  it('says it runs, where the network is, and when the node is off', async () => {
    let status: unknown = { chain: { blockHeight: 739, state: 'running' }, network: { peers: 2 } };
    const api = createHttpServer((_q, r) => r.end(JSON.stringify(status)));
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
    const port = await freePort();
    const window = run([script, 'Wallet', String(port)], app(server), { AE_API_URL: url, AE_WINDOW_EVERY_MS: '100' });
    await window.until(/Wallet is running\. The network is at block 739\. Connected to 2 other computers/);
    assert.match(window.shown(), new RegExp(`Wallet is open at http://localhost:${port}`));
    status = { chain: { blockHeight: 740, state: 'paused' }, network: { peers: 1 } };
    await window.until(/The network is paused at block 740\. Connected to 1 other computer$/m);
    api.closeAllConnections();
    await new Promise((r) => api.close(r));
    await window.until(/The node on this computer does not answer/);
  });

  it('says why when the app cannot start', async () => {
    const window = run([script, 'Miner app', '5174'], app(`console.error('Port 5174 is already in use'); process.exit(1);`), { AE_API_URL: 'http://127.0.0.1:1' });
    assert.equal(await window.exited, 1);
    assert.match(window.shown(), /PROBLEM: the miner app stopped by itself[\s\S]*Port 5174 is already in use/);
  });
});
