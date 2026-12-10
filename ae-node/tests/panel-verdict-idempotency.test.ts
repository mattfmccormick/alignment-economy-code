// Three defects that all share one shape: an operation that should happen once
// could happen again, and each repeat quietly rewrote money or a score.
//
//   1. resolveVerdict had no guard, so a second call replayed the whole
//      settlement — burning the defendant twice, paying the bounty twice,
//      unlocking juror stakes already unlocked. Reachable from an HTTP retry.
//      Settlement is deferred now (the jury's decision records
//      verdict_pending; the sweep settles once the appeal window closes), so
//      both halves must run exactly once: the decision and the settlement.
//   2. A completed panel kept accepting scores, so a late miner recomputed the
//      median over a larger set and silently rewrote a published verification.
//   3. A fractional score was written straight into percent_human. SQLite
//      stores a real in an INTEGER column happily, and every daily-point spend
//      then does BigInt(percentHuman), which throws RangeError on a
//      non-integer — permanently bricking that account's ability to spend, with
//      the error surfacing nowhere near its cause.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, getAccount, updateBalance } from '../src/core/account.js';
import { registerMiner, setMinerTier } from '../src/mining/registration.js';
import {
  fileChallenge, escalateToFull, selectJury, submitVote, resolveVerdict, expireCourtDeadlines, getCase,
} from '../src/court/court.js';
import { verificationStore } from '../src/verification/panel.js';
import {
  signPanelCreate, signPanelScore, applyPanelOperation, derivePanelId,
  verifyPanelOperation, validatePanelOperationApplicable,
} from '../src/verification/panel-operation.js';
import { PRECISION } from '../src/core/constants.js';
import { chainDomain } from '../src/core/chain-domain.js';

// What chainDomain() reads on a fresh test database (no genesis block), for
// signing and hashing that never touches one.
const PURE_DOMAIN = { networkId: 'ae-local', genesisHash: 'no-genesis' };

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  return db;
}

const pts = (n: number) => BigInt(Math.round(n * Number(PRECISION)));

function miner(db: DatabaseSync, tier: 1 | 2, earned: number) {
  const r = createAccount(db, 'individual', 1, 100);
  updateBalance(db, r.account.id, 'earned_balance', pts(earned));
  const m = registerMiner(db, r.account.id);
  if (tier === 2) setMinerTier(db, m.id, 2, 'setup');
  return { accountId: r.account.id, minerId: m.id, publicKey: r.account.publicKey, privateKey: r.privateKey };
}

const BLOCK_TS = 1_700_000_000;

/** Apply a signed panel_create the way a committed block does; returns the panel id. */
function openPanel(db: DatabaseSync, applicant: ReturnType<typeof createAccount>): string {
  const op = signPanelCreate({ domain: chainDomain(db),
    accountId: applicant.account.id, timestamp: BLOCK_TS, accountPrivateKey: applicant.privateKey,
  });
  applyPanelOperation(db, op, BLOCK_TS);
  return derivePanelId(op, chainDomain(db));
}

function scoreOp(m: ReturnType<typeof miner>, panelId: string, score: number) {
  return signPanelScore({ domain: PURE_DOMAIN,
    accountId: m.accountId, panelId, score, timestamp: BLOCK_TS + 1, accountPrivateKey: m.privateKey,
  });
}

describe('court: a verdict resolves exactly once', () => {
  let db: DatabaseSync;
  beforeEach(() => { db = freshDb(); });

  it('a second resolveVerdict is rejected, and the settlement runs exactly once', () => {
    const defendant = createAccount(db, 'individual', 1, 80);
    updateBalance(db, defendant.account.id, 'earned_balance', pts(10_000));
    const challenger = miner(db, 1, 10_000);
    for (let i = 0; i < 13; i++) miner(db, 2, 5_000);

    const c = fileChallenge(db, challenger.accountId, defendant.account.id, 'not_human', 10);
    escalateToFull(db, c.id);
    const jurors = selectJury(db, c.id, 'idem');
    for (const j of jurors) submitVote(db, c.id, j, 'not_human');

    const ids = [challenger.accountId, defendant.account.id];
    const snap = () => ids.map((id) => {
      const a = getAccount(db, id)!;
      return `${id}:${a.earnedBalance}:${a.lockedBalance}:${a.isActive}`;
    });

    assert.equal(resolveVerdict(db, c.id), 'guilty');
    assert.equal(getCase(db, c.id)!.status, 'verdict_pending');
    const pending = snap();

    assert.throws(() => resolveVerdict(db, c.id), /already resolved/i);
    assert.deepEqual(snap(), pending, 'a rejected re-resolve must not move a single point');

    // The appeal window closes; the sweep settles the case once.
    const settleAt = Math.floor(Date.now() / 1000) + 8 * 86400;
    assert.deepEqual(expireCourtDeadlines(db, settleAt).settled, [c.id]);
    assert.equal(getCase(db, c.id)!.status, 'court_verdict');
    const settled = snap();
    assert.notDeepEqual(settled, pending, 'the settlement itself moved the money');

    // Neither a retried resolve nor another sweep settles it again.
    assert.throws(() => resolveVerdict(db, c.id), /already resolved/i);
    assert.deepEqual(expireCourtDeadlines(db, settleAt + 86400).settled, []);
    assert.deepEqual(snap(), settled, 'no second burn, no second bounty');
    db.close();
  });
});

