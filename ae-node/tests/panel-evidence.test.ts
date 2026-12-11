// Verification evidence: real files, kept off chain, reviewable by the panel.
//
// The applicant uploads photos or short video to their own node with a signed
// request. Only the sha256 of each file and the node's address ride the chain,
// inside the signed panel_create. Miners fetch the bytes from that node with a
// signed request, and the node hands them out only to the applicant or an
// active miner while the panel is open. The files are deleted when the block
// that closes the panel (complete, expired or withdrawn) applies, and they live
// in the node's evidence database, never the consensus database.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createApp } from '../src/api/server.js';
import { createAccount, updateBalance } from '../src/core/account.js';
import { generateKeyPair } from '../src/core/crypto.js';
import { registerMiner, setMinerTier } from '../src/mining/registration.js';
import { applyBlockOperations } from '../src/core/consensus/apply-operations.js';
import {
  applyPanelOperation,
  derivePanelId,
  drainPanelOperations,
  PANEL_WITHDRAW_COOLDOWN_SEC,
  panelOperationProblem,
  panelOperationShapeProblem,
  removeAppliedPanelOperations,
  signPanelCreate,
  signPanelScore,
  signPanelWithdraw,
  verifyPanelOperation,
} from '../src/verification/panel-operation.js';
import { verificationStore } from '../src/verification/panel.js';
import { attachDraftsToPanel, evidenceStoreFor, sniffMediaType } from '../src/verification/evidence-files.js';
import { isValidEvidenceHostUrl, normalizeApiPublicUrl } from '../src/verification/evidence-host.js';
import { resetRateLimits } from '../src/api/middleware/rateLimit.js';
import { PRECISION } from '../src/core/constants.js';
import { signedBody, signedHeaders } from './helpers/auth.js';
import { chainDomain } from '../src/core/chain-domain.js';

// What chainDomain() reads on a fresh test database (no genesis block), for
// signing and hashing that never touches one.
const PURE_DOMAIN = { networkId: 'ae-local', genesisHash: 'no-genesis' };

// ── Fixtures ──────────────────────────────────────────────────────────────

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
function bytesOf(head: number[], filler = 200): Uint8Array {
  return new Uint8Array([...head, ...randomBytes(filler)]);
}
const jpeg = () => bytesOf([0xff, 0xd8, 0xff, 0xe0]);
const png = () => bytesOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const webp = () => bytesOf([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP')]);
const mp4 = () => bytesOf([0, 0, 0, 0x18, ...ascii('ftypisom')]);
const webm = () => bytesOf([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, ...ascii('webm')]);
const mov = () => bytesOf([0, 0, 0, 0x14, ...ascii('ftypqt  ')]);
const gif = () => bytesOf(ascii('GIF89a'));

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const nowSec = () => Math.floor(Date.now() / 1000);
const pts = (n: number) => BigInt(Math.round(n * Number(PRECISION)));

interface Person { id: string; privateKey: string }

function person(db: DatabaseSync, percentHuman = 0): Person {
  const kp = generateKeyPair();
  const acct = createAccount(db, 'individual', 1, percentHuman, kp.publicKey).account;
  return { id: acct.id, privateKey: kp.privateKey };
}

function miner(db: DatabaseSync): Person {
  const p = person(db, 100);
  updateBalance(db, p.id, 'earned_balance', pts(5_000));
  const m = registerMiner(db, p.id);
  setMinerTier(db, m.id, 2, 'setup');
  return p;
}

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  return db;
}

let server: Server | null = null;
async function startApp(db: DatabaseSync, opts: Parameters<typeof createApp>[1] = {}): Promise<string> {
  server = createServer(createApp(db, opts));
  const port: number = await new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port));
  });
  return `http://127.0.0.1:${port}`;
}

/**
 * The chain the node at `base` is on, read from /status the way the apps do
 * (and, like them, read once: /status counts against the request limit too).
 * Requests are signed for it.
 */
