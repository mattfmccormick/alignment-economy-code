// The gate test for the on-chain court: one full case, including an appeal, on
// three real validators (AENodeRunner over WebSockets), across a day boundary.
//
// Every write goes through the court API as a signed operation, posted to
// different nodes so gossip carries it; each node checks it on arrival and
// again when a block applies it. The case stays open through the day boundary
// (expire, rebase, mint), so the rebase rescales its locked stakes. At the end
// all three nodes must hold identical court tables and balances.
//
// Story: alice (a miner) challenges bob. Bob demands a trial. The first jury
// commits sealed votes before the boundary and reveals after it: bob is human.
// Alice appeals with a fresh stake; a new jury with no overlap finds bob not
// human, and the case settles once.
//
// The chain runs rules 2026-12-21.2 while the case is filed, then switches to
// proof of human (2026-12-23.1) before the trial, as the live network's open
// cases do: a case filed before the switch finishes under the old court.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';

import { AENodeRunner } from '../src/node/runner.js';
import { LATEST_RULES_UPGRADE, upgradeActive } from '../src/core/rules-upgrade.js';
import { buildGenesisSet, writeGenesisSet } from '../src/node/genesis-init.js';
import { getLatestBlock } from '../src/core/block.js';
import { getCycleState, nextCycleAtUtc } from '../src/core/day-cycle.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { PRECISION } from '../src/core/constants.js';
import { signMinerRegister } from '../src/mining/miner-operation.js';
import { derivePanelId, signPanelCreate, signPanelScore } from '../src/verification/panel-operation.js';
import {
  chainBinding,
  signCourtOperation,
  type ChainBinding,
  type CourtOperation,
  type JuryVote,
  type UnsignedCourtOperation,
} from '../src/court/court-operation.js';
import { computeVoteCommitment, deriveVoteSalt } from '../src/court/vote-commitment.js';
import { COURT_CONSENSUS_TABLES } from '../src/court/tables.js';
import type { AENodeConfig } from '../src/node/config.js';
import { signedBody } from './helpers/auth.js';

const NETWORK = 'ae-court-e2e';
const realDateNow = Date.now;

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(what: string, cond: () => boolean, ms = 90_000): Promise<void> {
  const deadline = realDateNow() + ms;
  while (realDateNow() < deadline) {
    if (cond()) return;
    await wait(200);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function httpJson(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      `http://127.0.0.1:${port}${path}`,
      { method, headers: text ? { 'Content-Type': 'application/json' } : {} },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode!, data });
          }
        });
      },
    );
    req.on('error', reject);
    if (text) req.write(text);
    req.end();
  });
}

interface Person {
  name: string;
  accountId: string;
  privateKey: string;
}

type CourtFields = UnsignedCourtOperation extends infer T ? (T extends unknown ? Omit<T, 'accountId' | 'timestamp'> : never) : never;

