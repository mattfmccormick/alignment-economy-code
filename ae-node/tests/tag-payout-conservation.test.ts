// Tag payouts must never create points.
//
// Why this exists
// ---------------
// At the day boundary every account's supportive and ambient tags pay out to
// the makers of the things they used and the spaces they occupied. A review
// (STATE-OF-THE-CODE-2026-10 section 3 item 4) reported that this payout could
// create value out of nothing, three ways:
//
//   1. Ambient hierarchy paid the leaf space the FULL allocation and then paid
//      every ancestor (building, city, state, nation) its collection cut ON
//      TOP. A room inside a building inside a city paid out more than 100% of
//      what the tagger had. There was also no limit on how many ancestors could
//      be stacked.
//   2. The tagger's debit was clamped at zero. So a tagger who had already
//      spent their supportive or ambient points (both are spendable by an
//      ordinary transaction), or who never held any, still paid out the full
//      allocation their tags claimed. The shortfall was simply invented.
//   3. Supportive tags paid the maker without checking the tagger still held
//      the points (same root cause as 2).
//
// The invariant these tests pin is the one a real network must never break:
//
//   total supply after == total supply before - what was burned
//
// where total supply is every balance of every type on every account plus the
// fee pool. Equivalently: a payout can move or burn the tagger's points, never
// mint new ones. Each test also checks the narrower rule behind it (recipients
// get no more than the tagger held, times their percentHuman).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createAccount, getAccount, updateBalance } from '../src/core/account.js';
import { generateKeyPair, deriveAccountId, signTransactionPayload } from '../src/core/crypto.js';
import { processTransaction } from '../src/core/transaction.js';
import { finalizeDailyTags, getCycleState } from '../src/core/day-cycle.js';
import { computeStateRoot } from '../src/core/state-root.js';
import {
  DAILY_SUPPORTIVE_POINTS,
  DAILY_AMBIENT_POINTS,
  PRECISION,
  MAX_SPACE_HIERARCHY_ANCESTORS,
} from '../src/core/constants.js';
import { registerProduct } from '../src/tagging/products.js';
import { registerSpace, getSpaceAncestors } from '../src/tagging/spaces.js';
import { submitSupportiveTags, finalizeSupportiveTags } from '../src/tagging/supportive.js';
import {
  submitAmbientTags,
  finalizeAmbientTags,
  distributeAmbientThroughHierarchy,
} from '../src/tagging/ambient.js';
import { capTagSpends } from '../src/tagging/payout-cap.js';
import {
  signSpaceRegister,
  signProductRegister,
  signAmbientSubmit,
  signSupportiveSubmit,
  applyTaggingOperation,
  deriveSpaceId,
  deriveProductId,
} from '../src/tagging/tagging-operation.js';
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

function pts(n: number): bigint {
  return BigInt(Math.round(n * Number(PRECISION)));
}

/**
 * Every point that exists: all five balance columns on every account, plus the
 * fee pool. Read as the TEXT the columns are stored as so the sum is exact.
 */
function totalSupply(db: DatabaseSync): bigint {
  const rows = db
    .prepare(
      `SELECT active_balance, supportive_balance, ambient_balance, earned_balance, locked_balance
         FROM accounts`,
    )
    .all() as Array<Record<string, string>>;
  let sum = 0n;
  for (const r of rows) {
    sum +=
      BigInt(r.active_balance) +
      BigInt(r.supportive_balance) +
      BigInt(r.ambient_balance) +
      BigInt(r.earned_balance) +
      BigInt(r.locked_balance);
  }
  const pool = db.prepare('SELECT current_balance FROM fee_pool WHERE id = 1').get() as {
    current_balance: string;
  };
  return sum + BigInt(pool.current_balance);
}

function feePool(db: DatabaseSync): bigint {
  const pool = db.prepare('SELECT current_balance FROM fee_pool WHERE id = 1').get() as {
    current_balance: string;
  };
  return BigInt(pool.current_balance);
}

/** Sum of earned balances across a set of recipient accounts. */
function earnedOf(db: DatabaseSync, ids: string[]): bigint {
  return ids.reduce((s, id) => s + getAccount(db, id)!.earnedBalance, 0n);
}

