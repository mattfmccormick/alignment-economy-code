// Every governable setting has bounds (or, for the verification policy, a
// shape check), and the code that reads a setting copes with every value the
// bounds allow.
//
// Two settings once broke the chain from inside their "allowed" range:
// verification_policy = {} made every vouch throw, and a negative
// mining.verification_deadline_hours expired panels the moment they opened.
// So:
//   - the table and the defaults list the same keys, and every governable
//     number has a range that contains its default (a key without one cannot
//     be changed at all);
//   - each end of each range is accepted by an on-chain change, and one step
//     outside is refused;
//   - readers clamp what they read to the range, and fall back to the default
//     policy when the stored one is malformed, so even a bad value already in
//     a database cannot break a lane;
//   - the walk: for every governable setting at each end of its live range and
//     of its (sometimes wider) genesis range, a small chain runs blocks that
//     carry every operation lane (validator change, vouch, miner, panel open
//     and scores, tags, evidence, a param change, who signed) and then
//     a day cycle. No block may fail, no lane may hit a runtime error, and no
//     balance may come out negative or non-numeric.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { DEFAULT_PARAMS, DEFAULT_VERIFICATION_POLICY } from '../src/config/defaults.js';
import {
  PARAM_GOVERNANCE,
  paramHardRange,
  registeredParamKeys,
  validateParamChange,
  verificationPolicyProblem,
  accountListProblem,
} from '../src/config/governance.js';
import { getNumberParam, getParam } from '../src/config/params.js';
import { getPolicy } from '../src/verification/policy.js';
import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { PRECISION } from '../src/core/constants.js';
import { getCycleState } from '../src/core/day-cycle.js';
import { genesisBlockHash, type GenesisSpec } from '../src/node/genesis-config.js';
import { signDuty, signSeatConsent, signValidatorEnroll } from '../src/core/consensus/validator-change.js';
import { newProposalId, signParamApproval, type ParamChange } from '../src/core/consensus/param-change.js';
import { signVouchCreate } from '../src/verification/vouch-operation.js';
import { signMinerRegister } from '../src/mining/miner-operation.js';
import { registerMiner } from '../src/mining/registration.js';
import { signPanelCreate, signPanelScore, derivePanelId } from '../src/verification/panel-operation.js';
import {
  signProductRegister,
  signSpaceRegister,
  signSupportiveSubmit,
  signAmbientSubmit,
  deriveProductId,
  deriveSpaceId,
} from '../src/tagging/tagging-operation.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import { generateNodeIdentity, generateVrfKeyPair } from '../src/network/node-identity.js';
import { getLatestBlock } from '../src/core/block.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { logger } from '../src/node/logger.js';
import type { ValidatorKeystore } from '../src/node/genesis-init.js';
import { chainDomain, type ChainDomain } from '../src/core/chain-domain.js';
import { makeNetwork, openNode, commitOnAll, doubleVote, GENESIS_TS } from './helpers/lane-chain.js';
import { rememberVrfKey } from './helpers/block-vrf.js';

const governable = registeredParamKeys().filter((k) => {
  const c = PARAM_GOVERNANCE[k].class;
  return c === 'open' || c === 'bounded';
});
const governableNumbers = governable.filter((k) => (PARAM_GOVERNANCE[k].kind ?? 'number') === 'number');

/** The values to walk for a number key: both ends of the live range and of the genesis range. */
function extremes(key: string): number[] {
  const spec = PARAM_GOVERNANCE[key];
  const out = new Set<number>([spec.low!, spec.high!, spec.genesisLow ?? spec.low!, spec.genesisHigh ?? spec.high!]);
  return [...out];
}

/** The smallest verification policy the schema accepts: one vouch type. */
const MIN_POLICY = {
  version: 1,
  evidenceTypes: [
    { id: 'vouch', name: 'Vouch', tier: 'C', scoreValue: 0, maxPerAccount: null, minStakePercent: 100, description: '' },
  ],
  tierCaps: { A: 0, B: 0, C: null },
  totalCap: 100,
  decay: { monthlyRate: 0, humanTagCredit: 0, maxOffsetPerWindow: 0, windowDays: 1 },
};
/** The default policy pushed to the top of every number the schema allows. */
const MAX_POLICY = {
  ...structuredClone(DEFAULT_VERIFICATION_POLICY),
  evidenceTypes: DEFAULT_VERIFICATION_POLICY.evidenceTypes.map((t) => ({
    ...t,
    scoreValue: 100,
    ...(t.tier === 'C' ? { minStakePercent: 1 } : {}),
  })),
  tierCaps: { A: 100, B: 100, C: null },
  decay: { monthlyRate: 100, humanTagCredit: 100, maxOffsetPerWindow: 100, windowDays: 3650 },
};

