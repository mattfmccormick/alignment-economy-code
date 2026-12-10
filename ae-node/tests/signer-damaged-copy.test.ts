// A newest copy of a validator's signing record that cannot be trusted must
// not stop the chain, and must not let the validator sign a second, different
// vote for the slot that copy held (wave 5 leftovers 2, item A; wave 5 signer
// review, items 1 to 5).
//
// With one, two or three validators quorum includes every one of them, so a
// node that holds back whole heights stops the chain. So the node moves its
// record exactly one round past the good copy's last slot and resumes there:
// every message is saved one step past the save before it (a placeholder is
// saved first when it would not be), so the lost save, if it was a message,
// was in that round or the one before. Nothing is read from the copy that
// failed, and the database is not consulted. The record is rewritten before
// anything is signed.
//
// These tests run three (and one) real BftDrivers over a simulated network
// with a manual clock. The validator that crashes signs its prevote for the
// round-0 proposal (one validator: its proposal), then stops before anything
// else, and the copy holding that message is damaged, cut short, or deleted.
// Resuming from the older copy alone would start that height at round 0
// again, where the proposal is gone, and sign something else: a second
// message for the same slot.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { BftDriver, type IBftTransport } from '../src/core/consensus/bft-driver.js';
import { FileSignerStateStore, SignerGuard, isPlaceholder, type SignedSlot } from '../src/core/consensus/signer-state.js';
import { selectProposer } from '../src/core/consensus/proposer-selection.js';
import type { IValidatorSet } from '../src/core/consensus/IValidatorSet.js';
import type { Proposal } from '../src/core/consensus/proposal.js';
import type { Vote } from '../src/core/consensus/votes.js';
import { makeValidator, freshValidatorDb, type TestValidator } from './helpers/bft-chain.js';
import { ManualClock, addValidator } from './helpers/consensus-harness.js';

const SEED = 'fixed-seed';
const LATENCY_MS = 5;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A different block per height, round and process start: a re-proposal in a
 * later round, or after a restart, is a different block (as in a real node,
 * where the block carries the time it was made).
 */
const blockFor = (h: number, r: number, boot: number) =>
  createHash('sha256').update(`block-${h}-${r}-${boot}`).digest('hex');

type Signed = { kind: 'proposal' | 'prevote' | 'precommit'; height: number; round: number; blockHash: string | null };

class Node {
  driver: BftDriver | null = null;
  up = false;
  /** Crashed and not started again: nothing more is written. */
  private dead = false;
  private boots = 0;
  readonly commits = new Map<number, string>();
  /** Everything this validator's key signed, across restarts. */
  readonly signed: Signed[] = [];
  private proposalHandler: ((p: Proposal) => void) | null = null;
  private voteHandler: ((v: Vote) => void) | null = null;
  /** Called after each message this node signs; may crash it. */
  afterSign: ((s: Signed) => void) | null = null;
  /** Called after each save of its signing record; may crash it. */
  afterSave: ((last: SignedSlot | null) => void) | null = null;

  constructor(
    readonly v: TestValidator,
    readonly recordPath: string,
    private readonly net: Net,
  ) {}

  get head(): number {
    return Math.max(0, ...this.commits.keys());
  }

  transport(): IBftTransport {
    return {
      broadcastProposal: (p) => this.sent({ kind: 'proposal', height: p.height, round: p.round, blockHash: p.blockHash }, p),
      broadcastVote: (v) => this.sent({ kind: v.kind, height: v.height, round: v.round, blockHash: v.blockHash }, v),
      onProposal: (h) => {
        this.proposalHandler = h;
      },
      onVote: (h) => {
        this.voteHandler = h;
      },
    };
  }

  private sent(s: Signed, msg: Proposal | Vote): void {
    this.signed.push(s);
    if (this.up) this.net.broadcast(this, s.kind === 'proposal' ? { proposal: msg as Proposal } : { vote: msg as Vote });
    this.afterSign?.(s);
  }

  deliver(m: { proposal?: Proposal; vote?: Vote }): void {
    if (!this.up) return;
    if (m.proposal) this.proposalHandler?.(m.proposal);
    if (m.vote) this.voteHandler?.(m.vote);
  }

