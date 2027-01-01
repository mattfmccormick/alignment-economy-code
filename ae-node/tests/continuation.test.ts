// Continuation genesis: restarting a stopped chain from its last state.
//
// A chain with three validators, alice, a payment, a vouch, a miner and a
// parameter change is exported at its head. These tests pin that importing
// the file reproduces every registered table (only liveness, the proposer
// rosters and the record of punished double-signs restart), that dropping a validator unlocks its stake,
// that every tampering the operator could do by accident or on purpose is
// refused, and that the new chain runs.
//
// The file alone proves nothing: whoever builds it can recompute every
// fingerprint in it. A node that ran the stopped chain checks the file against
// its own database (the trust anchor); a brand-new node takes it on trust, and
// its operator compares the spec hash with the others out of band.

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { getLatestBlock, blockStore } from '../src/core/block.js';
import { getAccount } from '../src/core/account.js';
import { getParam } from '../src/config/params.js';
import { readStoredNetworkId } from '../src/core/network-id.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { dutyProblem, rulesElectorate } from '../src/core/consensus/seats.js';
import { computeStateRoot, computeStateTableDigests } from '../src/core/state-root.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';
import { genesisBlockHash, genesisSpecHash, validateGenesisSpec, type GenesisSpec } from '../src/node/genesis-config.js';
import {
  buildContinuationSpec,
  editContinuationValidators,
  formatContinuationSpec,
  nextNetworkId,
  type ContinuationGenesisSpec,
} from '../src/node/continuation.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { signVouchCreate } from '../src/verification/vouch-operation.js';
import { signMinerRegister } from '../src/mining/miner-operation.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { recordStateRoot } from '../src/core/state-root.js';
import { evidenceProblem } from '../src/core/consensus/equivocation-evidence.js';
import { signVote } from '../src/core/consensus/votes.js';
import { genesisRequiredParamKeys } from '../src/config/governance.js';
import type { ValidatorKeystore } from '../src/node/genesis-init.js';
import { evidenceHash } from '../src/core/consensus/equivocation-evidence.js';
import type { Vote } from '../src/core/consensus/votes.js';
import {
  stateChainNetwork,
  openStateChainNode,
  certificateFromAll,
  nextStateChainBlock,
  signedPayment,
  paramChangeFromAll,
  type Lanes,
  type Member,
} from './helpers/state-chain.js';

const OLD = 'ae-test-old';
const NEW = 'ae-test-new';

let source: DatabaseSync;
let keystores: ValidatorKeystore[];
let alice: Member;
let headTimestamp: number;

/** Build the stopped chain once: genesis, then four blocks exercising the lanes. */
before(() => {
  const t0 = Math.floor(Date.now() / 1000);
  const net = stateChainNetwork({ networkId: OLD, genesisTimestamp: t0 - 600, validatorCount: 3 });
  keystores = net.keystores;
  alice = net.alice;
  source = openStateChainNode(net.spec);
  let prevCert: CommitCertificate | null = null;
  const step = (ts: number, lanes: Lanes) => {
    const p = nextStateChainBlock(source, ts, lanes, prevCert);
    applySyncedBlock(source, p, new SqliteValidatorSet(source));
    prevCert = certificateFromAll(keystores, p.number, p.hash, ts);
    headTimestamp = ts;
  };
  const [v1, v2] = keystores;
  step(t0, {
    transactions: [signedPayment(source, OLD, { accountId: v1.accountId, privateKey: v1.account.privateKey }, alice.id, 50n, t0 - 1)],
  });
  step(t0 + 5, {
    vouchOperations: [
      signVouchCreate({ voucherId: v1.accountId, vouchedId: alice.id, stakePercent: 5, timestamp: t0 + 1, voucherPrivateKey: v1.account.privateKey, domain: chainDomain(source) }),
    ],
    minerOperations: [signMinerRegister({ accountId: v2.accountId, timestamp: t0 + 2, accountPrivateKey: v2.account.privateKey, domain: chainDomain(source) })],
  });
  const change = paramChangeFromAll(source, OLD, keystores, 'mining.panel_size', 5);
  step(t0 + 10, { paramChanges: [change] });
  step(t0 + 15, {});
});

