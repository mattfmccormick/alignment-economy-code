#!/usr/bin/env node
/**
 * End-to-end LAN multi-validator test.
 *
 * STATUS: WIP. The orchestration spins up three ae-node subprocesses,
 * each loads the genesis correctly and starts the BFT loop, but the
 * three peers don't currently form a mesh from the script even with
 * staggered boot + seed-node config. The same protocol code path runs
 * green in-process via tests/smoke-multiblock.test.ts (2 runners) and
 * the phase49+ multi-runner tests. Debugging the subprocess gap (likely
 * a peering/handshake nuance specific to the cli.ts wiring) is on the
 * to-do list. Until then this script gets you 80% of the way: it builds
 * the genesis, spawns nodes with the right env, polls /health. You can
 * leave the nodes running and inspect them manually via curl.
 *
 * Spins up three ae-node processes on localhost, each holding one of three
 * pre-allocated validator keystores from a shared genesis spec. They peer
 * via configured seed nodes (no NAT, no public bootstrap), run BFT
 * consensus, and produce blocks together. We assert that each node's
 * /api/v1/network/status reports a height >= MIN_HEIGHT and matching
 * latest-block hashes across the three nodes.
 *
 * This is the dev-time gate the milestone wanted: proof that the install
 * pipeline (Tasks 1-7) actually produces nodes capable of joining a real
 * BFT network. It mirrors what main.cjs does when it spawns ae-node from
 * a saved network-config.
 *
 * Usage from the repo root:
 *
 *   node scripts/test-lan-multi-validator.mjs
 *
 * Exit code 0 on success, non-zero on any failure. Output the height +
 * block hash from each runner so the user (or CI) can see what happened.
 *
 * The script writes per-run state to a fresh directory under the OS temp
 * dir; nothing pollutes the repo. SIGTERMs all children on exit (success
 * or failure).
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const aeNodeRoot = join(repoRoot, 'ae-node');
const aeNodeCli = join(aeNodeRoot, 'dist', 'node', 'cli.js');

const VALIDATOR_COUNT = 3;
const MIN_HEIGHT = 3;          // must commit at least 3 blocks to count as alive
const HEALTH_DEADLINE_MS = 30_000;
const HEIGHT_DEADLINE_MS = 90_000; // 9x the 10s block interval — generous
const POLL_INTERVAL_MS = 750;

function log(msg) {
  console.log(`[lan-test] ${msg}`);
}

function err(msg) {
  console.error(`[lan-test] ${msg}`);
}

async function buildGenesis(outputDir) {
  // Pull buildGenesisSet + writeGenesisSet straight from the compiled
  // ae-node dist. Ensures we use the SAME function ae-node uses to seed
  // its genesis state — no skew between test setup and runtime.
  const genesisInitPath = pathToFileURL(join(aeNodeRoot, 'dist', 'node', 'genesis-init.js')).href;
  const { buildGenesisSet, writeGenesisSet } = await import(genesisInitPath);
  const set = buildGenesisSet({
    networkId: `ae-lan-test-${Date.now().toString(36)}`,
    validatorCount: VALIDATOR_COUNT,
    names: ['alpha', 'beta', 'gamma'],
  });
  const r = writeGenesisSet(outputDir, set);
  return { specPath: r.specPath, keystores: set.keystores, keystorePaths: r.keystorePaths };
}

function spawnNode({ idx, accountId, keystorePath, specPath, dbPath, apiPort, p2pPort, seedNodes }) {
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1', // harmless on plain node, required when run via electron
    AE_API_PORT: String(apiPort),
    AE_P2P_PORT: String(p2pPort),
    AE_DB_PATH: dbPath,
    AE_LOG_LEVEL: process.env.LAN_TEST_VERBOSE ? 'info' : 'warn',
    AE_GENESIS_CONFIG_PATH: specPath,
    AE_NODE_KEY_PATH: keystorePath,
    AE_BFT_LOCAL_ACCOUNT_ID: accountId,
    AE_NODE_ID: accountId,
    AE_SEED_NODES: seedNodes.join(','),
    // Hold off on BFT round 0 until every node has had time to spawn, bind
    // its WebSocket port, and finish the handshake with the others. The
    // default 3000ms is too tight for a sequential 3-process spawn (each
    // /health wait costs ~1s, so node-0 has often raced through round 0
    // before node-2 is even alive). 12s gives generous headroom while
    // still keeping the script under 90s.
    AE_BFT_STARTUP_DELAY_MS: '12000',
  };
  const child = spawn(process.execPath, [aeNodeCli], { cwd: aeNodeRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => {
    const lines = chunk.toString().trim().split('\n');
    for (const line of lines) {
      if (line) console.log(`[node-${idx}] ${line}`);
    }
  });
  child.stderr.on('data', (chunk) => {
    const lines = chunk.toString().trim().split('\n');
    for (const line of lines) {
      if (line) console.error(`[node-${idx}] ${line}`);
    }
  });
  child.on('exit', (code, signal) => {
    if (code !== 0 && code !== null) err(`node-${idx} exited with code ${code} (signal ${signal})`);
  });
  return child;
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function waitForHealth(apiPort) {
  const deadline = Date.now() + HEALTH_DEADLINE_MS;
  while (Date.now() < deadline) {
    try {
      const r = await fetchJson(`http://127.0.0.1:${apiPort}/api/v1/health`);
      if (r && r.status === 'ok') return true;
    } catch { /* not up yet */ }
    await new Promise((res) => setTimeout(res, POLL_INTERVAL_MS));
  }
  return false;
}

