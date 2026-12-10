// A database holding only block 0, set up by an older version, is refused at
// boot (wave 5 leftovers, item 5).
//
// The chain-rules check refused an old database only when it held blocks past
// genesis. One with just block 0 was re-stamped as current, though its genesis
// state was written by the older code (before December 2026, object-valued
// settings such as the verification policy were stored as uncanonical JSON).
// Its state fingerprint then differed from every up-to-date node's at block 1,
// so it split from the network on its first block. Now it is refused with what
// to do: a fresh database from the same genesis file.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { bindNetworkId, readStoredNetworkId, CHAIN_RULES_VERSION } from '../src/core/network-id.js';
import { createGenesisBlock } from '../src/core/block.js';
import { makeNetwork, openNode } from './helpers/lane-chain.js';

function genesisOnlyDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  return db;
}

function storedRules(db: DatabaseSync): string | undefined {
  return (db.prepare("SELECT value FROM chain_meta WHERE key = 'chain_rules'").get() as { value: string } | undefined)?.value;
}

describe('a genesis-only database from an older version', () => {
  it('stamped with older chain rules is refused, not re-stamped', () => {
    const db = genesisOnlyDb();
    db.prepare("INSERT INTO chain_meta (key, value) VALUES ('chain_rules', '2026-12-09.10')").run();
    db.prepare("INSERT INTO chain_meta (key, value) VALUES ('network_id', 'ae-home')").run();
    assert.throws(
      () => bindNetworkId(db, 'ae-home'),
      /set up by an older version.*2026-12-09\.10.*no blocks yet, so nothing is lost.*delete the database file/s,
    );
    assert.equal(storedRules(db), '2026-12-09.10', 'the old stamp is left alone');
  });

  it('bound to a network before rules were stamped is refused too', () => {
    const db = genesisOnlyDb();
    db.prepare("INSERT INTO chain_meta (key, value) VALUES ('network_id', 'ae-home')").run();
    assert.throws(() => bindNetworkId(db, 'ae-home'), /set up by an older version of the node \(chain rules unrecorded/);
    assert.equal(storedRules(db), undefined);
  });
});

describe('a genesis this version just wrote', () => {
  it('binds on first boot and again on every restart before block 1', () => {
    const db = genesisOnlyDb();
    bindNetworkId(db, 'ae-home');
    assert.equal(storedRules(db), CHAIN_RULES_VERSION);
    assert.equal(readStoredNetworkId(db), 'ae-home');
    bindNetworkId(db, 'ae-home'); // restart
  });

  it('from a genesis file, as the runner opens it', () => {
    const db = openNode(makeNetwork({ validators: 1 }));
    assert.equal(storedRules(db), CHAIN_RULES_VERSION);
    bindNetworkId(db, readStoredNetworkId(db)!);
  });
});
