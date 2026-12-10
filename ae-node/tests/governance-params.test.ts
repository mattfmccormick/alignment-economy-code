// Protocol settings as chain state.
//
//   - A network's starting params come from its genesis file, are identical on
//     every node, and are part of the genesis hash.
//   - Bad starting params are refused when the file is loaded.
//   - Later changes ride a block with approvals from validators holding more
//     than 2/3 of active stake; every way of falling short is skipped the same
//     on every node, and malformed bundles make the block invalid.
//   - A rolled-back block leaves no changed value visible (no stale cache).
//   - The seed script and getPolicy write no params.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

import { initializeSchema, SCHEMA_VERSION } from '../src/db/schema.js';
import { getParam, listParamChanges, listEffectiveParams, setParam } from '../src/config/params.js';
import {
  genesisBlockHash,
  genesisSpecHash,
  validateGenesisSpec,
  type GenesisSpec,
} from '../src/node/genesis-config.js';
import { getBlock } from '../src/core/block.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import {
  newProposalId,
  signParamApproval,
  paramChangeProblem,
  enqueueParamChange,
  drainParamChanges,
  type ParamChange,
} from '../src/core/consensus/param-change.js';
import { getPolicy } from '../src/verification/policy.js';
import { SMALL_NETWORK_PARAMS } from '../src/node/solo-network.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import type { ValidatorKeystore } from '../src/node/genesis-init.js';
import {
  makeNetwork,
  openNode,
  buildPayload,
  applyPayload,
  commitOnAll,
  consensusState,
} from './helpers/lane-chain.js';

const NETWORK = 'ae-test-lanes';

function approve(
  ks: { accountId: string; account: { privateKey: string } },
  proposalId: string,
  key: string,
  value: unknown,
  networkId = NETWORK,
) {
  return {
    validatorAccountId: ks.accountId,
    signature: signParamApproval({ networkId, proposalId, key, value }, ks.account.privateKey),
  };
}

function bundle(keystores: ValidatorKeystore[], key: string, value: unknown, proposalId = newProposalId()): ParamChange {
  return { proposalId, key, value, approvals: keystores.map((ks) => approve(ks, proposalId, key, value)) };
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

    // Same accounts and keys, no params: a different network.
    const without: GenesisSpec = { ...withParams.spec };
    delete without.protocolParams;
    assert.notEqual(genesisSpecHash(without), genesisSpecHash(withParams.spec));
    assert.notEqual(genesisBlockHash(without), genesisBlockHash(withParams.spec));
    assert.equal(getBlock(a, 0)!.hash, genesisBlockHash(withParams.spec));
    assert.equal(getBlock(a, 0)!.hash, getBlock(b, 0)!.hash);

    // Key order in the file does not matter; values do.
    const reordered: GenesisSpec = { ...withParams.spec, protocolParams: { 'network.max_peers': 7, 'mining.panel_size': 1 } };
    assert.equal(genesisSpecHash(reordered), genesisSpecHash(withParams.spec));
    const otherValue: GenesisSpec = { ...withParams.spec, protocolParams: { 'network.max_peers': 8, 'mining.panel_size': 1 } };
    assert.notEqual(genesisBlockHash(otherValue), genesisBlockHash(withParams.spec));

    // Round trip through the file loader keeps them.
    const reloaded = validateGenesisSpec(JSON.parse(JSON.stringify(withParams.spec)));
    assert.deepEqual(reloaded.protocolParams, withParams.spec.protocolParams);
  });

  it('a genesis may start a bounded param outside its live-change range', () => {
    const net = makeNetwork({ validators: 1, protocolParams: { ...SMALL_NETWORK_PARAMS } });
    const db = openNode(net);
    assert.equal(getParam(db, 'mining.panel_size'), 1); // floor for live changes is 3
    assert.equal(getParam(db, 'court.jury_size'), 1); // floor for live changes is 7
  });

  it('refuses invalid starting params', () => {
    const base = makeNetwork({ validators: 1 }).spec;
    const refuse = (protocolParams: unknown, pattern: RegExp) =>
      assert.throws(() => validateGenesisSpec({ ...JSON.parse(JSON.stringify(base)), protocolParams }), pattern);
    refuse({ 'no.such.param': 1 }, /not a registered/i);
    refuse({ 'verification.total_max': 90 }, /constitutional/i);
    refuse({ 'mining.panel_size': 'three' }, /must be a (finite )?number/);
    refuse({ 'mining.panel_size': null }, /must be a (finite )?number/);
    refuse({ 'court.court_voting_days': 'seven' }, /type|number/i);
    refuse(['mining.panel_size', 1], /must be an object/);
    // makeNetwork / buildGenesisSet refuses too, before a file is written.
    assert.throws(() => makeNetwork({ validators: 1, protocolParams: { 'no.such.param': 1 } }), /no\.such\.param/);
  });
});

