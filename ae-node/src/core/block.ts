// Block business logic.
//
// All persistence goes through IBlockStore (./stores/IBlockStore.ts). The
// functions exported here keep their original DatabaseSync-taking signatures
// for back-compat; internally each one wraps the db in a SqliteBlockStore.
// New code should take IBlockStore directly.

import { DatabaseSync } from 'node:sqlite';
import { sha256 } from './crypto.js';
import type { Block, RebaseEvent } from './types.js';
import { SqliteBlockStore } from './stores/SqliteBlockStore.js';
import type { IBlockStore } from './stores/IBlockStore.js';
import { SqliteTransactionStore } from './stores/SqliteTransactionStore.js';
import type { ITransactionStore } from './stores/ITransactionStore.js';
import { commitBlockSideEffects } from '../mining/rewards.js';
import { getNumberParam } from '../config/params.js';
import { runTransaction } from '../db/connection.js';
import { computeStateRoot, recordStateRoot } from './state-root.js';
import { blockSeed, blockVrfHashPart, leavesNeutralSeed, proveBlockVrf, type BlockVrf } from './consensus/block-vrf.js';
import { chainDomainFor } from './consensus/chain-domain.js';
import { ensureProposerRoster, recordProposerRoster } from './consensus/proposer-roster.js';

export function blockStore(db: DatabaseSync): IBlockStore {
  return new SqliteBlockStore(db);
}

// â”€â”€â”€ Hashing primitives (pure, no storage) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * Merkle root over a block's transaction set.
 *
 * Ordering: the input txIds are sorted ASCII-ascending before hashing. This
 * makes the merkleRoot a function of the SET of transactions, not the order
 * they happened to be inserted into the mempool. That matters for sync: a
 * follower can fetch txIds from storage in any order and still recompute
 * the same root. It also matches the AE protocol's actual semantics â€” every
 * transaction's state effect is applied at API-receipt time by
 * processTransaction, so the in-block ordering carries no execution meaning.
 *
 * NOTE: this is a hash-affecting change vs. earlier prototypes. There is no
 * production data yet, so callers don't need a migration path.
 */
export function computeMerkleRoot(txIds: string[]): string {
  if (txIds.length === 0) return sha256('empty');

  const sorted = [...txIds].sort();
  let hashes = sorted.map((id) => sha256(id));

  while (hashes.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < hashes.length; i += 2) {
      if (i + 1 < hashes.length) {
        next.push(sha256(hashes[i] + hashes[i + 1]));
      } else {
        next.push(hashes[i]); // odd element promoted
      }
    }
    hashes = next;
  }

  return hashes[0];
}

/**
 * Canonical block hash.
 *
 * Takes optional cryptographic commitments to two block-payload artifacts
 * that would otherwise be sidecar metadata:
 *
 *   - prevCommitCertHash: hash of the parent block's commit certificate
 *     (Session 39). Tampering with the parent cert breaks this hash.
 *
 *   - validatorChangesHash: hash of THIS block's validatorChanges
 *     (Session 52). Tampering with the changes list â€” swapping a
 *     register for a deregister, dropping an entry, reordering â€” breaks
 *     this hash. Mirrors the cert-hash pattern.
 *
 *   - accountRegistrationsHash: hash of THIS block's accountRegistrations
 *     (schema v13). Same protection for the accounts joining in this
 *     block: dropping a registration, or swapping in one whose id does
 *     not match its public key, breaks the hash on every receiver.
 *
 * For genesis, block 1, and the
 * many blocks that carry no certs / no validator changes / no account
 * registrations, all three args default to null. Empty-string
 * concatenation produces an identical hash to the no-arg form, so
 * existing blocks need no migration and keep verifying unchanged. New
 * parts are always appended, never inserted, for exactly that reason.
 */
