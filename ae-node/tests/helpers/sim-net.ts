// A whole network of validators in one process, on a simulated clock: real
// round drivers, vote signatures, gossip gates and double-sign guards; only the
// sockets, the disk and the database are stand-ins. An outage of an hour runs
// in a second, and the same seed always gives the same run.
//
//   const net = new SimNet({ validators: 4 });
//   net.run(60);                 // a minute passes
//   net.stop(2); net.stop(3);    // two machines lose power
//   net.run(3600);
//   net.start(2);                // one comes back: new process, same disk
//   const s = net.secondsToNextBlock(120);
//
// What each stand-in keeps true to the real node:
//   - messages take time, arrive in the order they were sent on each link (so
//     a block comes before the proposal that names it), are passed on by every
//     node that admits them, once; a vote for a block that comes again is only
//     handed to consensus again (network/peer.ts);
//   - a restart loses everything but the signing record, the block the node
//     was locked on, and its committed chain;
//   - a node that missed a commit learns it from a peer by polling every 2 s
//     (network/sync.ts), and only once it has heard that the peer is ahead;
//   - a node that has the votes for a block but not the block waits for it
//     (BlockContentUnavailableError);
//   - a block can be voted on only by a node that has received it and while its
//     timestamp is recent, unless 2/3 already agreed on it
//     (BftBlockProducer.checkCandidateTime).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  BftDriver,
  BlockContentUnavailableError,
  type IBftClock,
  type TimerId,
} from '../../src/core/consensus/bft-driver.js';
import { ConsensusGossipGate } from '../../src/core/consensus/gossip-gate.js';
import { SnapshotValidatorSet } from '../../src/core/consensus/SnapshotValidatorSet.js';
import { MemorySignerStateStore, SignerGuard } from '../../src/core/consensus/signer-state.js';
import { signProposal, type Proposal } from '../../src/core/consensus/proposal.js';
import { signVote, type Vote } from '../../src/core/consensus/votes.js';
import type { ValidatorInfo } from '../../src/core/consensus/IValidatorSet.js';
import { addValidator } from './consensus-harness.js';
import { freshValidatorDb, makeValidator, type TestValidator } from './bft-chain.js';

/** Seconds since 1970 the simulation starts at. */
const EPOCH = 1_800_000_000;
/** Oldest (or most future) timestamp of a block a node votes on, as in network/block-validator.ts. */
const MAX_DRIFT_SEC = 300;

type Message =
  | { type: 'proposal'; body: Proposal }
  | { type: 'vote'; body: Vote }
  | { type: 'block'; body: SimBlock };

interface SimBlock {
  hash: string;
  height: number;
  timestamp: number;
}

class SimClock implements IBftClock {
  nowMs = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; cb: () => void }>();
  setTimeout(cb: () => void, ms: number): TimerId {
    const id = this.nextId++;
    this.timers.set(id, { at: this.nowMs + ms, cb });
    return id;
  }
  clearTimeout(id: TimerId): void {
    this.timers.delete(id as number);
  }
  /** Fire timers in order until `until`, or until `stop()` says so. Returns false if it was stopped early. */
  runTo(until: number, stop?: () => boolean): boolean {
    for (;;) {
      let next: [number, { at: number; cb: () => void }] | null = null;
      for (const e of this.timers) if (e[1].at <= until && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.timers.delete(next[0]);
      this.nowMs = Math.max(this.nowMs, next[1].at);
      next[1].cb();
      if (stop?.()) return false;
    }
    this.nowMs = until;
    return true;
  }
}

/** Disk: what survives a restart. */
interface SimDisk {
  signer: MemorySignerStateStore;
  kept: { height: number; block: SimBlock; prevotes: Vote[] } | null;
  chain: Map<number, SimBlock>;
}

