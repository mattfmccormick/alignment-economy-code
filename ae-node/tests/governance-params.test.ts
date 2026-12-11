// Protocol settings as chain state.
//
//   - A network's starting params come from its genesis file, are identical on
//     every node, and are part of the genesis hash.
//   - Bad starting params are refused when the file is loaded.
//   - A genesis file carries the FULL param map; one missing a key is refused.
//   - Later changes ride a block with approvals from more than 2/3 of the
//     validators that signed the block (the parent block's set), holding more
//     than 2/3 of its stake; every way of falling short is skipped the same on
//     every node, and malformed bundles make the block invalid.
//   - Approvals sign the network id, the genesis hash, the value being
//     replaced and an expiry height, so they cannot be replayed on another
//     chain, after the setting moved on, or months later.
//   - A rolled-back block leaves no changed value visible (no stale cache).
//   - The seed script and getPolicy write no params.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

import { initializeSchema, SCHEMA_VERSION } from '../src/db/schema.js';
import { getParam, listParamChanges, listEffectiveParams, setParam } from '../src/config/params.js';
import {
  fullGenesisParams,
  genesisBlockHash,
  genesisSpecHash,
  validateGenesisSpec,
  type GenesisSpec,
} from '../src/node/genesis-config.js';
import { DEFAULT_PARAMS } from '../src/config/defaults.js';
import { registeredParamKeys } from '../src/config/governance.js';
import { getBlock } from '../src/core/block.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import {
  newProposalId,
  signParamApproval,
  verifyParamApproval,
  paramChangeProblem,
  enqueueParamChange,
  drainParamChanges,
  MAX_PARAM_APPROVAL_LIFETIME_BLOCKS,
  type ParamApprovalInput,
  type ParamChange,
} from '../src/core/consensus/param-change.js';
import { signValidatorChangeRegister } from '../src/core/consensus/validator-change.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { PRECISION } from '../src/core/constants.js';
import { getPolicy } from '../src/verification/policy.js';
import { SMALL_NETWORK_PARAMS } from '../src/node/solo-network.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import type { BuildGenesisSetResult } from '../src/node/genesis-init.js';
import {
  makeNetwork,
  openNode,
  buildPayload,
  applyPayload,
  commitOnAll,
  consensusState,
  doubleVote,
} from './helpers/lane-chain.js';
import { testVrfPublicKey } from './helpers/block-vrf.js';

type Draft = Omit<ParamChange, 'approvals'>;

interface DraftOptions {
  proposalId?: string;
  /** The value being replaced; defaults to the network's genesis value. */
  previousValue?: unknown;
  /** Defaults to block 1000. */
  expiresAtHeight?: number;
}

function draft(net: BuildGenesisSetResult, key: string, value: unknown, opts: DraftOptions = {}): Draft {
  return {
    proposalId: opts.proposalId ?? newProposalId(),
    key,
    value,
    previousValue: 'previousValue' in opts ? opts.previousValue : net.spec.protocolParams![key],
    expiresAtHeight: opts.expiresAtHeight ?? 1000,
  };
}

/** One validator's approval of `d`; `overrides` changes what is signed (to forge a wrong network, genesis, ...). */
function approve(
  net: BuildGenesisSetResult,
  ks: { accountId: string; account: { privateKey: string } },
  d: Draft,
  overrides: Partial<ParamApprovalInput> = {},
) {
  const input: ParamApprovalInput = {
    networkId: net.spec.networkId,
    genesisHash: genesisBlockHash(net.spec),
    ...d,
    ...overrides,
  };
  return { validatorAccountId: ks.accountId, signature: signParamApproval(input, ks.account.privateKey) };
}

function bundle(
  net: BuildGenesisSetResult,
  keystores: Array<{ accountId: string; account: { privateKey: string } }>,
  key: string,
  value: unknown,
  opts: DraftOptions = {},
): ParamChange {
  const d = draft(net, key, value, opts);
  return { ...d, approvals: keystores.map((ks) => approve(net, ks, d)) };
}

