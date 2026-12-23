// The wallet's in-person payment code, checked by the node's own rules.
//
// The wallet makes, reads, countersigns and submits an in-person payment by
// itself (ae-app/src/lib/inPerson.ts). Its bytes must be exactly what the node
// checks, or every in-person payment from a real wallet would be refused; and
// its id must be the node's, or the payer's screen would never see it arrive.
// This runs the wallet code against a real node over HTTP, the way
// court-app-signing.test.ts does for court operations (it needs the ae-app
// packages installed).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'http';

import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createAccount } from '../src/core/account.js';
import { createApp } from '../src/api/server.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
import { commitPendingTransactions } from './helpers/commit-block.js';
import * as wallet from '../../ae-app/src/lib/inPerson.js';

interface Ctx {
  db: DatabaseSync;
  server: Server;
  base: string;
  payer: { id: string; priv: string };
  receiver: { id: string; priv: string };
}

async function boot(): Promise<Ctx> {
  resetRateLimits();
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  const a = createAccount(db, 'individual', 1, 100);
  const b = createAccount(db, 'individual', 1, 100);
  db.prepare('UPDATE accounts SET active_balance = ? WHERE id = ?').run((1440n * PRECISION).toString(), a.account.id);
  const server = createServer(createApp(db));
  const port: number = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  return {
    db,
    server,
    base: `http://127.0.0.1:${port}/api/v1`,
    payer: { id: a.account.id, priv: a.privateKey },
    receiver: { id: b.account.id, priv: b.privateKey },
  };
}

const get = (ctx: Ctx) => (path: string) => fetch(`${ctx.base}${path}`).then((r) => r.json()) as Promise<any>;

describe('in-person payments: the wallet code against the node', () => {
  let ctx: Ctx;
  beforeEach(async () => { ctx = await boot(); });
  afterEach(() => { ctx.server.close(); ctx.db.close(); });

  it('a code the wallet makes, reads and countersigns is accepted under the id the wallet expects', async () => {
    const domain = chainDomain(ctx.db);
    const payment = wallet.makeInPersonPayment(
      {
        from: ctx.payer.id,
        to: ctx.receiver.id,
        amount: (12n * PRECISION + PRECISION / 2n).toString(),
        pointType: 'active',
        recipientIsHuman: true,
        memo: 'Bread, "quoted" and ünïcode',
        timestamp: Math.floor(Date.now() / 1000),
      },
      ctx.payer.priv,
      domain,
    );
    const code = wallet.encodeInPersonCode(payment);

    const deps = {
      me: ctx.receiver.id,
      domain,
      now: Math.floor(Date.now() / 1000),
      getAccount: (id: string) => get(ctx)(`/accounts/${id}`),
      getTransaction: (id: string) => get(ctx)(`/transactions/${id}`),
    };
    const review = await wallet.reviewInPersonCode(code, deps);
    assert.equal(review.ok, true, JSON.stringify(review));
    if (!review.ok) return;

    const receiverSignature = wallet.countersignInPersonPayment(review.payment, ctx.receiver.priv, domain);
    const res = await fetch(`${ctx.base}/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(wallet.inPersonSubmission(review.payment, receiverSignature)),
    });
    const sent = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(sent));
    assert.equal(sent.data.transaction.id, wallet.inPersonTxId(payment.signature));

    // The payer's wallet watches for exactly this id.
    commitPendingTransactions(ctx.db);
    const landed = await get(ctx)(`/transactions/${wallet.inPersonTxId(payment.signature)}`);
    assert.equal(landed.data.isInPerson, true);
    assert.ok(landed.data.blockNumber !== null);
    // What the receiver's screen promised is what arrived.
    const promised = wallet.inPersonReceived(payment.amount, payment.pointType, { percentHuman: 100, type: 'individual' });
    assert.equal(landed.data.netAmount, promised.net.toString());

    // And the same code is refused the second time, by the wallet first.
    const again = await wallet.reviewInPersonCode(code, deps);
    assert.equal(again.ok, false);
    if (!again.ok) assert.match(again.problem, /already accepted/);
  });

  it('a code for another network is refused by the wallet, and by the node if sent anyway', async () => {
    const other = { networkId: 'ae-other', genesisHash: 'e'.repeat(64) };
    const payment = wallet.makeInPersonPayment(
      { from: ctx.payer.id, to: ctx.receiver.id, amount: PRECISION.toString(), pointType: 'active', recipientIsHuman: false, memo: '', timestamp: Math.floor(Date.now() / 1000) },
      ctx.payer.priv,
      other,
    );
    const review = await wallet.reviewInPersonCode(wallet.encodeInPersonCode(payment), {
      me: ctx.receiver.id,
      domain: chainDomain(ctx.db),
      now: Math.floor(Date.now() / 1000),
      getAccount: (id: string) => get(ctx)(`/accounts/${id}`),
      getTransaction: (id: string) => get(ctx)(`/transactions/${id}`),
    });
    assert.equal(review.ok, false);

    const counter = wallet.countersignInPersonPayment(payment, ctx.receiver.priv, other);
    const res = await fetch(`${ctx.base}/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(wallet.inPersonSubmission(payment, counter)),
    });
    const refused = (await res.json()) as any;
    assert.equal(res.status, 400);
    assert.equal(refused.error.code, 'INVALID_SIGNATURE');
  });
});
