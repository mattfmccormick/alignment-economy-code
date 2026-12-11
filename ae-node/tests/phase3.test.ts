import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, getAccount, updateBalance } from '../src/core/account.js';
import { PRECISION } from '../src/core/constants.js';
import { submitEvidence, getEvidenceForAccount } from '../src/verification/evidence.js';
import { calculateScore } from '../src/verification/scoring.js';
import { createVouch, withdrawVouch, burnVouch, getActiveVouchesForAccount } from '../src/verification/vouching.js';
import { getPanelForAccount } from '../src/verification/panel.js';
import { signPanelCreate, signPanelScore, applyPanelOperation, derivePanelId } from '../src/verification/panel-operation.js';
import { registerMiner } from '../src/mining/registration.js';
import { applyDecay } from '../src/verification/decay.js';
import { getPolicy, setPolicy } from '../src/verification/policy.js';
import { chainDomain } from '../src/core/chain-domain.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  // Seed the default verification policy
  getPolicy(db);
  return db;
}

function pts(n: number): bigint {
  return BigInt(Math.round(n * Number(PRECISION)));
}

type Created = ReturnType<typeof createAccount>;
const BLOCK_TS = 1_700_000_000;

/** An active miner (registration itself is covered by the miner tests). */
function chainMiner(db: DatabaseSync): Created {
  const r = createAccount(db, 'individual', 1, 100);
  registerMiner(db, r.account.id);
  return r;
}

/** Apply a signed panel_create the way a committed block does; returns the panel id. */
function openPanel(db: DatabaseSync, applicant: Created): string {
  const op = signPanelCreate({ domain: chainDomain(db), accountId: applicant.account.id, timestamp: BLOCK_TS, accountPrivateKey: applicant.privateKey });
  applyPanelOperation(db, op, BLOCK_TS, 1);
  return derivePanelId(op, chainDomain(db));
}

function scorePanel(db: DatabaseSync, miner: Created, panelId: string, score: number): void {
  const op = signPanelScore({ domain: chainDomain(db),
    accountId: miner.account.id, panelId, score, timestamp: BLOCK_TS + 1, accountPrivateKey: miner.privateKey,
  });
  applyPanelOperation(db, op, BLOCK_TS + 1, 1);
}

