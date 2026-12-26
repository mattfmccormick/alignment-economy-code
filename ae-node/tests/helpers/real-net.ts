// Test helper: real nodes over real sockets on this machine, each with its own
// database and key file, as people's own computers run them. Nobody types a
// validator command: a person registers as a miner in the app, the app enrolls
// the computer it runs on, and the rest is the node's doing (node/seat-duty.ts).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

import { AENodeRunner } from '../../src/node/runner.js';
import { resetRateLimits } from '../../src/api/middleware/rateLimit.js';
import { DEFAULT_CONFIG, type AENodeConfig } from '../../src/node/config.js';
import type { SignOffResult, SeatStatus } from '../../src/node/seat-duty.js';
import { buildGenesisSet, writeGenesisSet } from '../../src/node/genesis-init.js';
import { generateKeyPair, deriveAccountId } from '../../src/core/crypto.js';
import { blockStore, getLatestBlock } from '../../src/core/block.js';
import { chainDomain } from '../../src/core/chain-domain.js';
import { signMinerRegister } from '../../src/mining/miner-operation.js';
import { signValidatorEnroll, type SeatConsent } from '../../src/core/consensus/validator-change.js';
import { PRECISION } from '../../src/core/constants.js';
import { signedBody } from './auth.js';
import { wait, waitForCondition } from './wait.js';

/** This machine's address on its own network, as another computer there would dial it. */
export const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((a) => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))?.address;

interface Owner {
  accountId: string;
  publicKey: string;
  privateKey: string;
}

export class Computer {
  runner: AENodeRunner | null = null;
  /** Kept across restarts, as a real computer's is. 0 until it has started once. */
  port = 0;

  constructor(
    readonly name: string,
    readonly owner: Owner,
    private readonly dir: string,
    private readonly net: RealNet,
  ) {}

  get on(): boolean {
    return this.runner !== null;
  }

  get height(): number {
    return getLatestBlock(this.runner!.getDb())?.number ?? 0;
  }

  /**
   * Switch it on, with the computers that are on as its seeds. On a home network
   * (RealNet's `home`) with what is in people's settings instead: the founder's
   * address and nothing else, and for the founder nobody's.
   */
  async start(): Promise<void> {
    const { home } = this.net;
    const founder = this.net.get('founder');
    const seeds = home
      ? founder === this ? [] : [{ host: home, port: founder.port }]
      : this.net.on().map((c) => ({ host: '127.0.0.1', port: c.runner!.getP2PPort() }));
    const config: AENodeConfig = {
      nodeId: `computer-of-${this.name}`,
      apiPort: 0,
      p2pPort: home ? this.port : 0,
      apiHost: '127.0.0.1',
      p2pHost: home ? DEFAULT_CONFIG.p2pHost : '127.0.0.1',
      dbPath: join(this.dir, 'node.db'),
      nodeKeyPath: join(this.dir, 'node-key.json'),
      genesisConfigPath: this.net.specPath,
      seedNodes: seeds,
      maxPeers: 10,
      blockIntervalMs: this.net.blockIntervalMs,
      logLevel: 'error',
    };
    const runner = new AENodeRunner(config);
    runner.start();
    await runner.waitForReady();
    this.runner = runner;
    this.port = runner.getP2PPort();
    runner.getP2PNode().peerManager.on('peer:banned', (e: { reason?: string }) => this.net.bans.push(`${this.name}: ${e.reason ?? '?'}`));
  }

  /** The power goes: nothing is said to anyone. */
  cutPower(): void {
    this.runner!.stop();
    this.runner = null;
  }

  /** Shut down as Ctrl+C does it: sign off, then stop. */
  async shutDown(timeoutMs = 30_000): Promise<SignOffResult> {
    const r = this.runner!;
    const result = await r.shutdown(timeoutMs);
    this.runner = null;
    return result;
  }