  /** Start (or restart) from the record on disk, the way runner.ts openSignerGuard does. */
  boot(): { round: number; floor: SignedSlot | null } {
    const boot = ++this.boots;
    this.dead = false;
    const store = new FileSignerStateStore(this.recordPath, { chainDomain: 'ae-test-damaged', publicKey: this.v.identity.publicKey });
    // A dead process writes nothing more: once crashed, every save fails (and so nothing more is signed).
    const guard = new SignerGuard({
      load: () => store.load(),
      save: (s) => {
        if (this.dead) throw new Error('the process has stopped');
        store.save(s);
        this.afterSave?.(s.last);
      },
      recovery: () => store.recovery(),
    });
    const floor = guard.recoveredFloor();
    this.driver = new BftDriver({
      transport: this.transport(),
      clock: this.net.clock,
      validatorSet: this.net.set,
      initialHeight: this.head + 1,
      proposerSeedFor: () => SEED,
      localValidator: { accountId: this.v.accountId, publicKey: this.v.identity.publicKey, secretKey: this.v.identity.secretKey },
      blockProviderFor: (h, r, locked) => locked ?? blockFor(h, r, boot),
      onCommit: (h, hash) => {
        // A crashed process never saves the block (the driver then stops).
        if (!this.up) throw new Error('the process stopped before the block was saved');
        this.commits.set(h, hash);
      },
      signerGuard: guard,
      blockIntervalMs: 1000,
    });
    const round = this.driver.getCurrentRound();
    this.up = true;
    this.driver.start();
    return { round, floor };
  }

  /** The process dies: nothing more is sent or received. */
  crash(): void {
    this.up = false;
    this.dead = true;
    const d = this.driver;
    this.driver = null;
    this.net.clock.setTimeout(() => d?.stop(), 0);
  }
}

class Net {
  readonly clock = new ManualClock();
  readonly nodes: Node[] = [];
  constructor(readonly set: IValidatorSet) {}
  broadcast(from: Node, m: { proposal?: Proposal; vote?: Vote }): void {
    for (const n of this.nodes) {
      if (n !== from) this.clock.setTimeout(() => n.deliver(m), LATENCY_MS);
    }
  }
  /** Run until every node has committed `height`, or fail after `maxMs` of simulated time. */
  runUntil(height: number, maxMs: number): void {
    for (let t = 0; t < maxMs; t += 100) {
      if (this.nodes.every((n) => n.head >= height)) return;
      this.clock.advance(100);
    }
    assert.fail(`not every node reached height ${height}: ${this.nodes.map((n) => `${n.v.accountId}@${n.head}`).join(', ')}`);
  }
}

function network(count: number): Net {
  const validators = Array.from({ length: count }, (_, i) => makeValidator(`validator-${i + 1}`));
  const { db, set } = freshValidatorDb(validators[0]);
  for (const v of validators.slice(1)) addValidator(db, v);
  const net = new Net(set);
  const dir = mkdtempSync(join(tmpdir(), 'ae-damaged-copy-'));
  dirs.push(dir);
  for (const v of validators) net.nodes.push(new Node(v, join(dir, `${v.accountId}.last-signed`), net));
  return net;
}

type Damage = 'checksum' | 'garbage' | 'cut-off' | 'deleted';
const DAMAGE: Record<Damage, string> = {
  checksum: 'its checksum no longer matches, the rest still reads',
  garbage: 'garbage in the middle of its last vote',
  'cut-off': 'cut short before its checksum, like a crash mid-write',
  deleted: 'deleted',
};

/** Damage the newest copy of a record (see DAMAGE). */
function damageNewest(recordPath: string, how: Damage): void {
  const copies = FileSignerStateStore.filesFor(recordPath);
  const seq = (f: string) => {
    try {
      return (JSON.parse(readFileSync(f, 'utf8')) as { seq: number }).seq;
    } catch {
      return -1;
    }
  };
  const newest = seq(copies[0]) > seq(copies[1]) ? copies[0] : copies[1];
  const text = readFileSync(newest, 'utf8');
  if (how === 'checksum') {
    writeFileSync(newest, JSON.stringify({ ...(JSON.parse(text) as object), checksum: '00'.repeat(32) }));
  } else if (how === 'garbage') {
    const at = text.indexOf('"last":') + '"last":{'.length; // inside the last vote: nothing of it reads
    writeFileSync(newest, text.slice(0, at) + '#'.repeat(20) + text.slice(at + 20));
  } else if (how === 'cut-off') {
    writeFileSync(newest, text.slice(0, text.indexOf(',"checksum"')));
  } else {
    rmSync(newest);
  }
  assert.ok(how === 'deleted' ? !existsSync(newest) : readFileSync(newest, 'utf8') !== text);
}