const chains = new Map<string, { networkId: string; genesisHash: string }>();
async function chainAt(base: string): Promise<{ networkId: string; genesisHash: string }> {
  const known = chains.get(base);
  if (known) return known;
  const status = (await (await fetch(base + '/api/v1/status')).json()) as { networkId: string; genesisHash: string };
  const chain = { networkId: status.networkId, genesisHash: status.genesisHash };
  if (chain.genesisHash !== 'no-genesis') chains.set(base, chain);
  return chain;
}

async function post(base: string, path: string, who: Person, payload: object) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(signedBody('POST', path, who.id, who.privateKey, payload, await chainAt(base))),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function upload(base: string, who: Person, mimeType: string, bytes: Uint8Array) {
  return post(base, '/api/v1/evidence/uploads', who, { mimeType, data: Buffer.from(bytes).toString('base64') });
}

async function signedGet(base: string, path: string, who: Person) {
  return fetch(base + path, { headers: signedHeaders(path, who.id, who.privateKey, await chainAt(base)) });
}

/** The chain the node at `base` signs under, read from /status the way the wallet does. */
async function domainOf(base: string) {
  const st = (await (await fetch(base + '/api/v1/status')).json()) as any;
  return { networkId: st.networkId as string, genesisHash: st.genesisHash as string };
}

/** Sign and submit a panel_create committing to `hashes`, hosted at `host`. */
async function requestPanel(base: string, who: Person, hashes: string[], host: string) {
  const domain = await domainOf(base);
  const op = signPanelCreate({ domain,
    accountId: who.id,
    timestamp: nowSec(),
    accountPrivateKey: who.privateKey,
    evidenceHashes: hashes,
    evidenceHost: host,
  });
  const r = await post(base, '/api/v1/verification/panels', who, { op });
  return { ...r, op, panelId: derivePanelId(op, domain) };
}

let height = 1;
/** Commit whatever panel ops this node has queued in one block at `ts`. */
function commitBlock(db: DatabaseSync, ts: number): void {
  const ops = drainPanelOperations(db, undefined, ts);
  applyBlockOperations(db, { panelOperations: ops }, ts, ++height);
  removeAppliedPanelOperations(db, ops);
}

/** Rows in this node's evidence database (never the consensus database). */
function evidenceRowCount(db: DatabaseSync, where = '1=1', ...args: string[]): number {
  return (
    evidenceStoreFor(db).db.prepare(`SELECT COUNT(*) AS c FROM evidence_files WHERE ${where}`).get(...args) as {
      c: number;
    }
  ).c;
}

beforeEach(() => {
  resetRateLimits();
  height = 1;
});
afterEach(() => {
  server?.close();
  server = null;
});

// ── Upload ────────────────────────────────────────────────────────────────