  async api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; data: any }> {
    // All these nodes run in this one process, which counts everyone's requests together.
    resetRateLimits();
    const res = await fetch(`http://127.0.0.1:${this.runner!.getApiPort()}/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, data: await res.json() };
  }

  async seat(): Promise<SeatStatus> {
    return (await this.api('GET', '/node/seat')).data.data as SeatStatus;
  }

  /** What the wallet does when someone on this computer chooses Become a miner, then opens Mining. */
  async registerAsMiner(): Promise<void> {
    const db = this.runner!.getDb();
    const domain = chainDomain(db);
    const { accountId, privateKey } = this.owner;
    const op = signMinerRegister({ accountId, timestamp: Math.floor(Date.now() / 1000), accountPrivateKey: privateKey, domain });
    const miner = await this.api('POST', '/miners/register', signedBody('POST', '/api/v1/miners/register', accountId, privateKey, { op }, { db }));
    assert.equal(miner.status, 200, JSON.stringify(miner.data));
    // The Mining dashboard signs the computer up once the chain knows the miner, and so here.
    const until = Date.now() + 60_000;
    while (!((await this.api('GET', `/miners/status/${accountId}`)).data as { isMiner?: boolean }).isMiner) {
      assert.ok(Date.now() < until, `${this.name} is in no block as a miner after a minute`);
      await new Promise((r) => setTimeout(r, 250));
    }
    const consent = await this.api('POST', '/node/seat/consent', { accountId });
    assert.equal(consent.status, 200, JSON.stringify(consent.data));
    const change = signValidatorEnroll({ accountId, accountPrivateKey: privateKey, consent: consent.data.data as SeatConsent, domain });
    const enrolled = await this.api('POST', '/validators/enroll', { change });
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.data));
  }
}

export class RealNet {
  readonly computers = new Map<string, Computer>();
  readonly specPath: string;
  /** Who banned someone, and why. */
  readonly bans: string[] = [];
  private readonly dirs: string[] = [];

  /**
   * A founder plus `people`, all verified as human. Only the founder's computer is in the genesis file.
   * `home`: this machine's address on its own network. The computers then listen the way they do when
   * nothing is set, dial each other there, and are given the founder's address only.
   */
  constructor(
    people: string[],
    readonly blockIntervalMs = 1_000,
    readonly home?: string,
  ) {
    const set = buildGenesisSet({ networkId: 'ae-test', validatorCount: 1, names: ['founder'] });
    const owners = people.map((name) => {
      const kp = generateKeyPair();
      set.spec.accounts.push({ publicKey: kp.publicKey, type: 'individual', percentHuman: 100, earnedBalance: (1_000n * PRECISION).toString() });
      return { name, owner: { accountId: deriveAccountId(kp.publicKey), ...kp } };
    });
    this.specPath = writeGenesisSet(this.dir('genesis'), set).specPath;
    const [ks] = set.keystores;
    const founderDir = this.dir('founder');
    writeFileSync(join(founderDir, 'node-key.json'), JSON.stringify(ks), { mode: 0o600 });
    this.computers.set('founder', new Computer('founder', { accountId: ks.accountId, ...ks.account }, founderDir, this));
    // Everyone else's computer makes its own key file the first time it starts.
    for (const { name, owner } of owners) this.computers.set(name, new Computer(name, owner, this.dir(name), this));
  }

  private dir(label: string): string {
    const d = mkdtempSync(join(tmpdir(), `ae-real-${label}-`));
    this.dirs.push(d);
    return d;
  }

  get(name: string): Computer {
    return this.computers.get(name)!;
  }

  on(): Computer[] {
    return [...this.computers.values()].filter((c) => c.on);
  }

  /** The people whose computers vote, as `seenBy` has it. */
  async voters(seenBy: Computer): Promise<string[]> {
    const { data } = await seenBy.api('GET', '/validators');
    const nameOf = new Map([...this.computers.values()].map((c) => [c.owner.accountId, c.name]));
    return (data.data as Array<{ accountId: string; duty: string }>).filter((v) => v.duty === 'voting').map((v) => nameOf.get(v.accountId)!).sort();
  }

  describe(): string {
    return [...this.computers.values()].map((c) => (c.on ? `${c.name}@${c.height}` : `${c.name} off`)).join(', ');
  }

  async until(check: () => boolean | Promise<boolean>, seconds: number, what: string): Promise<number> {
    const t0 = Date.now();
    while (Date.now() - t0 < seconds * 1000) {
      if (await check()) return (Date.now() - t0) / 1000;
      await wait(250);
    }
    const seats = await Promise.all(this.on().map(async (c) => `${c.name}: ${JSON.stringify(await c.seat())}`));
    assert.fail(`${what}: not within ${seconds} s (${this.describe()})\n${seats.join('\n')}`);
  }

  /** Wait until every computer that is on has `n` more blocks than the highest one has now. Returns the seconds it took. */
  async moreBlocks(n: number, seconds: number, what: string): Promise<number> {
    const target = Math.max(...this.on().map((c) => c.height)) + n;
    return this.until(() => this.on().every((c) => c.height >= target), seconds, `${what} (${n} more blocks)`);
  }

  async untilActivity(name: string, activity: SeatStatus['activity'], seconds: number): Promise<number> {
    return this.until(async () => (await this.get(name).seat()).activity === activity, seconds, `${name} ${activity}`);
  }

  /** Every computer that is on has the same blocks. */
  assertOneChain(): void {
    const on = this.on();
    const low = Math.min(...on.map((c) => c.height));
    for (let h = 0; h <= low; h++) {
      const hashes = new Set(on.map((c) => blockStore(c.runner!.getDb()).findByNumber(h)!.hash));
      assert.equal(hashes.size, 1, `block ${h} is the same everywhere`);
    }
  }

  async close(): Promise<void> {
    for (const c of this.on()) c.cutPower();
    await waitForCondition(() => false, 100);
    for (const d of this.dirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // Windows may still hold a file for a moment; it is the temp folder.
      }
    }
  }
}