describe('every governable setting is bounded', () => {
  it('the governance table and the defaults list exactly the same keys', () => {
    assert.deepEqual(Object.keys(DEFAULT_PARAMS).sort(), registeredParamKeys());
  });

  it('every governable number has a range containing its default, and the genesis range contains the live range', () => {
    for (const key of governableNumbers) {
      const spec = PARAM_GOVERNANCE[key];
      assert.equal(typeof spec.low, 'number', `${key} has a low bound`);
      assert.equal(typeof spec.high, 'number', `${key} has a high bound`);
      assert.ok(spec.low! <= spec.high!, `${key}: low <= high`);
      const def = DEFAULT_PARAMS[key] as number;
      assert.equal(typeof def, 'number', `${key} default is a number`);
      assert.ok(def >= spec.low! && def <= spec.high!, `${key} default ${def} inside [${spec.low}, ${spec.high}]`);
      const hard = paramHardRange(key)!;
      assert.ok(hard.low <= spec.low! && hard.high >= spec.high!, `${key}: genesis range contains the live range`);
      if (spec.integer) {
        for (const v of [spec.low!, spec.high!, hard.low, hard.high, def]) assert.ok(Number.isInteger(v), `${key}: ${v} is whole`);
      }
    }
    // The governable non-numbers have a shape check, and their defaults pass it:
    // the verification policy, and the list of who may make test cases.
    assert.deepEqual(governable.filter((k) => !governableNumbers.includes(k)), ['canary.makers', 'verification_policy']);
    assert.equal(verificationPolicyProblem(DEFAULT_PARAMS.verification_policy), null);
    assert.equal(accountListProblem(DEFAULT_PARAMS['canary.makers']), null);
    assert.notEqual(accountListProblem(['bb'.repeat(20), 'aa'.repeat(20)]), null, 'an unsorted list is refused');
    assert.notEqual(accountListProblem(['not an account']), null, 'a list of something else is refused');
  });

  it('an on-chain change accepts each end of the live range and refuses one step outside', () => {
    for (const key of governableNumbers) {
      const spec = PARAM_GOVERNANCE[key];
      const step = spec.integer ? 1 : 0.001;
      assert.doesNotThrow(() => validateParamChange(key, spec.low), key);
      assert.doesNotThrow(() => validateParamChange(key, spec.high), key);
      assert.throws(() => validateParamChange(key, spec.low! - step), /below the minimum bound/, key);
      assert.throws(() => validateParamChange(key, spec.high! + step), /above the maximum bound/, key);
      assert.throws(() => validateParamChange(key, Number.NaN), /must be a number/, key);
      assert.throws(() => validateParamChange(key, String(spec.low)), /must be a number/, key);
      if (spec.integer && spec.high! - spec.low! >= 1) {
        assert.throws(() => validateParamChange(key, spec.low! + 0.5), /whole number/, key);
      }
    }
  });

  it('the verification policy must keep its shape', () => {
    assert.doesNotThrow(() => validateParamChange('verification_policy', MIN_POLICY));
    assert.doesNotThrow(() => validateParamChange('verification_policy', MAX_POLICY));
    const refused = (value: unknown, pattern: RegExp) =>
      assert.throws(() => validateParamChange('verification_policy', value), pattern);
    refused({}, /not a valid verification policy/);
    refused(null, /not a valid verification policy/);
    refused({ ...MIN_POLICY, evidenceTypes: [] }, /not a valid verification policy/);
    // Vouching is the path to 100% that needs no documents; it cannot be removed.
    refused({ ...MIN_POLICY, evidenceTypes: [{ id: 'gov_id', name: 'ID', tier: 'A', scoreValue: 30, maxPerAccount: 1, description: '' }] }, /vouch/);
    refused({ ...MIN_POLICY, totalCap: 90 }, /totalCap/);
    refused({ ...MIN_POLICY, tierCaps: { A: 0, B: 0, C: 50 } }, /tierCaps/);
    refused({ ...MIN_POLICY, decay: { ...MIN_POLICY.decay, windowDays: -1 } }, /windowDays/);
    refused({ ...MIN_POLICY, extra: 1 }, /extra/);
  });

  it('readers clamp to the range and fall back to the default policy, whatever is stored', () => {
    const db = openNode(makeNetwork({ validators: 1 }));
    const store = (key: string, value: string) =>
      db.prepare('UPDATE protocol_params SET value = ? WHERE key = ?').run(value, key);
    // The two values that once broke the chain, written straight into the
    // database (as an older node could have).
    store('verification_policy', '{}');
    store('mining.verification_deadline_hours', '-5');
    store('mining.panel_size', '"three"');
    store('court.jury_size', '1000');
    store('mining.min_miners_for_jury', '2.5');
    assert.deepEqual(getPolicy(db), DEFAULT_VERIFICATION_POLICY);
    assert.equal(getNumberParam(db, 'mining.verification_deadline_hours'), 1);
    assert.equal(getNumberParam(db, 'mining.panel_size'), 3, 'not a number: the default');
    assert.equal(getNumberParam(db, 'court.jury_size'), 25);
    assert.equal(getNumberParam(db, 'mining.min_miners_for_jury'), 2, 'rounded down to a whole number');
    // Reading the policy never hands out the shared default object.
    getPolicy(db).evidenceTypes.length = 0;
    assert.ok(getPolicy(db).evidenceTypes.length > 0);
  });
});