async function getNetworkStatus(apiPort) {
  const r = await fetchJson(`http://127.0.0.1:${apiPort}/api/v1/network/status`);
  return r.data ?? r;
}

async function getAccount(apiPort, accountId) {
  try {
    const r = await fetchJson(`http://127.0.0.1:${apiPort}/api/v1/accounts/${accountId}`);
    return r.data ?? r;
  } catch {
    return null;
  }
}

// The node's network id, read once per node from GET /status. Request and
// payment signatures both name it, so a signature for one network is useless
// on another.
const networkIds = new Map();
async function networkIdFor(apiPort) {
  if (!networkIds.has(apiPort)) {
    const r = await fetchJson(`http://127.0.0.1:${apiPort}/api/v1/status`);
    const id = r.networkId ?? r.data?.networkId;
    if (typeof id !== 'string' || id.length === 0) throw new Error(`node on port ${apiPort} reported no networkId`);
    networkIds.set(apiPort, id);
  }
  return networkIds.get(apiPort);
}

// The chain a node is on: its network id and genesis block hash, from GET
// /status. Every operation that rides a block is signed over both, so an op
// signed for one chain is useless on another (ae-node core/chain-domain.ts).
const chainDomains = new Map();
async function chainDomainFor(apiPort) {
  if (!chainDomains.has(apiPort)) {
    const r = await fetchJson(`http://127.0.0.1:${apiPort}/api/v1/status`);
    const networkId = r.networkId ?? r.data?.networkId;
    const genesisHash = r.genesisHash ?? r.data?.genesisHash;
    if (typeof networkId !== 'string' || typeof genesisHash !== 'string') {
      throw new Error(`node on port ${apiPort} did not report its network id and genesis hash`);
    }
    chainDomains.set(apiPort, { networkId, genesisHash });
  }
  return chainDomains.get(apiPort);
}

