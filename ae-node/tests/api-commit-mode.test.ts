// The HTTP API runs commit-time execution unless told otherwise.
//
// createApp used to default to receipt-time execution (balances move the
// moment the API accepts a payment), while every real node runs commit-time
// execution (a payment is pending until the block carrying it commits). So no
// HTTP-level test exercised the model production actually runs, which is how
// a node that accepted payments and never settled them went unnoticed
// (state-of-the-code item 13). These tests pin the default and the behaviour a
// wallet sees through it.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'http';

import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createAccount } from '../src/core/account.js';
import { transactionStore } from '../src/core/transaction.js';
import { createApp, type CreateAppOptions } from '../src/api/server.js';
import { signTransactionPayload } from '../src/core/crypto.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
import { commitPendingTransactions } from './helpers/commit-block.js';

interface Ctx {
  db: DatabaseSync;
  server: Server;
  base: string;
  alice: { id: string; priv: string };
  bob: { id: string };
}

const STARTING = 1000n * PRECISION;

async function boot(opts: CreateAppOptions = {}): Promise<Ctx> {
  resetRateLimits();
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  const a = createAccount(db, 'individual', 1, 100);
  const b = createAccount(db, 'individual', 1, 100);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run(STARTING.toString(), a.account.id);

  const server = createServer(createApp(db, opts));
  const port: number = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  return {
    db,
    server,
    base: `http://127.0.0.1:${port}/api/v1`,
    alice: { id: a.account.id, priv: a.privateKey },
    bob: { id: b.account.id },
  };
}

function payment(ctx: Ctx, amountPts: number, timestamp: number) {
  const payload = {
    from: ctx.alice.id,
    to: ctx.bob.id,
    amount: (BigInt(amountPts) * PRECISION).toString(),
    pointType: 'earned',
    isInPerson: false,
    recipientIsHuman: false,
    memo: '',
  };
  return {
    accountId: ctx.alice.id,
    timestamp,
    signature: signTransactionPayload(payload, timestamp, ctx.alice.priv),
    payload: {
      to: payload.to,
      amount: payload.amount,
      pointType: payload.pointType,
      isInPerson: false,
      recipientIsHuman: false,
      memo: '',
    },
  };
}

async function send(ctx: Ctx, body: unknown) {
  const res = await fetch(`${ctx.base}/transactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function earned(ctx: Ctx, accountId: string): Promise<bigint> {
  const r = (await fetch(`${ctx.base}/accounts/${accountId}`).then((x) => x.json())) as any;
  return BigInt(r.data.earnedBalance);
}

const now = () => Math.floor(Date.now() / 1000);

describe('HTTP API: commit-time execution by default', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot();
  });
  afterEach(() => {
    ctx.server.close();
    ctx.db.close();
  });

  it('a payment is pending, and moves nothing, until a block applies it', async () => {
    const sent = await send(ctx, payment(ctx, 10, now()));
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.data.pending, true);
    const txId: string = sent.body.data.transaction.id;
    const net = BigInt(sent.body.data.transaction.netAmount);

    assert.equal(await earned(ctx, ctx.alice.id), STARTING, 'sender untouched before the block');
    assert.equal(await earned(ctx, ctx.bob.id), 0n, 'recipient untouched before the block');
    const filed = (await fetch(`${ctx.base}/transactions/${txId}`).then((r) => r.json())) as any;
    assert.equal(filed.data.blockNumber, null, 'filed, not yet in a block');

    const block = commitPendingTransactions(ctx.db);
    assert.deepEqual(block.applied, [txId]);

    assert.equal(await earned(ctx, ctx.alice.id), STARTING - 10n * PRECISION);
    assert.equal(await earned(ctx, ctx.bob.id), net);
    const settled = (await fetch(`${ctx.base}/transactions/${txId}`).then((r) => r.json())) as any;
    assert.equal(settled.data.blockNumber, block.height);
  });

  it('refuses a second payment that a pending one already promised', async () => {
    const first = await send(ctx, payment(ctx, 600, now()));
    assert.equal(first.status, 200, JSON.stringify(first.body));

    // The raw balance still reads 1,000 because nothing has settled. Without
    // netting off what is in flight, this second 600 would be accepted too.
    const second = await send(ctx, payment(ctx, 600, now() + 1));
    assert.equal(second.status, 400, JSON.stringify(second.body));
    assert.equal(second.body.error.code, 'INSUFFICIENT_BALANCE');
    assert.match(second.body.error.message, /pending/);

    assert.equal(commitPendingTransactions(ctx.db).applied.length, 1);
    assert.equal(await earned(ctx, ctx.alice.id), STARTING - 600n * PRECISION);
  });

  it('refuses a payment signed more than an hour ago, and files nothing', async () => {
    const stale = await send(ctx, payment(ctx, 10, now() - 2 * 3600));
    assert.equal(stale.status, 400, JSON.stringify(stale.body));
    assert.equal(stale.body.error.code, 'TX_EXPIRED');
    assert.equal(transactionStore(ctx.db).findUnblockedTransactions().length, 0);
    assert.equal(await earned(ctx, ctx.alice.id), STARTING);
  });
});

describe('HTTP API: receipt-time execution is an explicit opt-in', () => {
  it('settles on the spot only when asked for', async () => {
    const ctx = await boot({ executionMode: 'receipt' });
    try {
      const sent = await send(ctx, payment(ctx, 10, now()));
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      assert.equal(sent.body.data.pending, false);
      assert.equal(await earned(ctx, ctx.alice.id), STARTING - 10n * PRECISION);
      assert.equal(commitPendingTransactions(ctx.db).applied.length, 0, 'nothing left to apply');
    } finally {
      ctx.server.close();
      ctx.db.close();
    }
  });
});
