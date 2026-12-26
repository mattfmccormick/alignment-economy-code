// An in-person payment handed to the node by the RECEIVER.
//
// The wallet offered "Pay in person" until December 26, 2026 (taken out to
// keep Send simple; git history has ae-app/src/lib/inPerson.ts): the payer
// signs and shows a code, the receiver's wallet countersigns and submits the
// whole payment to the receiver's own node. The node still takes one. That works because POST /transactions
// has no login: the payer's signature, checked against the payer's key, is the
// authority, whoever hands it over. These tests pin that the existing route
// takes such a payment (and lands it in the payer's history), and refuses one
// whose countersignature is not the `to` account's.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'http';

import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createAccount } from '../src/core/account.js';
import { transactionStore } from '../src/core/transaction.js';
import { createApp } from '../src/api/server.js';
import { signTransactionPayload } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
import { commitPendingTransactions } from './helpers/commit-block.js';

interface Party { id: string; priv: string }
interface Ctx { db: DatabaseSync; server: Server; base: string; payer: Party; receiver: Party; eve: Party }

const STARTING = 1000n * PRECISION;

async function boot(): Promise<Ctx> {
  resetRateLimits();
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  const make = (): Party => {
    const a = createAccount(db, 'individual', 1, 100);
    return { id: a.account.id, priv: a.privateKey };
  };
  const payer = make();
  const receiver = make();
  const eve = make();
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(STARTING.toString(), payer.id);
  const server = createServer(createApp(db));
  const port: number = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  return { db, server, base: `http://127.0.0.1:${port}/api/v1`, payer, receiver, eve };
}

/** The seven signed fields, as the wallet signs them for an in-person payment. */
function signedFields(ctx: Ctx, to: string) {
  return {
    from: ctx.payer.id,
    to,
    amount: (25n * PRECISION).toString(),
    pointType: 'earned',
    isInPerson: true,
    recipientIsHuman: true,
    memo: 'Bread',
  };
}

/** What the receiver's wallet posts: the payer's payment plus a countersignature. */
function body(ctx: Ctx, opts: { to?: string; counterBy?: Party | null; counterSig?: string } = {}) {
  const fields = signedFields(ctx, opts.to ?? ctx.receiver.id);
  const timestamp = Math.floor(Date.now() / 1000);
  const domain = chainDomain(ctx.db);
  const signature = signTransactionPayload(fields, timestamp, ctx.payer.priv, domain);
  const counterBy = opts.counterBy === undefined ? ctx.receiver : opts.counterBy;
  const receiverSignature = opts.counterSig ?? (counterBy ? signTransactionPayload(fields, timestamp, counterBy.priv, domain) : undefined);
  return {
    accountId: ctx.payer.id,
    timestamp,
    signature,
    payload: {
      to: fields.to,
      amount: fields.amount,
      pointType: fields.pointType,
      isInPerson: true,
      recipientIsHuman: true,
      memo: fields.memo,
      ...(receiverSignature ? { receiverSignature } : {}),
    },
  };
}

async function post(ctx: Ctx, b: unknown) {
  const res = await fetch(`${ctx.base}/transactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(b),
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe('POST /transactions: an in-person payment submitted by the receiver', () => {
  let ctx: Ctx;
  beforeEach(async () => { ctx = await boot(); });
  afterEach(() => { ctx.server.close(); ctx.db.close(); });

  it('is accepted with both signatures, settles in a block, and shows in the payer\'s history as in person', async () => {
    const sent = await post(ctx, body(ctx));
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.data.pending, true);
    const txId: string = sent.body.data.transaction.id;

    const filed = transactionStore(ctx.db).findTransactionById(txId);
    assert.ok(filed);
    assert.equal(filed.isInPerson, true);
    assert.equal(filed.recipientIsHuman, true);
    assert.ok(filed.receiverSignature, 'the countersignature is kept with the payment');

    assert.deepEqual(commitPendingTransactions(ctx.db).applied, [txId]);
    const history = (await fetch(`${ctx.base}/accounts/${ctx.payer.id}/transactions`).then((r) => r.json())) as any;
    const row = history.data.transactions.find((t: { id: string }) => t.id === txId);
    assert.ok(row, 'in the payer\'s history');
    assert.equal(row.isInPerson, true);
    assert.equal(row.to, ctx.receiver.id);
    assert.equal(row.receiverSignature, undefined, 'signatures are never echoed');
    const receiver = (await fetch(`${ctx.base}/accounts/${ctx.receiver.id}`).then((r) => r.json())) as any;
    assert.ok(BigInt(receiver.data.earnedBalance) > 0n);
  });

  it('refuses a countersignature by anyone but the `to` account, and files nothing', async () => {
    const byEve = await post(ctx, body(ctx, { counterBy: ctx.eve }));
    assert.equal(byEve.status, 400, JSON.stringify(byEve.body));
    assert.equal(byEve.body.error.code, 'INVALID_COUNTERSIGNATURE');

    const byPayer = await post(ctx, body(ctx, { counterBy: ctx.payer }));
    assert.equal(byPayer.body.error.code, 'INVALID_COUNTERSIGNATURE');

    // Eve can't redirect it to herself either: the payer signed the receiver.
    const redirected = body(ctx);
    const eveCounter = signTransactionPayload({ ...signedFields(ctx, ctx.eve.id) }, redirected.timestamp, ctx.eve.priv, chainDomain(ctx.db));
    const stolen = await post(ctx, { ...redirected, payload: { ...redirected.payload, to: ctx.eve.id, receiverSignature: eveCounter } });
    assert.equal(stolen.status, 400, JSON.stringify(stolen.body));
    assert.equal(stolen.body.error.code, 'INVALID_SIGNATURE');

    assert.equal(transactionStore(ctx.db).findUnblockedTransactions().length, 0);
  });

  it('refuses a bad or missing countersignature', async () => {
    const garbage = await post(ctx, body(ctx, { counterSig: 'ab'.repeat(3309) }));
    assert.equal(garbage.status, 400, JSON.stringify(garbage.body));
    assert.equal(garbage.body.error.code, 'INVALID_COUNTERSIGNATURE');

    const missing = await post(ctx, body(ctx, { counterBy: null }));
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
    assert.equal(missing.body.error.code, 'MISSING_COUNTERSIGNATURE');

    assert.equal(transactionStore(ctx.db).findUnblockedTransactions().length, 0);
  });
});