function exportAt(opts: { networkId?: string; genesisTimestamp?: number } = {}): ContinuationGenesisSpec {
  return buildContinuationSpec(source, {
    height: getLatestBlock(source)!.number,
    networkId: opts.networkId ?? NEW,
    genesisTimestamp: opts.genesisTimestamp ?? headTimestamp + 100,
  });
}

/** Through the text file and back, the way an operator hands it around. */
function viaFile(spec: ContinuationGenesisSpec): GenesisSpec {
  return validateGenesisSpec(JSON.parse(formatContinuationSpec(spec)));
}

/** A copy of the spec with one edit, as a hand edit of the file would make. */
function edited(spec: ContinuationGenesisSpec, edit: (raw: any) => void): unknown {
  const raw = JSON.parse(formatContinuationSpec(spec));
  edit(raw);
  return raw;
}

const rowsOf = (raw: any, table: string) => raw.continuation.state[table] as { columns: string[]; rows: unknown[][] };

/** Start a node from a continuation file, checked against a database of the stopped chain. */
const anchoredTo = (old: DatabaseSync = source) => ({ continuation: { previousChainDb: old } });
/** Start a node from a continuation file taken on trust (a node that never ran the stopped chain). */
const onTrust = { continuation: { trustFile: true as const } };

/**
 * A file exported from state edited outside the chain, with the head's
 * fingerprint recomputed: self-consistent, so it passes every check the file
 * can make on itself. `source` is put back afterwards.
 */
function forgedExport(edit: () => void): ContinuationGenesisSpec {
  source.exec('BEGIN');
  try {
    edit();
    recordStateRoot(source, getLatestBlock(source)!.number);
    return exportAt();
  } finally {
    source.exec('ROLLBACK');
  }
}

