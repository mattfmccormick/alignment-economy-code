// A validator that crashes and restarts, with or without its signing record
// damaged on the way, must neither stop the chain nor sign a second, different
// message for a slot it already signed (wave 5 leftovers 2, item A; wave 5
// signer reviews, items 1 to 5 and R1 to R5).
//
// With one, two or three validators quorum includes every one of them, so a
// node that holds back whole heights stops the chain. So on every start the
// node moves its record exactly one round past its newest good copy and
// resumes there: every message is saved one step past the save before it (a
// placeholder is saved first when it would not be), so the save after that
// copy, if it was a message, was in that round or the one before. That covers
// a copy that is damaged, cut short, deleted, rolled back to its previous
// contents, or replaced by an older backup, with nothing read from the copy
// that failed and nothing asked of the database.
//
// These tests run three (and one) real BftDrivers, each with a real
// SignerGuard over a real FileSignerStateStore, over a simulated network with
// a manual clock. The validator that crashes signs one message (three
// validators: its prevote for the proposal; one validator: its proposal),
// stops before anything else, and the copy holding that message is damaged
// one of the ways below (or not at all). The crash is in round 0, or in a
// later round (three validators: the round-0 proposal never arrives; one
// validator: it crashed and restarted in that height before).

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
const CHAIN = 'ae-test-damaged';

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
type Message = { proposal?: Proposal; vote?: Vote };

