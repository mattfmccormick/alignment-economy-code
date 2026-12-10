// A continuation file for an operator whose database stopped one block short
// (wave 5 leftovers, item 7).
//
// The file names the stopped chain's newest block H, and each operator's node
// checks the file against its own database of the old chain. A node that had
// only reached H-1 could not do that: it was told to sync from the exporter's
// old node or to trust the file outright. Now the file carries block H and
// its commit certificate. The node at H-1 replays H on a scratch copy of its
// database, exactly as catch-up sync would (it must build on its own block
// H-1, pass every block check, and be signed by more than two thirds of its
// own validators), and checks the file against the result. Its database is
// never written.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { getLatestBlock, blockStore } from '../src/core/block.js';
import { computeStateRoot } from '../src/core/state-root.js';
import { recordStateRoot } from '../src/core/state-root.js';
import { applySyncedBlock } from '../src/node/sync-apply.js';
import { SqliteValidatorSet } from '../src/core/consensus/SqliteValidatorSet.js';
import { genesisBlockHash, validateGenesisSpec, type GenesisSpec } from '../src/node/genesis-config.js';
import {
  buildContinuationSpec,
  formatContinuationSpec,
  type ContinuationGenesisSpec,
} from '../src/node/continuation.js';
import type { CommitCertificate } from '../src/core/consensus/commit-certificate.js';
import type { IncomingBlockPayload } from '../src/network/block-validator.js';
import {
  stateChainNetwork,
  openStateChainNode,
  nextStateChainBlock,
  signedPayment,
  type Member,
} from './helpers/state-chain.js';
import type { ValidatorKeystore } from '../src/node/genesis-init.js';
import { signVote } from '../src/core/consensus/votes.js';
import { chainDomainFor } from '../src/core/consensus/chain-domain.js';

const OLD = 'ae-test-old';
const NEW = 'ae-test-new';

let exporter: DatabaseSync; // reached block H
let behind: DatabaseSync; // stopped at block H-1
let keystores: ValidatorKeystore[];
let strangers: ValidatorKeystore[];
let alice: Member;
let headTimestamp: number;
let H: number;

before(() => {
  const t0 = Math.floor(Date.now() / 1000);
  const net = stateChainNetwork({ networkId: OLD, genesisTimestamp: t0 - 600, validatorCount: 3 });
  strangers = stateChainNetwork({ networkId: OLD, genesisTimestamp: t0 - 600, validatorCount: 3 }).keystores;
  keystores = net.keystores;
  alice = net.alice;
  exporter = openStateChainNode(net.spec);
  behind = openStateChainNode(net.spec);
  let prevCert: CommitCertificate | null = null;
  const [v1] = keystores;
  const blocks = 3;
  for (let i = 0; i < blocks; i++) {
    const ts = t0 + 5 * i;
    const lanes =
      i === blocks - 1
        ? {
            // The last block moves points, so a database without it holds a different state.
            transactions: [
              signedPayment(exporter, OLD, { accountId: v1.accountId, privateKey: v1.account.privateKey }, alice.id, 50n, ts - 1),
            ],
          }
        : {};
    const p = nextStateChainBlock(exporter, ts, lanes, prevCert);
    applySyncedBlock(exporter, structuredClone(p), new SqliteValidatorSet(exporter));
    if (i < blocks - 1) applySyncedBlock(behind, structuredClone(p), new SqliteValidatorSet(behind));
    prevCert = certificateFromAll(keystores, p.number, p.hash, ts);
    headTimestamp = ts;
  }
  // The exporter committed its newest block live, so it holds that block's certificate.
  H = getLatestBlock(exporter)!.number;
  blockStore(exporter).saveCommitCertificate(H, prevCert!);
  assert.equal(getLatestBlock(behind)!.number, H - 1);
});

