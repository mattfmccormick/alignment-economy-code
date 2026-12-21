// Rule changes on a running chain (core/rules-upgrade.ts). A change starts at
// the first block that carries its marker, the same block on every node, and
// a chain that never had one applies exactly as it always did.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { initializeSchema } from '../src/db/schema.js';
import { computeBlockHash } from '../src/core/block.js';
import { CHAIN_RULES_VERSION, NODE_VERSION, bindNetworkId, carriesOn, isOutdatedVersion } from '../src/core/network-id.js';
import { computeStateRoot, computeStateTableDigests, stateRootFromTableDigests } from '../src/core/state-root.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { checkBlockContentIntegrity } from '../src/network/block-validator.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import {
  LATEST_RULES_UPGRADE,
  RULES_UPGRADES,
  UPGRADE_WAIT_SEC,
  applyRulesUpgrade,
  chainRulesUpgrade,
  compareRules,
  rulesOfVersion,
  runsRules,
  upgradeActive,
  upgradeReadiness,
  type DutyRules,
} from '../src/core/rules-upgrade.js';
import { certificateFromAll, nextStateChainBlock, openStateChainNode, stateChainNetwork, type Lanes } from './helpers/state-chain.js';
import { START, freshDb } from './helpers/standing.js';

const T0 = START - 3600;
const net = stateChainNetwork({ networkId: 'ae-test-rules', genesisTimestamp: T0 });

/** Two nodes that apply the same blocks, sent as they would be over the wire. */
function chain() {
  const nodes = [openStateChainNode(net.spec), openStateChainNode(net.spec)];
  let cert: CommitCertificate | null = null;
  let ts = T0;
  const step = (lanes: Lanes = {}) => {
    ts += 10;
    const payload = nextStateChainBlock(nodes[0], ts, lanes, cert);
    const wire = JSON.stringify(payload);
    for (const db of nodes) applySyncedBlock(db, JSON.parse(wire) as typeof payload, new SqliteValidatorSet(db));
    cert = certificateFromAll(net.keystores, payload.number, payload.hash, ts);
    assert.equal(computeStateRoot(nodes[0]), computeStateRoot(nodes[1]), `block ${payload.number}`);
    return payload;
  };
  return { nodes, step, next: (lanes: Lanes = {}) => nextStateChainBlock(nodes[0], ts + 10, lanes, cert), close: () => nodes.forEach((db) => db.close()) };
}

describe('rules versions', () => {
  it('are ordered by date, then by number, and read from what a node says when it connects', () => {
    assert.ok(compareRules('2026-12-20.1', '2026-12-21.1') < 0);
    assert.ok(compareRules('2026-12-21.10', '2026-12-21.9') > 0, 'numbers, not text');
    assert.equal(compareRules('2026-12-21.1', '2026-12-21.1'), 0);
    assert.throws(() => compareRules('soon', '2026-12-21.1'));
    assert.equal(rulesOfVersion('0.2.0+rules.2026-12-21.1'), '2026-12-21.1');
    assert.equal(rulesOfVersion('0.1.0'), null);
    assert.equal(runsRules('0.2.0+rules.2026-12-20.1', '2026-12-21.1'), false, 'the version before this one');
    assert.equal(runsRules('0.1.0', '2026-12-21.1'), false);
    assert.equal(runsRules(NODE_VERSION, LATEST_RULES_UPGRADE), true);
    assert.equal(isOutdatedVersion(NODE_VERSION), false, 'it follows standing orders too');
    assert.ok(compareRules(LATEST_RULES_UPGRADE, CHAIN_RULES_VERSION) <= 0, 'a marker never names rules newer than the software');
    assert.deepEqual([...RULES_UPGRADES].sort(compareRules), [...RULES_UPGRADES], 'oldest first');
  });

  it('chains of the two versions before this one carry on; older ones still do not', () => {
    assert.equal(carriesOn('2026-12-20.1'), true);
    assert.equal(carriesOn('2026-12-14.1'), true);
    assert.equal(carriesOn(CHAIN_RULES_VERSION), true);
    assert.equal(carriesOn('2026-12-12.1'), false);
  });
});

