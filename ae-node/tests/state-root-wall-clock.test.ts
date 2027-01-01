// The state root does not depend on any computer's clock.
//
// The root is enforced (validators vote NIL and syncing nodes refuse a block
// whose parent root differs from their own), so a single hashed column set from
// the local wall clock would stop honest nodes. This builds the same chain on
// two databases whose clocks are three days apart (Date.now and new Date()
// both mocked) and requires the same root at every height. The chain covers
// every lane that writes registered tables: genesis, a payment, a miner
// registration, product and tag operations, a parameter change, liveness from
// parent certificates, and a day boundary (tag payout, expiry, rebase, mint).
// It carries a vouch and panel operations too: those lanes are closed
// (core/consensus/closed-lanes.ts) and skipped the same way on both.
//
// Node B applies each block through the catch-up sync path, which checks the
// block's parent root against its own state first, so any difference stops
// the test at the first block after it, naming the table.

import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { blockStore } from '../src/core/block.js';
import { computeStateRoot, computeStateTableDigests, firstDifferingTable } from '../src/core/state-root.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { signVouchCreate, signPanelCreate, signPanelScore } from '../src/core/consensus/closed-lanes.js';
import { signMinerRegister } from '../src/mining/miner-operation.js';
import { sha256 } from '../src/core/crypto.js';
import { signProductRegister, signSupportiveSubmit, deriveProductId } from '../src/tagging/tagging-operation.js';
import { getParam } from '../src/config/params.js';
import { nextCycleAtUtc } from '../src/core/day-cycle.js';
import type { IncomingBlockPayload } from '../src/network/block-validator.js';
import {
  stateChainNetwork,
  openStateChainNode,
  certificateFromAll,
  nextStateChainBlock,
  signedPayment,
  paramChangeFromAll,
  type Lanes,
} from './helpers/state-chain.js';

const NETWORK = 'ae-test-clock';
const THREE_DAYS_MS = 3 * 86_400_000 + 1_234_567;

afterEach(() => mock.timers.reset());

/** Run `fn` with this process's clock (Date.now and new Date()) set to `ms`. */
function atClock<T>(ms: number, fn: () => T): T {
  mock.timers.enable({ apis: ['Date'], now: ms });
  try {
    return fn();
  } finally {
    mock.timers.reset();
  }
}