describe('evidence upload', () => {
  it('accepts a photo and returns the sha256 of exactly those bytes', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const bytes = jpeg();
    const r = await upload(base, alice, 'image/jpeg', bytes);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.file.hash, sha256(bytes));
    assert.equal(r.body.data.file.mimeType, 'image/jpeg');
    assert.equal(r.body.data.file.panelId, null);
    // Solo chain, no public URL configured: the node names the address the
    // request came in on.
    assert.equal(r.body.data.host, base);

    // The owner can read it back, byte for byte.
    const back = await signedGet(base, `/api/v1/evidence/uploads/mine/${sha256(bytes)}`, alice);
    assert.equal(back.status, 200);
    assert.equal(back.headers.get('cache-control'), 'no-store');
    assert.equal(sha256(new Uint8Array(await back.arrayBuffer())), sha256(bytes));
  });

  it('accepts every allowed format, checked by its contents', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    for (const [type, bytes] of [
      ['image/png', png()],
      ['image/webp', webp()],
      ['video/mp4', mp4()],
      ['video/webm', webm()],
    ] as const) {
      const r = await upload(base, alice, type, bytes);
      assert.equal(r.status, 200, `${type}: ${JSON.stringify(r.body)}`);
    }
    const list = await signedGet(base, '/api/v1/evidence/uploads/mine', alice);
    const body = (await list.json()) as any;
    assert.equal(body.data.files.length, 4);
    assert.equal(body.data.host.ready, true);
  });

  it('refuses a file over 5 MB', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set([0xff, 0xd8, 0xff, 0xe0]);
    const r = await upload(base, alice, 'image/jpeg', big);
    assert.equal(r.status, 413);
    assert.equal(r.body.error.code, 'EVIDENCE_TOO_LARGE');
    assert.equal(evidenceRowCount(db), 0);
  });

  it('refuses a body far over the limit before reading it, with 413 not 500', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const res = await fetch(`${base}/api/v1/evidence/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: alice.id, payload: { data: 'A'.repeat(8 * 1024 * 1024) } }),
    });
    assert.equal(res.status, 413);
  });

  it('refuses a format that is not allowed (GIF, QuickTime)', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const r1 = await upload(base, alice, 'image/gif', gif());
    assert.equal(r1.status, 400);
    assert.equal(r1.body.error.code, 'EVIDENCE_TYPE_NOT_ALLOWED');
    // A .mov declared as mp4 shares the container but is refused by its brand.
    const r2 = await upload(base, alice, 'video/mp4', mov());
    assert.equal(r2.status, 400);
    assert.equal(r2.body.error.code, 'EVIDENCE_TYPE_MISMATCH');
    assert.equal(evidenceRowCount(db), 0);
  });

  it('refuses a spoofed type: the bytes must be what the label says', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const r1 = await upload(base, alice, 'image/png', jpeg());
    assert.equal(r1.status, 400);
    assert.equal(r1.body.error.code, 'EVIDENCE_TYPE_MISMATCH');
    const html = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    const r2 = await upload(base, alice, 'image/jpeg', html);
    assert.equal(r2.status, 400);
    assert.equal(r2.body.error.code, 'EVIDENCE_TYPE_MISMATCH');
    assert.equal(evidenceRowCount(db), 0);
  });

  it('refuses an unsigned upload', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const res = await fetch(`${base}/api/v1/evidence/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: alice.id, payload: { mimeType: 'image/jpeg', data: 'AAAA' } }),
    });
    assert.equal(res.status, 401);
  });

  it('refuses uploads on a multi-validator network until a public address is set', async () => {
    const db = freshDb();
    for (const n of [1, 2]) {
      const v = person(db, 100);
      db.prepare(
        `INSERT INTO validators (account_id, node_public_key, vrf_public_key, stake, is_active, registered_at)
         VALUES (?, ?, ?, '0', 1, 0)`,
      ).run(v.id, `node-key-${n}`, `vrf-key-${n}`);
    }
    const base = await startApp(db);
    const alice = person(db);
    const r = await upload(base, alice, 'image/jpeg', jpeg());
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'EVIDENCE_HOST_NOT_CONFIGURED');
    assert.match(r.body.error.message, /AE_API_PUBLIC_URL/);
    server!.close();

    // With the operator's public address set, the same upload goes through and
    // the files will be served from that address.
    const base2 = await startApp(db, { evidenceHost: { publicUrl: 'https://node.example.org' } });
    const r2 = await upload(base2, alice, 'image/jpeg', jpeg());
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.data.host, 'https://node.example.org');
  });

  it('sniffs magic numbers, not file names', () => {
    assert.equal(sniffMediaType(jpeg()), 'image/jpeg');
    assert.equal(sniffMediaType(png()), 'image/png');
    assert.equal(sniffMediaType(webp()), 'image/webp');
    assert.equal(sniffMediaType(mp4()), 'video/mp4');
    assert.equal(sniffMediaType(webm()), 'video/webm');
    assert.equal(sniffMediaType(mov()), 'video/quicktime');
    assert.equal(sniffMediaType(gif()), null);
    assert.equal(sniffMediaType(new Uint8Array([0xff])), null);
  });
});

// ── Panel request, review access, retention ───────────────────────────────

/**
 * Alice uploads one photo and requests a panel; the block at `ts` commits it.
 * A panel op is good for a day, so one opened in the past is signed at that
 * time and goes straight into the block (the API would call it stale).
 */