describe('protocol params from genesis', () => {
  it('two nodes on one genesis read identical params, and the params change the genesis hash', () => {
    const withParams = makeNetwork({ validators: 1, protocolParams: { 'mining.panel_size': 1, 'network.max_peers': 7 } });
    const a = openNode(withParams);
    const b = openNode(withParams);
    assert.equal(getParam(a, 'mining.panel_size'), 1);
    assert.equal(getParam(a, 'network.max_peers'), 7);
    assert.deepEqual(listEffectiveParams(a), listEffectiveParams(b));
    assert.deepEqual(consensusState(a), consensusState(b));
    // A key the genesis did not set is the default, written at genesis.
    assert.equal(getParam(a, 'court.jury_size'), 11);
    assert.equal(
      (a.prepare("SELECT updated_by, updated_at FROM protocol_params WHERE key = 'court.jury_size'").get() as {
        updated_by: string;
        updated_at: number;
      }).updated_by,
      'genesis',
    );
    // Genesis writes no change history: params start, they do not change.
    assert.equal(listParamChanges(a).length, 0);

    // The file lists every setting, not just the two it changed.
    assert.deepEqual(Object.keys(withParams.spec.protocolParams!).sort(), registeredParamKeys().sort());
    // Same accounts and keys, default params: a different network.
    const defaults: GenesisSpec = { ...withParams.spec, protocolParams: fullGenesisParams() };
    assert.notEqual(genesisSpecHash(defaults), genesisSpecHash(withParams.spec));
    assert.notEqual(genesisBlockHash(defaults), genesisBlockHash(withParams.spec));
    assert.equal(getBlock(a, 0)!.hash, genesisBlockHash(withParams.spec));
    assert.equal(getBlock(a, 0)!.hash, getBlock(b, 0)!.hash);

    // Key order in the file does not matter; values do, every one of them.
    const reversed = Object.fromEntries(Object.entries(withParams.spec.protocolParams!).reverse());
    const reordered: GenesisSpec = { ...withParams.spec, protocolParams: reversed };
    assert.equal(genesisSpecHash(reordered), genesisSpecHash(withParams.spec));
    const otherValue: GenesisSpec = {
      ...withParams.spec,
      protocolParams: { ...withParams.spec.protocolParams, 'network.max_peers': 8 },
    };
    assert.notEqual(genesisBlockHash(otherValue), genesisBlockHash(withParams.spec));
    // Even a setting both files leave at its default is in the hash: a build
    // whose default differs cannot share this genesis by accident.
    const otherDefault: GenesisSpec = {
      ...withParams.spec,
      protocolParams: { ...withParams.spec.protocolParams, 'court.jury_size': 13 },
    };
    assert.notEqual(genesisBlockHash(otherDefault), genesisBlockHash(withParams.spec));

    // Round trip through the file loader keeps them.
    const reloaded = validateGenesisSpec(JSON.parse(JSON.stringify(withParams.spec)));
    assert.deepEqual(reloaded.protocolParams, withParams.spec.protocolParams);
  });

  it('a node runs the values in the genesis file, even when its own built-in defaults differ', () => {
    const net = makeNetwork({ validators: 1 });
    const hash = genesisBlockHash(net.spec);
    const original = DEFAULT_PARAMS['court.jury_size'];
    // A different build of the node, with a different default.
    DEFAULT_PARAMS['court.jury_size'] = 13;
    try {
      const db = openNode(validateGenesisSpec(JSON.parse(JSON.stringify(net.spec))));
      assert.equal(getParam(db, 'court.jury_size'), 11, 'the file says 11');
      assert.equal(genesisBlockHash(net.spec), hash, 'and the genesis hash does not depend on the build');
    } finally {
      DEFAULT_PARAMS['court.jury_size'] = original;
    }
  });

  it('a genesis may start a bounded param outside its live-change range', () => {
    const net = makeNetwork({ validators: 1, protocolParams: { ...SMALL_NETWORK_PARAMS } });
    const db = openNode(net);
    assert.equal(getParam(db, 'mining.panel_size'), 1); // floor for live changes is 3
    assert.equal(getParam(db, 'court.jury_size'), 1); // floor for live changes is 7
  });

  it('refuses invalid starting params', () => {
    const base = makeNetwork({ validators: 1 }).spec;
    const full = base.protocolParams!;
    const refuse = (protocolParams: unknown, pattern: RegExp) =>
      assert.throws(() => validateGenesisSpec({ ...JSON.parse(JSON.stringify(base)), protocolParams }), pattern);
    refuse({ ...full, 'no.such.param': 1 }, /not a registered/i);
    refuse({ ...full, 'verification.total_max': 90 }, /constitutional/i);
    refuse({ ...full, 'mining.panel_size': 'three' }, /must be a (finite )?number/);
    refuse({ ...full, 'mining.panel_size': null }, /must be a (finite )?number/);
    refuse({ ...full, 'mining.panel_size': 2.5 }, /whole number/);
    refuse({ ...full, 'mining.panel_size': 16 }, /above the maximum/);
    refuse({ ...full, 'court.court_voting_days': 'seven' }, /type|number/i);
    refuse({ ...full, 'mining.verification_deadline_hours': -5 }, /below the minimum/);
    refuse({ ...full, verification_policy: {} }, /not a valid verification policy/);
    refuse(['mining.panel_size', 1], /must be an object/);
    // makeNetwork / buildGenesisSet refuses too, before a file is written.
    assert.throws(() => makeNetwork({ validators: 1, protocolParams: { 'no.such.param': 1 } }), /no\.such\.param/);
  });

  it('refuses a genesis file that does not list every setting (old files are not supported)', () => {
    const base = makeNetwork({ validators: 1 }).spec;
    const load = (protocolParams: unknown) => () => {
      const raw = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
      if (protocolParams === undefined) delete raw.protocolParams;
      else raw.protocolParams = protocolParams;
      return validateGenesisSpec(raw);
    };
    // No params at all: the old "all defaults" file.
    assert.throws(load(undefined), /no protocolParams.*older version/s);
    // Only the overrides: the old way of writing them.
    assert.throws(load({ 'mining.panel_size': 1 }), /does not list every protocol setting/);
    // Every key but one.
    const missingOne = { ...base.protocolParams };
    delete missingOne['court.jury_size'];
    assert.throws(load(missingOne), /missing: court\.jury_size/);
    // The full map loads, and comes back complete.
    const loaded = load(base.protocolParams)();
    assert.deepEqual(Object.keys(loaded.protocolParams!).sort(), registeredParamKeys().sort());
    // Constitutional settings may appear, but only at this build's value.
    assert.equal(loaded.protocolParams!['verification.total_max'], DEFAULT_PARAMS['verification.total_max']);
  });
});