// ── The walk ──────────────────────────────────────────────────────────

interface Person {
  id: string;
  publicKey: string;
  privateKey: string;
}

function person(): Person {
  const kp = generateKeyPair();
  return { id: deriveAccountId(kp.publicKey), publicKey: kp.publicKey, privateKey: kp.privateKey };
}

function certSignedBy(height: number, signers: ValidatorKeystore[]): CommitCertificate {
  const blockHash = `block-${height}`;
  return {
    height,
    round: 0,
    blockHash,
    precommits: signers.map((s) => ({
      kind: 'precommit' as const,
      height,
      round: 0,
      blockHash,
      validatorAccountId: s.accountId,
      validatorPublicKey: s.publicKey,
      timestamp: 0,
      signature: 'sig',
    })),
  } as unknown as CommitCertificate;
}

/** Messages that mean code broke, as opposed to an operation being refused. */
const RUNTIME_ERROR =
  /TypeError|ReferenceError|RangeError|SyntaxError|Cannot read|Cannot convert|is not a function|is not iterable|of undefined|of null|\bNaN\b|Infinity/;

/** One network's people and their signed operations, built once and reused for every walked value. */
function buildWalkFixture() {
  const net = makeNetwork({ validators: 1 });
  const [validator] = net.keystores;
  const miners = [person(), person(), person()];
  const voucher = person();
  const applicant = person();
  const candidate = person();
  const tagger = person();
  const individual = (p: Person, percentHuman: number, earned: bigint) => ({
    publicKey: p.publicKey,
    type: 'individual' as const,
    percentHuman,
    earnedBalance: earned.toString(),
  });
  const accounts = [
    ...net.spec.accounts,
    ...miners.map((m) => individual(m, 100, 5000n * PRECISION)),
    individual(voucher, 100, 5000n * PRECISION),
    individual(applicant, 0, 0n),
    individual(candidate, 100, 5000n * PRECISION),
    individual(tagger, 100, 5000n * PRECISION),
  ];
  const baseSpec: GenesisSpec = { ...net.spec, accounts };
  const day = getCycleState(openNode(baseSpec)).currentDay;

  const t = (block: number) => GENESIS_TS + block * 10;
  const candidateNode = generateNodeIdentity();
  // The candidate joins the set, so it may be scheduled to propose later blocks.
  const candidateVrf = generateVrfKeyPair();
  rememberVrfKey(candidate.id, candidateVrf.secretKey);

  const block2 = {
    parentCertificate: certSignedBy(1, [validator]),
  };

  // Vouch, miner, panel and tag ops are signed over the chain they are for
  // (network id and genesis hash). Each walked value changes the genesis file,
  // and so the genesis hash, so these are signed afresh for each chain.
  const opsFor = (domain: ChainDomain) => {
    const product = signProductRegister({
      domain,
      accountId: tagger.id,
      name: 'Chair',
      category: 'furniture',
      timestamp: t(1),
      accountPrivateKey: tagger.privateKey,
    });
    const space = signSpaceRegister({
      domain,
      accountId: tagger.id,
      name: 'Park',
      spaceType: 'park',
      collectionRate: 5,
      timestamp: t(1),
      accountPrivateKey: tagger.privateKey,
    });
    const panel = signPanelCreate({ domain, accountId: applicant.id, timestamp: t(2), accountPrivateKey: applicant.privateKey });
    return {
      block1: {
        validatorChanges: [
          signValidatorEnroll({
            domain,
            accountId: candidate.id,
            accountPrivateKey: candidate.privateKey,
            consent: signSeatConsent({ domain, accountId: candidate.id, node: candidateNode, vrf: candidateVrf, timestamp: t(1) }),
          }),
        ],
        minerOperations: miners.map((m) => signMinerRegister({ domain, accountId: m.id, timestamp: t(1), accountPrivateKey: m.privateKey })),
        vouchOperations: [
          signVouchCreate({ domain, voucherId: voucher.id, vouchedId: applicant.id, stakePercent: 10, timestamp: t(1), voucherPrivateKey: voucher.privateKey }),
        ],
        taggingOperations: [product, space],
      },
      block2: {
        // Votes sign over the chain too (network id / genesis hash), so the
        // double-sign evidence is signed afresh for each walked chain.
        evidence: [
          doubleVote({ ...validator, chainDomain: `${domain.networkId}/${domain.genesisHash}` } as ValidatorKeystore, 1),
        ],
        panelOperations: [panel],
        taggingOperations: [
          signSupportiveSubmit({
            domain,
            accountId: tagger.id,
            day,
            tags: [{ productId: deriveProductId(product, domain), minutesUsed: 600 }],
            timestamp: t(2),
            accountPrivateKey: tagger.privateKey,
          }),
          signAmbientSubmit({
            domain,
            accountId: tagger.id,
            day,
            tags: [{ spaceId: deriveSpaceId(space, domain), minutesOccupied: 600 }],
            timestamp: t(2),
            accountPrivateKey: tagger.privateKey,
          }),
        ],
      },
      block3Panel: miners.map((m) =>
        signPanelScore({ domain, accountId: m.id, panelId: derivePanelId(panel, domain), score: 80, timestamp: t(3), accountPrivateKey: m.privateKey }),
      ),
    };
  };
  return { net, validator, candidate, candidateNode, baseSpec, block2, opsFor, t };
}