describe('state root and the wall clock', () => {
  // Three validators: with two, one of them would stand by after block 1.
  it('the same chain built on two databases three days apart has the same root at every height', () => {
    const realNow = Date.now();
    const t0 = Math.floor(realNow / 1000);
    const { spec, keystores, alice } = stateChainNetwork({ networkId: NETWORK, genesisTimestamp: t0 - 600, validatorCount: 3 });
    const [v1, v2] = keystores;

    // Node A runs on the real clock, node B three days ahead.
    const clockA = realNow;
    const clockB = realNow + THREE_DAYS_MS;
    const a = atClock(clockA, () => openStateChainNode(spec));
    const b = atClock(clockB, () => openStateChainNode(spec));
    assert.equal(computeStateRoot(a), computeStateRoot(b), 'genesis state is identical');

    // The chain every op is signed for (network id + genesis hash, the same on both nodes).
    const domain = chainDomain(a);
    const blocks: IncomingBlockPayload[] = [];
    let prevCert: CommitCertificate | null = null;
    /** Build the next block on A (with A's root) and apply it on both nodes. */
    const step = (timestamp: number, lanes: Lanes) => {
      const payload = atClock(clockA + (timestamp - t0) * 1000, () => nextStateChainBlock(a, timestamp, lanes, prevCert));
      atClock(clockA + (timestamp - t0) * 1000, () => applySyncedBlock(a, payload, new SqliteValidatorSet(a)));
      // B's sync path checks the block's parent root against B's own state
      // before applying: this throws, naming the table, on any difference.
      atClock(clockB + (timestamp - t0) * 1000, () => applySyncedBlock(b, payload, new SqliteValidatorSet(b)));
      blocks.push(payload);
      prevCert = certificateFromAll(keystores, payload.number, payload.hash, timestamp);
      const ra = blockStore(a).findStateRoot(payload.number);
      const rb = blockStore(b).findStateRoot(payload.number);
      if (ra !== rb) {
        const t = firstDifferingTable(computeStateTableDigests(a), computeStateTableDigests(b));
        assert.fail(`roots differ after block ${payload.number}, first in table ${t}`);
      }
    };

    // 1. A payment.
    const t1 = t0 + 5;
    step(t1, { transactions: [signedPayment(a, NETWORK, { accountId: v1.accountId, privateKey: v1.account.privateKey }, alice.id, 50n, t1 - 2)] });

    // 2. A vouch and a miner registration.
    const vouch = signVouchCreate({
      voucherId: v1.accountId,
      vouchedId: alice.id,
      stakePercent: 5,
      timestamp: t1 + 1,
      voucherPrivateKey: v1.account.privateKey,
      domain,
    });
    const miner = signMinerRegister({ accountId: alice.id, timestamp: t1 + 2, accountPrivateKey: alice.priv, domain });
    step(t1 + 10, { vouchOperations: [vouch], minerOperations: [miner] });

    // 3. A verification panel, a product and a parameter change.
    const panel = signPanelCreate({ accountId: alice.id, timestamp: t1 + 11, accountPrivateKey: alice.priv, domain });
    const product = signProductRegister({
      accountId: alice.id,
      name: 'chair',
      category: 'furniture',
      timestamp: t1 + 12,
      accountPrivateKey: alice.priv,
      domain,
    });
    const change = paramChangeFromAll(a, NETWORK, keystores, 'mining.panel_size', 5);
    step(t1 + 20, { panelOperations: [panel], taggingOperations: [product], paramChanges: [change] });

    // 4. A panel score from a miner, and a supportive tag for today.
    const score = signPanelScore({
      accountId: v2.accountId,
      // No panel is ever stored (the lane is closed): the id only needs the right shape.
      panelId: sha256(panel.signature).slice(0, 40),
      score: 80,
      timestamp: t1 + 21,
      accountPrivateKey: v2.account.privateKey,
      domain,
    });
    const day = (a.prepare('SELECT current_day FROM day_cycle_state WHERE id = 1').get() as { current_day: number }).current_day;
    const tag = signSupportiveSubmit({
      accountId: alice.id,
      day,
      tags: [{ productId: deriveProductId(product, domain), minutesUsed: 90 }],
      timestamp: t1 + 22,
      accountPrivateKey: alice.priv,
      domain,
    });
    step(t1 + 30, { panelOperations: [score], taggingOperations: [tag] });

    // 5 and 6. The day boundary: expire and rebase at 08:59
    // UTC, then the mint a minute later.
    const boundary = nextCycleAtUtc(t1 * 1000);
    step(boundary + 5, {});
    step(boundary + 70, {});
    step(boundary + 80, {});

    // The chain really exercised those lanes (otherwise agreeing proves little).
    for (const db of [a, b]) {
      // Vouches and reviews are switched off on the add chain: carried, and skipped the same way on both.
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM vouches').get() as { n: number }).n, 0, 'vouch skipped');
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM miners').get() as { n: number }).n, 4, 'miner applied');
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM verification_panels').get() as { n: number }).n, 0, 'panel skipped');
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM products').get() as { n: number }).n, 1, 'product applied');
      assert.equal(getParam(db, 'mining.panel_size'), 5, 'param change applied');
      assert.ok((db.prepare('SELECT MAX(last_signed_height) AS n FROM validators').get() as { n: number }).n >= 2, 'who signed is recorded');
      const cycle = db.prepare('SELECT current_day, cycle_phase, phase_started_at FROM day_cycle_state').get() as {
        current_day: number;
        cycle_phase: string;
        phase_started_at: number;
      };
      assert.equal(cycle.current_day, day + 1, 'the day boundary ran');
      assert.equal(cycle.phase_started_at, boundary + 70, 'the phase is stamped with the block timestamp');
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS n FROM supportive_tags WHERE status = 'finalized'").get() as { n: number }).n,
        1,
        'the tag paid out at the boundary',
      );
    }
    for (const p of blocks) {
      assert.equal(blockStore(a).findStateRoot(p.number), blockStore(b).findStateRoot(p.number));
    }
    assert.equal(computeStateRoot(a), computeStateRoot(b));
    a.close();
    b.close();
  });
});
