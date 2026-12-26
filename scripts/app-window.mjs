// An app's window in plain English (the wallet's, started by home-network.ps1):
// serves the app like `npm run dev`, and says every ten seconds that it runs and
// where the network is. Run in the app's own folder, with the name to show and
// the port:
//
//   node ../scripts/app-window.mjs "Wallet" 5173
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const [name = 'App', port = '5173'] = process.argv.slice(2);
const api = process.env.AE_API_URL ?? 'http://127.0.0.1:3000/api/v1';
const EVERY_MS = Number(process.env.AE_WINDOW_EVERY_MS ?? 10_000);

const say = (text) => console.log(`${new Date().toLocaleTimeString('en-US').padStart(11)}  ${text}`);
const title = (text) => {
  if (process.stdout.isTTY) process.title = `${name} - ${text} - keep this window open`;
};

/** What the node says about the network, in one sentence. */
async function network() {
  let res;
  let status;
  try {
    res = await fetch(`${api}/status`, { signal: AbortSignal.timeout(5_000) });
    status = await res.json();
  } catch {
    return { short: 'no node', text: 'The node on this computer does not answer. Look at its window, or start it with start-home-network.cmd' };
  }
  // Anything but a full status (a "too many requests" from the node, an error)
  // only changes this line: the app itself keeps running.
  const { chain, network: net } = status ?? {};
  if (!res.ok || !chain || !net) {
    const why = res.status === 429 ? 'is busy (too many requests from this computer just now)' : `answered with an error (${res.status})`;
    return { short: 'node busy', text: `The node ${why}. Trying again in a moment` };
  }
  const others = net.peers === 0 ? 'Not connected to any other computer' : `Connected to ${net.peers} other computer${net.peers === 1 ? '' : 's'}`;
  const where = {
    paused: `The network is paused at block ${chain.blockHeight}`,
    'cut-off': `The network is paused at block ${chain.blockHeight}`,
    'catching-up': `Catching up, at block ${chain.blockHeight}`,
    halted: `The node stopped at block ${chain.blockHeight}. Look at its window`,
  }[chain.state] ?? `The network is at block ${chain.blockHeight}`;
  return { short: `block ${chain.blockHeight}`, text: `${where}. ${others}` };
}

title('starting');
say(`Starting the ${name.toLowerCase()}...`);
// Its input stays open as long as this window runs: the server stops when it closes.
const server = spawn(process.execPath, [resolve('node_modules/vite/bin/vite.js'), '--port', port, '--strictPort'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});
/** The last things the server said, to show when it stops. */
const last = [];
const hear = (chunk) => {
  // eslint-disable-next-line no-control-regex
  for (const line of String(chunk).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/).filter((l) => l.trim())) {
    last.push(line);
    if (last.length > 15) last.shift();
    // Without the node running the server repeats this for every request.
    if (/error/i.test(line) && !/proxy error|ECONNREFUSED|AggregateError/i.test(line)) say(`PROBLEM: ${line.trim()}`);
  }
};
server.stdout.on('data', hear);
server.stderr.on('data', hear);

let stopping = false;
// Ctrl+C reaches the server by itself on Windows; elsewhere it may not.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => {
    stopping = true;
    server.kill();
  });
}
server.on('exit', (code) => {
  if (stopping) say('Stopped. You can close this window');
  else {
    say(`PROBLEM: the ${name.toLowerCase()} stopped by itself. The last it said:`);
    for (const line of last) console.log(`             ${line}`);
  }
  process.exit(stopping ? 0 : code || 1);
});

async function serving() {
  // "localhost" can be the IPv4 or the IPv6 address; fetch tries both.
  try {
    await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}
while (!(await serving())) await new Promise((r) => setTimeout(r, 300));
say(`${name} is open at http://localhost:${port}. Keep this window open`);
for (;;) {
  // Whatever goes wrong with this status line, the app keeps being served.
  try {
    const { short, text } = await network();
    title(short);
    say(`${name} is running. ${text}`);
  } catch (err) {
    say(`${name} is running. (Could not read the network's status: ${err?.message ?? err})`);
  }
  await new Promise((r) => setTimeout(r, EVERY_MS));
}
