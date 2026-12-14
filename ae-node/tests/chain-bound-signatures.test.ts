// Payments, signed API requests, WebSocket subscribes and validator
// register/deregister intents are signed for one chain: its network id AND its
// genesis block hash (core/chain-domain.ts).
//
// A network id is only a label. Two chains share one when a stopped chain is
// restarted under the same people (continuation genesis), or when two
// developers each run "ae-local". Signed over the network id alone, a payment
// or an intent to join the validator set made on one of them was valid on the
// other, letter for letter, and anyone holding a copy could replay it there.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';

import { chainDomain, type ChainDomain } from '../src/core/chain-domain.js';
import { signTransactionPayload, verifyTransactionPayload } from '../src/core/crypto.js';
import { processTransaction } from '../src/core/transaction.js';
import { signSubscribe, verifySubscribeSignature } from '../src/core/request-signing.js';
import {
  signDuty,
  signSeatConsent,
  signValidatorEnroll,
  verifyValidatorChange,
} from '../src/core/consensus/validator-change.js';
import { generateNodeIdentity, generateVrfKeyPair } from '../src/network/node-identity.js';
import { createApp } from '../src/api/server.js';
import { registerMiner } from '../src/mining/registration.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
import { stateChainNetwork, openStateChainNode, type StateChainNetwork } from './helpers/state-chain.js';
import { signedBody } from './helpers/auth.js';

const NETWORK = 'ae-test-bound';

/** A real chain (block 0 from a genesis file), and the same network id with another genesis. */
function twoChainsOneName(): { net: StateChainNetwork; db: DatabaseSync; here: ChainDomain; elsewhere: ChainDomain } {
  const t0 = Math.floor(Date.now() / 1000);
  const net = stateChainNetwork({ networkId: NETWORK, genesisTimestamp: t0 - 60 });
  const db = openStateChainNode(net.spec);
  const here = chainDomain(db);
  // A chain started from another genesis file under the same name.
  const other = openStateChainNode(stateChainNetwork({ networkId: NETWORK, genesisTimestamp: t0 - 30 }).spec);
  const elsewhere = chainDomain(other);
  other.close();
  assert.equal(here.networkId, elsewhere.networkId);
  assert.notEqual(here.genesisHash, elsewhere.genesisHash);
  return { net, db, here, elsewhere };
}

function post(app: ReturnType<typeof createApp>, path: string, body: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const text = JSON.stringify(body);
      const req = http.request(
        `http://127.0.0.1:${port}${path}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) } },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode!, data: JSON.parse(data) });
          });
        },
      );
      req.on('error', (e) => {
        server.close();
        reject(e);
      });
      req.end(text);
    });
  });
}

describe('signatures name the chain, not just the network', () => {
  it('a payment signed for another chain with the same network id is refused', () => {
    const { net, db, here, elsewhere } = twoChainsOneName();
    const to = net.keystores[0].accountId;
    const ts = Math.floor(Date.now() / 1000);
    const payload = {
      from: net.alice.id,
      to,
      amount: (5n * PRECISION).toString(),
      pointType: 'earned',
      isInPerson: false,
      recipientIsHuman: false,
      memo: '',
    };
    const input = (signature: string) => ({
      from: net.alice.id,
      to,
      amount: 5n * PRECISION,
      pointType: 'earned' as const,
      timestamp: ts,
      signature,
    });
    const forOther = signTransactionPayload(payload, ts, net.alice.priv, elsewhere);
    assert.equal(verifyTransactionPayload(payload, ts, forOther, net.alice.pub, here), false);
    assert.throws(() => processTransaction(db, input(forOther)), /Invalid transaction signature/);
    const forThis = signTransactionPayload(payload, ts, net.alice.priv, here);
    assert.ok(processTransaction(db, input(forThis)).transaction.id);
    db.close();
  });

  it('a signed API request for another chain with the same network id is refused', async () => {
    resetRateLimits();
    const { net, db, elsewhere } = twoChainsOneName();
    const app = createApp(db);
    const payload = { contactAccountId: net.keystores[0].accountId, nickname: 'Validator' };
    const wrong = await post(app, '/api/v1/contacts', signedBody('POST', '/api/v1/contacts', net.alice.id, net.alice.priv, payload, elsewhere));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.error.code, 'AUTH_INVALID');
    const right = await post(app, '/api/v1/contacts', signedBody('POST', '/api/v1/contacts', net.alice.id, net.alice.priv, payload, { db }));
    assert.equal(right.status, 200, JSON.stringify(right.data));
    db.close();
  });

  it('a WebSocket subscribe signed for another chain does not verify here', () => {
    const { net, db, here, elsewhere } = twoChainsOneName();
    const fields = { accountId: net.alice.id, role: 'participant', timestamp: 1_700_000_000, nonce: '0'.repeat(32) };
    const sig = signSubscribe({ ...elsewhere, ...fields }, net.alice.priv);
    assert.equal(verifySubscribeSignature({ ...here, ...fields }, sig, net.alice.pub), false);
    assert.equal(verifySubscribeSignature({ ...elsewhere, ...fields }, sig, net.alice.pub), true);
    db.close();
  });

  it('enrolling a computer, and coming on or off duty, signed for another chain is refused', async () => {
    resetRateLimits();
    const { net, db, here, elsewhere } = twoChainsOneName();
    const node = generateNodeIdentity();
    const vrf = generateVrfKeyPair();
    const enroll = (consentDomain: ChainDomain, accountDomain: ChainDomain) =>
      signValidatorEnroll({
        domain: accountDomain,
        accountId: net.alice.id,
        accountPrivateKey: net.alice.priv,
        consent: signSeatConsent({ domain: consentDomain, accountId: net.alice.id, node, vrf, timestamp: Math.floor(Date.now() / 1000) }),
      });
    const forOther = enroll(elsewhere, elsewhere);
    assert.equal(verifyValidatorChange(forOther, net.alice.pub, here), false);
    assert.equal(verifyValidatorChange(forOther, net.alice.pub, elsewhere), true);
    // Both the account and its computer sign for a chain: one of them is not enough.
    assert.equal(verifyValidatorChange(enroll(elsewhere, here), net.alice.pub, here), false);
    assert.equal(verifyValidatorChange(enroll(here, elsewhere), net.alice.pub, here), false);
    const duty = { type: 'off' as const, accountId: net.alice.id, nodePublicKey: node.publicKey, seq: 1, height: 0, blockHash: 'ab'.repeat(32), nodeSecretKey: node.secretKey };
    assert.equal(verifyValidatorChange(signDuty({ ...duty, domain: elsewhere }), net.alice.pub, here), false);
    assert.equal(verifyValidatorChange(signDuty({ ...duty, domain: here }), net.alice.pub, here), true);

    registerMiner(db, net.alice.id);
    const app = createApp(db);
    const refused = await post(app, '/api/v1/validators/enroll', { change: forOther });
    assert.equal(refused.status, 401);
    assert.equal(refused.data.error.code, 'INVALID_SIGNATURE');
    const taken = await post(app, '/api/v1/validators/enroll', { change: enroll(here, here) });
    assert.equal(taken.status, 200, JSON.stringify(taken.data));
    db.close();
  });
});