describe('Phase 3: Proof of Human', () => {

  // Test 1: gov_id + photo_match = 25 (within tier A cap of 30)
  it('scores gov_id + photo_match = 25', () => {
    const db = freshDb();
    const a = createAccount(db, 'individual', 1, 0);

    submitEvidence(db, a.account.id, 'gov_id', 'hash_govid_123');
    submitEvidence(db, a.account.id, 'photo_match', 'hash_photo_456');

    const score = calculateScore(db, a.account.id);
    assert.equal(score.totalScore, 25); // 15 + 10
    assert.equal(score.breakdown.tierA, 25);
    assert.equal(score.breakdown.tierB, 0);
    assert.equal(score.breakdown.tierC, 0);

    db.close();
  });

  // Test 2: Three paths to 100%
  it('path A: biometric(60) + govID(15) + photo(10) + 2 vouches(20) = 100 (capped)', () => {
    const db = freshDb();
    const target = createAccount(db, 'individual', 1, 0);

    submitEvidence(db, target.account.id, 'biometric_primary', 'hash1');
    submitEvidence(db, target.account.id, 'gov_id', 'hash2');
    submitEvidence(db, target.account.id, 'photo_match', 'hash3');

    // WP v2: each vouch contributes its stakePercent as score points
    for (let i = 0; i < 2; i++) {
      const voucher = createAccount(db, 'individual', 1, 100);
      updateBalance(db, voucher.account.id, 'earned_balance', pts(10000));
      createVouch(db, voucher.account.id, target.account.id, 10);
    }

    const score = calculateScore(db, target.account.id);
    // tierA = 25 (15+10), tierB = 60, tierC = 20 (2×10%) -> total 105, capped at 100
    assert.equal(score.totalScore, 100);

    db.close();
  });

  it('path B: govID(15) + photo(10) + voice(5) + 7 vouches(70) = 100', () => {
    const db = freshDb();
    const target = createAccount(db, 'individual', 1, 0);

    submitEvidence(db, target.account.id, 'gov_id', 'h1');
    submitEvidence(db, target.account.id, 'photo_match', 'h2');
    submitEvidence(db, target.account.id, 'voice_print', 'h3');

    for (let i = 0; i < 7; i++) {
      const voucher = createAccount(db, 'individual', 1, 100);
      updateBalance(db, voucher.account.id, 'earned_balance', pts(10000));
      createVouch(db, voucher.account.id, target.account.id, 10);
    }

    const score = calculateScore(db, target.account.id);
    // tierA = 30 (15+10+5, cap 30), tierC = 70 (7×10%), total = 100
    assert.equal(score.totalScore, 100);

    db.close();
  });

  it('path C: 10 vouches = 100', () => {
    const db = freshDb();
    const target = createAccount(db, 'individual', 1, 0);

    for (let i = 0; i < 10; i++) {
      const voucher = createAccount(db, 'individual', 1, 100);
      updateBalance(db, voucher.account.id, 'earned_balance', pts(10000));
      createVouch(db, voucher.account.id, target.account.id, 10);
    }

    const score = calculateScore(db, target.account.id);
    // tierC = 100 (10×10%), total cap = 100
    assert.equal(score.totalScore, 100);

    db.close();
  });

  // Test 3: Policy change - set gov_id to 0, score recalculates
  it('recalculates score when policy weight changes', () => {
    const db = freshDb();
    const a = createAccount(db, 'individual', 1, 0);
    submitEvidence(db, a.account.id, 'gov_id', 'hash1');
    submitEvidence(db, a.account.id, 'photo_match', 'hash2');

    const before = calculateScore(db, a.account.id);
    assert.equal(before.totalScore, 25);

    // Change gov_id weight to 0
    const policy = getPolicy(db);
    const govId = policy.evidenceTypes.find((t) => t.id === 'gov_id')!;
    govId.scoreValue = 0;
    setPolicy(db, policy);

    const after = calculateScore(db, a.account.id);
    assert.equal(after.totalScore, 10); // only photo_match remains

    db.close();
  });

  // Test 4: Add new evidence type to policy
  it('supports adding new evidence types without code changes', () => {
    const db = freshDb();
    const a = createAccount(db, 'individual', 1, 0);

    const policy = getPolicy(db);
    policy.evidenceTypes.push({
      id: 'retinal_scan',
      name: 'Retinal Scan',
      tier: 'B',
      scoreValue: 50,
      maxPerAccount: 1,
      description: 'Retinal pattern analysis',
    });
    setPolicy(db, policy);

    submitEvidence(db, a.account.id, 'retinal_scan', 'hash_retina');

    const score = calculateScore(db, a.account.id);
    assert.equal(score.totalScore, 50);
    assert.equal(score.breakdown.tierB, 50);

    db.close();
  });

  // Test 5: Vouching - percentage-based lock/unlock/score (WP v2)
  it('vouch locks percentage of holdings; withdraw reverses both', () => {
    const db = freshDb();
    const voucher = createAccount(db, 'individual', 1, 100);
    const target = createAccount(db, 'individual', 1, 0);

    updateBalance(db, voucher.account.id, 'earned_balance', pts(10000));

    const vouch = createVouch(db, voucher.account.id, target.account.id, 5);

    // 5% of 10,000 = 500 locked
    const vAfter = getAccount(db, voucher.account.id)!;
    assert.equal(vAfter.earnedBalance, pts(10000) - pts(500));
    assert.equal(vAfter.lockedBalance, pts(500));

    // WP v2: vouch score = sum of stakedPercentage values
    const score = calculateScore(db, target.account.id);
    assert.equal(score.totalScore, 5);

    // Withdraw
    withdrawVouch(db, vouch.id);

    const vFinal = getAccount(db, voucher.account.id)!;
    assert.equal(vFinal.earnedBalance, pts(10000));
    assert.equal(vFinal.lockedBalance, 0n);

    const scoreFinal = calculateScore(db, target.account.id);
    assert.equal(scoreFinal.totalScore, 0);

    db.close();
  });

  // Test 6: Vouch burn
  it('burn destroys voucher stake permanently', () => {
    const db = freshDb();
    const voucher = createAccount(db, 'individual', 1, 100);
    const target = createAccount(db, 'individual', 1, 0);

    updateBalance(db, voucher.account.id, 'earned_balance', pts(10000));
    const vouch = createVouch(db, voucher.account.id, target.account.id, 5);

    burnVouch(db, vouch.id);

    const vAfter = getAccount(db, voucher.account.id)!;
    assert.equal(vAfter.lockedBalance, 0n);
    // 5% of 10,000 = 500 burned
    assert.equal(vAfter.earnedBalance, pts(10000) - pts(500));

    db.close();
  });

  // Test 7: Decay
  it('decays percentHuman by 10% after 30 days, applies human-tag offset', () => {
    const db = freshDb();
    const a = createAccount(db, 'individual', 1, 80);

    // 30 days no activity -> 80 * 0.9 = 72
    const score1 = applyDecay(db, a.account.id, 30, 0);
    assert.equal(score1, 72);

    // WP v2: human-tag credits offset decay. 5 credits (e.g. 2 tags at
    // 2.5 credit each from fully verified taggers) cap at 10.
    const score2 = applyDecay(db, a.account.id, 30, 5);
    // 72 * 0.9 = 64.8 -> 65, then +min(5, 10) = +5 -> 70
    assert.equal(score2, 70);

    db.close();
  });

  // Test 8: Panel scoring with 3 miners, through the on-chain panel lane
  // (panel_create / panel_score operations applied at block commit).
  it('panel: 3 miners score, median becomes percentHuman', () => {
    const db = freshDb();
    const acct = createAccount(db, 'individual', 1, 0);
    const miners = [chainMiner(db), chainMiner(db), chainMiner(db)];

    const panelId = openPanel(db, acct);
    scorePanel(db, miners[0], panelId, 90);
    scorePanel(db, miners[1], panelId, 85);
    assert.equal(getPanelForAccount(db, acct.account.id)!.status, 'in_progress');
    scorePanel(db, miners[2], panelId, 70);

    const panel = getPanelForAccount(db, acct.account.id)!;
    assert.equal(panel.status, 'complete');
    assert.equal(panel.medianScore, 85); // median of [70, 85, 90]
    assert.equal(getAccount(db, acct.account.id)!.percentHuman, 85);

    db.close();
  });

  // Test 9: Early network - 1 miner panel. The completion target is
  // min(panel_size, active miners) at creation, so a network with one miner
  // completes the panel on that miner's score instead of waiting forever.
  it('panel works with 1 miner in early network (degraded)', () => {
    const db = freshDb();
    const acct = createAccount(db, 'individual', 1, 0);
    const only = chainMiner(db);

    const panelId = openPanel(db, acct);
    scorePanel(db, only, panelId, 75);

    const panel = getPanelForAccount(db, acct.account.id)!;
    assert.equal(panel.status, 'complete');
    assert.equal(getAccount(db, acct.account.id)!.percentHuman, 75);

    db.close();
  });

  // Test 10: No raw evidence in database
  it('database contains only hashes, no raw evidence data', () => {
    const db = freshDb();
    const a = createAccount(db, 'individual', 1, 0);

    submitEvidence(db, a.account.id, 'gov_id', 'sha256_of_document_abc123');
    submitEvidence(db, a.account.id, 'photo_match', 'sha256_of_selfie_def456');

    // Scan all text columns in verification_evidence for anything that looks like PII
    const evidence = getEvidenceForAccount(db, a.account.id);
    for (const ev of evidence) {
      // Should only contain type IDs and hashes
      assert.ok(ev.evidenceHash.length > 0, 'Evidence hash should exist');
      assert.ok(!ev.evidenceHash.includes('@'), 'No email patterns in hash');
      assert.ok(!ev.evidenceHash.includes(' '), 'No spaces in hash (not a name)');
    }

    // Check there's no "evidence_data" or "raw" column
    const columns = db.prepare("PRAGMA table_info('verification_evidence')").all() as Array<{ name: string }>;
    const colNames = columns.map((c) => c.name);
    assert.ok(!colNames.includes('evidence_data'), 'No raw data column');
    assert.ok(!colNames.includes('raw_data'), 'No raw data column');
    assert.ok(!colNames.includes('photo'), 'No photo column');
    assert.ok(!colNames.includes('biometric'), 'No biometric column');

    db.close();
  });
});
