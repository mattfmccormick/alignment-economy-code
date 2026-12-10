// The court API after the cutover: routes only check, queue and gossip signed
// court operations; reads come from the chain tables. Votes stay sealed in the
// API until revealed.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { chainBinding, pendingCourtOperationCount, type CourtOperation } from '../src/court/court-operation.js';
import { selectCourtOperationsForBlock } from '../src/court/admission.js';
import { signedBody } from './helpers/auth.js';
import { genesisBlockHash } from '../src/node/genesis-config.js';
import { makeCourtNetwork, openCourtNode, commitCourt, type CourtNetwork } from './helpers/court-chain.js';
import { commitOp, seatJury } from './helpers/court-case.js';

function call(app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const port = (server.address() as { port: number }).port;
      const text = body ? JSON.stringify(body) : undefined;
      const req = http.request(`http://127.0.0.1:${port}${path}`, { method, headers: text ? { 'Content-Type': 'application/json' } : {} }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          server.close();
          resolve({ status: res.statusCode!, data: JSON.parse(data) });
        });
      });
      req.on('error', (e) => {
        server.close();
        reject(e);
      });
      if (text) req.write(text);
      req.end();
    });
  });
}

function post(app: ReturnType<typeof createApp>, net: CourtNetwork, signer: string, path: string, op: CourtOperation) {
  const a = net.actor(signer);
  return call(app, 'POST', path, signedBody('POST', path, a.accountId, a.privateKey, { op }, { networkId: net.set.spec.networkId, genesisHash: genesisBlockHash(net.set.spec) }));
}

function fileNow(net: CourtNetwork, db: DatabaseSync, by = 'alice'): CourtOperation {
  return net.sign(db, by, {
    type: 'court_file', defendantId: net.actor('bob').accountId, caseType: 'not_human', counterpartId: '', stakePercent: 10, text: 'Opening.', attachments: [],
    timestamp: Math.floor(Date.now() / 1000),
  });
}

describe('court routes (signed operation submitters)', () => {
  beforeEach(() => resetRateLimits());

  it('queues a checked filing and answers pending with the case id; the status route names the genesis hash', async () => {
    const net = makeCourtNetwork();
    const db = openCourtNode(net);
    const app = createApp(db);
    const op = fileNow(net, db);
    const res = await post(app, net, 'alice', '/api/v1/court/challenges', op);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.data.status, 'pending');
    assert.match(res.data.data.caseId, /^[0-9a-f]{40}$/);
    assert.equal(pendingCourtOperationCount(db), 1);
    const status = await call(app, 'GET', '/api/v1/status');
    assert.equal(status.data.genesisHash, chainBinding(db).genesisHash);
  });

  it('refuses an operation signed by someone other than the signed-in account, the wrong type, and one that cannot apply', async () => {
    const net = makeCourtNetwork({ extra: ['carol'] });
    const db = openCourtNode(net);
    const app = createApp(db);
    const op = fileNow(net, db);
    const mismatch = await post(app, net, 'juror-1', '/api/v1/court/challenges', op);
    assert.equal(mismatch.status, 403);
    assert.equal(mismatch.data.error.code, 'ACCOUNT_MISMATCH');
    const wrongRoute = await post(app, net, 'alice', '/api/v1/court/cases/' + 'ab'.repeat(20) + '/withdraw', op);
    assert.equal(wrongRoute.status, 400);
    const notMiner = await post(app, net, 'carol', '/api/v1/court/challenges', fileNow(net, db, 'carol'));
    assert.equal(notMiner.status, 400);
    assert.equal(notMiner.data.error.code, 'OP_NOT_APPLICABLE');
    assert.equal(pendingCourtOperationCount(db), 0);
  });

  it('reads come from the chain: the jury is public, votes are sealed until revealed', async () => {
    const net = makeCourtNetwork({ jurors: 3 });
    const db = openCourtNode(net);
    const app = createApp(db);
    const filed = await post(app, net, 'alice', '/api/v1/court/challenges', fileNow(net, db));
    const caseId = filed.data.data.caseId as string;
    commitCourt([db], { court: selectCourtOperationsForBlock(db, Math.floor(Date.now() / 1000)), advance: Math.floor(Date.now() / 1000) - (db.prepare('SELECT MAX(timestamp) AS t FROM blocks').get() as { t: number }).t });
    const jury = seatJury(net, [db], caseId);
    commitCourt([db], { court: [commitOp(net, db, jury[0], caseId, 1, 'not_human')] });
    const detail = await call(app, 'GET', `/api/v1/court/cases/${caseId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.data.case.status, 'voting');
    assert.equal(detail.data.data.jury.length, 3);
    const seat = detail.data.data.jury.find((j: { jurorAccountId: string }) => j.jurorAccountId === net.actor(jury[0]).accountId);
    assert.equal(seat.committed, true);
    assert.equal(seat.vote, null);
    assert.equal(detail.data.data.arguments[0].text, 'Opening.');
    const duty = await call(app, 'GET', `/api/v1/court/jury-duty/${net.actor(jury[1]).accountId}`);
    assert.equal(duty.data.data[0].caseId, caseId);
    assert.equal(duty.data.data[0].committed, false);
    const mine = await call(app, 'GET', `/api/v1/court/my-cases/${net.actor('bob').accountId}`);
    assert.equal(mine.data.data[0].role, 'defendant');
  });
});