// POST to an auth-gated route with an ae-request-v2 signature: network id,
// method, path, account, time, a single-use nonce and the payload. Uses the
// node's own compiled signer so the bytes match exactly what the node verifies.
async function signedPost(apiPort, path, ks, payload) {
  const signingUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'core', 'request-signing.js')).href;
  const { signRequest } = await import(signingUrl);
  const networkId = await networkIdFor(apiPort);
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(16).toString('hex');
  const signature = signRequest(
    { networkId, method: 'POST', path, accountId: ks.accountId, timestamp, nonce, payload },
    ks.account.privateKey,
  );
  return fetch(`http://127.0.0.1:${apiPort}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: ks.accountId, timestamp, nonce, signature, payload }),
    signal: AbortSignal.timeout(3000),
  });
}

// A signed GET (ae-request-v2 in X-AE-* headers, payload {}), for reads that
// are owner-only, such as a person's own tag list.
async function signedGetJson(apiPort, path, ks) {
  const signingUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'core', 'request-signing.js')).href;
  const { signRequest } = await import(signingUrl);
  const networkId = await networkIdFor(apiPort);
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(16).toString('hex');
  const signature = signRequest(
    { networkId, method: 'GET', path, accountId: ks.accountId, timestamp, nonce, payload: {} },
    ks.account.privateKey,
  );
  const res = await fetch(`http://127.0.0.1:${apiPort}${path}`, {
    headers: {
      'X-AE-Account': ks.accountId,
      'X-AE-Timestamp': String(timestamp),
      'X-AE-Nonce': nonce,
      'X-AE-Signature': signature,
    },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Sign and submit an earned-point transfer between two genesis validators, so
// the convergence checks below run on state that transactions actually moved -
// not just the static genesis + mint state. Uses the node's own compiled
// payment signer (ae-tx-v2: tag, network id, payload JSON, timestamp) so the
// bytes match exactly what the node verifies.
async function submitValidatorTransfer(apiPort, fromKs, toKs, amountBaseUnits) {
  const cryptoUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'core', 'crypto.js')).href;
  const { signTransactionPayload } = await import(cryptoUrl);
  if (typeof signTransactionPayload !== 'function') {
    throw new Error('ae-node/dist has no signTransactionPayload: rebuild ae-node from a commit with ae-tx-v2 payment signatures');
  }
  const networkId = await networkIdFor(apiPort);
  const timestamp = Math.floor(Date.now() / 1000);
  // The SIGNED payload is the 7-key internal form (includes from); the WIRE
  // payload drops from (it is the top-level accountId). Mirror Send.tsx.
  const internal = {
    from: fromKs.accountId,
    to: toKs.accountId,
    amount: String(amountBaseUnits),
    pointType: 'earned',
    isInPerson: false,
    recipientIsHuman: false,
    memo: '',
  };
  const signature = signTransactionPayload(internal, timestamp, fromKs.account.privateKey, networkId);
  const res = await fetch(`http://127.0.0.1:${apiPort}/api/v1/transactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accountId: fromKs.accountId,
      timestamp,
      signature,
      payload: {
        to: internal.to,
        amount: internal.amount,
        pointType: 'earned',
        isInPerson: false,
        recipientIsHuman: false,
        memo: '',
      },
    }),
    signal: AbortSignal.timeout(3000),
  });
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

// Sign and submit a vouch operation (audit #4/#16). The voucher signs a
// VouchOperation and the auth envelope over it; the route queues it and it
// applies deterministically at commit on every node. Proves the vouch
// chain-ordering converges across the network.
async function submitVouch(apiPort, voucherKs, vouchedKs, stakePercent) {
  const opUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'verification', 'vouch-operation.js')).href;
  const { signVouchCreate } = await import(opUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const op = signVouchCreate({
    domain: await chainDomainFor(apiPort),
    voucherId: voucherKs.accountId,
    vouchedId: vouchedKs.accountId,
    stakePercent,
    timestamp,
    voucherPrivateKey: voucherKs.account.privateKey,
  });
  const payload = { op };
  const res = await signedPost(apiPort, `/api/v1/miners/vouches`, voucherKs, payload);
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

// Sign and submit a miner registration operation (audit #5/#6/#7). Proves the
// miner set converges across nodes via the chain, not node-local writes.
async function submitMinerRegister(apiPort, ks) {
  const opUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'mining', 'miner-operation.js')).href;
  const { signMinerRegister } = await import(opUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const op = signMinerRegister({ domain: await chainDomainFor(apiPort), accountId: ks.accountId, timestamp, accountPrivateKey: ks.account.privateKey });
  const payload = { op };
  const res = await signedPost(apiPort, `/api/v1/miners/register`, ks, payload);
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

async function waitForMinerOnAllNodes(ports, accountId, deadlineMs = 30000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const flags = [];
    for (const port of ports) {
      try {
        const r = await fetchJson(`http://127.0.0.1:${port}/api/v1/miners/status/${accountId}`);
        flags.push(r.isMiner === true);
      } catch {
        flags.push(false);
      }
    }
    if (flags.every(Boolean)) return true;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return false;
}

// Sign and submit a panel_create operation (the last percentHuman writer). The
// applicant signs a PanelOperation + the auth envelope; the route queues it and
// the panel is created deterministically at commit on every node. Returns the
// derived panel id.
async function submitPanelCreate(apiPort, applicantKs) {
  const opUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'verification', 'panel-operation.js')).href;
  const { signPanelCreate } = await import(opUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const op = signPanelCreate({ domain: await chainDomainFor(apiPort), accountId: applicantKs.accountId, timestamp, accountPrivateKey: applicantKs.account.privateKey });
  const payload = { op };
  const res = await signedPost(apiPort, `/api/v1/verification/panels`, applicantKs, payload);
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, panelId: body?.data?.panelId ?? null, body };
}