describe('verification panels: scores are whole, and final', () => {
  // Panels run through the on-chain lane (verification/panel-operation.ts):
  // signed panel_create / panel_score operations applied at block commit.
  let db: DatabaseSync;
  beforeEach(() => { db = freshDb(); });

  it('rejects a fractional score rather than corrupting percentHuman', () => {
    const applicant = createAccount(db, 'individual', 1, 0);
    const m = miner(db, 2, 5_000);
    const panelId = openPanel(db, applicant);

    const fractional = scoreOp(m, panelId, 87.5);
    // Refused at block validation (signature check) and by the proposer's
    // applicability check, so it never reaches a committed block.
    assert.equal(verifyPanelOperation(fractional, m.publicKey, chainDomain(db)), false);
    assert.equal(validatePanelOperationApplicable(db, fractional), 'score must be a whole number 0-100');

    // The real damage was downstream: BigInt() on a non-integer throws, so the
    // account could never spend daily points again. Even if such an op reached
    // apply, the median is rounded before it is written.
    applyPanelOperation(db, fractional, BLOCK_TS + 1);
    const pH = getAccount(db, applicant.account.id)!.percentHuman;
    assert.ok(Number.isInteger(pH), `percentHuman must stay an integer, got ${pH}`);
    assert.doesNotThrow(() => BigInt(pH));
    db.close();
  });

  it('a completed panel refuses further scores', () => {
    const applicant = createAccount(db, 'individual', 1, 0);
    const a = miner(db, 2, 5_000);
    const b = miner(db, 2, 5_000);
    const c = miner(db, 2, 5_000);
    const late = miner(db, 2, 5_000);
    // Four active miners, panel_size 3: the target snapshotted at creation is 3.
    const panelId = openPanel(db, applicant);

    for (const m of [a, b, c]) applyPanelOperation(db, scoreOp(m, panelId, 80), BLOCK_TS + 1);
    const done = verificationStore(db).findPanelById(panelId)!;
    assert.equal(done.status, 'complete');
    assert.equal(done.medianScore, 80);

    const settled = getAccount(db, applicant.account.id)!.percentHuman;
    const lateOp = scoreOp(late, panelId, 10);
    assert.equal(validatePanelOperationApplicable(db, lateOp), 'panel already complete');
    applyPanelOperation(db, lateOp, BLOCK_TS + 2);

    assert.equal(
      getAccount(db, applicant.account.id)!.percentHuman,
      settled,
      'a late score must not rewrite a published verification',
    );
    assert.equal(verificationStore(db).findScoresByPanel(panelId).length, 3, 'the late score was not recorded');
    db.close();
  });

  it('the median of a completed panel is always a whole number', () => {
    const applicant = createAccount(db, 'individual', 1, 0);
    // Two active miners: the target is 2, so the median is the mean of two
    // scores, 72.5 here, which must be rounded before it becomes percentHuman.
    const a = miner(db, 2, 5_000);
    const b = miner(db, 2, 5_000);
    const panelId = openPanel(db, applicant);

    applyPanelOperation(db, scoreOp(a, panelId, 70), BLOCK_TS + 1);
    applyPanelOperation(db, scoreOp(b, panelId, 75), BLOCK_TS + 1);

    const done = verificationStore(db).findPanelById(panelId)!;
    assert.equal(done.status, 'complete');
    assert.ok(Number.isInteger(done.medianScore!), 'median must be an integer');
    assert.equal(getAccount(db, applicant.account.id)!.percentHuman, 73);
    db.close();
  });
});