describe('a chain that never switched', () => {
  it('keeps its block hashes and state roots to the last bit', () => {
    // The values the version before this one (2026-12-20.1) computes for the same input.
    const db = freshDb();
    const add = db.prepare("INSERT INTO accounts (id, public_key, type, percent_human, joined_day, is_active, created_at) VALUES (?, ?, 'individual', 100, 1, 1, 1790000000)");
    add.run('aa'.repeat(20), 'a1');
    add.run('bb'.repeat(20), 'b1');
    assert.equal(computeStateRoot(db), '880568b5a3af34560c3ae27d10a9cec6ccca1df09c2d46f5c11b1c4c5f4da846');
    const h = (c: string) => c.repeat(64);
    const vrf = { proposerId: 'f'.repeat(40), proposerRound: 1, vrfProof: 'ab'.repeat(80), parentSeed: h('1') };
    const args = [7, h('1'), 1_790_000_000, h('2'), 3, h('4'), h('5'), h('6'), h('7'), h('8'), h('9'), h('a'), h('b'), h('c'), h('d'), h('e'), vrf] as const;
    const before = '89619489897990570ee80681aa3f82e2fa542867fab6b15acdbedf8162d861d8';
    assert.equal(computeBlockHash(...args), before);
    assert.equal(computeBlockHash(...args, null, null), before);
    assert.notEqual(computeBlockHash(...args, null, LATEST_RULES_UPGRADE), before, 'the marker is in the hash');
    db.close();
  });

  it('counts the switch in the state root only once there is one', () => {
    const db = freshDb();
    assert.ok(!('chain_upgrades' in computeStateTableDigests(db)));
    assert.equal(upgradeActive(db, LATEST_RULES_UPGRADE), false);
    applyRulesUpgrade(db, LATEST_RULES_UPGRADE, 12);
    const tables = computeStateTableDigests(db);
    assert.ok('chain_upgrades' in tables);
    assert.equal(stateRootFromTableDigests(tables), computeStateRoot(db));
    const { chain_upgrades: _, ...without } = tables;
    assert.notEqual(stateRootFromTableDigests(without), computeStateRoot(db));
    // A second marker for the same rules changes nothing.
    const root = computeStateRoot(db);
    applyRulesUpgrade(db, LATEST_RULES_UPGRADE, 30);
    assert.equal(computeStateRoot(db), root);
    assert.deepEqual(db.prepare('SELECT version, height FROM chain_upgrades').all().map((r) => ({ ...r })), [{ version: LATEST_RULES_UPGRADE, height: 12 }]);
    db.close();
  });

  it('carries its database on from the version before, and gets the table and column it lacks', () => {
    const db = openStateChainNode(net.spec);
    // Back to how the version before left it.
    db.exec('DROP TABLE chain_upgrades');
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'blocks'").get() as { sql: string };
    const before = sql.replace(/,\s*(--[^\n]*\n\s*)*rules_upgrade TEXT/, '');
    assert.notEqual(before, sql);
    db.exec(before.replace('blocks', 'blocks_before'));
    const columns = (db.prepare('PRAGMA table_info(blocks_before)').all() as Array<{ name: string }>).map((c) => c.name).join(', ');
    db.exec(`INSERT INTO blocks_before SELECT ${columns} FROM blocks; DROP TABLE blocks; ALTER TABLE blocks_before RENAME TO blocks`);
    db.exec('UPDATE schema_version SET version = 36');
    db.exec("UPDATE chain_meta SET value = '2026-12-20.1' WHERE key = 'chain_rules'");
    const root = computeStateRoot(db);
    initializeSchema(db);
    bindNetworkId(db, 'ae-test-rules');
    assert.equal(computeStateRoot(db), root);
    assert.ok((db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>).some((c) => c.name === 'rules_upgrade'));
    assert.equal(chainRulesUpgrade(db), null);
    db.close();
  });
});