export function computeBlockHash(
  number: number,
  previousHash: string,
  timestamp: number,
  merkleRoot: string,
  day: number,
  prevCommitCertHash: string | null = null,
  validatorChangesHash: string | null = null,
  accountRegistrationsHash: string | null = null,
  // Appended last and defaulting to '' for the empty case (audit #4/#16), so a
  // block that carries no vouch operations - every block until this lane is
  // wired - hashes exactly as it did before. No flag day.
  vouchOperationsHash: string | null = null,
  // Appended last, '' for empty (audit #5/#6/#7), so a block with no miner
  // operations keeps its prior hash.
  minerOperationsHash: string | null = null,
  // Appended last, '' for empty, so a block with no panel operations keeps its
  // prior hash. Panel completion writes percentHuman, so this lane is what makes
  // percentHuman consensus-enforced rather than node-local.
  panelOperationsHash: string | null = null,
  // Appended last, '' for empty, so a block with no tagging operations keeps its
  // prior hash. Carries product/space/tag rows that day-boundary finalization
  // reads, so this lane makes tag finalization consensus-consistent (audit #16).
  taggingOperationsHash: string | null = null,
  // Appended last, '' for empty: double-sign evidence (schema v25).
  evidenceHash: string | null = null,
  // Appended last, '' for empty: approved protocol parameter changes (schema v25).
  paramChangesHash: string | null = null,
  // Appended last: the state root after the parent block applied (schema v27,
  // see core/state-root.ts). Tagged with "|sr:" so no other lane's digest can
  // ever stand in its place; null (genesis, legacy test blocks) adds nothing,
  // so those hash exactly as before. Every block after genesis must carry one.
  parentStateRoot: string | null = null,
  // Appended after the state root, and tagged "|co:" like it, so no other
  // lane's digest can stand in its place: signed court operations (schema
  // v30, now closed: core/consensus/closed-lanes.ts). null when none adds nothing.
  courtOperationsHash: string | null = null,
  // Appended after the court lane, tagged "|vrf:": the proposer's account id,
  // the round it first proposed the block in, its ECVRF proof, and for a block
  // first proposed after round 0 the parent's seed (schema v34,
  // core/consensus/block-vrf.ts). null adds nothing, so a block without them
  // (genesis) hashes exactly as before.
  vrf: BlockVrf | null = null,
  // Appended last, tagged "|so:": standing orders (schema v36,
  // core/standing-order.ts). null when none adds nothing, so every block made
  // before they existed hashes exactly as it did.
  standingOperationsHash: string | null = null,
  // Appended last, tagged "|ru:": the rules this block switches the chain to
  // (schema v37, core/rules-upgrade.ts). null adds nothing, so every other
  // block hashes exactly as it did.
  rulesUpgrade: string | null = null,
  // Appended last, tagged "|hu:": proof-of-human operations (schema v38,
  // human/operations.ts). null when none adds nothing, so every block made
  // before they existed hashes exactly as it did.
  humanOperationsHash: string | null = null,
): string {
  const certPart = prevCommitCertHash ?? '';
  const changesPart = validatorChangesHash ?? '';
  const registrationsPart = accountRegistrationsHash ?? '';
  const vouchPart = vouchOperationsHash ?? '';
  const minerPart = minerOperationsHash ?? '';
  const panelPart = panelOperationsHash ?? '';
  const taggingPart = taggingOperationsHash ?? '';
  const evidencePart = evidenceHash ?? '';
  const paramPart = paramChangesHash ?? '';
  const stateRootPart = parentStateRoot ? `|sr:${parentStateRoot}` : '';
  const courtPart = courtOperationsHash ? `|co:${courtOperationsHash}` : '';
  const vrfPart = blockVrfHashPart(vrf);
  const standingPart = standingOperationsHash ? `|so:${standingOperationsHash}` : '';
  const rulesPart = rulesUpgrade ? `|ru:${rulesUpgrade}` : '';
  const humanPart = humanOperationsHash ? `|hu:${humanOperationsHash}` : '';
  return sha256(
    `${number}${previousHash}${timestamp}${merkleRoot}${day}${certPart}${changesPart}${registrationsPart}${vouchPart}${minerPart}${panelPart}${taggingPart}${evidencePart}${paramPart}${stateRootPart}${courtPart}${vrfPart}${standingPart}${rulesPart}${humanPart}`,
  );
}

