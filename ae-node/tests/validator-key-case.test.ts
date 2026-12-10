// Validator keys have one spelling: lower-case hex (wave 5 leftovers, item 4).
//
// Votes and proposals carry a validator's node key as lower-case hex and are
// matched to its seat by string. Validator registration accepted upper-case
// node and VRF keys (/^[0-9a-fA-F]{64}$/), so such a seat could never vote
// (dead stake, a halt once those seats hold a third), and the same key in
// another case slipped past the node-key and VRF-key uniqueness checks. The
// continuation validator list had the same hole, and a hand-edited node key
// file in upper case made a node every peer refused.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { makeNetwork, openNode } from './helpers/lane-chain.js';
import {
  checkValidatorRegistration,
  deregisterValidator,
  MIN_VALIDATOR_STAKE,
} from '../src/core/consensus/registration.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { validateContinuation, CONTINUATION_FORMAT } from '../src/node/continuation.js';
import { STATE_ROOT_VERSION } from '../src/core/state-root.js';
import { generateNodeIdentity, loadOrCreateNodeIdentity } from '../src/network/node-identity.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('validator registration takes lower-case keys only', () => {
  it("an upper-case copy of another validator's node key is refused, not treated as a new key", () => {
    const net = makeNetwork({ validators: 3 });
    const db = openNode(net);
    const [v1, v2] = net.keystores;
    // validator-2 steps down; its account is still a verified human with savings.
    deregisterValidator(db, { accountId: v2.accountId, now: 1_790_000_100 });
    const freshVrf = Ed25519VrfProvider.generateKeyPair().publicKey;

    const taken = checkValidatorRegistration(db, {
      accountId: v2.accountId,
      nodePublicKey: v1.publicKey.toUpperCase(),
      vrfPublicKey: freshVrf,
      stake: MIN_VALIDATOR_STAKE,
    });
    assert.match(taken ?? 'accepted', /lower-case/, 'the same key in upper case is not a new key');

    const vrfUpper = checkValidatorRegistration(db, {
      accountId: v2.accountId,
      nodePublicKey: generateNodeIdentity().publicKey,
      vrfPublicKey: freshVrf.toUpperCase(),
      stake: MIN_VALIDATOR_STAKE,
    });
    assert.match(vrfUpper ?? 'accepted', /vrfPublicKey .*lower-case/);

    // The same registration in lower case is fine: only the spelling was wrong.
    assert.equal(
      checkValidatorRegistration(db, {
        accountId: v2.accountId,
        nodePublicKey: generateNodeIdentity().publicKey,
        vrfPublicKey: freshVrf,
        stake: MIN_VALIDATOR_STAKE,
      }),
      null,
    );
    // Nothing was seated by the refused checks.
    assert.equal(new SqliteValidatorSet(db).listActive().length, 2);
  });
});

describe('a continuation validator list takes lower-case keys only', () => {
  function continuationWith(nodePublicKey: string, vrfPublicKey: string): unknown {
    return {
      format: CONTINUATION_FORMAT,
      previous: { networkId: 'ae-old', height: 5, blockHash: 'ab'.repeat(32), stateRoot: 'cd'.repeat(32) },
      stateRootVersion: STATE_ROOT_VERSION,
      validators: [{ accountId: 'ef'.repeat(20), nodePublicKey, vrfPublicKey, stake: '100' }],
      state: {},
    };
  }

  it('refuses an upper-case node or VRF key, saying to drop that validator', () => {
    const node = generateNodeIdentity().publicKey;
    const vrf = Ed25519VrfProvider.generateKeyPair().publicKey;
    assert.throws(
      () => validateContinuation(continuationWith(node.toUpperCase(), vrf), 'ae-new'),
      /nodePublicKey must be 64 lower-case hex characters.*drop it/,
    );
    assert.throws(
      () => validateContinuation(continuationWith(node, vrf.toUpperCase()), 'ae-new'),
      /vrfPublicKey must be 64 lower-case hex characters/,
    );
    // Lower case gets past the key checks (and on to the state, which this stub leaves out).
    assert.throws(() => validateContinuation(continuationWith(node, vrf), 'ae-new'), /missing table/);
  });
});

describe('a node key file', () => {
  function keyFile(content: unknown): string {
    const d = mkdtempSync(join(tmpdir(), 'ae-key-case-'));
    dirs.push(d);
    const path = join(d, 'node-key.json');
    writeFileSync(path, JSON.stringify(content));
    return path;
  }

  it('with upper-case hex is refused at load, with a plain reason', () => {
    const id = generateNodeIdentity();
    assert.throws(
      () => loadOrCreateNodeIdentity(keyFile({ publicKey: id.publicKey.toUpperCase(), secretKey: id.secretKey })),
      /64 lower-case hex characters/,
    );
    assert.throws(
      () => loadOrCreateNodeIdentity(keyFile({ publicKey: id.publicKey, secretKey: id.secretKey.toUpperCase() })),
      /64 lower-case hex characters/,
    );
  });

  it('whose public key is not the one its secret key makes is refused', () => {
    const id = generateNodeIdentity();
    const other = generateNodeIdentity();
    assert.throws(
      () => loadOrCreateNodeIdentity(keyFile({ publicKey: other.publicKey, secretKey: id.secretKey })),
      /not the key its secretKey makes/,
    );
  });

  it('as the node writes it loads unchanged', () => {
    const id = generateNodeIdentity();
    assert.deepEqual(loadOrCreateNodeIdentity(keyFile(id)), id);
  });
});