describe('protocol param changes on-chain', () => {
  it('applies on every node when validators with more than 2/3 of stake approve', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const change = bundle(net.keystores.slice(0, 3), 'mining.panel_size', 5); // 600 of 800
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
    const twoThirds = bundle(net.keystores.slice(0, 2), 'mining.panel_size', 5);
    assert.match(paramChangeProblem(a, twoThirds) ?? '', /two thirds/);
    commitOnAll([a, b], { paramChanges: [twoThirds] });
    assert.equal(getParam(a, 'mining.panel_size'), 3);
    assert.equal(getParam(b, 'mining.panel_size'), 3);
    assert.equal(listParamChanges(a).length, 0);
  });

  it('counts stake, not heads', () => {
    // One heavy validator alone outweighs the other three together.
    const net = makeNetwork({ validators: 4, stakes: [1000, 100, 100, 100] });
    const db = openNode(net);
    assert.equal(paramChangeProblem(db, bundle([net.keystores[0]], 'mining.panel_size', 5)), null);
    assert.match(paramChangeProblem(db, bundle(net.keystores.slice(1), 'mining.panel_size', 5)) ?? '', /two thirds/);
  });

  it('refuses a duplicate signer, a non-validator signer and a bad signature', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const [v1, v2, v3] = net.keystores;

    // Duplicate: v1, v2, v2 would be 600 of 800 if counted twice.
    const pidDup = newProposalId();
    const dup: ParamChange = {
      proposalId: pidDup,
      key: 'mining.panel_size',
      value: 5,
      approvals: [approve(v1, pidDup, 'mining.panel_size', 5), approve(v2, pidDup, 'mining.panel_size', 5), approve(v2, pidDup, 'mining.panel_size', 5)],
    };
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
    const pidOut = newProposalId();
    const withOutsider: ParamChange = {
      proposalId: pidOut,
      key: 'mining.panel_size',
      value: 5,
      approvals: [
        approve(v1, pidOut, 'mining.panel_size', 5),
        approve(v2, pidOut, 'mining.panel_size', 5),
        approve(v3, pidOut, 'mining.panel_size', 5),
        approve({ accountId: outsiderId, account: outsider }, pidOut, 'mining.panel_size', 5),
      ],
    };
    assert.match(paramChangeProblem(a, withOutsider) ?? '', /not an active validator/);

    // Three real approvals, one with a flipped bit.
    const badSig = bundle([v1, v2, v3], 'mining.panel_size', 5);
    const s = badSig.approvals[2].signature;
    badSig.approvals[2].signature = s.slice(0, -1) + (s.endsWith('0') ? '1' : '0');
    assert.match(paramChangeProblem(a, badSig) ?? '', /does not verify/);

    // Signed for another network: same failure.
    const pidNet = newProposalId();
    const otherNet: ParamChange = {
      proposalId: pidNet,
      key: 'mining.panel_size',
      value: 5,
      approvals: [v1, v2, v3].map((ks) => approve(ks, pidNet, 'mining.panel_size', 5, 'ae-other-net')),
    };
    assert.match(paramChangeProblem(a, otherNet) ?? '', /does not verify/);

    // None of them change anything when a block carries them; every node agrees.
    commitOnAll([a, b], { paramChanges: [dup, withOutsider, badSig, otherNet] });
    assert.equal(getParam(a, 'mining.panel_size'), 3);
    assert.equal(listParamChanges(a).length, 0);
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('refuses a value outside the governance bounds, and a constitutional key', () => {
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    const tooBig = bundle(net.keystores, 'mining.panel_size', 99);
    assert.match(paramChangeProblem(db, tooBig) ?? '', /above the maximum/);
    const constitutional = bundle(net.keystores, 'verification.total_max', 90);
    assert.match(paramChangeProblem(db, constitutional) ?? '', /constitutional/i);
    commitOnAll([db], { paramChanges: [tooBig, constitutional] });
    assert.equal(getParam(db, 'mining.panel_size'), 3);
    assert.equal(getParam(db, 'verification.total_max'), 100);
  });

  it('never applies one proposal id twice', () => {
    const net = makeNetwork({ validators: 2 });
    const a = openNode(net);
    const b = openNode(net);
    const first = bundle(net.keystores, 'mining.panel_size', 5);
    commitOnAll([a, b], { paramChanges: [first] });
    assert.equal(getParam(a, 'mining.panel_size'), 5);

    // Someone changes it again under a new proposal...
    commitOnAll([a, b], { paramChanges: [bundle(net.keystores, 'mining.panel_size', 7)] });
    assert.equal(getParam(a, 'mining.panel_size'), 7);

    // ...and an old, fully signed bundle is replayed to set it back. Skipped.
    assert.match(paramChangeProblem(a, first) ?? "", /already been applied/);
    commitOnAll([a, b], { paramChanges: [first] });
    assert.equal(getParam(a, 'mining.panel_size'), 7);
    // A fresh signature set over the old id does not help either.
    const reused = bundle(net.keystores, 'mining.panel_size', 3, first.proposalId);
    commitOnAll([a, b], { paramChanges: [reused] });
    assert.equal(getParam(a, 'mining.panel_size'), 7);
    assert.deepEqual(consensusState(a), consensusState(b));
  });

  it('a malformed bundle makes the block invalid, and the lane is part of the block hash', () => {
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    const good = bundle(net.keystores, 'mining.panel_size', 5);

    const extraField = buildPayload(db, { paramChanges: [{ ...good, note: 'hi' } as unknown as ParamChange] });
    assert.throws(() => applyPayload(db, extraField), /paramChanges\[0\]/);
    const badId = buildPayload(db, { paramChanges: [{ ...good, proposalId: 'XYZ' }] });
    assert.throws(() => applyPayload(db, badId), /paramChanges\[0\]/);
    const repeated = buildPayload(db, { paramChanges: [good, good] });
    assert.throws(() => applyPayload(db, repeated), /repeats proposal/);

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
    const payload = buildPayload(db, { paramChanges: [bundle(net.keystores, 'mining.panel_size', 5)] });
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
    const change = bundle(net.keystores, 'mining.panel_size', 5);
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

    const short = bundle(net.keystores.slice(0, 2), 'mining.panel_size', 5);
    const refused = await request(app, 'POST', '/api/v1/governance/param-changes', { change: short });
    assert.equal(refused.status, 400);
    assert.match(refused.data.error.message, /two thirds/);
    assert.equal(gossiped.length, 0);

    const enough = bundle(net.keystores.slice(0, 3), 'mining.panel_size', 5);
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
    const history = await request(app, 'GET', '/api/v1/governance/params/history?key=mining.panel_size');
    assert.equal(history.data.data.changes[0].proposalId, enough.proposalId);
    assert.equal(history.data.data.changes[0].blockNumber, 1);
  });

  it('param:approve and param:bundle produce a bundle the chain accepts', () => {
    const net = makeNetwork({ validators: 2 });
    const db = openNode(net);
    const dir = mkdtempSync(join(tmpdir(), 'ae-param-cli-'));
    const cwd = new URL('..', import.meta.url);
    const tsx = (args: string[]) =>
      spawnSync(process.execPath, ['--import', 'tsx', ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
    try {
      const genesis = join(dir, 'genesis.json');
      writeFileSync(genesis, JSON.stringify(net.spec));
      const files: string[] = [];
      let proposalId: string | undefined;
      net.keystores.forEach((ks, i) => {
        const ksPath = join(dir, `ks-${i}.json`);
        writeFileSync(ksPath, JSON.stringify(ks));
        const out = join(dir, `approval-${i}.json`);
        const r = tsx([
          'src/scripts/param-approve.ts',
          '--keystore', ksPath,
          '--genesis', genesis,
          '--key', 'mining.panel_size',
          '--value', '5',
          '--out', out,
          ...(proposalId ? ['--proposal-id', proposalId] : []),
        ]);
        assert.equal(r.status, 0, r.stderr || r.stdout);
        proposalId ??= JSON.parse(readFileSync(out, 'utf8')).proposalId;
        files.push(out);
      });
      const bundlePath = join(dir, 'bundle.json');
      const r = tsx(['src/scripts/param-bundle.ts', '--out', bundlePath, ...files]);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      const made = JSON.parse(readFileSync(bundlePath, 'utf8')) as ParamChange;
      assert.equal(made.approvals.length, 2);
      assert.equal(paramChangeProblem(db, made), null);
      commitOnAll([db], { paramChanges: [made] });
      assert.equal(getParam(db, 'mining.panel_size'), 5);
    } finally {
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
