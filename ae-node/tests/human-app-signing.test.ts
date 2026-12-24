// The wallet and miner apps build and sign proof-of-human operations
// themselves (ae-app/src/lib/human-ops.ts, ae-miner/src/lib/human-ops.ts).
// Their bytes and ids must match the node's exactly, or every flag, re-check,
// meeting and two-key proof from a real app would be refused. This signs with
// the app code, passes the two-device codes through their text form, and
// checks with the node code: the node takes each op, and a block applies it.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { commitHuman, makeHumanNetwork, openHumanNode, seatedNames, switchToHumanRules, waitForDraw, type HumanNetwork } from './helpers/human-chain.js';
import { humanCanonical, humanOpId, humanSignatureProblem, type HumanOperation, type UnsignedHumanOperation } from '../src/human/operations.js';
import { admitHumanOperation } from '../src/human/queue.js';
import { getFlag, listFlags, pausingFlag } from '../src/human/flags.js';
import { leakReport } from '../src/human/same-owner.js';
import { getDraw } from '../src/human/seats.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { getLatestBlock } from '../src/core/block.js';
import * as walletOps from '../../ae-app/src/lib/human-ops.js';
import * as minerOps from '../../ae-miner/src/lib/human-ops.js';

const keyOf = (db: DatabaseSync) => (id: string) =>
  (db.prepare('SELECT public_key FROM accounts WHERE id = ?').get(id) as { public_key: string } | undefined)?.public_key ?? null;
const nextTs = (db: DatabaseSync) => getLatestBlock(db)!.timestamp + 10;

/** The node takes it (as POST /human/operations would) and its signatures verify. */
function nodeTakes(db: DatabaseSync, op: walletOps.HumanOp): void {
  assert.equal(humanSignatureProblem(op as HumanOperation, chainDomain(db), keyOf(db)), null, `${op.type} verifies`);
  const admitted = admitHumanOperation(db, JSON.parse(JSON.stringify(op)), op.timestamp);
  assert.deepEqual(admitted, { ok: true, fresh: true }, `${op.type} is taken`);
}

function appFlag(net: HumanNetwork, db: DatabaseSync, by: string, target: string, other: string | null, note: string): walletOps.FlagOpenOp {
  return walletOps.signHumanOp<walletOps.FlagOpenOp>(
    { type: 'flag_open', accountId: net.id(by), targetId: net.id(target), otherId: other ? net.id(other) : null, evidenceHash: walletOps.noteFingerprint(note), timestamp: nextTs(db) },
    net.person(by).privateKey,
    chainDomain(db),
  );
}