describe('protocol param changes on-chain', () => {
  it('applies on every node when validators with more than 2/3 of stake approve', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const change = bundle(net, net.keystores.slice(0, 3), 'mining.panel_size', 5); // 3 of 4, 600 of 800
    assert.equal(paramChangeProblem(a, change), null);
    const payload = commitOnAll([a, b], { paramChanges: [change] });
    for (const db of [a, b]) {
      assert.equal(getParam(db, 'mining.panel_size'), 5);
      const [row] = listParamChanges(db, { key: 'mining.panel_size' });
      assert.equal(row.blockNumber, payload.number);
      assert.equal(row.proposalId, change.proposalId);
      assert.equal(row.updatedAt, payload.timestamp);
      assert.equal(row.oldValue, 3);
    }
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('does not apply at exactly 2/3 of stake, or below', () => {
    const net = makeNetwork({ validators: 3, stakes: [100, 100, 100] });
    const a = openNode(net);
    const b = openNode(net);
    const twoThirds = bundle(net, net.keystores.slice(0, 2), 'mining.panel_size', 5);
    assert.match(paramChangeProblem(a, twoThirds) ?? '', /two thirds/);
    commitOnAll([a, b], { paramChanges: [twoThirds] });
    assert.equal(getParam(a, 'mining.panel_size'), 3);
    assert.equal(getParam(b, 'mining.panel_size'), 3);
    assert.equal(listParamChanges(a).length, 0);
  });

  it('needs more than two thirds by count AND by stake', () => {
    // One heavy validator alone holds 1000 of 1300 stake (77%).
    const net = makeNetwork({ validators: 4, stakes: [1000, 100, 100, 100] });
    const db = openNode(net);
    const [heavy, l1, l2, l3] = net.keystores;
    // Stake alone used to be enough: one rich account decided.
    assert.match(
      paramChangeProblem(db, bundle(net, [heavy], 'mining.panel_size', 5)) ?? '',
      /1 of 4 validators; more than two thirds of the validators must approve/,
    );
    // Heads alone are not enough either: three of four, but 300 of 1300 stake.
    assert.match(paramChangeProblem(db, bundle(net, [l1, l2, l3], 'mining.panel_size', 5)) ?? '', /stake; more than two thirds/);
    // Both: three of four holding 1200 of 1300.
    assert.equal(paramChangeProblem(db, bundle(net, [heavy, l1, l2], 'mining.panel_size', 5)), null);
  });

  it('counts approvals against the set that signed the block, so a validator joining in that block cannot vote in it', () => {
    // The attack: a rich account registers a huge stake and approves the
    // change in the same block. Its registration applies first, so a check
    // against the live set saw it holding 10,000 of 10,800 stake.
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const rich = generateKeyPair();
    const richId = deriveAccountId(rich.publicKey);
    for (const db of [a, b]) {
      db.prepare(
        'INSERT INTO accounts (id, public_key, type, percent_human, joined_day, created_at, earned_balance) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(richId, rich.publicKey, 'individual', 100, 0, 0, (20_000n * PRECISION).toString());
    }
    const richKs = { accountId: richId, account: { privateKey: rich.privateKey } };
    const register = signValidatorChangeRegister({
      accountId: richId,
      nodePublicKey: generateNodeIdentity().publicKey,
      // Remembered: with this stake it proposes most of the blocks that follow.
      vrfPublicKey: testVrfPublicKey(richId),
      stake: (10_000n * PRECISION).toString(),
      timestamp: 1_790_000_010,
      accountPrivateKey: rich.privateKey,
    });
    const sameBlock = bundle(net, [richKs], 'mining.panel_size', 5);
    commitOnAll([a, b], { validatorChanges: [register], paramChanges: [sameBlock] }); // block 1
    for (const db of [a, b]) {
      assert.equal(new SqliteValidatorSet(db).findByAccountId(richId)?.isActive, true, 'the registration itself applied');
      assert.equal(getParam(db, 'mining.panel_size'), 3, 'its approval did not count in the block it joined');
      assert.equal(listParamChanges(db).length, 0);
    }
    // Next block it is a validator, but still one of five heads.
    const nextBlock = bundle(net, [richKs], 'mining.panel_size', 5);
    assert.match(paramChangeProblem(a, nextBlock) ?? '', /1 of 5 validators/);
    commitOnAll([a, b], { paramChanges: [nextBlock] }); // block 2
    assert.equal(getParam(a, 'mining.panel_size'), 3);
    // With three of the original four it is 4 of 5 by count and by stake: applies.
    const withOthers = bundle(net, [richKs, ...net.keystores.slice(0, 3)], 'mining.panel_size', 5);
    commitOnAll([a, b], { paramChanges: [withOthers] }); // block 3
    assert.equal(getParam(a, 'mining.panel_size'), 5);
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('seats bought in a block cannot outvote the set that signed it, even by head count', () => {
    // A one-validator network. Three new accounts register in one block and
    // approve in the same block: against the live set that is 3 of 4 heads
    // and nearly all the stake.
    const net = makeNetwork({ validators: 1 });
    const db = openNode(net);
    const seats = [0, 1, 2].map((i) => {
      const kp = generateKeyPair();
      const id = deriveAccountId(kp.publicKey);
      db.prepare(
        'INSERT INTO accounts (id, public_key, type, percent_human, joined_day, created_at, earned_balance) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(id, kp.publicKey, 'individual', 100, 0, 0, (20_000n * PRECISION).toString());
      const register = signValidatorChangeRegister({
        accountId: id,
        nodePublicKey: generateNodeIdentity().publicKey,
        vrfPublicKey: Ed25519VrfProvider.generateKeyPair().publicKey,
        stake: (10_000n * PRECISION).toString(),
        timestamp: 1_790_000_010 + i,
        accountPrivateKey: kp.privateKey,
      });
      return { ks: { accountId: id, account: { privateKey: kp.privateKey } }, register };
    });
    commitOnAll([db], {
      validatorChanges: seats.map((s) => s.register),
      paramChanges: [bundle(net, seats.map((s) => s.ks), 'mining.panel_size', 5)],
    });
    assert.equal(new SqliteValidatorSet(db).activeCount(), 4, 'the seats themselves were taken');
    assert.equal(getParam(db, 'mining.panel_size'), 3, 'but they could not vote in the block that seated them');
  });

  it('a validator that leaves in a block still counts in it; one removed earlier does not', () => {
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    const [v1, v2, v3, leaver] = net.keystores;
    commitOnAll([db]); // 1
    // Block 2 slashes and removes `leaver` (evidence runs before params), but
    // it signed block 2, so its approval in block 2 counts: 3 of 4.
    commitOnAll([db], {
      evidence: [doubleVote(leaver, 1)],
      paramChanges: [bundle(net, [v1, v2, leaver], 'mining.panel_size', 5)],
    });
    assert.equal(new SqliteValidatorSet(db).findByAccountId(leaver.accountId)?.isActive, false);
    assert.equal(getParam(db, 'mining.panel_size'), 5);
    // Block 3: the set is three, and the leaver is not in it.
    const late = bundle(net, [v1, v2, leaver], 'mining.panel_size', 7, { previousValue: 5 });
    assert.match(paramChangeProblem(db, late) ?? '', /not an active validator/);
    commitOnAll([db], { paramChanges: [late] });
    assert.equal(getParam(db, 'mining.panel_size'), 5);
    commitOnAll([db], { paramChanges: [bundle(net, [v1, v2, v3], 'mining.panel_size', 7, { previousValue: 5 })] });
    assert.equal(getParam(db, 'mining.panel_size'), 7);
  });

  it('refuses a duplicate signer, a non-validator signer and a bad signature', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const [v1, v2, v3] = net.keystores;

    // Duplicate: v1, v2, v2 would be 3 of 4 if counted twice.
    const dDup = draft(net, 'mining.panel_size', 5);
    const dup: ParamChange = { ...dDup, approvals: [approve(net, v1, dDup), approve(net, v2, dDup), approve(net, v2, dDup)] };
    assert.match(paramChangeProblem(a, dup) ?? '', /more than once/);

    // A funded account that is not a validator.
    const outsider = generateKeyPair();
    const outsiderId = deriveAccountId(outsider.publicKey);
    a.prepare(
      'INSERT INTO accounts (id, public_key, type, percent_human, joined_day, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(outsiderId, outsider.publicKey, 'individual', 100, 0, 0);
    b.prepare(
      'INSERT INTO accounts (id, public_key, type, percent_human, joined_day, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(outsiderId, outsider.publicKey, 'individual', 100, 0, 0);
    const dOut = draft(net, 'mining.panel_size', 5);
    const withOutsider: ParamChange = {
      ...dOut,
      approvals: [
        approve(net, v1, dOut),
        approve(net, v2, dOut),
        approve(net, v3, dOut),
        approve(net, { accountId: outsiderId, account: outsider }, dOut),
      ],
    };
    assert.match(paramChangeProblem(a, withOutsider) ?? '', /not an active validator/);

    // Three real approvals, one with a flipped bit.
    const badSig = bundle(net, [v1, v2, v3], 'mining.panel_size', 5);
    const s = badSig.approvals[2].signature;
    badSig.approvals[2].signature = s.slice(0, -1) + (s.endsWith('0') ? '1' : '0');
    assert.match(paramChangeProblem(a, badSig) ?? '', /does not verify/);

    // Signed for another network: same failure.
    const dNet = draft(net, 'mining.panel_size', 5);
    const otherNet: ParamChange = { ...dNet, approvals: [v1, v2, v3].map((ks) => approve(net, ks, dNet, { networkId: 'ae-other-net' })) };
    assert.match(paramChangeProblem(a, otherNet) ?? '', /does not verify/);

    // Signed for a different genesis that reuses this network id (a network
    // restarted from scratch under the same name): same failure.
    const restarted = makeNetwork({ validators: 4, protocolParams: { 'network.max_peers': 9 } });
    assert.equal(restarted.spec.networkId, net.spec.networkId);
    const dGen = draft(net, 'mining.panel_size', 5);
    const otherGenesis: ParamChange = {
      ...dGen,
      approvals: [v1, v2, v3].map((ks) => approve(net, ks, dGen, { genesisHash: genesisBlockHash(restarted.spec) })),
    };
    assert.match(paramChangeProblem(a, otherGenesis) ?? '', /does not verify/);

    // Signed over a different value or a different expiry than the bundle claims.
    const dVal = draft(net, 'mining.panel_size', 5);
    const swappedValue: ParamChange = { ...dVal, value: 6, approvals: [v1, v2, v3].map((ks) => approve(net, ks, dVal)) };
    assert.match(paramChangeProblem(a, swappedValue) ?? '', /does not verify/);
    const dExp = draft(net, 'mining.panel_size', 5);
    const stretched: ParamChange = {
      ...dExp,
      expiresAtHeight: dExp.expiresAtHeight + 1,
      approvals: [v1, v2, v3].map((ks) => approve(net, ks, dExp)),
    };
    assert.match(paramChangeProblem(a, stretched) ?? '', /does not verify/);

    // None of them change anything when a block carries them; every node agrees.
    commitOnAll([a, b], { paramChanges: [dup, withOutsider, badSig, otherNet, otherGenesis, swappedValue, stretched] });
    assert.equal(getParam(a, 'mining.panel_size'), 3);
    assert.equal(listParamChanges(a).length, 0);
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('refuses a value outside the governance bounds, and a constitutional key', () => {
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    const tooBig = bundle(net, net.keystores, 'mining.panel_size', 99);
    assert.match(paramChangeProblem(db, tooBig) ?? '', /above the maximum/);
    const constitutional = bundle(net, net.keystores, 'verification.total_max', 90);
    assert.match(paramChangeProblem(db, constitutional) ?? '', /constitutional/i);
    commitOnAll([db], { paramChanges: [tooBig, constitutional] });
    assert.equal(getParam(db, 'mining.panel_size'), 3);
    assert.equal(getParam(db, 'verification.total_max'), 100);
  });

  it('never applies one proposal id twice', () => {
    const net = makeNetwork({ validators: 2 });
    const a = openNode(net);
    const b = openNode(net);
    const first = bundle(net, net.keystores, 'mining.panel_size', 5);
    commitOnAll([a, b], { paramChanges: [first] });
    assert.equal(getParam(a, 'mining.panel_size'), 5);

    // Someone changes it again under a new proposal...
    commitOnAll([a, b], { paramChanges: [bundle(net, net.keystores, 'mining.panel_size', 7, { previousValue: 5 })] });
    assert.equal(getParam(a, 'mining.panel_size'), 7);

    // ...and an old, fully signed bundle is replayed to set it back. Skipped.
    assert.match(paramChangeProblem(a, first) ?? "", /already been applied/);
    commitOnAll([a, b], { paramChanges: [first] });
    assert.equal(getParam(a, 'mining.panel_size'), 7);
    // A fresh signature set over the old id does not help either.
    const reused = bundle(net, net.keystores, 'mining.panel_size', 3, { proposalId: first.proposalId, previousValue: 7 });
    commitOnAll([a, b], { paramChanges: [reused] });
    assert.equal(getParam(a, 'mining.panel_size'), 7);
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('a stale approval cannot undo a newer decision', () => {
    // Two bundles collected against the same starting value. Once one
    // applies, the other was approved against a value that is gone.
    const net = makeNetwork({ validators: 2 });
    const a = openNode(net);
    const b = openNode(net);
    const toFive = bundle(net, net.keystores, 'mining.panel_size', 5);
    const toSeven = bundle(net, net.keystores, 'mining.panel_size', 7);
    // Even in the same block: the first applies, the second is stale by then.
    commitOnAll([a, b], { paramChanges: [toFive, toSeven] });
    assert.equal(getParam(a, 'mining.panel_size'), 5);
    assert.match(paramChangeProblem(a, toSeven) ?? '', /now 5, not the 3 these approvals were made against/);
    commitOnAll([a, b], { paramChanges: [toSeven] });
    assert.equal(getParam(a, 'mining.panel_size'), 5);
    assert.equal(listParamChanges(a).length, 1);
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('an approval expires, and cannot be signed to last more than the maximum lifetime', () => {
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    commitOnAll([db]); // 1
    commitOnAll([db]); // 2
    // Valid through block 3, so it applies in block 3...
    const lastChance = bundle(net, net.keystores, 'mining.panel_size', 5, { expiresAtHeight: 3 });
    assert.equal(paramChangeProblem(db, lastChance), null);
    // ...but one valid only through block 2 is refused for block 3, and a
    // block that carries it anyway skips it.
    const expired = bundle(net, net.keystores, 'network.max_peers', 9, { expiresAtHeight: 2 });
    assert.match(paramChangeProblem(db, expired) ?? '', /expired at block 2 \(now block 3\)/);
    // "Never expires" cannot be signed either.
    const forever = bundle(net, net.keystores, 'court.jury_size', 9, { expiresAtHeight: 3 + MAX_PARAM_APPROVAL_LIFETIME_BLOCKS + 1 });
    assert.match(paramChangeProblem(db, forever) ?? '', /approvals must expire sooner/);
    const longest = bundle(net, net.keystores, 'court.jury_size', 9, { expiresAtHeight: 3 + MAX_PARAM_APPROVAL_LIFETIME_BLOCKS });
    assert.equal(paramChangeProblem(db, longest), null);

    commitOnAll([db], { paramChanges: [lastChance, expired, forever] }); // 3
    assert.equal(getParam(db, 'mining.panel_size'), 5);
    assert.equal(getParam(db, 'network.max_peers'), DEFAULT_PARAMS['network.max_peers']);
    assert.equal(getParam(db, 'court.jury_size'), 11);

    // The local queue drops a change once it can no longer apply.
    const soon = bundle(net, net.keystores, 'court.jury_size', 9, { expiresAtHeight: 4 });
    assert.equal(enqueueParamChange(db, soon), true);
    assert.deepEqual(drainParamChanges(db).map((c) => c.proposalId), [soon.proposalId]);
    commitOnAll([db]); // 4: not carried
    assert.deepEqual(drainParamChanges(db), [], 'expired, so dropped from the queue');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM pending_param_changes').get() as { n: number }).n, 0);
  });

  it('approvals verify only for exactly what was signed', () => {
    const net = makeNetwork({ validators: 1 });
    const [ks] = net.keystores;
    const input: ParamApprovalInput = {
      networkId: net.spec.networkId,
      genesisHash: genesisBlockHash(net.spec),
      ...draft(net, 'mining.panel_size', 5),
    };
    const sig = signParamApproval(input, ks.account.privateKey);
    assert.equal(verifyParamApproval(input, sig, ks.account.publicKey), true);
    for (const change of [
      { networkId: 'ae-other-net' },
      { genesisHash: 'ab'.repeat(32) },
      { proposalId: newProposalId() },
      { key: 'court.jury_size' },
      { value: 6 },
      { previousValue: 4 },
      { previousValue: null },
      { expiresAtHeight: input.expiresAtHeight + 1 },
    ] as Array<Partial<ParamApprovalInput>>) {
      assert.equal(verifyParamApproval({ ...input, ...change }, sig, ks.account.publicKey), false, JSON.stringify(change));
    }
    // Malformed fields never verify.
    assert.equal(verifyParamApproval({ ...input, genesisHash: 'not-hex' }, sig, ks.account.publicKey), false);
    assert.equal(verifyParamApproval({ ...input, expiresAtHeight: 0 }, sig, ks.account.publicKey), false);
  });

  it('a malformed bundle makes the block invalid, and the lane is part of the block hash', () => {
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    const good = bundle(net, net.keystores, 'mining.panel_size', 5);

    const extraField = buildPayload(db, { paramChanges: [{ ...good, note: 'hi' } as unknown as ParamChange] });
    assert.throws(() => applyPayload(db, extraField), /paramChanges\[0\]/);
    const badId = buildPayload(db, { paramChanges: [{ ...good, proposalId: 'XYZ' }] });
    assert.throws(() => applyPayload(db, badId), /paramChanges\[0\]/);
    const repeated = buildPayload(db, { paramChanges: [good, good] });
    assert.throws(() => applyPayload(db, repeated), /repeats proposal/);
    // A change without the value it replaces, or without an expiry, is
    // refused by shape before anything is hashed.
    const noPrevious = { ...good } as Partial<ParamChange>;
    delete noPrevious.previousValue;
    const shipped = buildPayload(db, { paramChanges: [good] });
    assert.throws(() => applyPayload(db, { ...shipped, paramChanges: [noPrevious as ParamChange] }), /paramChanges\[0\].*previousValue/);
    assert.throws(() => applyPayload(db, { ...shipped, paramChanges: [{ ...good, expiresAtHeight: 0 }] }), /paramChanges\[0\].*expiresAtHeight/);

    // Dropping the lane from a block that committed to it breaks the hash.
    const real = buildPayload(db, { paramChanges: [good] });
    const stripped = { ...real };
    delete stripped.paramChanges;
    assert.throws(() => applyPayload(db, stripped), /hash mismatch/i);
    applyPayload(db, real);
    assert.equal(getParam(db, 'mining.panel_size'), 5);
  });

  it('a rolled-back block leaves no changed value visible', () => {
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    const payload = buildPayload(db, { paramChanges: [bundle(net, net.keystores, 'mining.panel_size', 5)] });
    assert.throws(() => applyPayload(db, payload, { failAfter: true }), /simulated failure/);
    assert.equal(getParam(db, 'mining.panel_size'), 3);
    assert.equal(listParamChanges(db).length, 0);
    // And the same block applies cleanly afterwards.
    applyPayload(db, payload);
    assert.equal(getParam(db, 'mining.panel_size'), 5);
  });

  it('two databases in one process never see each other\'s values', () => {
    const a = openNode(makeNetwork({ validators: 1, protocolParams: { 'mining.panel_size': 1 } }));
    const b = openNode(makeNetwork({ validators: 1, protocolParams: { 'mining.panel_size': 5 } }));
    assert.equal(getParam(a, 'mining.panel_size'), 1);
    assert.equal(getParam(b, 'mining.panel_size'), 5);
    setParam(a, 'mining.panel_size', 7);
    assert.equal(getParam(b, 'mining.panel_size'), 5);
  });

  it('the local queue keeps one entry per proposal', () => {
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    const change = bundle(net, net.keystores, 'mining.panel_size', 5);
    assert.equal(enqueueParamChange(db, change), true);
    assert.equal(enqueueParamChange(db, change), false);
    assert.deepEqual(drainParamChanges(db), [change]);
  });
});

describe('nothing writes params on the side', () => {
  it('getPolicy reads the default without writing it', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    const policy = getPolicy(db);
    assert.ok(Array.isArray(policy.evidenceTypes));
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM protocol_params').get() as { n: number }).n, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM protocol_param_changes').get() as { n: number }).n, 0);
  });

  it('the seed script writes no params: its small-network values come from genesis', () => {
    const src = readFileSync(new URL('../src/scripts/seed-test.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /setParam|seedParams/);

    const dir = mkdtempSync(join(tmpdir(), 'ae-seed-'));
    try {
      const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/seed-test.ts'], {
        cwd: new URL('..', import.meta.url),
        env: { ...process.env, AE_SEED_DATA_DIR: dir },
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      const db = new DatabaseSync(join(dir, 'ae-node.db'));
      try {
        assert.equal((db.prepare('SELECT COUNT(*) AS n FROM protocol_param_changes').get() as { n: number }).n, 0);
        const notGenesis = db.prepare("SELECT key FROM protocol_params WHERE updated_by IS NOT 'genesis'").all();
        assert.deepEqual(notGenesis, []);
        assert.equal(getParam(db, 'mining.panel_size'), 1);
        assert.equal(getParam(db, 'court.jury_size'), 1);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('governance API and operator tools', () => {
  function request(
    app: ReturnType<typeof createApp>,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: any }> {
    return new Promise((resolve, reject) => {
      const server = http.createServer(app);
      server.listen(0, () => {
        const port = (server.address() as { port: number }).port;
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request(
          { host: '127.0.0.1', port, path, method, headers: payload ? { 'content-type': 'application/json' } : {} },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => {
              server.close();
              resolve({ status: res.statusCode!, data: JSON.parse(data) });
            });
          },
        );
        req.on('error', (e) => {
          server.close();
          reject(e);
        });
        if (payload) req.write(payload);
        req.end();
      });
    });
  }

  it('accepts an approved bundle (queues and gossips it) and refuses one short of 2/3', async () => {
    resetRateLimits();
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    const gossiped: ParamChange[] = [];
    const app = createApp(db, { paramChangeBroadcaster: (c) => gossiped.push(c) });

    const short = bundle(net, net.keystores.slice(0, 2), 'mining.panel_size', 5);
    const refused = await request(app, 'POST', '/api/v1/governance/param-changes', { change: short });
    assert.equal(refused.status, 400);
    assert.match(refused.data.error.message, /two thirds/);
    assert.equal(gossiped.length, 0);

    const enough = bundle(net, net.keystores.slice(0, 3), 'mining.panel_size', 5);
    const ok = await request(app, 'POST', '/api/v1/governance/param-changes', { change: enough });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.data.status, 'pending');
    assert.equal(gossiped.length, 1);
    const again = await request(app, 'POST', '/api/v1/governance/param-changes', enough);
    assert.equal(again.data.data.status, 'already_queued');
    assert.equal(gossiped.length, 1);

    const pending = await request(app, 'GET', '/api/v1/governance/param-changes/pending');
    assert.equal(pending.data.data.pending.length, 1);

    // Commit it, then read it back with its history.
    commitOnAll([db], { paramChanges: drainParamChanges(db) });
    const params = await request(app, 'GET', '/api/v1/governance/params');
    const panel = params.data.data.params.find((p: { key: string }) => p.key === 'mining.panel_size');
    assert.equal(panel.value, 5);
    assert.equal(panel.source, 'chain');
    assert.equal(panel.low, 3);
    // And what a signer needs to build the next approval.
    assert.deepEqual(params.data.data.chain, {
      networkId: net.spec.networkId,
      genesisHash: genesisBlockHash(net.spec),
      headHeight: 1,
      nextHeight: 2,
      maxApprovalLifetimeBlocks: MAX_PARAM_APPROVAL_LIFETIME_BLOCKS,
    });
    const history = await request(app, 'GET', '/api/v1/governance/params/history?key=mining.panel_size');
    assert.equal(history.data.data.changes[0].proposalId, enough.proposalId);
    assert.equal(history.data.data.changes[0].blockNumber, 1);
  });

  it('param:approve and param:bundle produce a bundle the chain accepts', async () => {
    resetRateLimits();
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    const dir = mkdtempSync(join(tmpdir(), 'ae-param-cli-'));
    const cwd = new URL('..', import.meta.url);
    // Async, so this process can serve the node API the first call reads.
    const tsx = async (args: string[]) => {
      try {
        const r = await promisify(execFile)(process.execPath, ['--import', 'tsx', ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
        return { status: 0, stdout: r.stdout, stderr: r.stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { status: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      }
    };
    const server = http.createServer(createApp(db));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const node = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      commitOnAll([db]); // head = 1
      const genesis = join(dir, 'genesis.json');
      writeFileSync(genesis, JSON.stringify(net.spec));
      const ksPaths = net.keystores.map((ks, i) => {
        const ksPath = join(dir, `ks-${i}.json`);
        writeFileSync(ksPath, JSON.stringify(ks));
        return ksPath;
      });

      // The first validator starts the proposal, reading the current value
      // and the height from the node.
      const first = join(dir, 'approval-0.json');
      let r = await tsx([
        'src/scripts/param-approve.ts',
        '--keystore', ksPaths[0],
        '--genesis', genesis,
        '--key', 'mining.panel_size',
        '--value', '5',
        '--node', node,
        '--valid-for-blocks', '100',
        '--out', first,
      ]);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      const started = JSON.parse(readFileSync(first, 'utf8'));
      assert.equal(started.networkId, net.spec.networkId);
      assert.equal(started.genesisHash, genesisBlockHash(net.spec));
      assert.equal(started.previousValue, 3);
      assert.equal(started.expiresAtHeight, 101);

      // The second co-signs exactly that change.
      const second = join(dir, 'approval-1.json');
      r = await tsx(['src/scripts/param-approve.ts', '--keystore', ksPaths[1], '--genesis', genesis, '--from', first, '--out', second]);
      assert.equal(r.status, 0, r.stderr || r.stdout);

      // Co-signing with another network's genesis file is refused.
      const otherGenesis = join(dir, 'other-genesis.json');
      writeFileSync(otherGenesis, JSON.stringify(makeNetwork({ validators: 1, networkId: 'ae-other-net' }).spec));
      r = await tsx(['src/scripts/param-approve.ts', '--keystore', ksPaths[1], '--genesis', otherGenesis, '--from', first]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Not signing/);

      // Without a node: the current value and the expiry are given by hand.
      const manual = join(dir, 'approval-manual.json');
      r = await tsx([
        'src/scripts/param-approve.ts', '--keystore', ksPaths[0], '--genesis', genesis,
        '--key', 'network.max_peers', '--value', '9', '--previous-value', String(DEFAULT_PARAMS['network.max_peers']),
        '--expires-at-height', '50', '--out', manual,
      ]);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      assert.equal(JSON.parse(readFileSync(manual, 'utf8')).expiresAtHeight, 50);

      // Bundling approvals of different changes is refused.
      r = await tsx(['src/scripts/param-bundle.ts', '--out', join(dir, 'mixed.json'), first, manual]);
      assert.notEqual(r.status, 0);

      const bundlePath = join(dir, 'bundle.json');
      r = await tsx(['src/scripts/param-bundle.ts', '--out', bundlePath, first, second]);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      const made = JSON.parse(readFileSync(bundlePath, 'utf8')) as ParamChange;
      assert.equal(made.approvals.length, 2);
      assert.equal(paramChangeProblem(db, made), null);
      commitOnAll([db], { paramChanges: [made] });
      assert.equal(getParam(db, 'mining.panel_size'), 5);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('schema v25 migration', () => {
  it('adds the new lanes, history columns, queues and jail to a v24 database', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    // Turn it back into a v24 database: rebuild the two altered tables
    // without their new columns, drop the new tables.
    const without = (t: string, drop: string[]) => {
      const keep = (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>)
        .map((c) => c.name)
        .filter((c) => !drop.includes(c));
      db.exec(`CREATE TABLE ${t}_v24 AS SELECT ${keep.join(', ')} FROM ${t}; DROP TABLE ${t}; ALTER TABLE ${t}_v24 RENAME TO ${t};`);
    };
    db.exec(`
      DROP INDEX idx_param_changes_proposal;
      DROP INDEX idx_pending_evidence_height;
      DROP TABLE pending_param_changes;
      DROP TABLE pending_evidence;
      DROP TABLE applied_evidence;
      DROP TABLE validator_jail;
      DROP TABLE validator_unbonding;
    `);
    without('blocks', ['evidence', 'param_changes']);
    without('protocol_param_changes', ['block_number', 'proposal_id']);
    db.exec('UPDATE schema_version SET version = 24');
    assert.ok(!(db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>).some((c) => c.name === 'evidence'));
    initializeSchema(db);
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols('blocks').includes('evidence') && cols('blocks').includes('param_changes'));
    assert.ok(cols('protocol_param_changes').includes('block_number') && cols('protocol_param_changes').includes('proposal_id'));
    for (const t of ['pending_param_changes', 'pending_evidence', 'applied_evidence', 'validator_jail']) {
      assert.ok(cols(t).length > 0, `${t} exists`);
    }
    assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION);
  });
});

describe('schema v27 migration', () => {
  it('adds the unbonding table to a v26 database', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    db.exec('DROP TABLE validator_unbonding; UPDATE schema_version SET version = 26');
    initializeSchema(db);
    const cols = (db.prepare('PRAGMA table_info(validator_unbonding)').all() as Array<{ name: string }>).map((c) => c.name);
    // bonded_height comes with the v31 migration (the seat's start, for the slash).
    assert.deepEqual(cols.sort(), ['account_id', 'amount', 'bonded_height', 'reason', 'started_height']);
    assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION);
  });
});