// Sign and submit a panel_score operation as a registered miner. The score
// applies at commit, and when the target is met, completion writes the
// applicant's percentHuman on every node.
async function submitPanelScore(apiPort, minerKs, panelId, score) {
  const opUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'verification', 'panel-operation.js')).href;
  const { signPanelScore } = await import(opUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const op = signPanelScore({ domain: await chainDomainFor(apiPort), accountId: minerKs.accountId, panelId, score, timestamp, accountPrivateKey: minerKs.account.privateKey });
  const payload = { op };
  const res = await signedPost(apiPort, `/api/v1/verification/panels/${panelId}/score`, minerKs, payload);
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

async function waitForPercentHumanOnAllNodes(ports, accountId, expected, deadlineMs = 30000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const vals = [];
    for (const port of ports) {
      const a = await getAccount(port, accountId);
      vals.push(a ? Number(a.percentHuman) : -1);
    }
    if (vals.every((v) => v === expected)) return vals;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}

// Sign and submit a product_register operation (audit #16). Products are
// consensus state now (tag finalization credits their manufacturer), so this
// proves the product set converges via the chain, not node-local writes.
async function submitProductRegister(apiPort, ks, name, category, manufacturerId) {
  const opUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'tagging', 'tagging-operation.js')).href;
  const { signProductRegister } = await import(opUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const op = signProductRegister({ domain: await chainDomainFor(apiPort), accountId: ks.accountId, name, category, manufacturerId, timestamp, accountPrivateKey: ks.account.privateKey });
  const payload = { op };
  const res = await signedPost(apiPort, `/api/v1/tags/products`, ks, payload);
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, productId: body?.data?.productId ?? null, body };
}