describe('proof-of-human operations signed by the apps', () => {
  it('the wallet and miner copies are the same file', () => {
    const a = readFileSync(new URL('../../ae-app/src/lib/human-ops.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const b = readFileSync(new URL('../../ae-miner/src/lib/human-ops.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(a, b);
  });

  it('builds the same bytes and ids as the node for every operation the apps sign', () => {
    const domain = { networkId: 'ae-test-human-app', genesisHash: 'cd'.repeat(32) };
    const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(40));
    const samples: UnsignedHumanOperation[] = [
      { type: 'flag_open', accountId: a, targetId: b, otherId: null, evidenceHash: 'e'.repeat(64), timestamp: 1_790_000_000 },
      { type: 'flag_open', accountId: a, targetId: b, otherId: c, evidenceHash: 'f'.repeat(64), timestamp: 1_790_000_001 },
      { type: 'flag_withdraw', accountId: a, flagId: c, timestamp: 1_790_000_002 },
      { type: 'recheck_request', accountId: b, flagId: c, timestamp: 1_790_000_003 },
      { type: 'meeting_attest', accountId: a, subject: c, personId: b, timestamp: 1_790_000_004 },
      { type: 'pair_verdict', accountId: a, subject: c, verdict: 'two', timestamp: 1_790_000_006 },
      { type: 'same_owner_proof', accountId: a, olderId: a, newerId: b, timestamp: 1_790_000_005 },
    ];
    for (const op of samples) {
      assert.equal(walletOps.humanCanonical(op as walletOps.UnsignedHumanOp), humanCanonical(op), op.type);
      assert.equal(minerOps.humanCanonical(op as minerOps.UnsignedHumanOp), humanCanonical(op), op.type);
      for (const tag of ['human.flag.v1', 'human.sameowner.v1']) assert.equal(walletOps.humanOpId(op as walletOps.UnsignedHumanOp, domain, tag), humanOpId(op, domain, tag));
    }
    // A flag's evidence hash is sha256 of the note's exact text, so anyone given the note can check it.
    const note = 'Same face, two names. "Quoted", and ünïcode.';
    assert.equal(walletOps.noteFingerprint(note), createHash('sha256').update(note, 'utf8').digest('hex'));
  });

  it('a flag, taking it back and asking for a re-check: the node takes each and a block applies it', () => {
    const net = makeHumanNetwork({ miners: 6, people: { flagged: {}, other: {} } });
    const db = openHumanNode(net);
    switchToHumanRules([db]);
    const domain = chainDomain(db);

    // A flag from the miner app, then taken back from the miner app.
    const flag = appFlag(net, db, 'miner-1', 'flagged', null, 'Never answers a call; the photo is a stock picture.');
    nodeTakes(db, flag);
    commitHuman([db], { human: [flag] });
    const id = minerOps.flagIdOf(flag, domain);
    assert.equal(getFlag(db, id)?.status, 'open', 'the app knows the flag id before the block');
    assert.equal(getFlag(db, id)?.evidenceHash, walletOps.noteFingerprint('Never answers a call; the photo is a stock picture.'));
    const back = minerOps.signHumanOp<minerOps.FlagWithdrawOp>({ type: 'flag_withdraw', accountId: net.id('miner-1'), flagId: id, timestamp: nextTs(db) }, net.person('miner-1').privateKey, domain);
    nodeTakes(db, back);
    commitHuman([db], { human: [back] });
    assert.equal(getFlag(db, id)?.status, 'withdrawn');

    // A flag from the wallet, and the flagged account's wallet asks for a re-check.
    const second = appFlag(net, db, 'other', 'flagged', null, 'A second look.');
    commitHuman([db], { human: [second] });
    const secondId = walletOps.flagIdOf(second, domain);
    assert.ok(pausingFlag(db, net.id('flagged')));
    const ask = walletOps.signHumanOp<walletOps.RecheckRequestOp>({ type: 'recheck_request', accountId: net.id('flagged'), flagId: secondId, timestamp: nextTs(db) }, net.person('flagged').privateKey, domain);
    nodeTakes(db, ask);
    commitHuman([db], { human: [ask] });
    const draw = db.prepare("SELECT subject FROM review_draws WHERE flag_id = ? AND kind = 'recheck'").get(secondId) as { subject: string } | undefined;
    assert.ok(draw, 'the re-check opened');
    assert.equal(draw.subject, walletOps.humanOpId(ask, domain, 'human.recheck.v1'));
  });

  it('a pair check: each drawn miner signs a meeting code with each account, each person checks and countersigns it, then the miners answer and the pair clears as two people', () => {
    const net = makeHumanNetwork({ miners: 6, people: { first: {}, second: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('second'));
    switchToHumanRules([db]);
    const domain = chainDomain(db);
    const flag = appFlag(net, db, 'miner-1', 'first', 'second', 'One person, two accounts.');
    commitHuman([db], { human: [flag] });
    const f = listFlags(db)[0];
    assert.equal(f.targetId, net.id('second'), 'the newer account is the one paused');
    const ask = walletOps.signHumanOp<walletOps.RecheckRequestOp>({ type: 'recheck_request', accountId: net.id('second'), flagId: f.id, timestamp: nextTs(db) }, net.person('second').privateKey, domain);
    nodeTakes(db, ask);
    commitHuman([db], { human: [ask] });
    waitForDraw([db]);
    const subject = walletOps.humanOpId(ask, domain, 'human.paircheck.v1');
    assert.ok(getDraw(db, subject), 'the app can name the pair check from the request');

    const [m1, m2] = seatedNames(net, db, subject);
    for (const miner of [m1, m2]) {
      const meetings = ['second', 'first'].map((name, i) => {
        const minerSide = minerOps.signMeeting({ accountId: net.id(miner), subject, personId: net.id(name), timestamp: nextTs(db) - 20 + i }, net.person(miner).privateKey, domain);
        const code = minerOps.encodeMeetingCode(minerSide, domain);
        // The code crosses to the person's phone as QR parts, out of order.
        const collector = new walletOps.CodePartCollector([walletOps.MEETING_CODE_PREFIX]);
        let got: walletOps.PartProgress = { kind: 'other', text: '' };
        for (const p of minerOps.codeParts(code).reverse()) got = collector.add(p);
        assert.equal(got.kind, 'code');
        const read = walletOps.decodeMeetingCode(got.kind === 'code' ? got.code : '');
        assert.ok(read.ok);
        assert.ok(walletOps.sameDomain(read.code.domain, domain));
        assert.ok(walletOps.verifyHumanBytes(read.code.op, read.code.op.signature, net.person(miner).publicKey, domain), 'the wallet checks the miner signed it');
        const signed = walletOps.countersignMeeting(read.code.op, net.person(name).privateKey, domain);
        nodeTakes(db, signed);
        return signed;
      });
      commitHuman([db], { human: meetings });
    }
    const answers = [m1, m2].map((miner) => {
      const op = minerOps.signHumanOp<minerOps.PairVerdictOp>({ type: 'pair_verdict', accountId: net.id(miner), subject, verdict: 'two', timestamp: nextTs(db) }, net.person(miner).privateKey, domain);
      nodeTakes(db, op);
      return op;
    });
    commitHuman([db], { human: answers });
    assert.equal(getFlag(db, f.id)?.status, 'passed');
    assert.equal(pausingFlag(db, net.id('second')), null);
  });

  it('refuses a meeting code someone changed, and one countersigned by the wrong account', () => {
    const net = makeHumanNetwork({ miners: 6, people: { first: {}, second: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('second'));
    switchToHumanRules([db]);
    const domain = chainDomain(db);
    commitHuman([db], { human: [appFlag(net, db, 'miner-1', 'first', 'second', 'pair')] });
    const f = listFlags(db)[0];
    const ask = walletOps.signHumanOp<walletOps.RecheckRequestOp>({ type: 'recheck_request', accountId: net.id('second'), flagId: f.id, timestamp: nextTs(db) }, net.person('second').privateKey, domain);
    commitHuman([db], { human: [ask] });
    waitForDraw([db]);
    const subject = walletOps.humanOpId(ask, domain, 'human.paircheck.v1');
    const [miner] = seatedNames(net, db, subject);
    const minerSide = minerOps.signMeeting({ accountId: net.id(miner), subject, personId: net.id('second'), timestamp: nextTs(db) }, net.person(miner).privateKey, domain);

    const changed = { ...minerSide, personId: net.id('first') };
    assert.equal(walletOps.verifyHumanBytes(changed, changed.signature, net.person(miner).publicKey, domain), false, 'the wallet sees the change');
    const changedSigned = walletOps.countersignMeeting(changed, net.person('first').privateKey, domain);
    assert.match(humanSignatureProblem(changedSigned, domain, keyOf(db)) ?? '', /does not verify/);

    const wrongKey = walletOps.countersignMeeting(minerSide, net.person('first').privateKey, domain);
    assert.match(humanSignatureProblem(wrongKey, domain, keyOf(db)) ?? '', /does not verify/);
    const refused = admitHumanOperation(db, wrongKey, wrongKey.timestamp);
    assert.equal(refused.ok, false);
    assert.equal(walletOps.decodeMeetingCode(minerOps.encodeMeetingCode(minerSide, domain).slice(0, -12)).ok, false, 'a cut-off code is refused');
  });

  it('a two-key proof: the older wallet makes a code, the newer wallet countersigns it, and the newer account closes', () => {
    const net = makeHumanNetwork({ miners: 3, people: { older: {}, newer: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    switchToHumanRules([db]);
    const domain = chainDomain(db);
    const olderSide = walletOps.signCloseProof({ olderId: net.id('older'), newerId: net.id('newer'), timestamp: nextTs(db) }, net.person('older').privateKey, domain);
    const read = walletOps.decodeCloseCode(walletOps.encodeCloseCode(olderSide, domain).replace(/(.{60})/g, '$1\n'));
    assert.ok(read.ok, 'line breaks from a messaging app do not matter');
    assert.ok(walletOps.verifyHumanBytes(read.code.op, read.code.op.olderSignature, net.person('older').publicKey, domain));
    const both = walletOps.countersignCloseProof(read.code.op, net.person('newer').privateKey, domain);
    nodeTakes(db, both);
    commitHuman([db], { human: [both] });
    assert.equal((db.prepare('SELECT is_active FROM accounts WHERE id = ?').get(net.id('newer')) as { is_active: number }).is_active, 0);
    assert.equal(leakReport(db).total, 1);
  });

  it('refuses a two-key proof the newer account did not sign', () => {
    const net = makeHumanNetwork({ miners: 3, people: { older: {}, newer: {}, stranger: {} } });
    const db = openHumanNode(net);
    db.prepare('UPDATE accounts SET created_at = created_at + 100 WHERE id = ?').run(net.id('newer'));
    switchToHumanRules([db]);
    const domain = chainDomain(db);
    const olderSide = walletOps.signCloseProof({ olderId: net.id('older'), newerId: net.id('newer'), timestamp: nextTs(db) }, net.person('older').privateKey, domain);
    const wrong = walletOps.countersignCloseProof(olderSide, net.person('stranger').privateKey, domain);
    assert.match(humanSignatureProblem(wrong, domain, keyOf(db)) ?? '', /does not verify against/);
    assert.throws(() => commitHuman([db], { human: [wrong] }), /signature/i);
    assert.equal(leakReport(db).total, 0);
  });
});