class Node {
  driver: BftDriver | null = null;
  up = false;
  /** Crashed and not started again: nothing more is written. */
  private dead = false;
  private boots = 0;
  readonly commits = new Map<number, string>();
  /** Everything this validator's key signed, across restarts. */
  readonly signed: Signed[] = [];
  private readonly signatures = new Set<string>();
  /** Each record file's earlier contents, oldest first (null: the file did not exist yet). */
  readonly history = new Map<string, Array<string | null>>();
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
    // A node also sends votes of others, and its own old ones again: signed
    // is what this key made a new signature for.
    const signer = 'kind' in msg ? msg.validatorPublicKey : msg.proposerPublicKey;
    const isNew = signer === this.v.identity.publicKey && !this.signatures.has(msg.signature);
    if (isNew) {
      this.signatures.add(msg.signature);
      this.signed.push(s);
    }
    if (this.up) this.net.broadcast(this, s.kind === 'proposal' ? { proposal: msg as Proposal } : { vote: msg as Vote });
    if (isNew) this.afterSign?.(s);
  }

  deliver(m: Message): void {
    if (!this.up) return;
    if (m.proposal) this.proposalHandler?.(m.proposal);
    if (m.vote) this.voteHandler?.(m.vote);
  }

  /** Start (or restart) from the record on disk, the way runner.ts openSignerGuard does. */
  boot(): { round: number; floor: SignedSlot | null } {
    const boot = ++this.boots;
    this.dead = false;
    const files = FileSignerStateStore.filesFor(this.recordPath);
    const store = new FileSignerStateStore(this.recordPath, { chainDomain: CHAIN, publicKey: this.v.identity.publicKey });
    const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : null);
    // A dead process writes nothing more: once crashed, every save fails (and so nothing more is signed).
    const guard = new SignerGuard({
      load: () => store.load(),
      save: (s) => {
        if (this.dead) throw new Error('the process has stopped');
        const before = files.map(read);
        store.save(s);
        files.forEach((f, i) => {
          if (read(f) !== before[i]) this.history.set(f, [...(this.history.get(f) ?? []), before[i]]);
        });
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
  /** Messages this returns true for are lost on the way. */
  drop: ((m: Message) => boolean) | null = null;
  constructor(readonly set: IValidatorSet) {}
  broadcast(from: Node, m: Message): void {
    if (this.drop?.(m)) return;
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
  /** Advance until `done()`, or fail after `maxMs`. */
  advanceUntil(done: () => boolean, maxMs: number, what: string): void {
    for (let t = 0; t < maxMs && !done(); t += 100) this.clock.advance(100);
    assert.ok(done(), what);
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

type Damage = 'none' | 'checksum' | 'garbage' | 'cut-off' | 'deleted' | 'rolled-back' | 'version-flip' | 'out-of-sequence';
const DAMAGE: Record<Damage, string> = {
  none: 'left as it is (a plain restart)',
  checksum: 'with its checksum no longer matching, the rest still reading',
  garbage: 'with garbage in the middle of its last vote',
  'cut-off': 'cut short before its checksum, like a crash mid-write',
  deleted: 'deleted',
  'rolled-back': 'gone back to its previous contents, so the pair looks like an ordinary record one save behind',
  'version-flip': 'with its format digit flipped (3 to 7)',
  'out-of-sequence': 'replaced by an older backup of itself',
};

/** Damage the newest copy of `node`'s record (see DAMAGE). */
function damageNewest(node: Node, how: Damage): void {
  if (how === 'none') return;
  const copies = FileSignerStateStore.filesFor(node.recordPath);
  const seq = (f: string) => {
    try {
      return (JSON.parse(readFileSync(f, 'utf8')) as { seq: number }).seq;
    } catch {
      return -1;
    }
  };
  const newest = seq(copies[0]) > seq(copies[1]) ? copies[0] : copies[1];
  const text = readFileSync(newest, 'utf8');
  const restore = (content: string | null | undefined) => {
    assert.notEqual(content, undefined, 'an earlier version of that copy exists');
    if (content === null) rmSync(newest);
    else writeFileSync(newest, content!);
  };
  const earlier = node.history.get(newest) ?? [];
  switch (how) {
    case 'checksum':
      writeFileSync(newest, JSON.stringify({ ...(JSON.parse(text) as object), checksum: '00'.repeat(32) }));
      break;
    case 'garbage': {
      const at = text.indexOf('"last":') + '"last":{'.length; // inside the last vote: nothing of it reads
      writeFileSync(newest, text.slice(0, at) + '#'.repeat(20) + text.slice(at + 20));
      break;
    }
    case 'cut-off':
      writeFileSync(newest, text.slice(0, text.indexOf(',"checksum"')));
      break;
    case 'deleted':
      rmSync(newest);
      break;
    case 'version-flip':
      writeFileSync(newest, text.replace('"version":3', '"version":7'));
      break;
    case 'rolled-back':
      restore(earlier.at(-1));
      break;
    case 'out-of-sequence':
      restore(earlier.at(-2));
      break;
  }
  assert.ok(!existsSync(newest) || readFileSync(newest, 'utf8') !== text, 'the copy changed');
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

/** The round the node resumes the height in: one past the lost save's round, or one more when the copy is untouched. */
const expectedRound = (how: Damage, lost: Signed) => lost.round + (how === 'none' ? 2 : 1);

/** After the run, the record reads cleanly: a good pair, nothing to report. */
function assertClean(node: Node): void {
  const store = new FileSignerStateStore(node.recordPath, { chainDomain: CHAIN, publicKey: node.v.identity.publicKey });
  store.load();
  assert.equal(store.recovery(), null);
}

for (const later of [false, true]) {
  for (const how of Object.keys(DAMAGE) as Damage[]) {
    describe(`a crash in ${later ? 'a later round' : 'round 0'}, the newest signing-record copy ${DAMAGE[how]}`, () => {
      it('three validators (quorum needs all three): the chain keeps committing, no second message for any slot', () => {
        const net = network(3);
        net.nodes.forEach((n) => n.boot());
        net.runUntil(2, 60_000);

        // The height the crash happens at: one where others propose in the rounds that matter.
        const victim = net.nodes[2];
        const crashRound = later ? 1 : 0;
        const proposes = (h: number, r: number) => selectProposer(net.set.listActive(), h, SEED, r)!.accountId === victim.v.accountId;
        let H = victim.head + 2;
        while (proposes(H, 0) || proposes(H, 1)) H++;
        // A later round: the round-0 proposal at H never arrives, so everyone moves on to round 1.
        if (later) net.drop = (m) => m.proposal?.height === H && m.proposal.round === 0;
        let crashed = false;
        victim.afterSign = (s) => {
          if (s.kind === 'prevote' && s.height === H && s.round === crashRound && s.blockHash !== null && !crashed) {
            crashed = true;
            victim.crash();
          }
        };
        net.runUntil(H - 1, 120_000);
        net.advanceUntil(() => crashed, 240_000, `the victim prevoted in round ${crashRound} and crashed`);
        victim.afterSign = null;
        const lost = victim.signed[victim.signed.length - 1];
        assert.deepEqual([lost.kind, lost.height, lost.round], ['prevote', H, crashRound]);
        net.clock.advance(20_000); // down for a while; the other two cannot commit without it
        assert.equal(net.nodes[0].head, H - 1, 'nobody commits without the third validator');

        damageNewest(victim, how);
        const { round, floor } = victim.boot();
        assert.deepEqual([floor?.height, round], [H, expectedRound(how, lost)]);
        net.runUntil(H + 2, 3_600_000);
        for (const n of net.nodes) {
          for (let h = 1; h <= H + 2; h++) assert.equal(n.commits.get(h), net.nodes[0].commits.get(h), `same block ${h}`);
        }
        assert.deepEqual(doubleSigns(victim.signed), [], 'never two different messages for one slot');
        const again = victim.signed.filter((s) => s.kind === lost.kind && s.height === lost.height && s.round === lost.round);
        assert.equal(again.length, 1, 'nothing more signed for the slot the lost save held');
        assertClean(victim);
      });

      it('one validator: the chain keeps committing, no second message for any slot', () => {
        const net = network(1);
        const [solo] = net.nodes;
        solo.boot();
        net.runUntil(3, 60_000);
        const H = solo.head + 1;
        // Crash right after the proposal at (H, r) is saved: it is signed, and
        // nothing more is. Started again from the copy before it, it would
        // propose a different block for the same height and round.
        // (Armed before a start: a node may propose as soon as it starts.)
        const armCrash = (r: number) => {
          let crashed = false;
          solo.afterSave = (last) => {
            if (last && !isPlaceholder(last) && last.height === H && last.round === r && !crashed) {
              crashed = true;
              solo.crash();
            }
          };
          return () => {
            net.advanceUntil(() => crashed, 60_000, `crashed after the proposal at round ${r}`);
            solo.afterSave = null;
            net.clock.advance(1000);
            assert.equal(solo.head, H - 1);
          };
        };
        let crashRound = 0;
        armCrash(0)();
        if (later) {
          // A plain restart in the middle of the height first: one round past the last save.
          crashRound = 2;
          const waitForCrash = armCrash(crashRound);
          const { round } = solo.boot();
          assert.equal(round, 2);
          waitForCrash();
        }
        const lost = solo.signed[solo.signed.length - 1];
        assert.deepEqual([lost.kind, lost.height, lost.round], ['proposal', H, crashRound]);

        damageNewest(solo, how);
        const { floor, round } = solo.boot();
        assert.deepEqual([floor?.height, round], [H, expectedRound(how, lost)]);
        net.runUntil(H + 3, 600_000);
        assert.deepEqual(doubleSigns(solo.signed), []);
        for (const r of later ? [0, 2] : [0]) {
          assert.equal(solo.signed.filter((s) => s.kind === 'proposal' && s.height === H && s.round === r).length, 1, `one proposal at (${H}, ${r})`);
        }
        assertClean(solo);
      });
    });
  }
}
