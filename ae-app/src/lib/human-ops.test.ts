import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  CodePartCollector,
  MEETING_CODE_LIFETIME_SEC,
  MEETING_CODE_PREFIX,
  codeParts,
  codeTimeProblem,
  countersignMeeting,
  decodeCloseCode,
  decodeMeetingCode,
  encodeCloseCode,
  encodeMeetingCode,
  noteFingerprint,
  retryAt,
  signCloseProof,
  signMeeting,
  verifyHumanBytes,
  MEETING_CLOCK_SKEW_SEC,
} from './human-ops';
import { TEST_DOMAIN, TEST_SETTINGS, testFlag, testParty } from './human-test-fixtures';

// The codes that carry a meeting and a two-key proof between two devices, and
// the small rules the screens lean on. The node side of the same bytes is in
// ae-node/tests/human-app-signing.test.ts.

const miner = testParty(21);
const person = testParty(22);
const subject = `pair:${'c'.repeat(40)}:${person.accountId}`;

describe('meeting codes', () => {
  it('survive the trip as text and as QR parts in any order, and the countersignature verifies', () => {
    const op = signMeeting({ accountId: miner.accountId, subject, personId: person.accountId, timestamp: 1_790_000_000 }, miner.privateKey, TEST_DOMAIN);
    const code = encodeMeetingCode(op, TEST_DOMAIN);
    expect(code.startsWith(`${MEETING_CODE_PREFIX}.`)).toBe(true);

    const parts = codeParts(code);
    expect(parts.length).toBeGreaterThan(1);
    const collector = new CodePartCollector([MEETING_CODE_PREFIX]);
    let got = collector.add(parts[parts.length - 1]);
    for (const p of [...parts].reverse().slice(1)) got = collector.add(p);
    expect(got).toEqual({ kind: 'code', code });

    const read = decodeMeetingCode(code.replace(/(.{50})/g, '$1\n'));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.code.op).toEqual(op);
    expect(verifyHumanBytes(read.code.op, read.code.op.signature, miner.publicKey, TEST_DOMAIN)).toBe(true);
    const both = countersignMeeting(read.code.op, person.privateKey, TEST_DOMAIN);
    expect(verifyHumanBytes(both, both.personSignature, person.publicKey, TEST_DOMAIN)).toBe(true);
  });

  it('refuse a cut-off code, another kind of code, and a signature from someone else', () => {
    const op = signMeeting({ accountId: miner.accountId, subject, personId: person.accountId, timestamp: 1_790_000_000 }, miner.privateKey, TEST_DOMAIN);
    const code = encodeMeetingCode(op, TEST_DOMAIN);
    expect(decodeMeetingCode(code.slice(0, -40)).ok).toBe(false);
    expect(decodeMeetingCode('AEPAY1.abc.def')).toMatchObject({ ok: false, problem: expect.stringContaining("isn't an Alignment Economy meeting code") });
    expect(verifyHumanBytes(op, op.signature, person.publicKey, TEST_DOMAIN)).toBe(false);
    expect(verifyHumanBytes({ ...op, personId: miner.accountId }, op.signature, miner.publicKey, TEST_DOMAIN)).toBe(false);
    expect(verifyHumanBytes(op, op.signature, miner.publicKey, { ...TEST_DOMAIN, networkId: 'ae-other' })).toBe(false);
  });

  it('run out after their lifetime, and refuse one dated well in the future', () => {
    expect(codeTimeProblem(1000, 1000 + MEETING_CODE_LIFETIME_SEC, MEETING_CODE_LIFETIME_SEC)).toBeNull();
    expect(codeTimeProblem(1000, 1000 + MEETING_CODE_LIFETIME_SEC + 120, MEETING_CODE_LIFETIME_SEC)).toMatch(/ran out 2 minutes ago/);
    expect(codeTimeProblem(2000, 1000, MEETING_CODE_LIFETIME_SEC)).toMatch(/clock is wrong/);
  });

  it('a meeting code works for 2 minutes and may be dated at most a minute ahead, inside what the network takes (10 minutes, 5 ahead)', () => {
    expect(MEETING_CODE_LIFETIME_SEC).toBe(120);
    expect(codeTimeProblem(1000, 1120, MEETING_CODE_LIFETIME_SEC, MEETING_CLOCK_SKEW_SEC)).toBeNull();
    expect(codeTimeProblem(1000, 1121, MEETING_CODE_LIFETIME_SEC, MEETING_CLOCK_SKEW_SEC)).toMatch(/ran out/);
    expect(codeTimeProblem(1060, 1000, MEETING_CODE_LIFETIME_SEC, MEETING_CLOCK_SKEW_SEC)).toBeNull();
    expect(codeTimeProblem(1061, 1000, MEETING_CODE_LIFETIME_SEC, MEETING_CLOCK_SKEW_SEC)).toMatch(/clock is wrong/);
  });
});

describe('closing codes', () => {
  const older = testParty(23);
  const newer = testParty(24);

  it('carry the older account signature as both signature and olderSignature', () => {
    const op = signCloseProof({ olderId: older.accountId, newerId: newer.accountId, timestamp: 1_790_000_000 }, older.privateKey, TEST_DOMAIN);
    expect(op.accountId).toBe(older.accountId);
    expect(op.signature).toBe(op.olderSignature);
    const read = decodeCloseCode(encodeCloseCode(op, TEST_DOMAIN));
    expect(read.ok && read.code.op).toEqual(op);
    expect(verifyHumanBytes(op, op.olderSignature, older.publicKey, TEST_DOMAIN)).toBe(true);
  });

  it('refuse a meeting code read as a closing code', () => {
    const m = signMeeting({ accountId: miner.accountId, subject, personId: person.accountId, timestamp: 1 }, miner.privateKey, TEST_DOMAIN);
    expect(decodeCloseCode(encodeMeetingCode(m, TEST_DOMAIN)).ok).toBe(false);
  });
});

describe('small rules', () => {
  it('fingerprints a note as sha256 of its exact text', () => {
    const note = 'Same face on both, café.';
    expect(noteFingerprint(note)).toBe(createHash('sha256').update(note, 'utf8').digest('hex'));
    expect(noteFingerprint(note)).not.toBe(noteFingerprint(`${note} `));
  });

  it('says when a failed flag may ask again, and nothing for an open one', () => {
    expect(retryAt(testFlag({ status: 'failed', settledAt: 1000 }), TEST_SETTINGS)).toBe(1000 + 7 * 86_400);
    expect(retryAt(testFlag({ status: 'open' }), TEST_SETTINGS)).toBeNull();
  });
});
