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
  applyPanelOperation(db, op, BLOCK_TS, 1);
  return derivePanelId(op, chainDomain(db));
}

function scoreOp(m: ReturnType<typeof miner>, panelId: string, score: number) {
  return signPanelScore({ domain: PURE_DOMAIN,
    accountId: m.accountId, panelId, score, timestamp: BLOCK_TS + 1, accountPrivateKey: m.privateKey,
  });
}

// The court's single settlement is covered by tests/court-chain-verdict.test.ts.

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
    applyPanelOperation(db, fractional, BLOCK_TS + 1, 1);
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

    for (const m of [a, b, c]) applyPanelOperation(db, scoreOp(m, panelId, 80), BLOCK_TS + 1, 1);
    const done = verificationStore(db).findPanelById(panelId)!;
    assert.equal(done.status, 'complete');
    assert.equal(done.medianScore, 80);

    const settled = getAccount(db, applicant.account.id)!.percentHuman;
    const lateOp = scoreOp(late, panelId, 10);
    assert.equal(validatePanelOperationApplicable(db, lateOp), 'panel already complete');
    applyPanelOperation(db, lateOp, BLOCK_TS + 2, 1);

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

    applyPanelOperation(db, scoreOp(a, panelId, 70), BLOCK_TS + 1, 1);
    applyPanelOperation(db, scoreOp(b, panelId, 75), BLOCK_TS + 1, 1);

    const done = verificationStore(db).findPanelById(panelId)!;
    assert.equal(done.status, 'complete');
    assert.ok(Number.isInteger(done.medianScore!), 'median must be an integer');
    assert.equal(getAccount(db, applicant.account.id)!.percentHuman, 73);
    db.close();
  });
});