interface SimNode {
  index: number;
  validator: TestValidator;
  disk: SimDisk;
  up: boolean;
  /** Goes up at every stop, so timers and messages of an earlier process are dropped. */
  life: number;
  driver: BftDriver | null;
  gate: ConsensusGossipGate | null;
  blocks: Map<string, SimBlock>;
  seen: Set<string>;
  /** A block this node knows is decided and is waiting for. */
  awaited: string | null;
  /** When the last message to each peer arrives: links keep their order. */
  arrivals: Map<number, number>;
  /** Highest block each peer has shown it holds. */
  peerHeights: Map<number, number>;
  /** How many seconds this machine's clock is off (ahead when above zero). May change at any time. */
  clockOffSec: number;
  onProposal: ((p: Proposal) => void) | null;
  onVote: ((v: Vote) => void) | null;
}

export interface SimNetOptions {
  validators: number;
  /** Nodes after the validators that run consensus and pass messages on, but have no vote. */
  observers?: number;
  /** How often each validator is drawn to propose, relative to the others. Default: all the same. */
  proposerWeights?: number[];
  seed?: number;
  blockIntervalMs?: number;
  startupDelayMs?: number;
  /** Message delay in ms, drawn evenly from this range. */
  delayMs?: [number, number];
  /** Leave every machine off at first. */
  off?: boolean;
}

