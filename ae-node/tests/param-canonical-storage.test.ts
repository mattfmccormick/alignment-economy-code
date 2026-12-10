// Protocol params are stored as canonical JSON (December 2026 recovery
// review, item 8).
//
// The stored text of every param is hashed into the state root, but the block
// hash, the genesis hash and the param-change signatures all read values
// canonically (object keys sorted). Stored as plain JSON.stringify, two copies
// of one block or one genesis file whose object-valued setting (the
// verification policy) listed its keys in another order had the same hash but
// left different text behind, and the nodes' state roots split at the next
// block. Now every write stores canonicalParamJson.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { computeStateRoot } from '../src/core/state-root.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { getParam } from '../src/config/params.js';
import { genesisBlockHash, validateGenesisSpec } from '../src/node/genesis-config.js';
import { stateChainNetwork, openStateChainNode, nextStateChainBlock, paramChangeFromAll } from './helpers/state-chain.js';

const NETWORK = 'ae-test-param-text';

/** The same value with every object's keys in reverse order (arrays keep their order). */
function reversedKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reversedKeys);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).reverse()) out[k] = reversedKeys((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

const storedText = (db: ReturnType<typeof openStateChainNode>, key: string) =>
  (db.prepare('SELECT value FROM protocol_params WHERE key = ?').get(key) as { value: string }).value;

describe('object-valued params are stored the same way whatever order their keys arrive in', () => {
  it('one param change, keys in two orders, applied on two nodes: same stored text, same state root', () => {
    const t0 = Math.floor(Date.now() / 1000);
    const { spec, keystores } = stateChainNetwork({ networkId: NETWORK, genesisTimestamp: t0 - 600 });
    const a = openStateChainNode(spec);
    const b = openStateChainNode(spec);

    const policy = getParam<Record<string, unknown>>(a, 'verification_policy');
    const raised = { ...policy, decay: { ...(policy.decay as Record<string, unknown>), monthlyRate: 12 } };
    const change = paramChangeFromAll(a, NETWORK, keystores, 'verification_policy', raised);
    // The approvals sign the canonical value, so the reordered copy carries
    // the same valid signatures and the same block hash.
    const reordered = { ...change, value: reversedKeys(raised) };
    assert.notEqual(JSON.stringify(reordered.value), JSON.stringify(change.value), 'the copies really differ in key order');

    const payloadA = nextStateChainBlock(a, t0 + 5, { paramChanges: [change] }, null);
    const payloadB = nextStateChainBlock(b, t0 + 5, { paramChanges: [reordered] }, null);
    assert.equal(payloadA.hash, payloadB.hash, 'one block, as far as the block hash can tell');
    applySyncedBlock(a, payloadA, new SqliteValidatorSet(a));
    applySyncedBlock(b, payloadB, new SqliteValidatorSet(b));

    assert.equal((getParam<Record<string, Record<string, number>>>(a, 'verification_policy')).decay.monthlyRate, 12);
    assert.equal(storedText(a, 'verification_policy'), storedText(b, 'verification_policy'));
    assert.equal(computeStateRoot(a), computeStateRoot(b));
  });

  it('one genesis file, keys in two orders: same genesis hash, same stored text, same state root', () => {
    const t0 = Math.floor(Date.now() / 1000);
    const { spec } = stateChainNetwork({ networkId: NETWORK, genesisTimestamp: t0 - 600 });
    const raw = JSON.parse(JSON.stringify(spec)) as { protocolParams: Record<string, unknown> };
    raw.protocolParams.verification_policy = reversedKeys(raw.protocolParams.verification_policy);
    const respelled = validateGenesisSpec(raw);
    assert.equal(genesisBlockHash(respelled), genesisBlockHash(spec), 'the genesis hash reads params canonically');

    const a = openStateChainNode(spec);
    const b = openStateChainNode(respelled);
    assert.equal(storedText(a, 'verification_policy'), storedText(b, 'verification_policy'));
    assert.equal(computeStateRoot(a), computeStateRoot(b));
  });
});