// â”€â”€â”€ Block construction (pure logic + store I/O) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export function createGenesisBlockWithStore(store: IBlockStore): Block {
  const genesis: Block = {
    number: 0,
    day: 0,
    timestamp: Math.floor(Date.now() / 1000),
    previousHash: '0'.repeat(64),
    hash: '',
    merkleRoot: sha256('genesis'),
    transactionCount: 0,
    rebaseEvent: null,
    prevCommitCertHash: null,
    validatorChanges: null,
    accountRegistrations: null,
    vouchOperations: null,
    minerOperations: null,
    panelOperations: null,
    taggingOperations: null,
  };
  genesis.hash = computeBlockHash(
    genesis.number,
    genesis.previousHash,
    genesis.timestamp,
    genesis.merkleRoot,
    genesis.day,
    genesis.prevCommitCertHash,
  );
  store.insert(genesis, /* isGenesis */ true);
  return genesis;
}

export function createBlockWithStore(
  store: IBlockStore,
  day: number,
  txIds: string[],
  rebaseEvent: RebaseEvent | null = null,
  txStore?: ITransactionStore,
  prevCommitCertHash: string | null = null,
  parentStateRoot: string | null = null,
  vrf: BlockVrf | null = null,
): Block {
  const prev = store.findLatest();
  if (!prev) throw new Error('No genesis block found. Call createGenesisBlock first.');

  const merkleRoot = computeMerkleRoot(txIds);
  const timestamp = Math.floor(Date.now() / 1000);
  const number = prev.number + 1;
  const hash = computeBlockHash(
    number, prev.hash, timestamp, merkleRoot, day, prevCommitCertHash,
    null, null, null, null, null, null, null, null, parentStateRoot, null, vrf,
  );

  const block: Block = {
    number,
    day,
    timestamp,
    previousHash: prev.hash,
    hash,
    merkleRoot,
    transactionCount: txIds.length,
    rebaseEvent,
    prevCommitCertHash,
    parentStateRoot,
    validatorChanges: null,
    // The Authority-mode block builder never carries registrations; on-chain
    // account registration is a BFT-path feature (BftBlockProducer drains the
    // pending queue). Authority networks are single-node dev setups where the
    // account already exists locally.
    accountRegistrations: null,
    vouchOperations: null,
    minerOperations: null,
    panelOperations: null,
    taggingOperations: null,
    proposerId: vrf?.proposerId ?? null,
    proposerRound: vrf?.proposerRound ?? null,
    vrfProof: vrf?.vrfProof ?? null,
    parentSeed: vrf?.parentSeed ?? null,
  };

  store.insert(block, /* isGenesis */ false);

  // Stamp the committed transactions with this block number so followers can
  // re-derive the merkleRoot during catch-up sync. txIds that don't exist in
  // the transactions table (synthetic ids in tests) are silently skipped.
  if (txStore && txIds.length > 0) {
    txStore.linkTransactionsToBlock(number, txIds);
  }

  return block;
}

// â”€â”€â”€ Back-compat (db, ...) shims â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export function createGenesisBlock(db: DatabaseSync): Block {
  return createGenesisBlockWithStore(blockStore(db));
}

export function getLatestBlock(db: DatabaseSync): Block | null {
  return blockStore(db).findLatest();
}

export function getBlock(db: DatabaseSync, number: number): Block | null {
  return blockStore(db).findByNumber(number);
}

