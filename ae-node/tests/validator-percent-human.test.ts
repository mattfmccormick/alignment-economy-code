// A validator seat belongs to a verified human.
//
// consensus.validator_min_percent_human (default 90) is the lowest
// percent-human score an account may register as a validator with. Checked
// when a registration is queued (API), when a block applies it (the lane skips
// it on every node), and in a genesis file (founding validators start at 100).
//
// What this does NOT give: one validator per human. A verified person can
// still hold several accounts that each reach the floor only if each passes
// verification; nothing on chain links two accounts to one person.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';

import { generateKeyPair, deriveAccountId } from '../src/core/crypto.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { PRECISION } from '../src/core/constants.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import {
  signValidatorChangeRegister,
  validateValidatorChangeApplicable,
} from '../src/core/consensus/validator-change.js';
import { generateNodeIdentity } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { validateGenesisSpec } from '../src/node/genesis-config.js';
import { createApp } from '../src/api/server.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { makeNetwork, openNode, commitOnAll, GENESIS_TS } from './helpers/lane-chain.js';
import { testVrfPublicKey } from './helpers/block-vrf.js';

function candidate(dbs: DatabaseSync[], percentHuman: number) {
  const kp = generateKeyPair();
  const id = deriveAccountId(kp.publicKey);
  for (const db of dbs) {
    db.prepare(
      'INSERT INTO accounts (id, public_key, type, percent_human, joined_day, created_at, earned_balance) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, kp.publicKey, 'individual', percentHuman, 0, 0, (1000n * PRECISION).toString());
  }
  // Remembered, since once seated it may be scheduled to propose (helpers/block-vrf.ts).
  const vrfPublicKey = testVrfPublicKey(id);
  const register = (timestamp: number) =>
    signValidatorChangeRegister({
      accountId: id,
      nodePublicKey: generateNodeIdentity().publicKey,
      vrfPublicKey,
      stake: (200n * PRECISION).toString(),
      timestamp,
      accountPrivateKey: kp.privateKey,
      domain: chainDomain(dbs[0]),
    });
  return { id, register };
}

function post(db: DatabaseSync, path: string, body: unknown): Promise<{ status: number; data: any }> {
  const app = createApp(db);
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const payload = JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port: (server.address() as { port: number }).port,
          path,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        (r) => {
          let data = '';
          r.on('data', (c) => (data += c));
          r.on('end', () => {
            server.close();
            resolve({ status: r.statusCode!, data: JSON.parse(data) });
          });
        },
      );
      req.on('error', (e) => {
        server.close();
        reject(e);
      });
      req.write(payload);
      req.end();
    });
  });
}

describe('validators need consensus.validator_min_percent_human', () => {
  it('a block skips a registration below the floor, on every node; at the floor it applies', () => {
    const net = makeNetwork({ validators: 4 });
    const a = openNode(net);
    const b = openNode(net);
    const low = candidate([a, b], 89);
    const ok = candidate([a, b], 90);
    const ts = GENESIS_TS + 10;
    assert.match(validateValidatorChangeApplicable(a, low.register(ts), ts, 1) ?? '', /percent-human score of 89; a validator needs at least 90/);
    commitOnAll([a, b], { validatorChanges: [low.register(ts), ok.register(ts)] });
    for (const db of [a, b]) {
      const set = new SqliteValidatorSet(db);
      assert.equal(set.findByAccountId(low.id), null, 'below the floor: skipped');
      assert.equal(set.findByAccountId(ok.id)?.isActive, true, 'at the floor: seated');
    }
  });

  it('the API refuses to queue a registration below the floor', async () => {
    resetRateLimits();
    const net = makeNetwork({ validators: 4 });
    const db = openNode(net);
    const low = candidate([db], 50);
    const res = await post(db, '/api/v1/validators/propose-register', { change: low.register(Math.floor(Date.now() / 1000)) });
    assert.equal(res.status, 400);
    assert.match(res.data.error.message, /a validator needs at least 90/);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM pending_validator_changes').get() as { n: number }).n, 0);
  });

  it('the floor is a network setting: a genesis may lower it, and it is read from the chain', () => {
    const net = makeNetwork({ validators: 4, protocolParams: { 'consensus.validator_min_percent_human': 40 } });
    const db = openNode(net);
    const c = candidate([db], 50);
    const ts = GENESIS_TS + 10;
    assert.equal(validateValidatorChangeApplicable(db, c.register(ts), ts, 1), null);
  });

  it('a genesis file refuses a founding validator below the floor; genesis:init seats them at 100', () => {
    const net = makeNetwork({ validators: 2 });
    for (const acct of net.spec.accounts.filter((x) => x.validator)) assert.equal(acct.percentHuman, 100);
    const raw = JSON.parse(JSON.stringify(net.spec));
    raw.accounts[0].percentHuman = 80;
    assert.throws(() => validateGenesisSpec(raw), /percentHuman 80, below consensus\.validator_min_percent_human \(90\)/);
    // A genesis that lowers the floor may seat it.
    raw.protocolParams['consensus.validator_min_percent_human'] = 80;
    assert.doesNotThrow(() => validateGenesisSpec(raw));
  });
});