type Fixture = ReturnType<typeof buildWalkFixture>;

/** A param change approved by the candidate (by block 3 the only validator left). */
function candidateParamChange(fx: Fixture, spec: GenesisSpec, previous: unknown): ParamChange {
  const change = {
    proposalId: newProposalId(),
    key: 'network.max_peers',
    value: previous === 7 ? 8 : 7,
    previousValue: previous,
    expiresAtHeight: 100,
  };
  const signature = signParamApproval(
    { networkId: spec.networkId, genesisHash: genesisBlockHash(spec), ...change },
    fx.candidate.privateKey,
  );
  return { ...change, approvals: [{ validatorAccountId: fx.candidate.id, signature }] };
}

interface WalkResult {
  warnings: string[];
  db: DatabaseSync;
}

function walk(fx: Fixture, key: string, value: unknown): WalkResult {
  const spec: GenesisSpec = { ...fx.baseSpec, protocolParams: { ...fx.baseSpec.protocolParams, [key]: value } };
  const warnings: string[] = [];
  const original = logger.warn;
  (logger as { warn: typeof logger.warn }).warn = ((tag: string, msg: string, ...rest: unknown[]) => {
    warnings.push(`[${tag}] ${msg}`);
    void rest;
  }) as typeof logger.warn;
  try {
    const db = openNode(spec);
    // Signing a computer up takes a miner, and that lane runs first in a block.
    registerMiner(db, fx.candidate.id, { id: 'miner-candidate', now: spec.genesisTimestamp });
    const sum = () =>
      (db.prepare('SELECT earned_balance, locked_balance FROM accounts').all() as Array<{ earned_balance: string; locked_balance: string }>)
        .reduce((s, r) => s + BigInt(r.earned_balance) + BigInt(r.locked_balance), 0n) +
      BigInt((db.prepare('SELECT current_balance FROM fee_pool WHERE id = 1').get() as { current_balance: string }).current_balance);
    const before = sum();
    const ops = fx.opsFor(chainDomain(db));
    commitOnAll([db], ops.block1, { dayCycle: true });
    const on = signDuty({
      domain: chainDomain(db),
      type: 'on',
      accountId: fx.candidate.id,
      nodePublicKey: fx.candidateNode.publicKey,
      nodeSecretKey: fx.candidateNode.secretKey,
      seq: 1,
      height: 1,
      blockHash: getLatestBlock(db)!.hash,
    });
    commitOnAll([db], { ...fx.block2, ...ops.block2, validatorChanges: [on] }, { dayCycle: true });
    commitOnAll(
      [db],
      {
        panelOperations: ops.block3Panel,
        paramChanges: [candidateParamChange(fx, spec, getParam(db, 'network.max_peers'))],
        parentCertificate: certSignedBy(2, [fx.validator]),
      },
      { dayCycle: true },
    );
    assert.equal(sum(), before, `${key}=${JSON.stringify(value)}: blocks 1-3 neither create nor destroy points`);
    // A panel opened 10 seconds ago is never already past its deadline (the
    // negative verification_deadline_hours bug expired panels at birth).
    for (const p of db.prepare('SELECT status, created_at, deadline FROM verification_panels').all() as Array<{ status: string; created_at: number; deadline: number | null }>) {
      assert.notEqual(p.status, 'expired', `${key}=${JSON.stringify(value)}: panel expired at birth`);
      if (p.deadline !== null) assert.ok(p.deadline > p.created_at, `${key}=${JSON.stringify(value)}: deadline after creation`);
    }
    // Two days later: the day cycle expires, rebases, finalizes tags and mints.
    commitOnAll([db], { timestamp: fx.t(3) + 2 * 86_400 }, { dayCycle: true });
    return { warnings, db };
  } finally {
    (logger as { warn: typeof logger.warn }).warn = original;
  }
}