/** Two different messages this key signed for one (height, round, step): a double sign. */
function doubleSigns(signed: Signed[]): string[] {
  const seen = new Map<string, string | null>();
  const out: string[] = [];
  for (const s of signed) {
    const slot = `${s.kind}@${s.height}/${s.round}`;
    if (seen.has(slot) && seen.get(slot) !== s.blockHash) out.push(slot);
    seen.set(slot, s.blockHash);
  }
  return out;
}

for (const how of Object.keys(DAMAGE) as Damage[]) {
  describe(`the newest signing-record copy ${DAMAGE[how]}`, () => {
    it('three validators (quorum needs all three): the chain keeps committing, no second vote for the lost slot', () => {
      const net = network(3);
      net.nodes.forEach((n) => n.boot());
      net.runUntil(2, 60_000);

      // The height the crash happens at: one where another validator proposes in round 0.
      const victim = net.nodes[2];
      let H = victim.head + 1;
      while (selectProposer(net.set.listActive(), H, SEED, 0)!.accountId === victim.v.accountId) H++;
      let crashed = false;
      victim.afterSign = (s) => {
        if (s.kind === 'prevote' && s.height === H && s.round === 0 && s.blockHash !== null && !crashed) {
          crashed = true;
          victim.crash();
        }
      };
      net.runUntil(H - 1, 120_000);
      for (let t = 0; t < 120_000 && !crashed; t += 100) net.clock.advance(100);
      assert.ok(crashed, 'the victim prevoted in round 0 and crashed');
      victim.afterSign = null;
      // The last message it signed is the one the damaged copy holds.
      const lostVote = victim.signed[victim.signed.length - 1];
      assert.deepEqual([lostVote.kind, lostVote.height, lostVote.round], ['prevote', H, 0]);
      net.clock.advance(20_000); // down for a while; the other two cannot commit without it
      assert.equal(net.nodes[0].head, H - 1, 'nobody commits without the third validator');

      damageNewest(victim.recordPath, how);
      const { round, floor } = victim.boot();
      net.runUntil(H + 2, 3_600_000);
      for (const n of net.nodes) {
        for (let h = 1; h <= H + 2; h++) assert.equal(n.commits.get(h), net.nodes[0].commits.get(h), `same block ${h}`);
      }
      assert.deepEqual(doubleSigns(victim.signed), [], 'never two different messages for one slot');
      const again = victim.signed.filter(
        (s) => s.kind === lostVote.kind && s.height === lostVote.height && s.round === lostVote.round,
      );
      assert.equal(again.length, 1, 'nothing more signed for the slot the damaged copy held');

      // The good copy held the placeholder saved on entering height H (round
      // -1), so the lost save was at most in round 0: it resumes at round 1.
      assert.deepEqual([floor?.height, floor?.round], [H, lostVote.round]);
      assert.equal(round, lostVote.round + 1, 'one round past the vote the lost copy held, whatever it was damaged by');

      // The record was rewritten: the next start finds nothing to recover from.
      const store = new FileSignerStateStore(victim.recordPath, { chainDomain: 'ae-test-damaged', publicKey: victim.v.identity.publicKey });
      store.load();
      assert.equal(store.recovery(), null);
    });

    it('one validator: the chain keeps committing, no second vote for the lost slot', () => {
      const net = network(1);
      const [solo] = net.nodes;
      solo.boot();
      net.runUntil(3, 60_000);
      // Crash right after proposing the next block: the proposal went out,
      // nothing more was saved. Started again from the older copy alone (the
      // placeholder saved on entering the height), it would propose a
      // different block for the same height and round.
      let crashed = false;
      const H = solo.head + 1;
      solo.afterSave = (last) => {
        if (last?.height === H && !isPlaceholder(last) && !crashed) {
          crashed = true;
          solo.crash();
        }
      };
      for (let t = 0; t < 60_000 && !crashed; t += 100) net.clock.advance(100);
      assert.ok(crashed);
      solo.afterSave = null;
      const lostVote = solo.signed[solo.signed.length - 1];
      assert.deepEqual([lostVote.kind, lostVote.height, lostVote.round], ['proposal', H, 0]);
      net.clock.advance(1000);
      assert.equal(solo.head, H - 1);

      damageNewest(solo.recordPath, how);
      const { floor, round } = solo.boot();
      assert.deepEqual([floor?.height, floor?.round, round], [H, 0, 1]);
      net.runUntil(H + 3, 600_000);
      assert.deepEqual(doubleSigns(solo.signed), []);
      assert.equal(
        solo.signed.filter((s) => s.kind === lostVote.kind && s.height === lostVote.height && s.round === lostVote.round).length,
        1,
      );
    });
  });
}