/** Sum of burn_unverified log amounts written for one account. */
function unverifiedBurnLogged(db: DatabaseSync, accountId: string): bigint {
  const rows = db
    .prepare(
      "SELECT amount FROM transaction_log WHERE account_id = ? AND change_type = 'burn_unverified'",
    )
    .all(accountId) as Array<{ amount: string }>;
  return rows.reduce((s, r) => s + BigInt(r.amount), 0n);
}

/**
 * The conservation invariant around one payout step: supply did not grow, and
 * every point that left is accounted for by the burns the step reported.
 */
function assertConserved(
  db: DatabaseSync,
  pre: bigint,
  burned: bigint,
  label: string,
): void {
  const post = totalSupply(db);
  assert.ok(post <= pre, `${label}: total supply must not increase (before ${pre}, after ${post})`);
  assert.equal(post + burned, pre, `${label}: every point is either still held or reported burned`);
}

/** A room inside building (30%) inside city (10%) inside state (8%) inside nation (5%). */
function buildNestedHierarchy(db: DatabaseSync) {
  const roomOwner = createAccount(db, 'company', 1, 0).account.id;
  const buildingOwner = createAccount(db, 'company', 1, 0).account.id;
  const cityOwner = createAccount(db, 'government', 1, 0).account.id;
  const stateOwner = createAccount(db, 'government', 1, 0).account.id;
  const nationOwner = createAccount(db, 'government', 1, 0).account.id;
  const nation = registerSpace(db, 'Nation', 'nation', undefined, nationOwner, 5);
  const state = registerSpace(db, 'State', 'state', nation.id, stateOwner, 8);
  const city = registerSpace(db, 'City', 'city', state.id, cityOwner, 10);
  const building = registerSpace(db, 'Building', 'building', city.id, buildingOwner, 30);
  const room = registerSpace(db, 'Room', 'room', building.id, roomOwner, 0);
  return { room, owners: [roomOwner, buildingOwner, cityOwner, stateOwner, nationOwner] };
}

