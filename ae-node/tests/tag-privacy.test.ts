// Tag entries are not handed out by the public API.
//
// A tag submission says which products and spaces a person used on a day and
// for how many minutes: for spaces, where they were. The entries have to stay
// in the block (every node computes the flows from them), but the public block
// endpoints and the WebSocket block event show only counts for that lane, and
// the per-account tag reads are owner-only signed requests.
//
// Not covered here because it is not closed: peer sync ships full blocks, so a
// node operator can read every entry (see tagging/tagging-operation.ts).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:http';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createApp } from '../src/api/server.js';
import { createAccount } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import {
  deriveProductId,
  deriveSpaceId,
  signAmbientSubmit,
  signProductRegister,
  signSpaceRegister,
  signSupportiveSubmit,
  taggingOperationShapeProblem,
  verifyTaggingOperation,
  type TaggingOperation,
} from '../src/tagging/tagging-operation.js';
import { publicBlockEvent } from '../src/api/public-block.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { signedHeaders } from './helpers/auth.js';
import { chainDomain } from '../src/core/chain-domain.js';

// What chainDomain() reads on a fresh test database (no genesis block), for
// signing and hashing that never touches one.
const PURE_DOMAIN = { networkId: 'ae-local', genesisHash: 'no-genesis' };

const TS = 1_700_000_000;
const DAY = 1;

interface Person { id: string; privateKey: string; publicKey: string }

function person(db: DatabaseSync): Person {
  const kp = generateKeyPair();
  const id = createAccount(db, 'individual', 1, 100, kp.publicKey).account.id;
  return { id, ...kp };
}

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  return db;
}

/**
 * Block 1: alice registers a product and a space, then tags a day of using the
 * product and being in the space. The ops are applied the way commits do and
 * stored in one block row, so the public endpoints have something to leak.
 */
function seedTaggedBlock(db: DatabaseSync) {
  const alice = person(db);
  const product = signProductRegister({ domain: chainDomain(db),
    accountId: alice.id, name: 'Walking boots', category: 'clothing', timestamp: TS, accountPrivateKey: alice.privateKey,
  });
  const space = signSpaceRegister({ domain: chainDomain(db),
    accountId: alice.id, name: 'Riverside clinic', spaceType: 'room', collectionRate: 0, timestamp: TS + 1,
    accountPrivateKey: alice.privateKey,
  } as Parameters<typeof signSpaceRegister>[0]);
  const productId = deriveProductId(product, chainDomain(db));
  const spaceId = deriveSpaceId(space, chainDomain(db));
  const supportive = signSupportiveSubmit({ domain: chainDomain(db),
    accountId: alice.id, day: DAY, tags: [{ productId, minutesUsed: 480 }], timestamp: TS + 2, accountPrivateKey: alice.privateKey,
  });
  const ambient = signAmbientSubmit({ domain: chainDomain(db),
    accountId: alice.id, day: DAY, tags: [{ spaceId, minutesOccupied: 95 }], timestamp: TS + 3, accountPrivateKey: alice.privateKey,
  });
  const taggingOperations: TaggingOperation[] = [product, space, supportive, ambient];
  // Registrations first: a block applies tag ops in canonical order, where an
  // ambient submit sorts before the space_register it points at.
  applyBlockOperations(db, { taggingOperations: [product, space] }, TS + 10, 1);
  applyBlockOperations(db, { taggingOperations: [supportive, ambient] }, TS + 11, 2);
  db.prepare(
    `INSERT INTO blocks (number, day, timestamp, previous_hash, hash, merkle_root, transaction_count, tagging_operations)
     VALUES (1, ?, ?, 'prev', 'hash-1', 'root', 0, ?)`,
  ).run(DAY, TS + 10, JSON.stringify(taggingOperations));
  return { alice, productId, spaceId, taggingOperations };
}

let server: Server | null = null;
async function startApp(db: DatabaseSync): Promise<string> {
  resetRateLimits();
  server = createServer(createApp(db));
  const port: number = await new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port));
  });
  return `http://127.0.0.1:${port}`;
}
afterEach(() => {
  server?.close();
  server = null;
});

/** Nothing that identifies who tagged what may appear anywhere in `text`. */
function assertNoTagEntries(text: string, s: { alice: Person; productId: string; spaceId: string }) {
  assert.ok(!text.includes(s.spaceId), 'space id leaked');
  assert.ok(!text.includes(s.productId), 'product id leaked');
  assert.ok(!text.includes(s.alice.id), 'tagger account leaked');
  assert.ok(!text.includes('Riverside clinic'), 'space name leaked');
  assert.ok(!text.includes('minutesOccupied') && !text.includes('minutesUsed'), 'minutes leaked');
}

