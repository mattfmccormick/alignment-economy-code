// Block proposers are drawn from a roster fixed epochs in advance
// (core/consensus/proposer-roster.ts), so nothing the proposer of block h-1
// puts in its block (a validator change, a court or panel result that moves an
// accuracy-derived weight, a timestamp) can change who proposes block h.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createBlock, getBlock, getLatestBlock } from '../src/core/block.js';
import { blockSeed, blockVrfProblem, neutralSeed, proveBlockVrf } from '../src/core/consensus/block-vrf.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { applyValidatorChange, type ValidatorChange } from '../src/core/consensus/validator-change.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import {
  PROPOSER_EPOCH_BLOCKS,
  PROPOSER_LIVE_ROUND,
  proposerRosterFor,
  rosterHeightFor,
  scheduledProposer as scheduledOn,
  storedProposerRoster,
} from '../src/core/consensus/proposer-roster.js';
import { drawFromRoster, rosterOf } from '../src/core/consensus/proposer-selection.js';
import type { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { registerMiner } from '../src/mining/registration.js';
import { runTransaction } from '../src/db/connection.js';
import { makeValidator, freshValidatorDb } from './helpers/bft-chain.js';
import { addValidator } from './helpers/consensus-harness.js';
import { rememberVrfKey, scheduledProposer, vrfKeyOf } from './helpers/block-vrf.js';

const ROUNDS = 8;

function chain(validators = 4): { db: DatabaseSync; set: SqliteValidatorSet } {
  const vs = Array.from({ length: validators }, (_, i) => makeValidator(`validator-${i + 1}`));
  const { db, set } = freshValidatorDb(vs[0]);
  for (const v of vs.slice(1)) addValidator(db, v);
  return { db, set };
}

/** Append one block, proven by its scheduled round-0 proposer. */
function grow(db: DatabaseSync, n = 1): void {
  for (let i = 0; i < n; i++) {
    const height = getLatestBlock(db)!.number + 1;
    const id = scheduledProposer(db, height);
    createBlock(db, 1, [], null, null, { accountId: id, vrfSecretKey: vrfKeyOf(id)! });
  }
}

/** Who is scheduled for `height` in rounds 0..ROUNDS-1 (null: no proposer that round). Head must be height - 1. */
function schedule(db: DatabaseSync, set: SqliteValidatorSet, height: number): Array<string | null> {
  const seed = blockSeed(getBlock(db, height - 1)!);
  return Array.from({ length: ROUNDS }, (_, r) => scheduledOn(db, set, height, seed, r)?.accountId ?? null);
}

/** The same draw over the live set (the rule before rosters), for comparison. */
function liveSchedule(db: DatabaseSync, set: SqliteValidatorSet, height: number): Array<string | null> {
  const seed = blockSeed(getBlock(db, height - 1)!);
  return Array.from({ length: ROUNDS }, (_, r) => drawFromRoster(rosterOf(set.listActive()), height, seed, r));
}

/** Append blocks, each proven by the proposer of the first round that has one. */
function growAnyRound(db: DatabaseSync, set: SqliteValidatorSet, n: number): void {
  for (let i = 0; i < n; i++) {
    const height = getLatestBlock(db)!.number + 1;
    const seed = blockSeed(getBlock(db, height - 1)!);
    let r = 0;
    let p = scheduledOn(db, set, height, seed, r);
    while (!p) p = scheduledOn(db, set, height, seed, ++r);
    createBlock(db, 1, [], null, null, { accountId: p.accountId, vrfSecretKey: vrfKeyOf(p.accountId)!, round: r });
  }
}

/** The fields blockVrfProblem reads, for `height` proposed by `id` with `secret` in `round`. */
function vrfPayload(db: DatabaseSync, height: number, id: string, secret: string, round: number) {
  const parentSeed = blockSeed(getBlock(db, height - 1)!);
  return {
    number: height,
    proposerId: id,
    proposerRound: round,
    vrfProof: proveBlockVrf(secret, chainDomainFor(db), height, round, parentSeed),
    parentSeed: round > 0 ? parentSeed : null,
  };
}

const ROLLBACK = new Error('rollback');

/** Run `fn` in a transaction that is rolled back afterwards; return what it returned. */
function tryOut<T>(db: DatabaseSync, fn: () => T): T {
  let out: T | undefined;
  try {
    runTransaction(db, () => {
      out = fn();
      throw ROLLBACK;
    });
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
  return out as T;
}

describe('the proposer roster', () => {
  it(`changes once per ${PROPOSER_EPOCH_BLOCKS}-block epoch and is always at least ${PROPOSER_EPOCH_BLOCKS + 1} blocks old`, () => {
    for (let h = 1; h <= 2 * PROPOSER_EPOCH_BLOCKS; h++) assert.equal(rosterHeightFor(h), 0, `height ${h}`);
    assert.equal(rosterHeightFor(2 * PROPOSER_EPOCH_BLOCKS + 1), PROPOSER_EPOCH_BLOCKS);
    assert.equal(rosterHeightFor(3 * PROPOSER_EPOCH_BLOCKS), PROPOSER_EPOCH_BLOCKS);
    assert.equal(rosterHeightFor(3 * PROPOSER_EPOCH_BLOCKS + 1), 2 * PROPOSER_EPOCH_BLOCKS);
    for (let h = 2 * PROPOSER_EPOCH_BLOCKS + 1; h < 10 * PROPOSER_EPOCH_BLOCKS; h++) {
      assert.ok(h - rosterHeightFor(h) >= PROPOSER_EPOCH_BLOCKS + 1, `height ${h}`);
    }
  });

  it('nothing block h-1 does changes the proposer of h: not a validator registration, an accuracy change, or its timestamp', () => {
    const { db, set } = chain(4);
    const H = 2 * PROPOSER_EPOCH_BLOCKS + 8; // roster from the end of block PROPOSER_EPOCH_BLOCKS
    grow(db, H - 2);
    const h1Proposer = scheduledProposer(db, H - 1);
    const block = () => createBlock(db, 1, [], null, null, { accountId: h1Proposer, vrfSecretKey: vrfKeyOf(h1Proposer)! });
    const variants: Record<string, () => void> = {
      'a plain block': () => {},
      'a validator registration': () => addValidator(db, makeValidator('validator-new')),
      'an accuracy change': () => {
        // validator-2 loses every jury vote it cast: its proposer weight drops from 100 to 1.
        registerMiner(db, 'validator-2', { id: 'miner-validator-2', now: getLatestBlock(db)!.timestamp });
        for (let i = 0; i < 20; i++) {
          db.prepare("INSERT INTO miner_jury_service (id, miner_id, case_id, called_at, voted, vote_matched_verdict) VALUES (?, 'miner-validator-2', ?, 1, 1, 0)").run(`s-${i}`, `case-${i}`);
        }
      },
      'another timestamp': () => db.prepare('UPDATE blocks SET timestamp = timestamp + 7 WHERE number = ?').run(H - 1),
    };
    const results = Object.fromEntries(
      Object.entries(variants).map(([name, change]) => [
        name,
        tryOut(db, () => {
          block();
          change();
          return { scheduled: schedule(db, set, H), live: liveSchedule(db, set, H) };
        }),
      ]),
    );
    const plain = results['a plain block'];
    assert.ok(plain.scheduled.every((p) => p !== null), 'every round has a proposer');
    for (const [name, r] of Object.entries(results)) assert.deepEqual(r.scheduled, plain.scheduled, name);
    // The same changes do move a draw over the live set (what the roster prevents).
    assert.notDeepEqual(results['a validator registration'].live, plain.live);
    assert.notDeepEqual(results['an accuracy change'].live, plain.live);
  });

  it('a new validator waits until a roster includes it, one or two epochs after it joins', () => {
    const { db, set } = chain(3);
    grow(db, 5);
    addValidator(db, makeValidator('validator-new'));
    db.prepare('UPDATE validators SET stake = ? WHERE account_id = ?').run((10n ** 30n).toString(), 'validator-new');
    const firstIn = rosterHeightFor(2 * PROPOSER_EPOCH_BLOCKS + 1) + PROPOSER_EPOCH_BLOCKS + 1; // first height whose roster was written after it joined
    let drawnBefore = false;
    while (getLatestBlock(db)!.number + 1 < firstIn) {
      const h = getLatestBlock(db)!.number + 1;
      const roster = proposerRosterFor(db, set, h);
      if (roster.some((e) => e.accountId === 'validator-new')) drawnBefore = true;
      grow(db);
    }
    assert.equal(drawnBefore, false, 'not in any roster before it');
    assert.ok(proposerRosterFor(db, set, firstIn).some((e) => e.accountId === 'validator-new'));
  });

  it('a drawn validator that is no longer active has no proposal that round; other rounds still draw from the same roster', () => {
    const { db, set } = chain(4);
    grow(db, 3);
    const h = 4;
    const before = schedule(db, set, h);
    const gone = before[0]!;
    db.prepare('UPDATE validators SET is_active = 0 WHERE account_id = ?').run(gone);
    const after = schedule(db, set, h);
    for (let r = 0; r < ROUNDS; r++) assert.equal(after[r], before[r] === gone ? null : before[r], `round ${r}`);
    assert.equal(after[0], null);
  });

  it('a seat registered again with new keys in block h-1 cannot propose h from the roster, with either key', () => {
    // One block can carry "deregister M" then "register M" with a VRF key its
    // proposer ground against the seed that block leaves. The roster holds the
    // keys, so M's roster turns at h have no proposer instead of a chosen seed.
    const { db, set } = chain(6);
    grow(db, 2 * PROPOSER_EPOCH_BLOCKS + 10);
    const h = getLatestBlock(db)!.number + 1;
    const before = schedule(db, set, h);
    const m = before.find((p) => p !== null)!;
    const mRounds = before.flatMap((p, r) => (p === m ? [r] : []));
    const old = set.findByAccountId(m)!;
    const oldSecret = vrfKeyOf(m)!;
    const fresh = Ed25519VrfProvider.generateKeyPair();
    const ts = getLatestBlock(db)!.timestamp;
    applyValidatorChange(db, { type: 'deregister', accountId: m, timestamp: ts } as ValidatorChange, ts, h - 1);
    applyValidatorChange(
      db,
      { type: 'register', accountId: m, nodePublicKey: old.nodePublicKey, vrfPublicKey: fresh.publicKey, stake: old.stake.toString(), timestamp: ts + 1 } as ValidatorChange,
      ts,
      h - 1,
    );
    const now = set.findByAccountId(m)!;
    assert.equal(now.isActive, true);
    assert.notEqual(now.vrfPublicKey, old.vrfPublicKey, 'the seat was re-keyed');
    const after = schedule(db, set, h);
    for (let r = 0; r < ROUNDS; r++) assert.equal(after[r], before[r] === m ? null : before[r], `round ${r}`);
    for (const r of mRounds) {
      assert.match(String(blockVrfProblem(db, vrfPayload(db, h, m, fresh.secretKey, r), { round: r })), /not the scheduled proposer/);
      assert.match(String(blockVrfProblem(db, vrfPayload(db, h, m, oldSecret, r), { round: r })), /not the scheduled proposer/);
    }
    // Once a roster holds the new keys (one or two epochs on), M proposes again with them.
    rememberVrfKey(m, fresh.secretKey);
    growAnyRound(db, set, 2 * PROPOSER_EPOCH_BLOCKS + 1);
    assert.equal(proposerRosterFor(db, set, getLatestBlock(db)!.number + 1).find((e) => e.accountId === m)!.vrfPublicKey, fresh.publicKey);
    let found = false;
    for (let i = 0; i < 4 * PROPOSER_EPOCH_BLOCKS && !found; i++) {
      const next = getLatestBlock(db)!.number + 1;
      const r = schedule(db, set, next).indexOf(m);
      if (r >= 0) {
        assert.equal(blockVrfProblem(db, vrfPayload(db, next, m, fresh.secretKey, r), { round: r }), null);
        found = true;
      } else growAnyRound(db, set, 1);
    }
    assert.ok(found, 'M was drawn again');
  });

  it('a seat added or re-keyed in block h-1 and drawn from round 8 on leaves the neutral seed: its key changes nothing', () => {
    // From PROPOSER_LIVE_ROUND the draw covers the set block h-1 left, so a
    // coalition could add a seat with a ground VRF key and fail the earlier
    // rounds. Such a block leaves H(tag | h | seed(h-1)), whatever its key.
    const { db, set } = chain(6);
    grow(db, 2 * PROPOSER_EPOCH_BLOCKS + 10);
    const h = getLatestBlock(db)!.number + 1;
    const parentSeed = blockSeed(getBlock(db, h - 1)!);
    const x = makeValidator('validator-x');
    addValidator(db, x);
    let rx = PROPOSER_LIVE_ROUND;
    while (scheduledOn(db, set, h, parentSeed, rx)?.accountId !== x.accountId) rx++;
    assert.ok(rx < PROPOSER_LIVE_ROUND + 500, 'the fresh seat is drawn in a live round');
    for (let r = 0; r < PROPOSER_LIVE_ROUND; r++) assert.notEqual(scheduledOn(db, set, h, parentSeed, r)?.accountId, x.accountId, `not in roster round ${r}`);
    const seeds = new Set<string>();
    for (let k = 0; k < 3; k++) {
      // Any key the coalition could have ground for x: re-key it and prove again.
      const pair = k === 0 ? { publicKey: x.vrfPublicKey, secretKey: x.vrfSecretKey } : Ed25519VrfProvider.generateKeyPair();
      db.prepare('UPDATE validators SET vrf_public_key = ? WHERE account_id = ?').run(pair.publicKey, x.accountId);
      const block = vrfPayload(db, h, x.accountId, pair.secretKey, rx);
      assert.equal(blockVrfProblem(db, block, { round: rx }), null, `key ${k} proposes round ${rx}`);
      seeds.add(blockSeed({ ...block, hash: 'unused' }));
    }
    assert.deepEqual([...seeds], [neutralSeed(h, parentSeed)], 'one seed, whatever the key');
  });

  it('a new chain starts from the set it was started with, and keeps at most three rows', () => {
    const { db, set } = chain(3);
    assert.equal(storedProposerRoster(db, 1), null, 'nothing stored before block 1');
    assert.deepEqual(proposerRosterFor(db, set, 1).map((e) => e.accountId), ['validator-1', 'validator-2', 'validator-3']);
    grow(db);
    assert.deepEqual(storedProposerRoster(db, 1)!.map((e) => e.accountId), ['validator-1', 'validator-2', 'validator-3']);
    // A validator joining after block 1 is not in the starting roster.
    addValidator(db, makeValidator('validator-4'));
    grow(db, 4 * PROPOSER_EPOCH_BLOCKS);
    const rows = db.prepare('SELECT height FROM proposer_rosters ORDER BY height').all() as Array<{ height: number }>;
    assert.ok(rows.length <= 3, `${rows.length} rows`);
    // Head 4 epochs + 1: the next height reads the row at 3 epochs; the row at 4 epochs waits for its turn.
    assert.deepEqual(rows.map((r) => r.height), [3 * PROPOSER_EPOCH_BLOCKS, 4 * PROPOSER_EPOCH_BLOCKS]);
    assert.ok(storedProposerRoster(db, getLatestBlock(db)!.number + 1)!.some((e) => e.accountId === 'validator-4'));
  });
});