describe('tag payouts conserve supply (no point creation)', () => {
  it('ambient on a nested hierarchy: the leaf and its ancestors split the allocation', () => {
    const db = freshDb();
    const user = createAccount(db, 'individual', 1, 100).account.id;
    updateBalance(db, user, 'ambient_balance', DAILY_AMBIENT_POINTS);
    const { room, owners } = buildNestedHierarchy(db);
    submitAmbientTags(db, user, 1, [{ spaceId: room.id, minutesOccupied: 1440 }]);

    const pre = totalSupply(db);
    const recipientsBefore = earnedOf(db, owners) + feePool(db);
    const result = finalizeAmbientTags(db, user, 1);

    assertConserved(db, pre, result.burned, 'nested hierarchy');
    const recipientsGain = earnedOf(db, owners) + feePool(db) - recipientsBefore;
    // Fully verified, every level has an owner: the whole 14.4 reaches the
    // hierarchy and not one base unit more.
    assert.equal(recipientsGain, DAILY_AMBIENT_POINTS, 'the hierarchy shares exactly what the tagger held');
    assert.equal(result.transferred, DAILY_AMBIENT_POINTS);
    assert.equal(getAccount(db, user)!.ambientBalance, 0n);
    db.close();
  });

  it('deep hierarchy: climbing stops at the depth cap and still conserves', () => {
    const db = freshDb();
    const user = createAccount(db, 'individual', 1, 100).account.id;
    updateBalance(db, user, 'ambient_balance', DAILY_AMBIENT_POINTS);

    // 20 ancestors above the leaf, each with an owner and a 50% collection rate.
    const levels = 20;
    const owners: string[] = [];
    let parentId: string | undefined;
    const ancestorOwnersTopDown: string[] = [];
    for (let i = 0; i < levels; i++) {
      const owner = createAccount(db, 'government', 1, 0).account.id;
      ancestorOwnersTopDown.push(owner);
      owners.push(owner);
      parentId = registerSpace(db, `Level ${i}`, 'custom', parentId, owner, 50).id;
    }
    const leafOwner = createAccount(db, 'company', 1, 0).account.id;
    owners.push(leafOwner);
    const leaf = registerSpace(db, 'Leaf', 'room', parentId, leafOwner, 0);
    // Nearest ancestor first, the way the hierarchy walk sees them.
    const ancestorOwners = [...ancestorOwnersTopDown].reverse();

    submitAmbientTags(db, user, 1, [{ spaceId: leaf.id, minutesOccupied: 600 }]);
    const pre = totalSupply(db);
    const result = finalizeAmbientTags(db, user, 1);

    assertConserved(db, pre, result.burned, 'deep hierarchy');
    assert.equal(
      earnedOf(db, owners) + feePool(db),
      DAILY_AMBIENT_POINTS,
      'leaf plus the capped ancestors share exactly what the tagger held',
    );
    for (let i = 0; i < ancestorOwners.length; i++) {
      const earned = getAccount(db, ancestorOwners[i])!.earnedBalance;
      if (i < MAX_SPACE_HIERARCHY_ANCESTORS) {
        assert.ok(earned > 0n, `ancestor ${i + 1} is within the cap and is paid`);
      } else {
        assert.equal(earned, 0n, `ancestor ${i + 1} is above the cap and gets nothing`);
      }
    }
    db.close();
  });

  it('supportive: a tagger holding less than the tags claim pays out only what they hold', () => {
    const db = freshDb();
    const user = createAccount(db, 'individual', 1, 100).account.id;
    const makerA = createAccount(db, 'company', 1, 0).account.id;
    const makerB = createAccount(db, 'company', 1, 0).account.id;
    const desk = registerProduct(db, 'Desk', 'furniture', user, makerA);
    const lamp = registerProduct(db, 'Lamp', 'lighting', user, makerB);
    // The tags claim the full 144, but the tagger only holds 40.
    const held = pts(40);
    updateBalance(db, user, 'supportive_balance', held);
    submitSupportiveTags(db, user, 1, [
      { productId: desk.id, minutesUsed: 960 },
      { productId: lamp.id, minutesUsed: 480 },
    ]);

    const pre = totalSupply(db);
    const before = earnedOf(db, [makerA, makerB]) + feePool(db);
    const result = finalizeSupportiveTags(db, user, 1);

    assertConserved(db, pre, result.burned, 'supportive short balance');
    const gain = earnedOf(db, [makerA, makerB]) + feePool(db) - before;
    assert.ok(gain <= held, `makers + fee pool gained ${gain}, more than the ${held} the tagger held`);
    // Scaled down proportionally, so the 2:1 time split is still honoured.
    const a = getAccount(db, makerA)!.earnedBalance;
    const b = getAccount(db, makerB)!.earnedBalance;
    assert.ok(a > 0n && b > 0n, 'both makers are still paid something');
    assert.ok(a >= 2n * b - 2n && a <= 2n * b + 2n, `desk:lamp should stay 2:1 (got ${a}:${b})`);
    assert.equal(getAccount(db, user)!.supportiveBalance, 0n);
    db.close();
  });

  it('supportive: a tagger holding nothing pays nothing', () => {
    const db = freshDb();
    const user = createAccount(db, 'individual', 1, 100).account.id;
    const maker = createAccount(db, 'company', 1, 0).account.id;
    const chair = registerProduct(db, 'Chair', 'furniture', user, maker);
    // No supportive balance at all (never minted, or already spent).
    submitSupportiveTags(db, user, 1, [{ productId: chair.id, minutesUsed: 1440 }]);

    const pre = totalSupply(db);
    const result = finalizeSupportiveTags(db, user, 1);

    assertConserved(db, pre, result.burned, 'supportive zero balance');
    assert.equal(getAccount(db, maker)!.earnedBalance, 0n, 'the maker cannot be paid from an empty balance');
    assert.equal(result.transferred, 0n);
    assert.equal(feePool(db), 0n);
    db.close();
  });

  it('ambient: a tagger holding less than the tags claim pays out only what they hold', () => {
    const db = freshDb();
    const user = createAccount(db, 'individual', 1, 100).account.id;
    const owner = createAccount(db, 'company', 1, 0).account.id;
    // A single space, no hierarchy, so this isolates the balance cap.
    const cafe = registerSpace(db, 'Cafe', 'custom', undefined, owner, 0);
    const held = DAILY_AMBIENT_POINTS / 2n;
    updateBalance(db, user, 'ambient_balance', held);
    submitAmbientTags(db, user, 1, [{ spaceId: cafe.id, minutesOccupied: 1440 }]);

    const pre = totalSupply(db);
    const before = earnedOf(db, [owner]) + feePool(db);
    const result = finalizeAmbientTags(db, user, 1);

    assertConserved(db, pre, result.burned, 'ambient short balance');
    const gain = earnedOf(db, [owner]) + feePool(db) - before;
    assert.equal(gain, held, 'the owner gets exactly what the tagger held, not the full 14.4');
    assert.equal(getAccount(db, user)!.ambientBalance, 0n);
    db.close();
  });

  it('ambient: a tagger holding nothing pays nothing, even through a hierarchy', () => {
    const db = freshDb();
    const user = createAccount(db, 'individual', 1, 100).account.id;
    const { room, owners } = buildNestedHierarchy(db);
    submitAmbientTags(db, user, 1, [{ spaceId: room.id, minutesOccupied: 1440 }]);

    const pre = totalSupply(db);
    const result = finalizeAmbientTags(db, user, 1);

    assertConserved(db, pre, result.burned, 'ambient zero balance');
    assert.equal(earnedOf(db, owners), 0n);
    assert.equal(feePool(db), 0n);
    db.close();
  });

  it('a partially verified tagger moves only percentHuman of their points; the rest burns as burn_unverified', () => {
    const db = freshDb();
    const user = createAccount(db, 'individual', 1, 50).account.id;
    updateBalance(db, user, 'supportive_balance', DAILY_SUPPORTIVE_POINTS);
    updateBalance(db, user, 'ambient_balance', DAILY_AMBIENT_POINTS);
    const maker = createAccount(db, 'company', 1, 0).account.id;
    const desk = registerProduct(db, 'Desk', 'furniture', user, maker);
    const { room, owners } = buildNestedHierarchy(db);
    submitSupportiveTags(db, user, 1, [{ productId: desk.id, minutesUsed: 1440 }]);
    submitAmbientTags(db, user, 1, [{ spaceId: room.id, minutesOccupied: 1440 }]);

    const pre = totalSupply(db);
    const before = earnedOf(db, [maker, ...owners]) + feePool(db);
    const s = finalizeSupportiveTags(db, user, 1);
    const a = finalizeAmbientTags(db, user, 1);

    assertConserved(db, pre, s.burned + a.burned, 'partially verified');
    const gain = earnedOf(db, [maker, ...owners]) + feePool(db) - before;
    const expectedEffective = DAILY_SUPPORTIVE_POINTS / 2n + DAILY_AMBIENT_POINTS / 2n;
    assert.equal(gain, expectedEffective, 'recipients get exactly 50% of what the tagger spent');
    assert.equal(s.transferred + a.transferred, expectedEffective);
    // The other 50% is a recorded burn, not a silent one.
    assert.equal(
      unverifiedBurnLogged(db, user),
      DAILY_SUPPORTIVE_POINTS - DAILY_SUPPORTIVE_POINTS / 2n + DAILY_AMBIENT_POINTS - DAILY_AMBIENT_POINTS / 2n,
      'the unverified half is logged as burn_unverified',
    );
    db.close();
  });

  it('through the day cycle: spending supportive points by transaction, then tagging, is not a double spend', () => {
    const db = freshDb();
    const created = createAccount(db, 'individual', 1, 100);
    const user = created.account.id;
    const friend = createAccount(db, 'individual', 1, 100).account.id;
    const maker = createAccount(db, 'company', 1, 0).account.id;
    updateBalance(db, user, 'supportive_balance', DAILY_SUPPORTIVE_POINTS);
    updateBalance(db, user, 'ambient_balance', DAILY_AMBIENT_POINTS);

    // Spend every supportive and ambient point on a friend first.
    for (const [pointType, amount] of [
      ['supportive', DAILY_SUPPORTIVE_POINTS],
      ['ambient', DAILY_AMBIENT_POINTS],
    ] as const) {
      const timestamp = Math.floor(Date.now() / 1000);
      const payload = {
        from: user, to: friend, amount: amount.toString(),
        pointType, isInPerson: false, recipientIsHuman: false, memo: '',
      };
      processTransaction(db, {
        from: user, to: friend, amount, pointType, timestamp,
        signature: signTransactionPayload(payload, timestamp, created.privateKey),
      });
    }
    assert.equal(getAccount(db, user)!.supportiveBalance, 0n, 'precondition: supportive fully spent');
    assert.equal(getAccount(db, user)!.ambientBalance, 0n, 'precondition: ambient fully spent');

    // Then tag a product and a space as if the points were still there.
    const day = getCycleState(db).currentDay;
    const chair = registerProduct(db, 'Chair', 'furniture', user, maker);
    const park = registerSpace(db, 'Park', 'park', undefined, maker, 0);
    submitSupportiveTags(db, user, day, [{ productId: chair.id, minutesUsed: 1440 }]);
    submitAmbientTags(db, user, day, [{ spaceId: park.id, minutesOccupied: 1440 }]);

    const pre = totalSupply(db);
    const result = finalizeDailyTags(db);

    assertConserved(db, pre, result.burned, 'double spend via day cycle');
    assert.equal(getAccount(db, maker)!.earnedBalance, 0n, 'points already spent cannot be spent again');
    assert.equal(result.transferred, 0n);
    db.close();
  });

  it('the payout is identical on two nodes (signed ops, hierarchy, short balance)', () => {
    function party() {
      const kp = generateKeyPair();
      return { id: deriveAccountId(kp.publicKey), pub: kp.publicKey, priv: kp.privateKey };
    }
    const tagger = party();
    const partial = party();
    const owners = [party(), party(), party()];
    const TS = 1_700_000_000;

    function build(): DatabaseSync {
      const db = freshDb();
      createAccount(db, 'individual', 1, 100, tagger.pub);
      createAccount(db, 'individual', 1, 37, partial.pub);
      for (const o of owners) createAccount(db, 'company', 1, 0, o.pub);
      return db;
    }
    const nodeA = build();
    const nodeB = build();
    const day = getCycleState(nodeA).currentDay;

    // Build a three-level hierarchy and a product with signed ops, the way a
    // block would carry them.
    const top = signSpaceRegister({ domain: PURE_DOMAIN,
      accountId: owners[0].id, name: 'City', spaceType: 'city', entityId: owners[0].id,
      collectionRate: 12.5, timestamp: TS, accountPrivateKey: owners[0].priv,
    });
    const mid = signSpaceRegister({ domain: PURE_DOMAIN,
      accountId: owners[1].id, name: 'Building', spaceType: 'building', parentId: deriveSpaceId(top, PURE_DOMAIN),
      entityId: owners[1].id, collectionRate: 33, timestamp: TS + 1, accountPrivateKey: owners[1].priv,
    });
    const leaf = signSpaceRegister({ domain: PURE_DOMAIN,
      accountId: owners[2].id, name: 'Room', spaceType: 'room', parentId: deriveSpaceId(mid, PURE_DOMAIN),
      entityId: owners[2].id, collectionRate: 0, timestamp: TS + 2, accountPrivateKey: owners[2].priv,
    });
    const product = signProductRegister({ domain: PURE_DOMAIN,
      accountId: owners[2].id, name: 'Bench', category: 'furniture', manufacturerId: owners[2].id,
      timestamp: TS + 3, accountPrivateKey: owners[2].priv,
    });
    const ops = [
      top, mid, leaf, product,
      signAmbientSubmit({ domain: PURE_DOMAIN,
        accountId: tagger.id, day,
        tags: [
          { spaceId: deriveSpaceId(leaf, PURE_DOMAIN), minutesOccupied: 701 },
          { spaceId: deriveSpaceId(mid, PURE_DOMAIN), minutesOccupied: 333 },
        ],
        timestamp: TS + 4, accountPrivateKey: tagger.priv,
      }),
      signSupportiveSubmit({ domain: PURE_DOMAIN,
        accountId: tagger.id, day,
        tags: [{ productId: deriveProductId(product, PURE_DOMAIN), minutesUsed: 977 }],
        timestamp: TS + 5, accountPrivateKey: tagger.priv,
      }),
      signAmbientSubmit({ domain: PURE_DOMAIN,
        accountId: partial.id, day,
        tags: [{ spaceId: deriveSpaceId(leaf, PURE_DOMAIN), minutesOccupied: 1440 }],
        timestamp: TS + 6, accountPrivateKey: partial.priv,
      }),
    ];

    for (const db of [nodeA, nodeB]) {
      for (const op of ops) applyTaggingOperation(db, op, op.timestamp);
      // The tagger spent part of the day's points elsewhere; the partially
      // verified account holds an odd amount so rounding is exercised.
      updateBalance(db, tagger.id, 'ambient_balance', 999_999_999n);
      updateBalance(db, tagger.id, 'supportive_balance', 7_777_777_777n);
      updateBalance(db, partial.id, 'ambient_balance', 1_234_567_891n);
    }

    const preA = totalSupply(nodeA);
    const resultA = finalizeDailyTags(nodeA);
    const resultB = finalizeDailyTags(nodeB);

    assertConserved(nodeA, preA, resultA.burned, 'two-node');
    assert.deepEqual(resultA, resultB, 'both nodes report the same payout');
    assert.equal(computeStateRoot(nodeA), computeStateRoot(nodeB), 'both nodes reach the same balances');
    nodeA.close();
    nodeB.close();
  });

  it('split rules: cuts come out of the level below, 0% levels pass through, rounding stays low', () => {
    const db = freshDb();
    // room -> floor (0%, takes nothing) -> building (30%) -> city (12.5%)
    const city = registerSpace(db, 'City', 'city', undefined, undefined, 12.5);
    const building = registerSpace(db, 'Building', 'building', city.id, undefined, 30);
    const floor = registerSpace(db, 'Floor', 'custom', building.id, undefined, 0);
    const room = registerSpace(db, 'Room', 'room', floor.id, undefined, 0);

    // An odd total so every cut has to round.
    const total = 1_000_000_007n;
    const dist = distributeAmbientThroughHierarchy(db, room.id, total);
    assert.deepEqual(dist.map((d) => d.spaceId), [room.id, building.id, city.id], 'the 0% floor is passed over');

    const buildingCut = (total * 3000n) / 10_000n; // 300,000,002 (rounded down)
    const cityCut = (buildingCut * 1250n) / 10_000n; // 37,500,000 (rounded down)
    assert.equal(dist[1].collected, buildingCut, 'building takes 30% of what the room took in');
    assert.equal(dist[2].collected, cityCut, "city takes 12.5% of the building's collection, not of the room");
    assert.equal(dist[0].amount, total - buildingCut, 'the room keeps the rest, rounding remainder included');
    assert.equal(dist[1].amount, buildingCut - cityCut);
    assert.equal(dist[2].amount, cityCut, 'the top level keeps its whole cut');
    assert.equal(dist.reduce((s, d) => s + d.amount, 0n), total, 'shares add up exactly');
    db.close();
  });

  it('capTagSpends scales proportionally and never exceeds what is held', () => {
    // Enough to cover: claims pass through untouched.
    assert.deepEqual(capTagSpends([96n, 48n], 200n), [96n, 48n]);
    // Short: each claim scaled by held / claimed, rounded down.
    const held = 4_000_000_001n;
    const spends = capTagSpends([9_600_000_000n, 4_800_000_000n], held);
    assert.deepEqual(spends, [2_666_666_667n, 1_333_333_333n]);
    const sum = spends.reduce((s, x) => s + x, 0n);
    assert.ok(sum <= held && held - sum < 2n, 'rounding leaves less than one base unit per tag unspent');
    // Nothing held, or a negative balance: nothing spent.
    assert.deepEqual(capTagSpends([5n, 7n], 0n), [0n, 0n]);
    assert.deepEqual(capTagSpends([5n, 7n], -3n), [0n, 0n]);
  });

  it('a cyclic or over-deep space chain cannot trap the hierarchy walk', () => {
    // Not reachable through signed ops (space ids are derived from the op
    // signature, so a parent cannot name a child that does not exist yet), but
    // the walk runs inside the day boundary on every node, so it must
    // terminate no matter what the table holds.
    const db = freshDb();
    const a = registerSpace(db, 'A', 'custom', undefined, undefined, 10);
    const b = registerSpace(db, 'B', 'custom', a.id, undefined, 10);
    db.prepare('UPDATE spaces SET parent_id = ? WHERE id = ?').run(b.id, a.id); // A -> B -> A
    const ancestors = getSpaceAncestors(db, b.id);
    assert.ok(ancestors.length <= MAX_SPACE_HIERARCHY_ANCESTORS);
    assert.deepEqual(ancestors.map((s) => s.id), [a.id], 'the walk stops when it would revisit a space');
    db.close();
  });
});