describe('the on-chain court on three validators', () => {
  const tempDirs: string[] = [];
  let runners: AENodeRunner[] = [];

  afterEach(async () => {
    for (const r of runners) {
      try {
        r.stop();
      } catch {
        /* already stopped */
      }
    }
    runners = [];
    Date.now = realDateNow;
    await wait(50);
    for (const d of tempDirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
    tempDirs.length = 0;
  });

  it('runs a case with an appeal across a day boundary, and every node holds the same court', async () => {
    resetRateLimits();
    // Start two minutes before the next day boundary, shared by every runner.
    const boundarySec = nextCycleAtUtc(realDateNow() + 150_000);
    const offset = (boundarySec - 120) * 1000 - realDateNow();
    Date.now = () => realDateNow() + offset;

    const set = buildGenesisSet({
      networkId: NETWORK,
      validatorCount: 3,
      names: ['validator-1', 'validator-2', 'validator-3'],
      initialEarnedDisplay: 5000,
      protocolParams: {
        // Windows long enough to wait out the boundary, short enough for a test.
        'court.arbitration_response_days': 600 / 86_400,
        'court.court_voting_days': 600 / 86_400,
        'court.vote_reveal_days': 600 / 86_400,
        'court.appeal_window_days': 600 / 86_400,
        'court.min_challenge_stake_points': 100,
        'court.min_juror_stake_points': 10,
      },
    });
    const people = new Map<string, Person>();
    set.keystores.forEach((ks, i) => people.set(`validator-${i + 1}`, { name: `validator-${i + 1}`, accountId: ks.accountId, privateKey: ks.account.privateKey }));
    for (const name of ['alice', 'bob', 'carol', 'dave', 'juror-1', 'juror-2', 'juror-3', 'juror-4']) {
      const kp = generateKeyPair();
      people.set(name, { name, accountId: deriveAccountId(kp.publicKey), privateKey: kp.privateKey });
      set.spec.accounts.push({ publicKey: kp.publicKey, type: 'individual', percentHuman: 100, earnedBalance: (1000n * PRECISION).toString() });
    }
    const who = (name: string): Person => people.get(name)!;
    const nameOf = new Map([...people.values()].map((p) => [p.accountId, p.name]));

    const genesisDir = mkdtempSync(join(tmpdir(), 'court-e2e-genesis-'));
    tempDirs.push(genesisDir);
    const { specPath } = writeGenesisSet(genesisDir, set);

    const config = (i: number, seedPorts: number[]): AENodeConfig => {
      const dir = mkdtempSync(join(tmpdir(), `court-e2e-${i}-`));
      tempDirs.push(dir);
      const ks = set.keystores[i];
      const keyPath = join(dir, 'node-key.json');
      writeFileSync(keyPath, JSON.stringify(ks), { mode: 0o600 });
      return {
        nodeId: ks.accountId,
        apiPort: 0,
        p2pPort: 0,
        apiHost: '127.0.0.1',
        p2pHost: '127.0.0.1',
        dbPath: join(dir, 'node.db'),
        nodeKeyPath: keyPath,
        genesisConfigPath: specPath,
        bftLocalAccountId: ks.accountId,
        seedNodes: seedPorts.map((port) => ({ host: '127.0.0.1', port })),
        maxPeers: 5,
        blockIntervalMs: 2_000,
        logLevel: 'error',
      } as AENodeConfig;
    };
    // Held on the rules before proof of human until the case is filed.
    const HELD_RULES = '2026-12-21.2';
    let holdRules = true;
    for (let i = 0; i < 3; i++) {
      const r = new AENodeRunner(config(i, runners.map((x) => x.getP2PPort())));
      const ownReadiness = r.rulesReadiness.bind(r);
      r.rulesReadiness = () =>
        holdRules ? { state: upgradeActive(r.getDb(), HELD_RULES) ? 'done' : 'open', rules: HELD_RULES, computers: 3, outdated: 0 } : ownReadiness();
      runners.push(r);
      r.start();
      await r.waitForReady();
    }
    const dbs = runners.map((r) => r.getDb());
    const height = (db: DatabaseSync) => getLatestBlock(db)?.number ?? 0;
    await waitFor('the three validators to commit block 2', () => dbs.every((db) => height(db) >= 2));

    // The chain binding every court operation signs, as the apps read it.
    const status = await httpJson(runners[0].getApiPort(), 'GET', '/api/v1/status');
    const binding: ChainBinding = { networkId: status.data.networkId, genesisHash: status.data.genesisHash };
    assert.deepEqual(binding, chainBinding(dbs[0]));
    assert.deepEqual(chainBinding(dbs[1]), binding);
    assert.deepEqual(chainBinding(dbs[2]), binding);

    let next = 0;
    const post = async (signer: string, path: string, payload: object): Promise<any> => {
      const p = who(signer);
      const runner = runners[next++ % runners.length];
      resetRateLimits();
      const res = await httpJson(runner.getApiPort(), 'POST', path, signedBody('POST', path, p.accountId, p.privateKey, payload, binding));
      assert.equal(res.status, 200, `${signer} ${path}: ${JSON.stringify(res.data)}`);
      return res.data.data;
    };
    const court = (signer: string, path: string, fields: CourtFields): Promise<any> => {
      const p = who(signer);
      const op: CourtOperation = signCourtOperation(
        { ...fields, accountId: p.accountId, timestamp: Math.floor(Date.now() / 1000) } as UnsignedCourtOperation,
        p.privateKey,
        binding,
      );
      return post(signer, path, { op });
    };
    const caseRow = (db: DatabaseSync, id: string) =>
      db.prepare('SELECT status, round, first_verdict, final_verdict, outcome FROM court_cases WHERE id = ?').get(id) as
        | { status: string; round: number; first_verdict: string | null; final_verdict: string | null; outcome: string | null }
        | undefined;
    const everywhere = (id: string, cond: (row: NonNullable<ReturnType<typeof caseRow>>) => boolean) =>
      dbs.every((db) => {
        const row = caseRow(db, id);
        return row !== undefined && cond(row);
      });
    const jurorsOf = (id: string, round: number) =>
      (dbs[0].prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ? AND round = ? ORDER BY seat').all(id, round) as Array<{ juror_account_id: string }>).map(
        (r) => nameOf.get(r.juror_account_id)!,
      );
    const sealAndReveal = async (id: string, round: number, jurors: string[], vote: JuryVote, revealToo: boolean) => {
      for (const j of jurors) {
        const salt = deriveVoteSalt(who(j).privateKey, binding, id, round);
        await court(j, `/api/v1/court/cases/${id}/vote-commit`, {
          type: 'court_vote_commit',
          caseId: id,
          round,
          commitment: computeVoteCommitment(binding, id, round, who(j).accountId, vote, salt),
        });
      }
      await waitFor(`round ${round} votes sealed`, () => everywhere(id, (r) => r.status === 'revealing'));
      if (revealToo) await reveal(id, round, jurors, vote);
    };
    const reveal = async (id: string, round: number, jurors: string[], vote: JuryVote) => {
      for (const j of jurors) {
        const salt = deriveVoteSalt(who(j).privateKey, binding, id, round);
        await court(j, `/api/v1/court/cases/${id}/vote-reveal`, { type: 'court_vote_reveal', caseId: id, round, vote, salt });
      }
    };

    // Everyone else registers as a miner through the API (the miner lane), bob excepted.
    const miners = ['validator-1', 'validator-2', 'validator-3', 'alice', 'juror-1', 'juror-2', 'juror-3', 'juror-4'];
    for (const m of miners.slice(3)) { // the validators are miners from the start
      const op = signMinerRegister({ accountId: who(m).accountId, timestamp: Math.floor(Date.now() / 1000), accountPrivateKey: who(m).privateKey, domain: binding });
      await post(m, '/api/v1/miners/register', { op });
    }
    const minerCount = (db: DatabaseSync) => (db.prepare('SELECT COUNT(*) AS n FROM miners WHERE is_active = 1').get() as { n: number }).n;
    await waitFor('eight miners on every node', () => dbs.every((db) => minerCount(db) === miners.length));

    // Juries are drawn only from miners who took part lately (chain rules
    // 2026-12-21.1, court/jury.ts). The validators' computers are on duty; the
    // four jurors each score a verification request, two to each so neither
    // closes.
    for (const [applicant, reviewers] of [['carol', ['juror-1', 'juror-2']], ['dave', ['juror-3', 'juror-4']]] as const) {
      const at = Math.floor(Date.now() / 1000);
      const create = signPanelCreate({ accountId: who(applicant).accountId, timestamp: at, accountPrivateKey: who(applicant).privateKey, domain: binding });
      await post(applicant, '/api/v1/verification/panels', { op: create });
      const panelId = derivePanelId(create, binding);
      await waitFor(`${applicant}'s request on every node`, () =>
        dbs.every((db) => db.prepare('SELECT 1 FROM verification_panels WHERE id = ?').get(panelId) !== undefined),
      );
      for (const r of reviewers) {
        const op = signPanelScore({ accountId: who(r).accountId, panelId, score: 100, timestamp: Math.floor(Date.now() / 1000), accountPrivateKey: who(r).privateKey, domain: binding });
        await post(r, `/api/v1/verification/panels/${panelId}/score`, { op });
      }
    }
    const reviewCount = (db: DatabaseSync) => (db.prepare('SELECT COUNT(*) AS n FROM panel_reviews').get() as { n: number }).n;
    await waitFor('four reviews on every node', () => dbs.every((db) => reviewCount(db) === 4));

    // File, then bob demands a trial; the first jury is drawn from a later block.
    const filed = await court('alice', '/api/v1/court/challenges', {
      type: 'court_file',
      defendantId: who('bob').accountId,
      caseType: 'not_human',
      counterpartId: '',
      stakePercent: 10,
      text: 'I do not think this account belongs to a real, single person.',
      attachments: [],
    });
    const caseId = filed.caseId as string;
    await waitFor('the case on every node', () => everywhere(caseId, (r) => r.status === 'arbitration'));
    assert.ok(dbs.every((db) => upgradeActive(db, HELD_RULES) && !upgradeActive(db, LATEST_RULES_UPGRADE)), 'filed before the switch');

    // Now the computers switch to proof of human; the case goes on under the old court.
    holdRules = false;
    await waitFor('every node to switch to proof of human', () => dbs.every((db) => upgradeActive(db, LATEST_RULES_UPGRADE)));
    await court('bob', `/api/v1/court/cases/${caseId}/arguments`, {
      type: 'court_argue',
      caseId,
      text: 'I am a real person, happy to meet in person.',
      attachments: [],
      offers: ['in_person'],
    });
    await court('bob', `/api/v1/court/cases/${caseId}/demand-trial`, { type: 'court_demand_trial', caseId });
    await waitFor('the first jury to be seated', () => everywhere(caseId, (r) => r.status === 'voting'));
    const firstJury = jurorsOf(caseId, 1);
    assert.equal(firstJury.length, 3);
    assert.ok(!firstJury.includes('alice') && !firstJury.includes('bob'), 'no party sits on the jury');

    // Seal the first votes before the boundary; reveal after it.
    await sealAndReveal(caseId, 1, firstJury, 'human', false);
    assert.ok(Date.now() < boundarySec * 1000, 'the first jury sealed its votes before the day boundary');
    const lockedBefore = (dbs[0].prepare('SELECT locked_balance FROM accounts WHERE id = ?').get(who('alice').accountId) as { locked_balance: string }).locked_balance;
    const startDay = getCycleState(dbs[0]).currentDay;
    await waitFor(
      'every node to expire, rebase and mint',
      () => dbs.every((db) => getCycleState(db).currentDay > startDay && getCycleState(db).cyclePhase === 'active'),
      240_000,
    );
    const rebased = dbs[0].prepare('SELECT COUNT(*) AS n FROM rebase_events').get() as { n: number };
    assert.ok(rebased.n >= 1, 'the rebase ran while the case was open');
    const lockedAfter = (dbs[0].prepare('SELECT locked_balance FROM accounts WHERE id = ?').get(who('alice').accountId) as { locked_balance: string }).locked_balance;
    assert.ok(BigInt(lockedBefore) > 0n && BigInt(lockedAfter) > 0n, 'the challenge stake stayed locked through the boundary');

    await reveal(caseId, 1, firstJury, 'human');
    await waitFor('the first verdict', () => everywhere(caseId, (r) => r.status === 'verdict_pending'));
    assert.equal(caseRow(dbs[0], caseId)!.first_verdict, 'innocent');

    // Alice lost the first round and appeals with a fresh stake.
    await court('alice', `/api/v1/court/cases/${caseId}/appeal`, { type: 'court_appeal', caseId, stakePercent: 10 });
    await waitFor('the appeal jury to be seated', () => everywhere(caseId, (r) => r.round === 2 && r.status === 'voting'));
    const secondJury = jurorsOf(caseId, 2);
    assert.equal(secondJury.length, firstJury.length, 'the appeal jury is the same size');
    assert.deepEqual(secondJury.filter((j) => firstJury.includes(j)), [], 'no juror sits twice');

    await sealAndReveal(caseId, 2, secondJury, 'not_human', true);
    await waitFor('the single settlement', () => everywhere(caseId, (r) => r.status === 'settled'));
    const final = caseRow(dbs[0], caseId)!;
    assert.equal(final.final_verdict, 'guilty');
    const bob = dbs[0].prepare('SELECT is_active, earned_balance FROM accounts WHERE id = ?').get(who('bob').accountId) as { is_active: number; earned_balance: string };
    assert.equal(bob.is_active, 0, 'a guilty defendant is deactivated');

    // Same court, same balances, on all three nodes at one height. The runners
    // share this process, so a synchronous read of the three databases cannot
    // interleave with a commit.
    const snapshot = (db: DatabaseSync) => ({
      court: COURT_CONSENSUS_TABLES.map(({ table, orderBy }) => db.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy.join(', ')}`).all()),
      accounts: db.prepare('SELECT id, earned_balance, locked_balance, percent_human, is_active FROM accounts ORDER BY id').all(),
      juryService: db.prepare('SELECT * FROM miner_jury_service ORDER BY id').all(),
    });
    let compared = false;
    const deadline = realDateNow() + 60_000;
    while (!compared && realDateNow() < deadline) {
      const hs = dbs.map(height);
      if (hs[0] === hs[1] && hs[1] === hs[2]) {
        const [sa, sb, sc] = dbs.map(snapshot);
        assert.deepEqual(sb, sa, `validator-2 matches validator-1 at block ${hs[0]}`);
        assert.deepEqual(sc, sa, `validator-3 matches validator-1 at block ${hs[0]}`);
        assert.ok(sa.court[0].length === 1, 'one case');
        compared = true;
      } else {
        await wait(50);
      }
    }
    assert.ok(compared, 'the three nodes reached the same height to compare');
    for (let n = 1; n <= Math.min(...dbs.map(height)); n++) {
      const hashes = dbs.map((db) => (db.prepare('SELECT hash FROM blocks WHERE number = ?').get(n) as { hash: string }).hash);
      assert.ok(hashes.every((h) => h === hashes[0]), `block ${n} hash agrees`);
    }
  });
});