async function openPanelWithEvidence(db: DatabaseSync, base: string, alice: Person, ts = nowSec()) {
  const bytes = jpeg();
  const up = await upload(base, alice, 'image/jpeg', bytes);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const hash = up.body.data.file.hash as string;
  if (Math.abs(ts - nowSec()) > 300) {
    const op = signPanelCreate({
      domain: chainDomain(db),
      accountId: alice.id,
      timestamp: ts,
      accountPrivateKey: alice.privateKey,
      evidenceHashes: [hash],
      evidenceHost: up.body.data.host,
    });
    const panelId = derivePanelId(op, chainDomain(db));
    attachDraftsToPanel(evidenceStoreFor(db), alice.id, [hash], panelId, ts, ts);
    applyBlockOperations(db, { panelOperations: [op] }, ts, ++height);
    assert.ok(verificationStore(db).findPanelById(panelId), 'the past review opened');
    return { bytes, hash, panelId };
  }
  const req = await requestPanel(base, alice, [hash], up.body.data.host);
  assert.equal(req.status, 200, JSON.stringify(req.body));
  assert.equal(req.body.data.panelId, req.panelId);
  commitBlock(db, ts);
  return { bytes, hash, panelId: req.panelId };
}

describe('panel evidence: commitment and review access', () => {
  it('commits the file hash and host on chain; an active miner fetches bytes that match', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const reviewer = miner(db);
    const { bytes, hash, panelId } = await openPanelWithEvidence(db, base, alice);

    const panel = verificationStore(db).findPanelById(panelId)!;
    assert.deepEqual(panel.evidenceHashes, [hash]);
    assert.equal(panel.evidenceHost, base);
    assert.equal(panel.status, 'pending');

    // The panel detail route shows the commitment to anyone (it is chain data).
    const detail = (await (await fetch(`${base}/api/v1/verification/panels/${panelId}`)).json()) as any;
    assert.deepEqual(detail.data.panel.evidenceHashes, [hash]);

    const listRes = await signedGet(base, `/api/v1/evidence/panels/${panelId}`, reviewer);
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as any;
    assert.deepEqual(list.data.files.map((f: any) => f.hash), [hash]);

    const fileRes = await signedGet(base, `/api/v1/evidence/panels/${panelId}/files/${hash}`, reviewer);
    assert.equal(fileRes.status, 200);
    assert.equal(fileRes.headers.get('content-type'), 'image/jpeg');
    assert.equal(fileRes.headers.get('x-content-type-options'), 'nosniff');
    const got = new Uint8Array(await fileRes.arrayBuffer());
    assert.equal(sha256(got), hash, 'served bytes must match the on-chain commitment');
    assert.deepEqual(got, bytes);
  });

  it('a miner app on another site can fetch the file (open CORS on the signed read routes only)', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const reviewer = miner(db);
    const { hash, panelId } = await openPanelWithEvidence(db, base, alice);
    const path = `/api/v1/evidence/panels/${panelId}/files/${hash}`;
    const res = await fetch(base + path, {
      headers: { ...signedHeaders(path, reviewer.id, reviewer.privateKey, await chainAt(base)), Origin: 'https://miner.other-node.example' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://miner.other-node.example');
    // Elsewhere the allow-list still applies.
    const other = await fetch(`${base}/api/v1/network/blocks`, { headers: { Origin: 'https://miner.other-node.example' } });
    assert.equal(other.status, 403);
  });

  it('refuses an account that is not a miner, and a file the panel did not commit to', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const reviewer = miner(db);
    const stranger = person(db, 100);
    const { hash, panelId } = await openPanelWithEvidence(db, base, alice);

    const r1 = await signedGet(base, `/api/v1/evidence/panels/${panelId}/files/${hash}`, stranger);
    assert.equal(r1.status, 403);
    assert.equal(((await r1.json()) as any).error.code, 'NOT_ASSIGNED');
    const r2 = await signedGet(base, `/api/v1/evidence/panels/${panelId}`, stranger);
    assert.equal(r2.status, 403);

    const r3 = await signedGet(base, `/api/v1/evidence/panels/${panelId}/files/${'0'.repeat(64)}`, reviewer);
    assert.equal(r3.status, 404);
    assert.equal(((await r3.json()) as any).error.code, 'NOT_COMMITTED');

    // No signature, no file.
    const r4 = await fetch(`${base}/api/v1/evidence/panels/${panelId}/files/${hash}`);
    assert.equal(r4.status, 401);
  });

  it('refuses a request whose host is not this node, or names files never uploaded here', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const up = await upload(base, alice, 'image/jpeg', jpeg());
    const hash = up.body.data.file.hash as string;

    const wrongHost = await requestPanel(base, alice, [hash], 'https://somewhere-else.example');
    assert.equal(wrongHost.status, 400);
    assert.equal(wrongHost.body.error.code, 'EVIDENCE_HOST_MISMATCH');

    const missing = await requestPanel(base, alice, [hash, 'f'.repeat(64)], base);
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, 'EVIDENCE_NOT_UPLOADED');
    assert.equal(drainPanelOperations(db).length, 0, 'nothing was queued');
  });

  it('rate-limits one account reading evidence over and over', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const reviewer = miner(db);
    const { hash, panelId } = await openPanelWithEvidence(db, base, alice);
    const path = `/api/v1/evidence/panels/${panelId}/files/${hash}`;
    let last = 0;
    for (let i = 0; i < 121; i++) {
      const res = await signedGet(base, path, reviewer);
      await res.arrayBuffer();
      last = res.status;
      if (i < 120) assert.equal(res.status, 200, `read ${i + 1} should pass`);
    }
    assert.equal(last, 429);
  });

  it('refuses the exact file another account already committed to', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const bob = person(db);
    const { bytes } = await openPanelWithEvidence(db, base, alice);
    const r = await upload(base, bob, 'image/jpeg', bytes);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'DUPLICATE_CREDENTIAL');
  });
});