function assertHealthy(label: string, { warnings, db }: WalkResult): void {
  const broken = warnings.filter((w) => RUNTIME_ERROR.test(w));
  assert.deepEqual(broken, [], `${label}: a lane hit a runtime error`);
  const bad = db
    .prepare(
      `SELECT id, earned_balance, locked_balance, active_balance, supportive_balance, ambient_balance, percent_human FROM accounts`,
    )
    .all() as Array<Record<string, string | number>>;
  for (const row of bad) {
    for (const col of ['earned_balance', 'locked_balance', 'active_balance', 'supportive_balance', 'ambient_balance']) {
      assert.match(String(row[col]), /^\d+$/, `${label}: ${col} of ${String(row.id).slice(0, 8)} is ${row[col]}`);
    }
    const ph = Number(row.percent_human);
    assert.ok(Number.isFinite(ph) && ph >= 0 && ph <= 100, `${label}: percent_human ${row.percent_human}`);
  }
}

describe('the walk: every governable setting at each end of its range, through every lane and a day cycle', () => {
  const fx = buildWalkFixture();

  it('the walk itself exercises every lane at the default settings', () => {
    const result = walk(fx, 'network.max_peers', DEFAULT_PARAMS['network.max_peers']);
    assertHealthy('defaults', result);
    const { db } = result;
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    assert.equal(count('SELECT COUNT(*) AS n FROM miners WHERE is_active = 1'), 5, 'four miners joined the founder');
    // Vouches and reviews are switched off on the add chain (docs/add-chain-plan.md): the lanes still carry them and skip them.
    assert.equal(count("SELECT COUNT(*) AS n FROM vouches"), 0, 'the vouch was skipped');
    assert.equal(count('SELECT COUNT(*) AS n FROM products'), 1, 'the product registered');
    assert.equal(count('SELECT COUNT(*) AS n FROM spaces'), 1, 'the space registered');
    assert.equal(count('SELECT COUNT(*) AS n FROM applied_evidence'), 1, 'the evidence applied');
    assert.equal(count('SELECT COUNT(*) AS n FROM validators WHERE is_active = 1'), 1, 'the candidate took over from the one that signed twice');
    assert.equal(new SqliteValidatorSet(db).listActive()[0].accountId, fx.candidate.id);
    assert.equal(count('SELECT COUNT(*) AS n FROM verification_panels'), 0, 'the review request was skipped');
    assert.equal(count('SELECT COUNT(*) AS n FROM protocol_param_changes'), 1, 'the param change applied');
  });

  for (const key of governableNumbers) {
    for (const value of extremes(key)) {
      it(`${key} = ${value}`, () => assertHealthy(`${key}=${value}`, walk(fx, key, value)));
    }
  }

  it('verification_policy at its smallest and at its largest', () => {
    assertHealthy('min policy', walk(fx, 'verification_policy', MIN_POLICY));
    assertHealthy('max policy', walk(fx, 'verification_policy', MAX_POLICY));
  });
});
