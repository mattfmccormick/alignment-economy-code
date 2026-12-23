import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import QRCode from 'qrcode';
import { bytesToHex, deriveAccountId, verifyTransaction, type ChainDomain } from './crypto';
import {
  countersignInPersonPayment,
  decodeInPersonCode,
  encodeInPersonCode,
  IN_PERSON_CODE_LIFETIME_SEC,
  inPersonReceived,
  inPersonSigningPayload,
  inPersonSubmission,
  inPersonSubmitProblem,
  inPersonTxId,
  makeInPersonPayment,
  QrPartCollector,
  qrParts,
  reviewInPersonCode,
  type InPersonPayment,
  type ReviewDeps,
} from './inPerson';

// Paying in person (lib/inPerson.ts): the payer signs, the receiver checks the
// code and countersigns, and the receiver's node gets the whole payment. Real
// ML-DSA keys throughout, so every signature here is one the node would check.

function party(seed: number) {
  const kp = ml_dsa65.keygen(new Uint8Array(32).fill(seed));
  const publicKey = bytesToHex(kp.publicKey);
  return { accountId: deriveAccountId(publicKey), publicKey, privateKey: bytesToHex(kp.secretKey) };
}
const payer = party(1);
const receiver = party(2);
const stranger = party(3);

const DOMAIN: ChainDomain = { networkId: 'ae-test', genesisHash: 'f'.repeat(64) };
const T0 = 1_790_000_000;

function make(over: Partial<Omit<InPersonPayment, 'networkId' | 'genesisHash' | 'signature'>> = {}): InPersonPayment {
  return makeInPersonPayment(
    {
      from: payer.accountId,
      to: receiver.accountId,
      amount: '123450000000', // 1,234.50 points
      pointType: 'active',
      recipientIsHuman: true,
      memo: 'Bread, ünïcode and "quotes"',
      timestamp: T0,
      ...over,
    },
    payer.privateKey,
    DOMAIN,
  );
}

/** The receiver's node: knows the payer, and has not seen the payment yet. */
function deps(over: Partial<ReviewDeps> = {}): ReviewDeps {
  return {
    me: receiver.accountId,
    domain: DOMAIN,
    now: T0 + 60,
    getAccount: async (id) =>
      id === payer.accountId
        ? { success: true, data: { publicKey: payer.publicKey, percentHuman: 100, type: 'individual' } }
        : { success: false, data: { publicKey: '', percentHuman: 0, type: '' }, error: { code: 'NOT_FOUND', message: 'Account not found' } },
    getTransaction: async () => ({ success: false, data: null, error: { code: 'NOT_FOUND', message: 'Transaction not found' } }),
    ...over,
  };
}