describe('panel evidence: retention', () => {
  it('deletes the files when the panel finalizes, and stops serving them', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const reviewer = miner(db);
    const t0 = nowSec();
    const { hash, panelId } = await openPanelWithEvidence(db, base, alice, t0);
    assert.equal(evidenceRowCount(db, 'panel_id = ?', panelId), 1);

    // One active miner, so the panel's target is one score.
    const score = signPanelScore({ domain: chainDomain(db), accountId: reviewer.id, panelId, score: 90, timestamp: t0 + 10, accountPrivateKey: reviewer.privateKey });
    applyBlockOperations(db, { panelOperations: [score] }, t0 + 20, ++height);

    assert.equal(verificationStore(db).findPanelById(panelId)!.status, 'complete');
    assert.equal(evidenceRowCount(db, 'panel_id = ?', panelId), 0, 'files deleted when the block finalized the panel');
    const res = await signedGet(base, `/api/v1/evidence/panels/${panelId}/files/${hash}`, reviewer);
    assert.equal(res.status, 410);
  });

  it('closes the panel at its deadline and deletes the files; a late score does not count', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const reviewer = miner(db);
    // Created 100 hours ago: the 72-hour deadline has passed.
    const t0 = nowSec() - 100 * 3600;
    const { hash, panelId } = await openPanelWithEvidence(db, base, alice, t0);
    const deadline = verificationStore(db).findPanelById(panelId)!.deadline!;
    assert.equal(deadline, t0 + 72 * 3600);

    // A miner's score in the first block past the deadline is skipped, and the
    // sweep in that same block closes the panel.
    const late = signPanelScore({ domain: chainDomain(db), accountId: reviewer.id, panelId, score: 90, timestamp: deadline + 5, accountPrivateKey: reviewer.privateKey });
    applyBlockOperations(db, { panelOperations: [late] }, deadline + 10, ++height);
    const panel = verificationStore(db).findPanelById(panelId)!;
    assert.equal(panel.status, 'expired');
    assert.equal(panel.medianScore, null);
    assert.equal(evidenceRowCount(db, 'panel_id = ?', panelId), 0);

    const res = await signedGet(base, `/api/v1/evidence/panels/${panelId}/files/${hash}`, reviewer);
    assert.equal(res.status, 410);
    assert.equal(((await res.json()) as any).error.code, 'PANEL_CLOSED');
  });

  it('the owner withdraws: the panel closes on chain, and only then are the files deleted', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const reviewer = miner(db);
    const t0 = nowSec();
    const { hash, panelId } = await openPanelWithEvidence(db, base, alice, t0);

    const op = signPanelWithdraw({ domain: chainDomain(db), accountId: alice.id, panelId, timestamp: nowSec(), accountPrivateKey: alice.privateKey });
    const r = await post(base, `/api/v1/verification/panels/${panelId}/withdraw`, alice, { op });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.filesToDelete, 1);
    // Until the withdrawal is on chain the panel is still open, and miners may
    // still be reviewing it: the files stay (they used to go right here).
    assert.equal(evidenceRowCount(db, 'account_id = ?', alice.id), 1, 'kept until the block commits');
    const stillOpen = await signedGet(base, `/api/v1/evidence/panels/${panelId}/files/${hash}`, reviewer);
    assert.equal(stillOpen.status, 200, 'a miner can still open them while the panel is open on chain');
    await stillOpen.arrayBuffer();

    commitBlock(db, t0 + 30);
    assert.equal(verificationStore(db).findPanelById(panelId)!.status, 'withdrawn');
    assert.equal(evidenceRowCount(db, 'account_id = ?', alice.id), 0, 'deleted when the withdrawal applied');
    const res = await signedGet(base, `/api/v1/evidence/panels/${panelId}/files/${hash}`, reviewer);
    assert.equal(res.status, 410);

    // A new request is allowed once the old one is withdrawn, after an hour
    // of block time (so nobody can open and withdraw requests over and over).
    const again = signPanelCreate({ domain: chainDomain(db), accountId: alice.id, timestamp: nowSec(), accountPrivateKey: alice.privateKey });
    assert.match(panelOperationProblem(db, again, t0 + 60) ?? '', /withdrew a review recently/);
    assert.equal(panelOperationProblem(db, again, t0 + 30 + PANEL_WITHDRAW_COOLDOWN_SEC), null);
    assert.notEqual(derivePanelId(again, chainDomain(db)), panelId);
  });

  it('only the applicant can withdraw', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const mallory = person(db);
    const { panelId } = await openPanelWithEvidence(db, base, alice);
    const op = signPanelWithdraw({ domain: chainDomain(db), accountId: mallory.id, panelId, timestamp: nowSec(), accountPrivateKey: mallory.privateKey });
    const r = await post(base, `/api/v1/verification/panels/${panelId}/withdraw`, mallory, { op });
    assert.equal(r.status, 400);
    assert.equal(evidenceRowCount(db, 'panel_id = ?', panelId), 1);
    // Applied anyway (a block carrying it from elsewhere), it is a no-op.
    applyPanelOperation(db, op, nowSec(), 1);
    assert.equal(verificationStore(db).findPanelById(panelId)!.status, 'pending');
  });

  it('removes a draft on request, but not a file in an open review', async () => {
    const db = freshDb();
    const base = await startApp(db);
    const alice = person(db);
    const up = await upload(base, alice, 'image/png', png());
    const draftHash = up.body.data.file.hash as string;
    const del = await fetch(`${base}/api/v1/evidence/uploads/${draftHash}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signedBody('DELETE', `/api/v1/evidence/uploads/${draftHash}`, alice.id, alice.privateKey, {}, await chainAt(base))),
    });
    assert.equal(del.status, 200);
    assert.equal(evidenceRowCount(db), 0);

    const { hash } = await openPanelWithEvidence(db, base, alice);
    const del2 = await fetch(`${base}/api/v1/evidence/uploads/${hash}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signedBody('DELETE', `/api/v1/evidence/uploads/${hash}`, alice.id, alice.privateKey, {}, await chainAt(base))),
    });
    assert.equal(del2.status, 409);
    assert.equal(evidenceRowCount(db), 1);
  });
});