export function createBlock(
  db: DatabaseSync,
  day: number,
  txIds: string[],
  rebaseEvent: RebaseEvent | null = null,
  prevCommitCertHash: string | null = null,
  /**
   * The proposer's account id and VRF secret key, to prove the block
   * (core/consensus/block-vrf.ts), and the round it was scheduled for (0 when
   * left out).
   */
  proposer: { accountId: string; vrfSecretKey: string; round?: number } | null = null,
): Block {
  // A block carries the state root of the state it builds on (core/state-root.ts),
  // so a chain built here syncs to other nodes under the same rules as a BFT one.
  const prev = getLatestBlock(db);
  let vrf: BlockVrf | null = null;
  if (proposer && prev) {
    const round = proposer.round ?? 0;
    const parentSeed = blockSeed(prev);
    vrf = {
      proposerId: proposer.accountId,
      proposerRound: round,
      vrfProof: proveBlockVrf(proposer.vrfSecretKey, chainDomainFor(db), prev.number + 1, round, parentSeed),
      parentSeed: leavesNeutralSeed(round) ? parentSeed : null,
    };
  }
  const block = createBlockWithStore(
    blockStore(db),
    day,
    txIds,
    rebaseEvent,
    new SqliteTransactionStore(db),
    prevCommitCertHash,
    computeStateRoot(db),
    vrf,
  );
  // The proposer roster, as the two BFT paths keep it (after the parent root
  // above was taken, so a node syncing this block computes the same root).
  ensureProposerRoster(db, block.number);
  // Distribute the block's fees per the WP economics (20% Tier 1, 80% Tier 2
  // with a 60/40 lottery/baseline split). Idempotent â€” safe to re-call.
  commitBlockSideEffects(db, block.number, block.hash, block.timestamp);
  recordProposerRoster(db, block.number);
  // Fingerprint the state this block produced, same as the two BFT paths.
  //
  // Easy to miss, because the runner's Authority handler already records a root
  // for blocks it RECEIVES from an authority - but blocks the authority itself
  // produces come through here, so without this the producing node is the one
  // node on the network with no recorded root, and a snapshot exported from it
  // would have nothing for the verify step to check against.
  recordStateRoot(db, block.number);
  return block;
}

// â”€â”€â”€ Chain pruning (WP v2 Â§7: 7-year rolling window) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export interface PruneResult {
  prunedBlocks: number;
  prunedTransactions: number;
  prunedLogs: number;
  cutoffBlockNumber: number;
}

export function pruneChain(db: DatabaseSync, nowSeconds?: number): PruneResult {
  const windowYears = getNumberParam(db, 'blockchain.history_window_years');
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  const cutoffTimestamp = now - Math.round(windowYears * 365.25 * 86400);

  const cutoffRow = db
    .prepare('SELECT MAX(number) as n FROM blocks WHERE timestamp < ? AND number > 0')
    .get(cutoffTimestamp) as { n: number | null } | undefined;

  const cutoffBlockNumber = cutoffRow?.n ?? 0;
  if (cutoffBlockNumber <= 0) {
    return { prunedBlocks: 0, prunedTransactions: 0, prunedLogs: 0, cutoffBlockNumber: 0 };
  }

  let prunedBlocks = 0;
  let prunedTransactions = 0;
  let prunedLogs = 0;

  runTransaction(db, () => {
    const txIds = db
      .prepare('SELECT id FROM transactions WHERE block_number > 0 AND block_number <= ?')
      .all(cutoffBlockNumber) as Array<{ id: string }>;

    if (txIds.length > 0) {
      const idList = txIds.map((r) => r.id);
      for (const txId of idList) {
        const logResult = db
          .prepare('DELETE FROM transaction_log WHERE reference_id = ?')
          .run(txId);
        prunedLogs += Number(logResult.changes);
      }
      for (const txId of idList) {
        db.prepare('DELETE FROM transactions WHERE id = ?').run(txId);
      }
      prunedTransactions = idList.length;
    }

    prunedLogs += Number(
      db
        .prepare('DELETE FROM transaction_log WHERE reference_id IN (SELECT id FROM standing_payments WHERE block_number <= ?)')
        .run(cutoffBlockNumber).changes,
    );
    db.prepare('DELETE FROM standing_payments WHERE block_number <= ?').run(cutoffBlockNumber);

    prunedBlocks = blockStore(db).pruneBlocksThrough(cutoffBlockNumber);
  });

  return { prunedBlocks, prunedTransactions, prunedLogs, cutoffBlockNumber };
}
