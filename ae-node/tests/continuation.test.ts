// Continuation genesis: restarting a stopped chain from its last state.
//
// A chain with three validators, alice, a payment, a vouch, a miner and a
// parameter change is exported at its head. These tests pin that importing
// the file reproduces every registered table (only liveness restarts), that
// dropping a validator unlocks its stake, that every tampering the operator
// could do by accident or on purpose is refused, and that the new chain runs.

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { getLatestBlock, blockStore } from '../src/core/block.js';
import { getAccount } from '../src/core/account.js';
import { getParam } from '../src/config/params.js';
import { readStoredNetworkId } from '../src/core/network-id.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { computeStateRoot, computeStateTableDigests } from '../src/core/state-root.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import { genesisBlockHash, genesisSpecHash, validateGenesisSpec, type GenesisSpec } from '../src/node/genesis-config.js';
import {
  buildContinuationSpec,
  dropContinuationValidators,
  formatContinuationSpec,
  nextNetworkId,
  type ContinuationGenesisSpec,
} from '../src/node/continuation.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { signVouchCreate } from '../src/verification/vouch-operation.js';
import { signMinerRegister } from '../src/mining/miner-operation.js';
import { newProposalId, signParamApproval, type ParamChange } from '../src/core/consensus/param-change.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import type { ValidatorKeystore } from '../src/node/genesis-init.js';
import {
  stateChainNetwork,
  openStateChainNode,
  certificateFromAll,
  nextStateChainBlock,
  signedPayment,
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
    applySyncedBlock(source, p, null);
    prevCert = certificateFromAll(keystores, p.number, p.hash, ts);
    headTimestamp = ts;
  };
  const [v1, v2] = keystores;
  step(t0, {
    transactions: [signedPayment(source, OLD, { accountId: v1.accountId, privateKey: v1.account.privateKey }, alice.id, 50n, t0 - 1)],
  });
  step(t0 + 5, {
    vouchOperations: [
      signVouchCreate({ voucherId: v1.accountId, vouchedId: alice.id, stakePercent: 5, timestamp: t0 + 1, voucherPrivateKey: v1.account.privateKey }),
    ],
    minerOperations: [signMinerRegister({ accountId: v2.accountId, timestamp: t0 + 2, accountPrivateKey: v2.account.privateKey })],
  });
  const proposalId = newProposalId();
  const change: ParamChange = {
    proposalId,
    key: 'mining.panel_size',
    value: 5,
    approvals: keystores.map((ks) => ({
      validatorAccountId: ks.accountId,
      signature: signParamApproval({ networkId: OLD, proposalId, key: 'mining.panel_size', value: 5 }, ks.account.privateKey),
    })),
  };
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

describe('continuation genesis', () => {
  it('reproduces every registered table, only liveness restarting', () => {
    const spec = viaFile(exportAt());
    const fresh = openStateChainNode(spec);
    const before = computeStateTableDigests(source);
    const after = computeStateTableDigests(fresh);
    for (const table of Object.keys(before)) {
      if (table === 'validator_liveness') continue;
      assert.equal(after[table], before[table], `${table} carried exactly`);
    }
    assert.equal((fresh.prepare('SELECT COUNT(*) AS n FROM validator_liveness').get() as { n: number }).n, 0);

    // The things an operator would check by hand.
    assert.equal(getAccount(fresh, alice.id)!.earnedBalance, getAccount(source, alice.id)!.earnedBalance);
    assert.equal(getAccount(fresh, alice.id)!.lockedBalance, getAccount(source, alice.id)!.lockedBalance);
    assert.equal((fresh.prepare('SELECT COUNT(*) AS n FROM vouches').get() as { n: number }).n, 1);
    assert.equal((fresh.prepare('SELECT COUNT(*) AS n FROM miners').get() as { n: number }).n, 1);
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
    const a = openStateChainNode(spec);
    const b = openStateChainNode(viaFile(exportAt()));
    assert.equal(getLatestBlock(a)!.hash, getLatestBlock(b)!.hash);
    assert.equal(computeStateRoot(a), computeStateRoot(b));
    const dropped = viaFile(dropContinuationValidators(exportAt(), [keystores[2].accountId]));
    assert.notEqual(genesisSpecHash(dropped), genesisSpecHash(spec), 'the validator list is part of the genesis hash');
    a.close();
    b.close();
  });

  it('removes a dropped validator and gives its stake back', () => {
    const gone = keystores[2];
    const before = getAccount(source, gone.accountId)!;
    const spec = viaFile(dropContinuationValidators(exportAt(), [gone.accountId]));
    const fresh = openStateChainNode(spec);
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

  it('runs: the surviving validators build and agree on the next blocks', () => {
    const spec = viaFile(dropContinuationValidators(exportAt(), [keystores[2].accountId]));
    const a = openStateChainNode(spec);
    const b = openStateChainNode(spec);
    const survivors = keystores.slice(0, 2);
    let prevCert: CommitCertificate | null = null;
    for (let i = 1; i <= 3; i++) {
      const ts = spec.genesisTimestamp + i * 5;
      const p = nextStateChainBlock(a, ts, {}, prevCert);
      applySyncedBlock(a, p, null);
      applySyncedBlock(b, p, null);
      prevCert = certificateFromAll(survivors, p.number, p.hash, ts);
      assert.equal(blockStore(a).findStateRoot(i), blockStore(b).findStateRoot(i));
    }
    assert.equal(getLatestBlock(b)!.number, 3);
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
    assert.throws(() => openStateChainNode(validateGenesisSpec(raw)), /does not hold the state it claims/);
  });

  it('refuses an account whose public key was swapped', () => {
    const raw = edited(exportAt(), (r) => {
      const t = rowsOf(r, 'accounts');
      const row = t.rows.find((x) => x[t.columns.indexOf('id')] === alice.id)!;
      row[t.columns.indexOf('public_key')] = generateKeyPair().publicKey;
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(raw)), /does not match its public key/);
  });

  it('refuses an added or edited validator', () => {
    const added = edited(exportAt(), (r) => {
      r.continuation.validators.push({
        accountId: alice.id,
        nodePublicKey: 'ab'.repeat(32),
        vrfPublicKey: 'cd'.repeat(32),
        stake: '1',
      });
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(added)), /can only have validators removed/);
    const restaked = edited(exportAt(), (r) => {
      r.continuation.validators[0].stake = '1';
    });
    assert.throws(() => openStateChainNode(validateGenesisSpec(restaked)), /can only have validators removed/);
  });

  it('refuses to reuse the stopped chain\'s network id, or to drop every validator', () => {
    assert.throws(() => exportAt({ networkId: OLD }), /must differ/);
    const same = edited(exportAt(), (r) => {
      r.networkId = OLD;
    });
    assert.throws(() => validateGenesisSpec(same), /must be new/);
    assert.throws(() => dropContinuationValidators(exportAt(), keystores.map((k) => k.accountId)), /at least one must stay/);
    const none = edited(exportAt(), (r) => {
      r.continuation.validators = [];
    });
    assert.throws(() => validateGenesisSpec(none), /at least one validator/);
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