describe('the switch', () => {
  it('happens in one block on every node, and holds from then on', () => {
    const c = chain();
    c.step();
    for (const db of c.nodes) assert.equal(chainRulesUpgrade(db), null);
    const marker = c.step({ rulesUpgrade: LATEST_RULES_UPGRADE });
    for (const db of c.nodes) {
      assert.equal(chainRulesUpgrade(db), LATEST_RULES_UPGRADE);
      assert.equal(upgradeActive(db, LATEST_RULES_UPGRADE), true);
      assert.deepEqual({ ...(db.prepare('SELECT height FROM chain_upgrades').get() as object) }, { height: marker.number });
      // Saved with the block, so a computer catching up later gets it too.
      assert.equal((db.prepare('SELECT rules_upgrade FROM blocks WHERE number = ?').get(marker.number) as { rules_upgrade: string }).rules_upgrade, LATEST_RULES_UPGRADE);
    }
    c.step();
    c.close();
  });

  it('a block whose marker was changed after it was made, or that names rules nobody knows, is refused', () => {
    const c = chain();
    c.step();
    const block = c.next({ rulesUpgrade: LATEST_RULES_UPGRADE });
    assert.equal(checkBlockContentIntegrity(block).valid, true);
    // What a computer that does not know the marker sees: a hash that does not match.
    const { rulesUpgrade: _, ...stripped } = block;
    assert.equal(checkBlockContentIntegrity(stripped).valid, false);
    const unknown = checkBlockContentIntegrity({ ...block, rulesUpgrade: '2099-01-01.1' });
    assert.equal(unknown.valid, false);
    assert.match(unknown.error ?? '', /names no rules this node knows/);
    assert.equal(checkBlockContentIntegrity({ ...block, rulesUpgrade: 7 as unknown as string }).valid, false);
    c.close();
  });
});

describe('when a proposer puts the marker in', () => {
  it('once every computer on duty runs the update; else 12 hours after those that do became enough', () => {
    const db = freshDb();
    const updated: DutyRules = { votes: true, outdated: false };
    const old: DutyRules = { votes: true, outdated: true };
    const unseen: DutyRules = { votes: true, outdated: null };
    const oldStandby: DutyRules = { votes: false, outdated: true };
    const t = 1_800_000_000;
    const state = (onDuty: DutyRules[], since: number | null = t) => upgradeReadiness(db, onDuty, since, t).state;
    assert.equal(state([]), 'open', 'a network without voting computers');
    assert.equal(state([updated]), 'open', 'a network of one');
    assert.equal(state([updated, updated, updated]), 'open');
    assert.equal(state([updated, { votes: false, outdated: false }]), 'open');
    assert.equal(state([updated, updated, unseen]), 'waiting', 'not connected to it: it may be old');
    assert.equal(state([updated, updated, updated, old]), 'waiting');
    assert.equal(state([updated, old, old]), 'blocked', 'the others would refuse the block');
    assert.equal(state([updated, oldStandby]), 'blocked', 'the one standing by may have to take over');
    // The clock starts when the updated ones are first enough on their own:
    // until then (null), and for 12 hours after, it waits for the rest.
    assert.equal(upgradeReadiness(db, [updated, updated, updated, old], null, t).updatedEnough, true, 'the caller starts the clock now');
    assert.equal(state([updated, updated, updated, old], null), 'waiting');
    assert.equal(state([updated, updated, updated, old], t - UPGRADE_WAIT_SEC + 1), 'waiting');
    const later = t - UPGRADE_WAIT_SEC;
    assert.equal(state([updated, updated, updated, old], later), 'open');
    assert.equal(state([updated, updated, unseen], later), 'open');
    assert.equal(upgradeReadiness(db, [updated, unseen, unseen], later, t).updatedEnough, false, 'too few known to have it: the clock stops');
    assert.equal(state([updated, unseen, unseen], later), 'waiting');
    assert.deepEqual(upgradeReadiness(db, [updated, old, old], t, t), {
      state: 'blocked',
      rules: LATEST_RULES_UPGRADE,
      computers: 3,
      outdated: 2,
      updatedEnough: false,
    });
    applyRulesUpgrade(db, LATEST_RULES_UPGRADE, 1);
    assert.equal(state([updated, old, old]), 'done', 'once switched, nothing more to put in');
    db.close();
  });
});