/** Change one field of a code without re-signing it, as a tamperer would. */
function tamper(code: string, change: (fields: Record<string, unknown>) => void): string {
  const [prefix, head, sig] = code.split('.');
  const fields = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(head.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
  change(fields);
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return [prefix, b64, sig].join('.');
}

describe('paying in person: the happy path', () => {
  it('a code made by the payer is read, checked, countersigned and submitted with isInPerson and both signatures', async () => {
    const payment = make();
    const code = encodeInPersonCode(payment);
    expect(code.startsWith('AEPAY1.')).toBe(true);

    // Through the QR loop: parts out of order, some twice.
    const parts = qrParts(code);
    expect(parts.length).toBeGreaterThan(1);
    const collector = new QrPartCollector();
    let whole: string | null = null;
    for (const part of [...parts].reverse().concat(parts[0])) {
      const step = collector.add(part);
      if (step.kind === 'code') whole = step.code;
    }
    expect(whole).toBe(code);

    const review = await reviewInPersonCode(whole!, deps());
    expect(review.ok).toBe(true);
    if (!review.ok) return;
    expect(review.payment).toEqual(payment);
    expect(review.expiresAt).toBe(T0 + IN_PERSON_CODE_LIFETIME_SEC);

    const receiverSignature = countersignInPersonPayment(review.payment, receiver.privateKey, DOMAIN);
    const body = inPersonSubmission(review.payment, receiverSignature);
    expect(body).toEqual({
      accountId: payer.accountId,
      timestamp: T0,
      signature: payment.signature,
      payload: {
        to: receiver.accountId,
        amount: '123450000000',
        pointType: 'active',
        isInPerson: true,
        recipientIsHuman: true,
        memo: 'Bread, ünïcode and "quotes"',
        receiverSignature,
      },
    });

    // The node's two checks: the payer's signature and the receiver's, over
    // the same seven fields (isInPerson true) and the same timestamp.
    const signed = { ...body.payload, from: body.accountId };
    expect(signed.isInPerson).toBe(true);
    expect(verifyTransaction(inPersonSigningPayload(review.payment), T0, body.signature, payer.publicKey, DOMAIN)).toBe(true);
    expect(verifyTransaction(inPersonSigningPayload(review.payment), T0, receiverSignature, receiver.publicKey, DOMAIN)).toBe(true);
    // And neither signature passes for the other key.
    expect(verifyTransaction(inPersonSigningPayload(review.payment), T0, receiverSignature, payer.publicKey, DOMAIN)).toBe(false);
  });

  it('names the transaction the way the node does (sha256 of "ae.txid.v1\\n" + signature)', () => {
    const { signature } = make();
    expect(inPersonTxId(signature)).toBe(createHash('sha256').update(`ae.txid.v1\n${signature}`).digest('hex'));
  });

  it('reads a pasted code that a messaging app broke into lines', () => {
    const payment = make();
    const broken = encodeInPersonCode(payment).match(/.{1,60}/g)!.join('\n  ');
    expect(decodeInPersonCode(`  ${broken}\n`)).toEqual({ ok: true, payment });
  });

  it('keeps each QR part small enough for a camera to read off a screen', () => {
    for (const part of qrParts(encodeInPersonCode(make({ memo: 'x'.repeat(140) })))) {
      expect(QRCode.create(part, { errorCorrectionLevel: 'L' }).version).toBeLessThanOrEqual(20);
    }
  });

  it('works out what the receiver gets the way the node does', () => {
    const full = { percentHuman: 100, type: 'individual' };
    expect(inPersonReceived('10000000000', 'active', full)).toEqual({ burn: 0n, fee: 50000000n, net: 9950000000n });
    // Half human: half of a daily-point payment burns, the fee is on the rest.
    expect(inPersonReceived('10000000000', 'active', { percentHuman: 50, type: 'individual' })).toEqual({ burn: 5000000000n, fee: 25000000n, net: 4975000000n });
    // Earned points are never discounted.
    expect(inPersonReceived('10000000000', 'earned', { percentHuman: 50, type: 'individual' })).toEqual({ burn: 0n, fee: 50000000n, net: 9950000000n });
  });
});

describe('paying in person: codes that must be refused', () => {
  it('refuses a code for another account, naming the account it is for', async () => {
    const code = encodeInPersonCode(make());
    const review = await reviewInPersonCode(code, deps({ me: stranger.accountId }));
    expect(review.ok).toBe(false);
    if (review.ok) return;
    expect(review.problem).toContain('not yours');
    expect(review.problem).toContain(receiver.accountId);
  });

  it('refuses a code whose amount was changed after it was signed', async () => {
    const code = tamper(encodeInPersonCode(make()), (f) => { f.amount = '999900000000'; });
    // It still reads as a code, so the check that catches it is the signature.
    expect(decodeInPersonCode(code).ok).toBe(true);
    const review = await reviewInPersonCode(code, deps());
    expect(review.ok).toBe(false);
    if (!review.ok) expect(review.problem).toContain('changed after it was made');
  });

  it('refuses a code whose receiver was swapped, even by the new receiver', async () => {
    const code = tamper(encodeInPersonCode(make()), (f) => { f.to = stranger.accountId; });
    const review = await reviewInPersonCode(code, deps({ me: stranger.accountId }));
    expect(review.ok).toBe(false);
    if (!review.ok) expect(review.problem).toContain('changed after it was made');
  });

  it('refuses a code for another network', async () => {
    const code = encodeInPersonCode(make());
    for (const other of [{ ...DOMAIN, networkId: 'ae-mainnet' }, { ...DOMAIN, genesisHash: 'e'.repeat(64) }]) {
      const review = await reviewInPersonCode(code, deps({ domain: other }));
      expect(review.ok).toBe(false);
      if (!review.ok) expect(review.problem).toContain('different Alignment Economy network');
    }
  });

  it('refuses a code that ran out, and one dated in the future', async () => {
    const code = encodeInPersonCode(make());
    const late = await reviewInPersonCode(code, deps({ now: T0 + IN_PERSON_CODE_LIFETIME_SEC + 120 }));
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.problem).toContain('ran out 2 minutes ago');
    // Still fine at the last second.
    expect((await reviewInPersonCode(code, deps({ now: T0 + IN_PERSON_CODE_LIFETIME_SEC }))).ok).toBe(true);

    const early = await reviewInPersonCode(code, deps({ now: T0 - 10 * 60 }));
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.problem).toContain('dated in the future');
  });

  it('refuses a code already used', async () => {
    const payment = make();
    const review = await reviewInPersonCode(encodeInPersonCode(payment), deps({
      getTransaction: async (id) => (id === inPersonTxId(payment.signature)
        ? { success: true, data: { id } }
        : { success: false, data: null, error: { code: 'NOT_FOUND', message: '' } }),
    }));
    expect(review.ok).toBe(false);
    if (!review.ok) expect(review.problem).toContain('already accepted');
  });

  it('tells the payer their own code is for the other person to scan', async () => {
    const review = await reviewInPersonCode(encodeInPersonCode(make()), deps({ me: payer.accountId }));
    expect(review.ok).toBe(false);
    if (!review.ok) expect(review.problem).toContain('your own payment code');
  });

  it('refuses a payer the network does not know', async () => {
    const review = await reviewInPersonCode(encodeInPersonCode(make()), deps({
      getAccount: async () => ({ success: false, data: { publicKey: '', percentHuman: 0, type: '' }, error: { code: 'NOT_FOUND', message: '' } }),
    }));
    expect(review.ok).toBe(false);
    if (!review.ok) expect(review.problem).toContain(payer.accountId);
  });

  it('says plainly when the text is not a code, or only part of one', () => {
    const code = encodeInPersonCode(make());
    const notCode = decodeInPersonCode('hello');
    expect(!notCode.ok && notCode.problem).toContain("isn't an Alignment Economy payment code");
    for (const broken of [code.slice(0, code.length - 10), code.slice(0, 60), `${code}.extra`, code.replace('AEPAY1.', 'AEPAY1.!')]) {
      const d = decodeInPersonCode(broken);
      expect(d.ok).toBe(false);
      if (!d.ok) expect(d.problem).toContain('damaged or incomplete');
    }
  });

  it('turns the node refusing a confirmed payment into plain words', () => {
    const payment = make();
    expect(inPersonSubmitProblem({ code: 'INSUFFICIENT_BALANCE', message: 'x' }, payment)).toContain("doesn't have enough Daily points");
    expect(inPersonSubmitProblem({ code: 'DUPLICATE_TRANSACTION', message: 'x' }, payment)).toContain('already accepted');
    expect(inPersonSubmitProblem({ code: 'SOMETHING_NEW', message: 'The node said no' }, payment)).toBe('The node said no');
  });
});