/** Small deterministic random source (mulberry32). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class SimNet {
  readonly clock = new SimClock();
  readonly nodes: SimNode[];
  readonly random: () => number;
  private readonly set: SnapshotValidatorSet;
  private readonly opts: Required<Omit<SimNetOptions, 'off' | 'seed' | 'validators' | 'observers' | 'proposerWeights'>>;
  /** Cut links, as "low-high" node index pairs. */
  private readonly cut = new Set<string>();
  /** Every vote anyone ever signed, by slot: two different ones are a double-sign. */
  private readonly signed = new Map<string, string | null>();
  /** Drop a message between two nodes when this returns true. */
  drop: ((from: number, to: number, m: Message) => boolean) | null = null;
  private minted = 0;

  constructor(options: SimNetOptions) {
    this.random = seededRandom(options.seed ?? 1);
    this.opts = {
      blockIntervalMs: options.blockIntervalMs ?? 10_000,
      startupDelayMs: options.startupDelayMs ?? 3000,
      delayMs: options.delayMs ?? [5, 60],
    };
    const machines = Array.from({ length: options.validators + (options.observers ?? 0) }, (_, i) =>
      makeValidator(i < options.validators ? `validator-${i + 1}` : `observer-${i + 1}`),
    );
    const { db, set } = freshValidatorDb(machines[0]);
    for (const v of machines.slice(1, options.validators)) addValidator(db, v);
    const weightOf = (accountId: string) => options.proposerWeights?.[machines.findIndex((m) => m.accountId === accountId)];
    this.set = new SnapshotValidatorSet(
      set.listActive().map((v) => {
        const weight = weightOf(v.accountId);
        return weight === undefined ? v : { ...v, proposerWeight: BigInt(weight) };
      }),
    );
    this.nodes = machines.map((validator, index) => ({
      index,
      validator,
      disk: { signer: new MemorySignerStateStore(), kept: null, chain: new Map() },
      up: false,
      life: 0,
      driver: null,
      gate: null,
      blocks: new Map(),
      seen: new Set(),
      clockOffSec: 0,
      awaited: null,
      arrivals: new Map(),
      peerHeights: new Map(),
      onProposal: null,
      onVote: null,
    }));
    if (!options.off) for (const n of this.nodes) this.start(n.index);
  }

  validators(): ValidatorInfo[] {
    return this.set.listActive();
  }

  get nowSec(): number {
    return EPOCH + Math.floor(this.clock.nowMs / 1000);
  }

  // ── What a test does ─────────────────────────────────────────────────

  /** Before start(): this machine already signed every round up to `round` at `height`. */
  signedUpTo(index: number, height: number, round: number): void {
    this.nodes[index].disk.signer.save({ last: { height, round, step: 'precommit', blockHash: null }, lock: null });
  }

  /** Let `seconds` pass. */
  run(seconds: number): void {
    this.clock.runTo(this.clock.nowMs + seconds * 1000);
    this.checkAgreement();
  }

  /** Let time pass until a block higher than any so far is committed; the seconds it took. Fails after `limit`. */
  secondsToNextBlock(limit: number): number {
    const from = this.clock.nowMs;
    const base = this.height();
    const stopped = !this.clock.runTo(from + limit * 1000, () => this.height() > base);
    this.checkAgreement();
    assert.ok(stopped, `no block within ${limit}s (height ${base}): ${this.describe()}`);
    return (this.clock.nowMs - from) / 1000;
  }

  /** Power off: the process is gone at once, with everything it held in memory. */
  stop(index: number): void {
    const n = this.nodes[index];
    if (!n.up) return;
    n.up = false;
    n.life++;
    n.driver?.stop();
    n.driver = null;
    n.gate = null;
    n.onProposal = null;
    n.onVote = null;
  }

  /** Power on: a new process on the same disk. */
  start(index: number): void {
    const n = this.nodes[index];
    if (n.up) return;
    n.up = true;
    n.blocks = new Map();
    n.seen = new Set();
    n.awaited = null;
    n.peerHeights = new Map();
    const life = n.life;
    const local = n.validator;
    const height = (): number => n.driver!.getCurrentHeight();
    n.gate = new ConsensusGossipGate({
      validatorSet: this.set,
      currentHeight: height,
      proposerSeedFor: (h) => `seed-${h}`,
      nowSec: () => this.nowSec + n.clockOffSec,
    });
    // Timers of a process that has since been stopped never fire.
    const clock: IBftClock = {
      setTimeout: (cb, ms) => this.clock.setTimeout(() => { if (n.up && n.life === life) cb(); }, ms),
      clearTimeout: (id) => this.clock.clearTimeout(id),
    };
    n.driver = new BftDriver({
      transport: {
        broadcastProposal: (p) => this.originate(n, { type: 'proposal', body: p }),
        broadcastVote: (v) => {
          this.noteSigned(v);
          this.originate(n, { type: 'vote', body: v });
        },
        onProposal: (h) => { n.onProposal = h; },
        onVote: (h) => { n.onVote = h; },
      },
      clock,
      validatorSet: this.set,
      initialHeight: this.heightOf(n) + 1,
      proposerSeedFor: (h) => `seed-${h}`,
      localValidator: { accountId: local.accountId, publicKey: local.identity.publicKey, secretKey: local.identity.secretKey },
      blockProviderFor: (h, _r, again, olderLock) => {
        const known = [again, olderLock].map((x) => (x ? n.blocks.get(x) : undefined)).find((b) => b !== undefined);
        const block = known ?? this.mint(n, h);
        n.blocks.set(block.hash, block);
        this.send(n, { type: 'block', body: block });
        return block.hash;
      },
      validateBlockContent: (hash) => ({ valid: this.wouldVoteFor(n, hash) }),
      onCommit: (h, hash) => {
        const block = n.blocks.get(hash);
        if (!block) {
          n.awaited = hash;
          throw new BlockContentUnavailableError(h, hash);
        }
        assert.equal(block.height, h);
        this.commit(n, block);
      },
      onApplyFailed: (_h, _hash, err) => {
        throw err;
      },
      onEquivocation: (ev) => assert.fail(`double-sign by ${ev.first.validatorAccountId}`),
      signerGuard: new SignerGuard(n.disk.signer),
      keepLockedBlock: (lock) => {
        const block = n.blocks.get(lock.blockHash);
        if (block) n.disk.kept = { height: lock.height, block, prevotes: lock.prevotes };
      },
      admitBuffered: (type, m) => n.gate!.check(type, m).ok,
      nowSec: () => this.nowSec + n.clockOffSec,
      blockIntervalMs: this.opts.blockIntervalMs,
      startupDelayMs: this.opts.startupDelayMs,
    });
    const kept = n.disk.kept;
    if (kept && kept.height === height()) {
      n.driver.recallVotes(kept.prevotes);
      n.blocks.set(kept.block.hash, kept.block);
    }
    // The handshake: each side learns how far the other is.
    for (const m of this.nodes) if (m !== n && m.up && this.linked(n, m)) this.meet(n, m);
    n.driver.start();
    this.poll(n, life);
  }

  /** Cut the link between two machines (both stay on). */
  disconnect(a: number, b: number): void {
    this.cut.add(`${Math.min(a, b)}-${Math.max(a, b)}`);
  }

  connect(a: number, b: number): void {
    if (!this.cut.delete(`${Math.min(a, b)}-${Math.max(a, b)}`)) return;
    if (this.nodes[a].up && this.nodes[b].up) this.meet(this.nodes[a], this.nodes[b]);
  }

  /** Highest block any machine has (on or off). */
  height(): number {
    return Math.max(...this.nodes.map((n) => this.heightOf(n)));
  }

  /** Give a machine's driver a message directly, as if a peer had delivered it. */
  deliver(index: number, m: Message): void {
    this.receive(this.nodes[index], m, null);
  }

  /** A vote this machine signs, dated now. (Not noted: a test may let a faulty one sign two.) */
  voteBy(index: number, kind: Vote['kind'], height: number, round: number, blockHash: string | null): Message {
    const { accountId, identity } = this.nodes[index].validator;
    return {
      type: 'vote',
      body: signVote({
        kind, height, round, blockHash,
        validatorAccountId: accountId, validatorPublicKey: identity.publicKey, validatorSecretKey: identity.secretKey,
        now: this.nowSec,
      }),
    };
  }

  /** The same for a proposal. */
  proposalBy(index: number, height: number, round: number, blockHash: string): Message {
    const { accountId, identity } = this.nodes[index].validator;
    return {
      type: 'proposal',
      body: signProposal({
        height, round, blockHash,
        proposerAccountId: accountId, proposerPublicKey: identity.publicKey, proposerSecretKey: identity.secretKey,
        now: this.nowSec,
      }),
    };
  }

  describe(): string {
    return this.nodes
      .map((n) =>
        n.driver
          ? `${n.index}: h=${n.driver.getCurrentHeight()} r=${n.driver.getCurrentRound()} ${n.driver.getCurrentPhase() ?? 'between rounds'}` +
            `${n.driver.getQuorumStatus().waiting ? ' waiting' : ''}${n.driver.getCurrentLock() ? ' locked' : ''}`
          : `${n.index}: off at ${this.heightOf(n)}`,
      )
      .join('; ');
  }

  /** Nobody holds a different block at any height: the one thing that must never break. */
  checkAgreement(): void {
    const agreed = new Map<number, string>();
    for (const n of this.nodes) {
      for (const [h, b] of n.disk.chain) {
        const other = agreed.get(h);
        assert.ok(other === undefined || other === b.hash, `two different blocks committed at height ${h}`);
        agreed.set(h, b.hash);
      }
    }
  }

  // ── The stand-ins ────────────────────────────────────────────────────

  private heightOf(n: SimNode): number {
    return n.disk.chain.size;
  }

  private mint(n: SimNode, height: number): SimBlock {
    const hash = createHash('sha256').update(`${n.index}:${height}:${this.minted++}`).digest('hex');
    return { hash, height, timestamp: this.nowSec };
  }

  private wouldVoteFor(n: SimNode, hash: string): boolean {
    const b = n.blocks.get(hash);
    if (!b || b.height !== this.heightOf(n) + 1) return false;
    const age = this.nowSec - b.timestamp;
    return age >= -MAX_DRIFT_SEC && (age <= MAX_DRIFT_SEC || n.driver!.wasAgreedOn(hash));
  }

  private commit(n: SimNode, block: SimBlock): void {
    assert.equal(block.height, this.heightOf(n) + 1, 'blocks are committed in order');
    n.awaited = null;
    n.disk.chain.set(block.height, block);
    n.blocks = new Map([...n.blocks].filter(([, b]) => b.height > block.height));
  }

  private noteSigned(v: Vote): void {
    const slot = `${v.kind}:${v.height}:${v.round}:${v.validatorAccountId}`;
    const before = this.signed.get(slot);
    assert.ok(before === undefined || before === v.blockHash, `double-sign at ${slot}`);
    this.signed.set(slot, v.blockHash);
  }

  private linked(a: SimNode, b: SimNode): boolean {
    return !this.cut.has(`${Math.min(a.index, b.index)}-${Math.max(a.index, b.index)}`);
  }

  private meet(a: SimNode, b: SimNode): void {
    a.peerHeights.set(b.index, this.heightOf(b));
    b.peerHeights.set(a.index, this.heightOf(a));
  }

  /** peer.ts broadcast: what this node sends itself is not news to it later. */
  private originate(n: SimNode, m: Message): void {
    n.seen.add(keyOf(m));
    this.send(n, m);
  }

  private send(from: SimNode, m: Message, except?: number): void {
    const [min, max] = this.opts.delayMs;
    for (const to of this.nodes) {
      if (to === from || to.index === except || !to.up || !this.linked(from, to)) continue;
      if (this.drop?.(from.index, to.index, m)) continue;
      const life = to.life;
      const at = Math.max(
        this.clock.nowMs + min + this.random() * (max - min),
        (from.arrivals.get(to.index) ?? 0) + 0.001,
      );
      from.arrivals.set(to.index, at);
      this.clock.setTimeout(() => {
        if (to.up && to.life === life && this.linked(from, to)) this.receive(to, m, from);
      }, at - this.clock.nowMs);
    }
  }

  private receive(n: SimNode, m: Message, from: SimNode | null): void {
    if (m.type === 'block') {
      const b = m.body;
      const recent = Math.abs(this.nowSec - b.timestamp) <= MAX_DRIFT_SEC || n.driver!.wasAgreedOn(b.hash);
      const awaited = n.awaited === b.hash;
      if (b.height <= this.heightOf(n) || n.blocks.has(b.hash) || !(recent || awaited)) return;
      n.blocks.set(b.hash, b);
      this.send(n, m, from?.index);
      if (awaited) {
        this.commit(n, b);
        n.driver!.advanceToHeight(b.height + 1);
      }
      return;
    }
    if (from && (m.type === 'vote' ? m.body.validatorAccountId : m.body.proposerAccountId) === from.validator.accountId) {
      n.peerHeights.set(from.index, Math.max(n.peerHeights.get(from.index) ?? 0, m.body.height - 1));
    }
    const key = keyOf(m);
    if (n.seen.has(key)) {
      if (m.type === 'vote') n.onVote?.(m.body);
      return;
    }
    if (!n.gate!.check(m.type === 'vote' ? m.body.kind : 'proposal', m.body).ok) return;
    n.seen.add(key);
    if (m.type === 'vote') n.onVote?.(m.body);
    else n.onProposal?.(m.body);
    if (n.up) this.send(n, m, from?.index);
  }

  /** sync.ts: every two seconds, fetch what a peer that is ahead has. */
  private poll(n: SimNode, life: number): void {
    this.clock.setTimeout(() => {
      if (!n.up || n.life !== life) return;
      for (const peer of this.nodes) {
        if (peer === n || !peer.up || !this.linked(n, peer)) continue;
        if ((n.peerHeights.get(peer.index) ?? 0) <= this.heightOf(n)) continue;
        for (let h = this.heightOf(n) + 1; h <= this.heightOf(peer); h++) this.commit(n, peer.disk.chain.get(h)!);
      }
      if (this.heightOf(n) + 1 > n.driver!.getCurrentHeight()) n.driver!.advanceToHeight(this.heightOf(n) + 1, 0);
      this.poll(n, life);
    }, 2000);
  }
}

function keyOf(m: Message): string {
  return m.type === 'block' ? `b:${m.body.hash}` : `${m.type}:${m.body.signature}`;
}