describe('public block endpoints hide tag entries', () => {
  it('GET /network/blocks and /network/blocks/:n return counts, not lane contents', async () => {
    const db = freshDb();
    const seeded = seedTaggedBlock(db);
    const base = await startApp(db);

    const listText = await (await fetch(`${base}/api/v1/network/blocks`)).text();
    assertNoTagEntries(listText, seeded);
    const list = JSON.parse(listText);
    const block1 = list.data.blocks.find((b: any) => b.number === 1);
    assert.equal(block1.tagging_operations, undefined);
    assert.equal(block1.operation_counts.tagging_operations, 4);
    assert.equal(block1.hash, 'hash-1', 'header fields are still there');

    const oneText = await (await fetch(`${base}/api/v1/network/blocks/1`)).text();
    assertNoTagEntries(oneText, seeded);
    assert.equal(JSON.parse(oneText).data.operation_counts.tagging_operations, 4);
  });

  it('GET /network/blocks/:n/contents counts tags by kind and lists none', async () => {
    const db = freshDb();
    const seeded = seedTaggedBlock(db);
    const base = await startApp(db);
    const text = await (await fetch(`${base}/api/v1/network/blocks/1/contents`)).text();
    assertNoTagEntries(text, seeded);
    const body = JSON.parse(text);
    assert.deepEqual(body.data.operations, []);
    assert.deepEqual(body.data.tagActivity, {
      productRegistrations: 1,
      spaceRegistrations: 1,
      supportiveSubmissions: 1,
      ambientSubmissions: 1,
    });
  });

  it('the WebSocket block event carries the header and counts only', () => {
    const db = freshDb();
    const seeded = seedTaggedBlock(db);
    const event = publicBlockEvent({
      number: 1, day: DAY, timestamp: TS + 10, hash: 'hash-1', previousHash: 'prev',
      transactionCount: 0, taggingOperations: seeded.taggingOperations,
      transactions: [{ id: 'tx-1', from: seeded.alice.id }],
    });
    const text = JSON.stringify(event);
    assertNoTagEntries(text, seeded);
    assert.equal(event.number, 1);
    assert.equal((event.operationCounts as Record<string, number>).tagging_operations, 4);
    assert.equal((event as any).transactions, undefined);
  });
});

describe('per-account tag history is owner-only', () => {
  it('the owner reads their own supportive and ambient tags with a signed request', async () => {
    const db = freshDb();
    const { alice, productId, spaceId } = seedTaggedBlock(db);
    const base = await startApp(db);

    const sPath = `/api/v1/tags/supportive/${alice.id}/${DAY}`;
    const s = await fetch(base + sPath, { headers: signedHeaders(sPath, alice.id, alice.privateKey, { db }) });
    assert.equal(s.status, 200);
    const sBody = (await s.json()) as any;
    assert.equal(sBody.tags.length, 1);
    assert.equal(sBody.tags[0].productId, productId);

    const aPath = `/api/v1/tags/ambient/${alice.id}/${DAY}`;
    const a = await fetch(base + aPath, { headers: signedHeaders(aPath, alice.id, alice.privateKey, { db }) });
    assert.equal(a.status, 200);
    const aBody = (await a.json()) as any;
    assert.equal(aBody.tags[0].spaceId, spaceId);
  });

  it('another account, or no signature, cannot read them', async () => {
    const db = freshDb();
    const { alice } = seedTaggedBlock(db);
    const bob = person(db);
    const base = await startApp(db);

    for (const kind of ['supportive', 'ambient']) {
      const path = `/api/v1/tags/${kind}/${alice.id}/${DAY}`;
      const asBob = await fetch(base + path, { headers: signedHeaders(path, bob.id, bob.privateKey, { db }) });
      assert.equal(asBob.status, 403, `${kind}: another account must be refused`);
      const anon = await fetch(base + path);
      assert.equal(anon.status, 401, `${kind}: unsigned must be refused`);
    }
  });
});

describe('tagging lane carries only what the flows need', () => {
  const kp = generateKeyPair();
  const op = signAmbientSubmit({ domain: PURE_DOMAIN,
    accountId: 'acct-1', day: DAY, tags: [{ spaceId: 'space-1', minutesOccupied: 30 }], timestamp: TS, accountPrivateKey: kp.privateKey,
  });

  it('a signed op with only the defined fields passes', () => {
    assert.equal(taggingOperationShapeProblem(op), null);
    assert.equal(verifyTaggingOperation(op, kp.publicKey, PURE_DOMAIN), true);
  });

  it('refuses unsigned extras on the op or on an entry (notes, device info, client clocks)', () => {
    const withNote = { ...op, note: 'at the clinic for my appointment' };
    assert.match(taggingOperationShapeProblem(withNote)!, /unexpected field "note"/);
    assert.equal(verifyTaggingOperation(withNote as any, kp.publicKey, PURE_DOMAIN), false);

    const withDevice = { ...op, tags: [{ ...op.tags[0], device: 'phone-gps', recordedAt: TS }] };
    assert.match(taggingOperationShapeProblem(withDevice)!, /unexpected tag field/);
    assert.equal(verifyTaggingOperation(withDevice as any, kp.publicKey, PURE_DOMAIN), false);
  });

  it('signers drop extra entry fields a caller passes in', () => {
    const signed = signSupportiveSubmit({ domain: PURE_DOMAIN,
      accountId: 'acct-1', day: DAY, timestamp: TS, accountPrivateKey: kp.privateKey,
      tags: [{ productId: 'p-1', minutesUsed: 10, label: 'my boots' } as any],
    });
    assert.deepEqual(signed.tags, [{ productId: 'p-1', minutesUsed: 10 }]);
    assert.equal(verifyTaggingOperation(signed, kp.publicKey, PURE_DOMAIN), true);
  });
});