describe('QR parts', () => {
  it('start over when parts of a newer code arrive, and never mix two codes', () => {
    const first = qrParts(encodeInPersonCode(make()));
    const newer = encodeInPersonCode(make({ timestamp: T0 + 30 }));
    const second = qrParts(newer);
    const collector = new QrPartCollector();
    collector.add(first[0]);
    collector.add(first[1]);
    const switched = collector.add(second[0]);
    expect(switched).toEqual({ kind: 'part', have: 1, of: second.length });
    let last;
    for (const part of second.slice(1)) last = collector.add(part);
    expect(last).toEqual({ kind: 'code', code: newer });
  });

  it('pass on anything else it reads, such as an account number', () => {
    expect(new QrPartCollector().add(receiver.accountId)).toEqual({ kind: 'other', text: receiver.accountId });
  });

  it('starts again on a misread piece instead of offering a broken code', () => {
    const parts = qrParts(encodeInPersonCode(make()));
    const collector = new QrPartCollector();
    const bad = parts[1].slice(0, -1) + (parts[1].endsWith('A') ? 'B' : 'A');
    collector.add(parts[0]);
    collector.add(bad);
    let last;
    for (const part of parts.slice(2)) last = collector.add(part);
    expect(last).toEqual({ kind: 'part', have: 0, of: parts.length });
  });
});