// Sign and submit a supportive_tag_submit operation for one product on a day.
async function submitSupportiveTag(apiPort, ks, day, productId, minutesUsed) {
  const opUrl = pathToFileURL(join(aeNodeRoot, 'dist', 'tagging', 'tagging-operation.js')).href;
  const { signSupportiveSubmit } = await import(opUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const op = signSupportiveSubmit({ domain: await chainDomainFor(apiPort), accountId: ks.accountId, day, tags: [{ productId, minutesUsed }], timestamp, accountPrivateKey: ks.account.privateKey });
  const payload = { op };
  const res = await signedPost(apiPort, `/api/v1/tags/supportive`, ks, payload);
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

async function getTodayDay(apiPort) {
  const r = await fetchJson(`http://127.0.0.1:${apiPort}/api/v1/tags/today`);
  return r?.day ?? r?.data?.day ?? null;
}

// A product converges when every node returns it in the public catalog.
async function waitForProductOnAllNodes(ports, productId, deadlineMs = 30000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const flags = [];
    for (const port of ports) {
      try {
        const r = await fetchJson(`http://127.0.0.1:${port}/api/v1/tags/products`);
        flags.push((r?.products ?? []).some((p) => p.id === productId));
      } catch {
        flags.push(false);
      }
    }
    if (flags.every(Boolean)) return true;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return false;
}

// A supportive tag converges when every node returns the same pointsAllocated
// for the account+day (the value that flows to the manufacturer at finalization).
async function waitForSupportiveTagOnAllNodes(ports, ks, day, deadlineMs = 30000) {
  const accountId = ks.accountId;
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const seen = [];
    for (const port of ports) {
      try {
        // Owner-only read: signed by the tagger.
        const r = await signedGetJson(port, `/api/v1/tags/supportive/${accountId}/${day}`, ks);
        const tags = r?.tags ?? [];
        seen.push(tags.length === 1 ? `${tags[0].productId}:${tags[0].pointsAllocated}` : `n=${tags.length}`);
      } catch {
        seen.push('err');
      }
    }
    if (seen.every((s) => s === seen[0] && !s.startsWith('n=') && s !== 'err')) return seen;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}

async function waitForLockedIncrease(ports, accountId, minLocked, deadlineMs = 30000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const locked = [];
    for (const port of ports) {
      const a = await getAccount(port, accountId);
      locked.push(a ? BigInt(a.lockedBalance ?? '0') : 0n);
    }
    if (locked.every((l) => l >= minLocked)) return locked;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}

async function waitForRecipientCredit(ports, accountId, minBalance, deadlineMs = 30000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const balances = [];
    for (const port of ports) {
      const a = await getAccount(port, accountId);
      balances.push(a ? BigInt(a.earnedBalance ?? '0') : 0n);
    }
    if (balances.every((b) => b >= minBalance)) return balances;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}

async function getStateRootAt(apiPort, height) {
  // Recorded per-block state root (schema v16). Returns null if the node has
  // not recorded one at this height (older block) or does not have the height.
  try {
    const r = await fetchJson(
      `http://127.0.0.1:${apiPort}/api/v1/network/state-root?height=${height}`,
    );
    return r.data?.stateRoot ?? null;
  } catch {
    return null;
  }
}

async function getLatestBlock(apiPort) {
  const r = await fetchJson(`http://127.0.0.1:${apiPort}/api/v1/network/blocks?limit=1`);
  const blocks = r.data?.blocks ?? r.blocks ?? [];
  return blocks[0] ?? null;
}

async function waitForHeight(ports, minHeight) {
  const deadline = Date.now() + HEIGHT_DEADLINE_MS;
  let lastHeights = ports.map(() => 0);
  while (Date.now() < deadline) {
    const heights = [];
    for (const p of ports) {
      try {
        const s = await getNetworkStatus(p);
        heights.push(typeof s.blockHeight === 'number' ? s.blockHeight : -1);
      } catch {
        heights.push(-1);
      }
    }
    if (JSON.stringify(heights) !== JSON.stringify(lastHeights)) {
      log(`heights = [${heights.join(', ')}]`);
      lastHeights = heights;
    }
    if (heights.every((h) => h >= minHeight)) return heights;
    await new Promise((res) => setTimeout(res, POLL_INTERVAL_MS));
  }
  return null;
}

let children = [];

/**
 * Kill one spawned node, and anything it spawned, synchronously.
 *
 * The previous teardown sent SIGTERM and scheduled a SIGKILL two seconds later.
 * Neither worked reliably on Windows: SIGTERM does not take down a Node child's
 * process tree, and the setTimeout never fired because every caller invokes
 * process.exit() immediately afterwards. `c.killed` only records that a signal
 * was SENT, not that anything died.
 *
 * So every run leaked its three nodes. They kept holding ports 4001-4003 and
 * 9301-9303, which meant the NEXT run hit EADDRINUSE on startup and had its
 * handshake answered by a survivor of a previous run carrying a different
 * genesis. This test failed roughly a third of the time for reasons that had
 * nothing to do with consensus — which made it useless for judging whether a
 * consensus change was safe, the only reason it exists.
 *
 * taskkill /T takes the tree, /F forces it, and spawnSync means it has actually
 * happened before this returns.
 */
function killChild(c) {
  if (!c || c.pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      c.kill('SIGKILL');
    }
  } catch { /* already gone */ }
}

function teardown(reason) {
  log(`tearing down (${reason})`);
  for (const c of children) killChild(c);
  children = [];
}

process.on('SIGINT', () => { teardown('SIGINT'); process.exit(130); });
process.on('SIGTERM', () => { teardown('SIGTERM'); process.exit(143); });

async function main() {
  const workDir = join(tmpdir(), `ae-lan-test-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  log(`workDir: ${workDir}`);

  // 1. Build genesis + keystores
  const { specPath, keystores, keystorePaths } = await buildGenesis(workDir);
  log(`spec: ${specPath}`);
  log(`validators: ${keystores.map((k) => k.accountId).join(', ')}`);

  // 2. Allocate ports + spawn 3 nodes that seed off each other
  const apiBase = 4001;
  const p2pBase = 9301;
  const apiPorts = keystores.map((_, i) => apiBase + i);
  const p2pPorts = keystores.map((_, i) => p2pBase + i);

  // Stagger the boot so each child has earlier siblings already listening
  // before it tries to dial them. node-0 has no seeds; node-1 dials
  // node-0; node-2 dials both. Mirrors smoke-multiblock.test's pattern.
  for (let i = 0; i < keystores.length; i++) {
    const ks = keystores[i];
    const ksPath = keystorePaths.find((p) => p.includes(ks.accountId));
    const earlierP2p = p2pPorts.slice(0, i).map((p) => `127.0.0.1:${p}`);
    const child = spawnNode({
      idx: i,
      accountId: ks.accountId,
      keystorePath: ksPath,
      specPath,
      dbPath: join(workDir, `node-${i}.db`),
      apiPort: apiPorts[i],
      p2pPort: p2pPorts[i],
      seedNodes: earlierP2p,
    });
    children.push(child);
    log(`spawned node-${i} pid=${child.pid} api=:${apiPorts[i]} p2p=:${p2pPorts[i]} seeds=[${earlierP2p.join(',') || '(none)'}]`);
    // Wait for this node's /health before starting the next one.
    const ok = await waitForHealth(apiPorts[i]);
    if (!ok) {
      teardown('health timeout');
      err(`node-${i} did not respond on /health within ${HEALTH_DEADLINE_MS}ms`);
      process.exit(2);
    }
    log(`node-${i} health: ok`);
  }

  // 4. Wait for blocks to advance on all three
  log(`waiting for blockHeight >= ${MIN_HEIGHT} on all three...`);
  const heights = await waitForHeight(apiPorts, MIN_HEIGHT);
  if (!heights) {
    teardown('height timeout');
    err(`one or more nodes did not reach height ${MIN_HEIGHT} within ${HEIGHT_DEADLINE_MS}ms`);
    process.exit(3);
  }
  log(`heights converged: [${heights.join(', ')}]`);

  // 4b. Move real value, so the convergence checks below exercise the
  // transaction apply path on every node (not just genesis + mint). Validators
  // hold spendable earned points (initialEarned minus stake), so validator 0
  // sends some to validator 1. If any node applied the transfer differently -
  // the class of bug this audit kept finding - the state roots diverge below.
  const AMOUNT = 10n * 100000000n; // 10 points at PRECISION 10^8
  const before = await getAccount(apiPorts[0], keystores[1].accountId);
  const beforeBal = before ? BigInt(before.earnedBalance ?? '0') : 0n;
  log(`submitting transfer: validator 0 -> validator 1, 10 earned points`);
  const submit = await submitValidatorTransfer(apiPorts[0], keystores[0], keystores[1], AMOUNT);
  if (!submit.ok) {
    teardown('tx submit failed');
    err(`transfer POST failed: HTTP ${submit.status} ${JSON.stringify(submit.body)}`);
    process.exit(6);
  }
  // Recipient credit is net of fee, so require strictly greater than before by
  // a positive margin (any credit proves the tx applied on that node).
  const credited = await waitForRecipientCredit(apiPorts, keystores[1].accountId, beforeBal + 1n);
  if (!credited) {
    teardown('tx not applied on all nodes');
    err('transfer did not credit the recipient on all nodes within the deadline');
    process.exit(6);
  }
  log(`transfer applied on all nodes; recipient earned balances: [${credited.join(', ')}]`);
  // Let a couple more blocks commit so all nodes have recorded a post-transfer
  // state root at a common height.
  await waitForHeight(apiPorts, Math.min(...heights) + 2);

  // 4c. Submit a vouch operation (validator 0 vouches for validator 2). This
  // moves the voucher's balance (earned -> locked) as a CHAIN operation, so if
  // any node applied it differently the state roots below diverge. This is the
  // determinism fix for the vouch path (audit #4/#16) exercised end-to-end.
  const beforeVouch = await getAccount(apiPorts[0], keystores[0].accountId);
  const lockedBefore = beforeVouch ? BigInt(beforeVouch.lockedBalance ?? '0') : 0n;
  log('submitting vouch: validator 0 vouches 10% for validator 2');
  const vouchRes = await submitVouch(apiPorts[0], keystores[0], keystores[2], 10);
  if (!vouchRes.ok) {
    teardown('vouch submit failed');
    err(`vouch POST failed: HTTP ${vouchRes.status} ${JSON.stringify(vouchRes.body)}`);
    process.exit(7);
  }
  const vouchLocked = await waitForLockedIncrease(apiPorts, keystores[0].accountId, lockedBefore + 1n);
  if (!vouchLocked) {
    teardown('vouch not applied on all nodes');
    err('vouch did not lock the stake on all nodes within the deadline');
    process.exit(7);
  }
  log(`vouch applied on all nodes; voucher locked balances: [${vouchLocked.join(', ')}]`);
  await waitForHeight(apiPorts, Math.min(...heights) + 4);

  // 4d. Register a miner on-chain (validator 1). Who is a miner is consensus
  // state; this proves the miner op converges across nodes (audit #5/#6/#7).
  log('submitting miner registration: validator 1');
  const minerRes = await submitMinerRegister(apiPorts[0], keystores[1]);
  if (!minerRes.ok) {
    teardown('miner register failed');
    err(`miner register POST failed: HTTP ${minerRes.status} ${JSON.stringify(minerRes.body)}`);
    process.exit(8);
  }
  const minerOk = await waitForMinerOnAllNodes(apiPorts, keystores[1].accountId);
  if (!minerOk) {
    teardown('miner not registered on all nodes');
    err('miner registration did not appear on all nodes within the deadline');
    process.exit(8);
  }
  log('miner registration applied on all nodes');
  await waitForHeight(apiPorts, Math.min(...heights) + 6);

  // 4e. Verification panel on-chain (the last percentHuman writer). Applicant is
  // validator 2; the miner registered above (validator 1) scores it. Target =
  // min(panel_size=3, active miners=1) = 1, so one score completes the panel.
  // This proves percentHuman converges across nodes via the chain — the whole
  // point of chain-ordering panels (closes #4's determinism dependency).
  log('submitting verification panel: applicant validator 2');
  const panelRes = await submitPanelCreate(apiPorts[0], keystores[2]);
  if (!panelRes.ok || !panelRes.panelId) {
    teardown('panel create failed');
    err(`panel create POST failed: HTTP ${panelRes.status} ${JSON.stringify(panelRes.body)}`);
    process.exit(9);
  }
  const panelId = panelRes.panelId;
  await waitForHeight(apiPorts, Math.min(...heights) + 8);
  log(`panel ${panelId.slice(0, 12)}… created; miner validator 1 scoring 77`);
  const scoreRes = await submitPanelScore(apiPorts[0], keystores[1], panelId, 77);
  if (!scoreRes.ok) {
    teardown('panel score failed');
    err(`panel score POST failed: HTTP ${scoreRes.status} ${JSON.stringify(scoreRes.body)}`);
    process.exit(9);
  }
  const ph = await waitForPercentHumanOnAllNodes(apiPorts, keystores[2].accountId, 77);
  if (!ph) {
    teardown('percentHuman did not converge');
    err('panel completion did not set percentHuman to 77 on all nodes within the deadline');
    process.exit(9);
  }
  log(`panel complete; percentHuman converged to 77 on all nodes: [${ph.join(', ')}]`);
  await waitForHeight(apiPorts, Math.min(...heights) + 10);

  // 4e. Register a product and submit a supportive tag against it (audit #16).
  // Products/spaces/tags were node-local; finalization read them and forked.
  // This proves the product row AND the tag's pointsAllocated converge across
  // nodes via the chain (state root excludes these tables, so we compare the
  // rows directly through the API).
  log('submitting product registration: validator 1');
  // A product must name its maker now (no maker, no tag), so validator 2 plays
  // the manufacturer.
  const prodRes = await submitProductRegister(apiPorts[0], keystores[0], 'Oak Chair', 'furniture', keystores[1].accountId);
  if (!prodRes.ok || !prodRes.productId) {
    teardown('product register failed');
    err(`product register POST failed: HTTP ${prodRes.status} ${JSON.stringify(prodRes.body)}`);
    process.exit(10);
  }
  if (!(await waitForProductOnAllNodes(apiPorts, prodRes.productId))) {
    teardown('product not on all nodes');
    err('product registration did not appear on all nodes within the deadline');
    process.exit(10);
  }
  log(`product ${prodRes.productId.slice(0, 12)}… converged on all nodes`);

  const tagDay = await getTodayDay(apiPorts[0]);
  log(`submitting supportive tag: validator 1, day ${tagDay}, product ${prodRes.productId.slice(0, 12)}…`);
  const tagRes = await submitSupportiveTag(apiPorts[0], keystores[0], tagDay, prodRes.productId, 120);
  if (!tagRes.ok) {
    teardown('supportive tag failed');
    err(`supportive tag POST failed: HTTP ${tagRes.status} ${JSON.stringify(tagRes.body)}`);
    process.exit(10);
  }
  const tagSeen = await waitForSupportiveTagOnAllNodes(apiPorts, keystores[0], tagDay);
  if (!tagSeen) {
    teardown('supportive tag did not converge');
    err('supportive tag pointsAllocated did not converge across nodes within the deadline');
    process.exit(10);
  }
  log(`supportive tag converged on all nodes: ${tagSeen[0]}`);
  await waitForHeight(apiPorts, Math.min(...heights) + 12);

  // 5. Compare latest block hashes via /network/blocks?limit=1.
  // Heights matching is necessary but not sufficient — same chain means
  // the SAME block at the same height. Hash divergence here means the
  // network split (shouldn't happen under BFT, but worth catching).
  const blocks = [];
  for (const p of apiPorts) blocks.push(await getLatestBlock(p));
  log(`latest block per node:`);
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    log(`  node-${i}: height=${b?.number ?? '?'} hash=${b?.hash ?? '(unavailable)'}`);
  }
  // Find a height all three nodes have, compare hashes there.
  const minMutualHeight = Math.min(...blocks.map((b) => b?.number ?? -1));
  if (minMutualHeight < 0) {
    teardown('block fetch failed');
    err('could not fetch latest block from one or more nodes');
    process.exit(4);
  }
  const hashesAtMin = blocks.map((b) => b.number === minMutualHeight ? b.hash : null);
  // The nodes might be at slightly different heights due to BFT round
  // timing. Re-fetch the hash at minMutualHeight for any node that's
  // ahead so the comparison is apples-to-apples.
  for (let i = 0; i < apiPorts.length; i++) {
    if (hashesAtMin[i]) continue;
    try {
      const r = await fetchJson(`http://127.0.0.1:${apiPorts[i]}/api/v1/network/blocks?limit=10`);
      const list = r.data?.blocks ?? r.blocks ?? [];
      const matching = list.find((b) => b.number === minMutualHeight);
      hashesAtMin[i] = matching?.hash ?? null;
    } catch { /* ignore */ }
  }
  log(`hash at common height ${minMutualHeight}: ${hashesAtMin.join(' / ')}`);
  const distinctHashes = new Set(hashesAtMin.filter(Boolean));
  if (distinctHashes.size > 1) {
    teardown('hash divergence');
    err(`nodes disagree on block hash at height ${minMutualHeight}: ${[...distinctHashes].join(' vs ')}`);
    process.exit(4);
  }

  // State-root convergence (the check block-hash comparison cannot make).
  //
  // Block hashes cover transactions (via the merkle root) but NOT the account
  // state those transactions produce - the state root is deliberately not
  // folded into the block hash yet. So two nodes can agree on every block hash
  // while their ledgers have silently diverged (different balances, different
  // percentHuman, a fee pool paid to different miners). That is exactly the
  // determinism class this audit kept finding, and the reason "the LAN test was
  // lying": it only ever compared block hashes. Now it also compares the
  // recorded state root at the common height and fails on a mismatch.
  const roots = [];
  for (const port of apiPorts) roots.push(await getStateRootAt(port, minMutualHeight));
  log(`state root at height ${minMutualHeight}: ${roots.map((r) => (r ? r.slice(0, 16) + '…' : '(none)')).join(' / ')}`);
  const recordedRoots = roots.filter(Boolean);
  if (recordedRoots.length >= 2) {
    const distinctRoots = new Set(recordedRoots);
    if (distinctRoots.size > 1) {
      teardown('state root divergence');
      err(
        `nodes agree on block hash but DISAGREE on state root at height ${minMutualHeight} - ` +
          `the ledger has forked: ${[...distinctRoots].map((r) => r.slice(0, 16) + '…').join(' vs ')}`,
      );
      process.exit(5);
    }
    log(`state roots match across ${recordedRoots.length} node(s) at height ${minMutualHeight}`);
  } else {
    // Not a failure: on a very young chain the common height may predate
    // state-root recording on some node. Say so rather than claim convergence.
    log('state-root check skipped: fewer than 2 nodes recorded a root at the common height');
  }

  log('PASS: 3-validator BFT chain advanced past min height with matching hashes');
  teardown('success');

  // Give children a moment to die before exiting cleanly so logs don't
  // get lost.
  setTimeout(() => {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* keep state on failure */ }
    process.exit(0);
  }, 500);
}

main().catch((e) => {
  err(`unhandled: ${e?.stack ?? e}`);
  teardown('exception');
  process.exit(1);
});