describe('continuation genesis', () => {
  it('reproduces every registered table, only the proposer rosters and the block numbers of who was on duty restarting', () => {
    const spec = viaFile(exportAt());
    const fresh = openStateChainNode(spec, anchoredTo());
    const before = computeStateTableDigests(source);
    const after = computeStateTableDigests(fresh);
    for (const table of Object.keys(before)) {
      if (table === 'validators' || table === 'proposer_rosters') continue;
      assert.equal(after[table], before[table], `${table} carried exactly`);
    }
    const seats = (db: DatabaseSync) =>
      db.prepare('SELECT account_id, node_public_key, vrf_public_key, is_active, registered_at, duty_seq FROM validators ORDER BY account_id').all();
    assert.deepEqual(seats(fresh), seats(source));
    const heights = fresh.prepare('SELECT seated_height, last_signed_height, present_since, off_height FROM validators').all();
    for (const h of heights) assert.deepEqual({ ...h }, { seated_height: 0, last_signed_height: 0, present_since: 0, off_height: 0 });
    // Keyed by old-chain heights: the new chain's first block records the set it starts with.
    assert.equal((fresh.prepare('SELECT COUNT(*) AS n FROM proposer_rosters').get() as { n: number }).n, 0);

    // The things an operator would check by hand.
    assert.equal(getAccount(fresh, alice.id)!.earnedBalance, getAccount(source, alice.id)!.earnedBalance);
    assert.equal(getAccount(fresh, alice.id)!.lockedBalance, getAccount(source, alice.id)!.lockedBalance);
    // The vouch rode a block and was skipped (switched off on the add chain); the add chain's own rows carry over.
    assert.equal((fresh.prepare('SELECT COUNT(*) AS n FROM vouches').get() as { n: number }).n, 0);
    assert.equal((fresh.prepare('SELECT COUNT(*) AS n FROM adds').get() as { n: number }).n, (source.prepare('SELECT COUNT(*) AS n FROM adds').get() as { n: number }).n);
    assert.equal((fresh.prepare('SELECT COUNT(*) AS n FROM miners').get() as { n: number }).n, 3);
    assert.equal(getParam(fresh, 'mining.panel_size'), 5);
    assert.equal(new SqliteValidatorSet(fresh).listActive().length, 3);

    // A new chain: new network id, new genesis at height 0.
    assert.equal(readStoredNetworkId(fresh), NEW);
    assert.equal(getLatestBlock(fresh)!.number, 0);
    assert.equal(getLatestBlock(fresh)!.hash, genesisBlockHash(spec));
    fresh.close();
  });

  it('gives every operator the same genesis from the same file, and a different one from a different file', () => {
    const spec = viaFile(exportAt());
    const a = openStateChainNode(spec, anchoredTo());
    const b = openStateChainNode(viaFile(exportAt()), onTrust);
    assert.equal(getLatestBlock(a)!.hash, getLatestBlock(b)!.hash);
    assert.equal(computeStateRoot(a), computeStateRoot(b));
    const dropped = viaFile(editContinuationValidators(exportAt(), { drop: [keystores[2].accountId] }));
    assert.notEqual(genesisSpecHash(dropped), genesisSpecHash(spec), 'the validator list is part of the genesis hash');
    a.close();
    b.close();
  });

  it('removes a dropped validator and gives its stake back', () => {
    const gone = keystores[2];
    const before = getAccount(source, gone.accountId)!;
    const spec = viaFile(editContinuationValidators(exportAt(), { drop: [gone.accountId] }));
    const fresh = openStateChainNode(spec, anchoredTo());
    const set = new SqliteValidatorSet(fresh);
    assert.deepEqual(
      set.listActive().map((v) => v.accountId).sort(),
      [keystores[0].accountId, keystores[1].accountId].sort(),
    );
    const after = getAccount(fresh, gone.accountId)!;
    assert.equal(after.lockedBalance, 0n, 'no stake left locked');
    assert.equal(after.earnedBalance, before.earnedBalance + before.lockedBalance, 'stake returned, no penalty');
    fresh.close();
  });

  it('lets someone else start it when nobody that was on duty comes back', () => {
    // Two were off duty when it stopped, and the one that kept the record is gone for good.
    const [gone, back, jailed] = keystores;
    const spec = forgedExport(() => {
      source.prepare('UPDATE validators SET is_active = 0, present_since = NULL, off_height = 1 WHERE account_id <> ?').run(gone.accountId);
      source
        .prepare('INSERT INTO validator_jail (account_id, jailed_at_height, jailed_until_height, reason) VALUES (?, 1, 1000000, ?)')
        .run(jailed.accountId, 'test');
    });
    assert.deepEqual(spec.continuation.validators.map((v) => v.accountId), [gone.accountId]);
    assert.throws(() => editContinuationValidators(spec, { drop: [gone.accountId] }), /at least one must stay/);
    assert.throws(() => editContinuationValidators(spec, { add: [alice.id] }), /no computer enrolled/);
    const fresh = openStateChainNode(viaFile(editContinuationValidators(spec, { add: [back.accountId], drop: [gone.accountId] })), onTrust);
    assert.deepEqual(new SqliteValidatorSet(fresh).listActive().map((v) => v.accountId), [back.accountId]);
    const ts = spec.genesisTimestamp + 5;
    applySyncedBlock(fresh, nextStateChainBlock(fresh, ts, {}, null), new SqliteValidatorSet(fresh));
    assert.equal(getLatestBlock(fresh)!.number, 1);
    // The one that was off when it stopped is remembered: its say, and the lower
    // bar for coming back. The one the operators dropped starts over.
    const score = (n: number) => fresh.prepare('UPDATE accounts SET percent_human = ?').run(n);
    fresh.prepare('DELETE FROM validator_jail').run();
    score(80);
    assert.equal(dutyProblem(fresh, jailed.accountId, 2), null);
    assert.match(dutyProblem(fresh, gone.accountId, 2)!, /takes 90/);
    assert.deepEqual(rulesElectorate(fresh, 2).map((s) => s.accountId).sort(), [back.accountId, jailed.accountId].sort());
    assert.throws(
      () => openStateChainNode(viaFile(editContinuationValidators(spec, { add: [jailed.accountId] })), onTrust),
      /was off duty .* and may not keep the record/,
    );
    fresh.close();
  });

  it('runs: the surviving validators build and agree on the next blocks', () => {
    // Two go on. From block 1 one of them votes and the other stands by.
    const spec = viaFile(editContinuationValidators(exportAt(), { drop: [keystores[2].accountId] }));
    const a = openStateChainNode(spec, anchoredTo());
    const b = openStateChainNode(spec, onTrust);
    const survivors = keystores.slice(0, 2);
    let prevCert: CommitCertificate | null = null;
    for (let i = 1; i <= 3; i++) {
      const ts = spec.genesisTimestamp + i * 5;
      const voters = new Set(new SqliteValidatorSet(a).listActive().map((v) => v.accountId));
      const p = nextStateChainBlock(a, ts, {}, prevCert);
      applySyncedBlock(a, p, new SqliteValidatorSet(a));
      applySyncedBlock(b, p, new SqliteValidatorSet(b));
      const voted = survivors.filter((ks) => voters.has(ks.accountId));
      prevCert = certificateFromAll(voted, p.number, p.hash, ts, p.proposerRound!);
      assert.equal(blockStore(a).findStateRoot(i), blockStore(b).findStateRoot(i));
    }
    assert.equal(getLatestBlock(b)!.number, 3);
    assert.equal(new SqliteValidatorSet(b).listActive().length, 1);
    assert.equal(getAccount(b, alice.id)!.earnedBalance, getAccount(source, alice.id)!.earnedBalance);
    a.close();
    b.close();
  });

  it('refuses a file whose state was edited', () => {
    const raw = edited(exportAt(), (r) => {
      const t = rowsOf(r, 'accounts');
      const col = t.columns.indexOf('earned_balance');
      const row = t.rows.find((x) => x[t.columns.indexOf('id')] === alice.id)!;
      row[col] = (BigInt(row[col] as string) + 1_000_000n).toString();
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(raw), onTrust), /does not hold the state it claims/);
    assert.throws(() => openStateChainNode(validateGenesisSpec(raw), anchoredTo()), /accounts table is not that database's row/);
  });

  it('refuses an account whose public key was swapped', () => {
    const raw = edited(exportAt(), (r) => {
      const t = rowsOf(r, 'accounts');
      const row = t.rows.find((x) => x[t.columns.indexOf('id')] === alice.id)!;
      row[t.columns.indexOf('public_key')] = generateKeyPair().publicKey;
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(raw), onTrust), /does not match its public key/);
    assert.throws(() => openStateChainNode(validateGenesisSpec(raw), anchoredTo()), /accounts table is not that database's row/);
  });

  it('refuses an added or edited validator', () => {
    const added = edited(exportAt(), (r) => {
      r.continuation.validators.push({
        accountId: alice.id,
        nodePublicKey: 'ab'.repeat(32),
        vrfPublicKey: Ed25519VrfProvider.generateKeyPair().publicKey,
      });
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(added), onTrust), /no computer with those keys was enrolled/);
    assert.throws(() => openStateChainNode(validateGenesisSpec(added), anchoredTo()), /no computer with those keys was enrolled/);
    const rekeyed = edited(exportAt(), (r) => {
      r.continuation.validators[0].nodePublicKey = 'ab'.repeat(32);
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(rekeyed), onTrust), /no computer with those keys was enrolled/);
    assert.throws(() => openStateChainNode(validateGenesisSpec(rekeyed), anchoredTo()), /no computer with those keys was enrolled/);
  });

  it('refuses to reuse the stopped chain\'s network id, or to drop every validator', () => {
    assert.throws(() => exportAt({ networkId: OLD }), /must differ/);
    const same = edited(exportAt(), (r) => {
      r.networkId = OLD;
    });
    assert.throws(() => validateGenesisSpec(same), /must be new/);
    assert.throws(() => editContinuationValidators(exportAt(), { drop: keystores.map((k) => k.accountId) }), /at least one must stay/);
    const none = edited(exportAt(), (r) => {
      r.continuation.validators = [];
    });
    assert.throws(() => validateGenesisSpec(none), /at least one validator/);
  });

  it('carries the full settings map like every genesis file, and refuses one that disagrees with the carried rows', () => {
    const spec = exportAt();
    assert.deepEqual(Object.keys(spec.protocolParams).sort(), [...genesisRequiredParamKeys()].sort());
    assert.equal(spec.protocolParams['mining.panel_size'], 5, 'the setting the old chain ended with');
    assert.equal(viaFile(spec).protocolParams!['mining.panel_size'], 5);

    const changed = edited(spec, (r) => {
      r.protocolParams['mining.panel_size'] = 7;
    });
    assert.throws(() => validateGenesisSpec(changed), /does not match the stopped chain's setting/);
    const missing = edited(spec, (r) => {
      delete r.protocolParams;
    });
    assert.throws(() => validateGenesisSpec(missing), /no protocolParams/);
  });

  it('keeps what is left of jail terms, counted from the new genesis', () => {
    const t0 = Math.floor(Date.now() / 1000);
    const net = stateChainNetwork({ networkId: OLD, genesisTimestamp: t0 - 60, validatorCount: 2 });
    const db = openStateChainNode(net.spec);
    for (let i = 1; i <= 3; i++) {
      applySyncedBlock(db, nextStateChainBlock(db, t0 + i, {}, null), new SqliteValidatorSet(db));
    }
    // Rows block apply would have written on the old chain (here by hand,
    // with the head's root re-recorded so the export accepts them).
    db.prepare(
      "INSERT INTO validator_jail (account_id, jailed_at_height, jailed_until_height, reason) VALUES (?, 2, 10, 'double-sign')",
    ).run(alice.id);
    recordStateRoot(db, 3);
    const spec = viaFile(buildContinuationSpec(db, { height: 3, networkId: NEW, genesisTimestamp: t0 + 10 }));
    const fresh = openStateChainNode(spec, anchoredTo(db));
    const jail = fresh.prepare('SELECT jailed_at_height, jailed_until_height FROM validator_jail').get() as {
      jailed_at_height: number;
      jailed_until_height: number;
    };
    assert.deepEqual({ ...jail }, { jailed_at_height: 0, jailed_until_height: 7 }, 'seven blocks of the term were left');
    db.close();
    fresh.close();
  });

  it('refuses double-sign evidence made from an old-chain vote and a new-chain vote at the same height', () => {
    // Heights start again at 0, so every validator's old precommit at height 1
    // would conflict with its new one. Votes now name their chain (network id
    // and genesis hash), and the genesis-time rule backs that up.
    const spec = viaFile(exportAt());
    const fresh = openStateChainNode(spec, anchoredTo());
    let prevCert: CommitCertificate | null = null;
    for (let i = 1; i <= 3; i++) {
      const ts = spec.genesisTimestamp + i * 5;
      const p = nextStateChainBlock(fresh, ts, {}, prevCert);
      applySyncedBlock(fresh, p, new SqliteValidatorSet(fresh));
      prevCert = certificateFromAll(keystores, p.number, p.hash, ts);
    }
    const v1 = keystores[0];
    const vote = (blockHash: string, at: number) =>
      signVote({
        kind: 'precommit',
        height: 1,
        round: 0,
        blockHash,
        validatorAccountId: v1.accountId,
        validatorPublicKey: v1.publicKey,
        validatorSecretKey: v1.secretKey,
        now: at,
        chainDomain: chainDomainFor(fresh),
      });
    const oldCert = blockStore(source).findCommitCertificate(1)!;
    const oldVote = oldCert.precommits.find((v) => v.validatorAccountId === v1.accountId)!;
    const newVote = vote(blockStore(fresh).findByNumber(1)!.hash, spec.genesisTimestamp + 5);
    assert.match(
      evidenceProblem(fresh, { first: oldVote, second: newVote }, 3) ?? '',
      /before this chain's genesis/,
      'an honest validator is not slashed for having validated the old chain',
    );
    // A real double-sign on the new chain is still evidence.
    const other = vote('ab'.repeat(32), spec.genesisTimestamp + 6);
    assert.equal(evidenceProblem(fresh, { first: newVote, second: other }, 3), null);
    fresh.close();
  });

  it('names the new network after the old one unless told otherwise', () => {
    assert.equal(nextNetworkId('ae-friends'), 'ae-friends-r2');
    assert.equal(nextNetworkId('ae-friends-r2'), 'ae-friends-r3');
    assert.equal(nextNetworkId('ae-friends-r9'), 'ae-friends-r10');
    assert.throws(() => nextNetworkId('a'.repeat(31)), /too long/);
    const spec = buildContinuationSpec(source, {
      height: getLatestBlock(source)!.number,
      genesisTimestamp: headTimestamp + 100,
    });
    assert.equal(spec.networkId, `${OLD}-r2`);
  });

  it('exports only at the head, only untouched state, and never before the head\'s time', () => {
    const head = getLatestBlock(source)!;
    assert.throws(
      () => buildContinuationSpec(source, { height: head.number - 1, networkId: NEW, genesisTimestamp: head.timestamp + 1 }),
      /newest block is/,
    );
    assert.throws(() => exportAt({ genesisTimestamp: head.timestamp - 1 }), /must not be earlier/);
    source.exec('BEGIN');
    try {
      source.prepare("UPDATE accounts SET earned_balance = '1' WHERE id = ?").run(alice.id);
      assert.throws(() => exportAt(), /not the state it recorded/);
    } finally {
      source.exec('ROLLBACK');
    }
  });
});

describe("continuation genesis: the stopped chain's database is the trust anchor", () => {
  it('refuses to start from a continuation file without being told what to check it against', () => {
    assert.throws(() => openStateChainNode(viaFile(exportAt())), /previousChainDbPath/);
  });

  it('refuses a forged balance even when every fingerprint in the file was recomputed', () => {
    const honest = viaFile(exportAt());
    const forged = viaFile(
      forgedExport(() => {
        source.prepare("UPDATE accounts SET earned_balance = '999999900000000' WHERE id = ?").run(alice.id);
      }),
    );
    // The file is consistent with itself, so a node taking it on trust imports
    // it: what protects that node is its operator comparing spec hashes.
    const trusting = openStateChainNode(forged, onTrust);
    assert.equal(getAccount(trusting, alice.id)!.earnedBalance, 999999900000000n);
    trusting.close();
    assert.notEqual(genesisSpecHash(forged), genesisSpecHash(honest), 'the spec hash operators compare differs');
    // A node that ran the stopped chain knows better.
    assert.throws(() => openStateChainNode(forged, anchoredTo()), /recorded state fingerprint .* The file was edited/);
  });

  it('refuses a forged validator even when every fingerprint in the file was recomputed', () => {
    const forged = viaFile(
      forgedExport(() => {
        source
          .prepare(
            "INSERT INTO validators (account_id, node_public_key, vrf_public_key, is_active, registered_at, present_since) VALUES (?, ?, ?, 1, 0, 1)",
          )
          .run(alice.id, 'ef'.repeat(32), Ed25519VrfProvider.generateKeyPair().publicKey);
      }),
    );
    assert.ok(forged.continuation!.validators.some((v) => v.accountId === alice.id), 'alice made herself a validator');
    assert.throws(() => openStateChainNode(forged, anchoredTo()), /The file was edited/);
  });

  it('refuses a file that claims to continue another network, or reuses the old network id', () => {
    const otherPrevious = edited(exportAt(), (r) => {
      r.continuation.previous.networkId = 'ae-somewhere-else';
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(otherPrevious), anchoredTo()), /belongs to network "ae-test-old"/);
    // Naming another stopped network gets past the file's own "must be new" rule; the database does not.
    const reused = edited(exportAt(), (r) => {
      r.networkId = OLD;
      r.continuation.previous.networkId = 'ae-somewhere-else';
    });
    const spec = validateGenesisSpec(reused);
    assert.throws(() => openStateChainNode(spec, anchoredTo()), /belongs to network|must differ/);
  });

  it('refuses a file that claims another height or another head block', () => {
    const head = getLatestBlock(source)!.number;
    const ahead = edited(exportAt(), (r) => {
      r.continuation.previous.height = head + 5;
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(ahead), anchoredTo()), /never got blocks/);
    const behind = edited(exportAt(), (r) => {
      r.continuation.previous.height = head - 1;
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(behind), anchoredTo()), /past the file's block/);
    const otherHead = edited(exportAt(), (r) => {
      r.continuation.previous.blockHash = 'ab'.repeat(32);
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(otherHead), anchoredTo()), /continues a different chain/);
  });

  it('refuses to vouch with a database that was itself changed outside the chain', () => {
    const spec = viaFile(exportAt());
    source.exec('BEGIN');
    try {
      source.prepare("UPDATE accounts SET earned_balance = '1' WHERE id = ?").run(alice.id);
      assert.throws(() => openStateChainNode(spec, anchoredTo()), /no longer the state it recorded/);
    } finally {
      source.exec('ROLLBACK');
    }
  });

  it('does not carry the record of punished double-signs: a real double-sign on the new chain is still evidence', () => {
    const v1 = keystores[0];
    // A double-sign at (precommit, height 1, round 0) punished on the old chain.
    const oldVote: Vote = signVote({
      kind: 'precommit',
      height: 1,
      round: 0,
      blockHash: 'ab'.repeat(32),
      validatorAccountId: v1.accountId,
      validatorPublicKey: v1.publicKey,
      validatorSecretKey: v1.secretKey,
      now: headTimestamp,
    });
    let fresh!: DatabaseSync;
    let spec!: GenesisSpec;
    source.exec('BEGIN');
    try {
      source
        .prepare(
          `INSERT INTO applied_evidence (evidence_hash, validator_account_id, evidence_height, block_number)
           VALUES (?, ?, 1, 2)`,
        )
        .run(evidenceHash({ first: oldVote, second: oldVote }), v1.accountId);
      recordStateRoot(source, getLatestBlock(source)!.number);
      spec = viaFile(exportAt());
      fresh = openStateChainNode(spec, anchoredTo());
    } finally {
      source.exec('ROLLBACK');
    }
    assert.equal((fresh.prepare('SELECT COUNT(*) AS n FROM applied_evidence').get() as { n: number }).n, 0);
    let prevCert: CommitCertificate | null = null;
    for (let i = 1; i <= 3; i++) {
      const ts = spec.genesisTimestamp + i * 5;
      const p = nextStateChainBlock(fresh, ts, {}, prevCert);
      applySyncedBlock(fresh, p, new SqliteValidatorSet(fresh));
      prevCert = certificateFromAll(keystores, p.number, p.hash, ts);
    }
    const vote = (blockHash: string, at: number) =>
      signVote({
        kind: 'precommit',
        height: 1,
        round: 0,
        blockHash,
        validatorAccountId: v1.accountId,
        validatorPublicKey: v1.publicKey,
        validatorSecretKey: v1.secretKey,
        now: at,
        chainDomain: chainDomainFor(fresh),
      });
    const first = vote(blockStore(fresh).findByNumber(1)!.hash, spec.genesisTimestamp + 5);
    const second = vote('cd'.repeat(32), spec.genesisTimestamp + 6);
    assert.equal(evidenceProblem(fresh, { first, second }, 3), null, 'the same slot on the new chain can still be punished');
    fresh.close();
  });
});