// ── Block lane ────────────────────────────────────────────────────────────

describe('panel lane: evidence commitment shape', () => {
  const kp = generateKeyPair();
  const H1 = 'a'.repeat(64);
  const H2 = 'b'.repeat(64);
  const base = { accountId: 'acct-1', timestamp: 1_700_000_000, accountPrivateKey: kp.privateKey };

  it('accepts a signed create with sorted hashes and a plain host', () => {
    const op = signPanelCreate({ domain: PURE_DOMAIN, ...base, evidenceHashes: [H2, H1], evidenceHost: 'https://node.example.org/ae' });
    assert.deepEqual(op.evidenceHashes, [H1, H2], 'signer sorts');
    assert.equal(panelOperationShapeProblem(op), null);
    assert.equal(verifyPanelOperation(op, kp.publicKey, PURE_DOMAIN), true);
    // A call-only request (no files) is still allowed.
    const bare = signPanelCreate({ domain: PURE_DOMAIN, ...base });
    assert.equal(panelOperationShapeProblem(bare), null);
    assert.equal(verifyPanelOperation(bare, kp.publicKey, PURE_DOMAIN), true);
  });

  it('refuses unsigned extra fields, bad hosts, unsorted or duplicate hashes', () => {
    const op = signPanelCreate({ domain: PURE_DOMAIN, ...base, evidenceHashes: [H1], evidenceHost: 'https://node.example.org' });
    const junk = { ...op, note: 'parked on chain' };
    assert.match(panelOperationShapeProblem(junk)!, /unexpected field/);
    assert.equal(verifyPanelOperation(junk as any, kp.publicKey, PURE_DOMAIN), false);

    for (const host of [
      'javascript:alert(1)',
      'https://node.example.org/',
      'https://node.example.org/api/v1?x=1',
      'https://user:pw@node.example.org',
      'https://node.example.org/../admin',
      'ftp://node.example.org',
      '',
    ]) {
      assert.ok(panelOperationShapeProblem({ ...op, evidenceHost: host }), `host ${JSON.stringify(host)} must be refused`);
    }
    assert.ok(panelOperationShapeProblem({ ...op, evidenceHashes: [H2, H1] }), 'unsorted');
    assert.ok(panelOperationShapeProblem({ ...op, evidenceHashes: [H1, H1] }), 'duplicate');
    assert.ok(panelOperationShapeProblem({ ...op, evidenceHashes: ['A'.repeat(64)] }), 'upper-case hex');
    assert.ok(panelOperationShapeProblem({ ...op, evidenceHashes: [], evidenceHost: 'https://x.example' }), 'host without files');
    assert.ok(panelOperationShapeProblem({ ...op, evidenceHashes: Array.from({ length: 11 }, (_, i) => i.toString(16).padStart(64, '0')) }), 'too many');
  });

  it('apply skips a malformed op without touching state', () => {
    const db = freshDb();
    const alice = person(db);
    const op = signPanelCreate({ domain: chainDomain(db), accountId: alice.id, timestamp: 1_700_000_000, accountPrivateKey: alice.privateKey });
    applyPanelOperation(db, { ...op, extra: 1 } as any, 1_700_000_000, 1);
    assert.equal(verificationStore(db).findPanelById(derivePanelId(op, chainDomain(db))), null);
    applyPanelOperation(db, op, 1_700_000_000, 1);
    assert.ok(verificationStore(db).findPanelById(derivePanelId(op, chainDomain(db))));
  });

  it('host URL rules are pure and match the config normalizer', () => {
    assert.equal(isValidEvidenceHostUrl('http://127.0.0.1:3000'), true);
    assert.equal(isValidEvidenceHostUrl('https://[::1]:8443'), true);
    assert.equal(isValidEvidenceHostUrl('https://node.example.org:99999'), false);
    assert.equal(normalizeApiPublicUrl('https://node.example.org//'), 'https://node.example.org');
    assert.equal(normalizeApiPublicUrl(undefined), undefined);
    assert.throws(() => normalizeApiPublicUrl('https://node.example.org/api/v1'));
    assert.throws(() => normalizeApiPublicUrl('not a url'));
  });
});