/** Precommits from every validator in `keys`, signed for this chain (as live validators sign them). */
function certificateFromAll(keys: ValidatorKeystore[], height: number, blockHash: string, at: number): CommitCertificate {
  const domain = chainDomainFor(exporter);
  return {
    height,
    round: 0,
    blockHash,
    precommits: keys.map((ks) =>
      signVote({
        kind: 'precommit',
        height,
        round: 0,
        blockHash,
        validatorAccountId: ks.accountId,
        validatorPublicKey: ks.publicKey,
        validatorSecretKey: ks.secretKey,
        now: at,
        chainDomain: domain,
      }),
    ),
  };
}

function exportFrom(db: DatabaseSync = exporter): ContinuationGenesisSpec {
  return buildContinuationSpec(db, { height: getLatestBlock(db)!.number, networkId: NEW, genesisTimestamp: headTimestamp + 100 });
}

/** Through the text file and back, with an optional hand edit. */
function viaFile(spec: ContinuationGenesisSpec, edit?: (raw: any) => void): GenesisSpec {
  const raw = JSON.parse(formatContinuationSpec(spec));
  edit?.(raw);
  return validateGenesisSpec(raw);
}

const anchoredTo = (old: DatabaseSync) => ({ continuation: { previousChainDb: old } });

describe('a continuation file for a database one block short', () => {
  it('carries block H and its certificate', () => {
    const spec = exportFrom();
    const block = spec.continuation.previousBlock as Record<string, unknown> | undefined;
    assert.ok(block, 'the export carries the newest block');
    assert.equal(block.number, H);
    assert.equal(block.hash, spec.continuation.previous.blockHash);
    assert.equal((block.commitCertificate as CommitCertificate).height, H);
  });

  it('a node at H-1 replays H on a copy, checks the file, and starts the same chain as a node at H', () => {
    const spec = viaFile(exportFrom());
    const before = { head: getLatestBlock(behind)!.hash, root: computeStateRoot(behind) };
    const fromBehind = openStateChainNode(spec, anchoredTo(behind));
    const fromExporter = openStateChainNode(spec, anchoredTo(exporter));
    assert.equal(getLatestBlock(fromBehind)!.hash, getLatestBlock(fromExporter)!.hash, 'the same genesis');
    assert.equal(getLatestBlock(fromBehind)!.hash, genesisBlockHash(spec));
    assert.equal(computeStateRoot(fromBehind), computeStateRoot(fromExporter), 'the same starting state');
    assert.deepEqual({ head: getLatestBlock(behind)!.hash, root: computeStateRoot(behind) }, before, 'its old database is untouched');
  });

  it('the block is not part of the genesis: the same file without it starts the same chain', () => {
    const withBlock = viaFile(exportFrom());
    const without = viaFile(exportFrom(), (r) => delete r.continuation.previousBlock);
    assert.equal(genesisBlockHash(withBlock), genesisBlockHash(without));
  });

  it('without the block, the node one short says what to do', () => {
    const spec = viaFile(exportFrom(), (r) => delete r.continuation.previousBlock);
    assert.throws(() => openStateChainNode(spec, anchoredTo(behind)), /one short of the file's block.*exported again/s);
  });

  it('refuses a block with no certificate, or one its own validators did not sign', () => {
    const noCert = viaFile(exportFrom(), (r) => delete r.continuation.previousBlock.commitCertificate);
    assert.throws(() => openStateChainNode(noCert, anchoredTo(behind)), /no commit certificate signed by more than two thirds/);
    const spec = exportFrom();
    const block = spec.continuation.previousBlock as unknown as IncomingBlockPayload;
    const forgedCert = certificateFromAll(strangers, H, block.hash, headTimestamp);
    const strangersSigned = viaFile(spec, (r) => {
      r.continuation.previousBlock.commitCertificate = forgedCert;
    });
    assert.throws(() => openStateChainNode(strangersSigned, anchoredTo(behind)), /no commit certificate/);
  });

  it('refuses a block that was changed, or that does not build on its own block H-1', () => {
    const changed = viaFile(exportFrom(), (r) => {
      r.continuation.previousBlock.transactions[0].amount = '1';
    });
    assert.throws(() => openStateChainNode(changed, anchoredTo(behind)), /replaying block [0-9]+ from the file on a copy of that database failed/);
    const notThisBlock = viaFile(exportFrom(), (r) => {
      r.continuation.previousBlock.hash = 'ab'.repeat(32);
    });
    assert.throws(() => openStateChainNode(notThisBlock, anchoredTo(behind)), /previousBlock is not block/);
  });

  it('refuses a forged balance with the real block H: the replayed state is not the state in the file', () => {
    exporter.exec('BEGIN');
    let forged: ContinuationGenesisSpec;
    try {
      exporter.prepare("UPDATE accounts SET earned_balance = '1' WHERE id = ?").run(alice.id);
      recordStateRoot(exporter, H);
      forged = exportFrom();
    } finally {
      exporter.exec('ROLLBACK');
    }
    assert.throws(
      () => openStateChainNode(viaFile(forged), anchoredTo(behind)),
      /replayed on a copy of it.*state fingerprint.*The file was edited/s,
    );
  });

  it('a database built under other chain rules is not used to replay the block', () => {
    const spec = viaFile(exportFrom());
    const rules = (behind.prepare("SELECT value FROM chain_meta WHERE key = 'chain_rules'").get() as { value: string }).value;
    behind.prepare("UPDATE chain_meta SET value = 'older-rules' WHERE key = 'chain_rules'").run();
    try {
      assert.throws(() => openStateChainNode(spec, anchoredTo(behind)), /built under chain rules older-rules/);
    } finally {
      behind.prepare("UPDATE chain_meta SET value = ? WHERE key = 'chain_rules'").run(rules);
    }
  });

  it('a node two or more blocks short is still told it cannot vouch for the file', () => {
    const spec = viaFile(exportFrom(), (r) => {
      r.continuation.previous.height = H + 1;
      r.continuation.previousBlock.number = H + 1;
    });
    assert.throws(() => openStateChainNode(spec, anchoredTo(behind)), /never got blocks/);
  });
});

// The operator's own check, `npm run chain:export -- --check`, run as its own
// process. It holds a read transaction on the old database while it checks,
// and the replay used to copy that database with VACUUM INTO on the same
// connection, which SQLite refuses inside a transaction ("cannot VACUUM from
// within a transaction"): the boot path accepted the file, the checker did not.
describe('chain:export --check on a database one block short (wave 5 leftovers 2, item B)', () => {
  const AE_NODE_DIR = resolve(import.meta.dirname, '..');
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'ae-check-one-short-'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  function check(file: string, dbPath: string): { status: number | null; out: string } {
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/chain-export.ts', '--check', file, '--db', dbPath], {
      cwd: AE_NODE_DIR,
      encoding: 'utf8',
      timeout: 120_000,
    });
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }

  it('checks out, as it does for the node at boot', () => {
    const file = join(dir, 'continuation.json');
    writeFileSync(file, formatContinuationSpec(exportFrom()));
    const dbPath = join(dir, 'behind.db');
    behind.exec(`VACUUM INTO '${dbPath.replace(/'/g, "''")}'`);
    const r = check(file, dbPath);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Continuation file checks out/);
    assert.match(r.out, new RegExp(`Continues: +${OLD} at block ${H}`));
  });

  it('a file that is not a node database: a plain message, not a raw SQL error', () => {
    const file = join(dir, 'continuation.json');
    writeFileSync(file, formatContinuationSpec(exportFrom()));
    const dbPath = join(dir, 'not-a-database.db');
    writeFileSync(dbPath, 'this is not a database'.repeat(100));
    const r = check(file, dbPath);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /Could not read .*not-a-database.db/);
    assert.match(r.out, /Pass --db the database file of the stopped chain/);
  });
});
