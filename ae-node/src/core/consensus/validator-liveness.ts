// Take a validator that has stopped signing blocks out of the active set.
//
// The problem
// -----------
// A block needs signatures from more than two thirds of the validators. A
// validator whose machine is switched off for good still counts toward that
// total, so it quietly eats the network's margin: with four validators and one
// gone, the chain survives, but one more hiccup halts it. Before this there
// was no way to remove an offline validator at all, because deregistering
// needs the validator's own signature, and an offline machine signs nothing.
//
// The rule
// --------
// Every block carries the commit certificate of the block before it: the list
// of validators that signed it. That certificate is sealed into the block's
// hash, so every node reads the same list. At each commit:
//
//   1. each validator in the parent's certificate is marked as seen at the
//      parent's height and this block's timestamp;
//   2. an active validator with no record yet is given one now (a starting
//      point, not a strike), which also covers validators that joined after
//      the parent was signed and could not have signed it;
//   3. an active validator unseen for OFFLINE_REMOVAL_AFTER_SEC of block time
//      AND at least OFFLINE_REMOVAL_MIN_BLOCKS blocks is taken out of the
//      active set and its stake starts unbonding: it comes back to the earned
//      balance once the double-sign evidence window has passed (unbonding.ts),
//      so going quiet is never a way to get away from a double-sign. No
//      slash: being offline is not cheating. It can rejoin with a normal
//      registration after sitting out consensus.jail_blocks blocks (jail.ts),
//      which stops a flaky machine from churning the set.
//
// Both thresholds have to pass so neither a burst of fast blocks nor one block
// after a long quiet spell removes anyone on thin evidence.
//
// Why this never makes the network weaker: removal only happens while blocks
// are still being made, which means the validators still signing already meet
// the two-thirds threshold of the full set. The threshold of the smaller set
// is never higher, so the same signers keep the chain going and any spare
// margin goes up, not down. With three or fewer validators every block needs
// every signature, so nobody can be missing from a certificate and the rule
// never fires; MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL backs that up explicitly.
//
// Determinism
// -----------
// Inputs are the sealed certificate, the block's height and timestamp, and
// the validator table, all of which are identical on every node at this point
// in the chain. Removals are ordered by (last seen, account id). Nothing reads
// the wall clock or anything node-local.

import type { DatabaseSync } from 'node:sqlite';
import type { CommitCertificate } from './commit-certificate.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import { removeOfflineValidator } from './registration.js';
import { jailValidator } from './jail.js';
import { logger } from '../../node/logger.js';

/** Unseen for a full day of block time. */
export const OFFLINE_REMOVAL_AFTER_SEC = 24 * 60 * 60;

/** And missing from at least this many certificates in a row. */
export const OFFLINE_REMOVAL_MIN_BLOCKS = 500;

/**
 * A validator always appears in the certificate it seals itself when it next
 * proposes, but a certificate built by someone else holds only the first
 * signatures to arrive, so a slow validator with a small share of proposing
 * turns can be missing from most of them while online. So never remove a
 * validator before it has had, on average, this many turns to propose. The
 * share is the same proposer weight the chain picks proposers by
 * (SqliteValidatorSet.listActive: miner accuracy, 1 to 100, else stake).
 */
export const OFFLINE_REMOVAL_EXPECTED_TURNS = 20n;

/**
 * Upper bound on the block requirement, so a validator with a tiny share
 * cannot sit in the set for weeks after going dark (roughly 6 days at 10
 * second blocks; the 24 hour rule still applies on top).
 */
export const OFFLINE_REMOVAL_MAX_BLOCKS = 50_000;

/**
 * How many certificates in a row a validator must be missing from before it
 * can be removed: enough blocks for OFFLINE_REMOVAL_EXPECTED_TURNS proposing
 * turns at its share of the total proposer weight, at least
 * OFFLINE_REMOVAL_MIN_BLOCKS and at most OFFLINE_REMOVAL_MAX_BLOCKS.
 */
export function offlineRemovalRequiredBlocks(weight: bigint, totalWeight: bigint): number {
  if (weight <= 0n || totalWeight <= 0n) return OFFLINE_REMOVAL_MAX_BLOCKS;
  const turns = (OFFLINE_REMOVAL_EXPECTED_TURNS * totalWeight + weight - 1n) / weight;
  const capped = turns > BigInt(OFFLINE_REMOVAL_MAX_BLOCKS) ? OFFLINE_REMOVAL_MAX_BLOCKS : Number(turns);
  return Math.max(OFFLINE_REMOVAL_MIN_BLOCKS, capped);
}

/** Never shrink the active set below this by removal. */
export const MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL = 3;

interface LivenessRow {
  account_id: string;
  last_signed_height: number;
  last_signed_at: number;
}

/**
 * Record who signed the parent block and remove validators that have been
 * silent too long. Returns the account ids removed (usually none).
 *
 * `parentCertificate` must be the certificate sealed into this block's hash
 * (validated before the block was accepted). Blocks without one (block 1,
 * pre-BFT chains) change nothing.
 */
export function applyValidatorLiveness(
  db: DatabaseSync,
  parentCertificate: CommitCertificate | undefined | null,
  blockHeight: number,
  blockTimestampSec: number,
): string[] {
  if (!parentCertificate || blockHeight < 2) return [];
  const parentHeight = parentCertificate.height;

  const validators = new SqliteValidatorSet(db);
  const active = validators.listActive();
  const activeIds = new Set(active.map((v) => v.accountId));

  const signers = new Set<string>();
  for (const vote of parentCertificate.precommits ?? []) {
    if (vote && vote.blockHash === parentCertificate.blockHash && typeof vote.validatorAccountId === 'string') {
      signers.add(vote.validatorAccountId);
    }
  }

  const upsert = db.prepare(
    `INSERT INTO validator_liveness (account_id, last_signed_height, last_signed_at)
       VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       last_signed_height = excluded.last_signed_height,
       last_signed_at = excluded.last_signed_at`,
  );
  const insertIfMissing = db.prepare(
    `INSERT OR IGNORE INTO validator_liveness (account_id, last_signed_height, last_signed_at)
       VALUES (?, ?, ?)`,
  );

  for (const id of [...signers].sort()) {
    if (activeIds.has(id)) upsert.run(id, parentHeight, blockTimestampSec);
  }
  for (const id of [...activeIds].sort()) {
    insertIfMissing.run(id, parentHeight, blockTimestampSec);
  }

  const rows = db
    .prepare(
      `SELECT account_id, last_signed_height, last_signed_at FROM validator_liveness
        ORDER BY last_signed_at ASC, account_id ASC`,
    )
    .all() as unknown as LivenessRow[];

  // Same weight proposer selection uses (proposer-selection.ts weightOf).
  const weightOf = (v: (typeof active)[number]): bigint => v.proposerWeight ?? v.stake;
  const totalWeight = active.reduce((sum, v) => sum + weightOf(v), 0n);
  const weightById = new Map(active.map((v) => [v.accountId, weightOf(v)]));
  const requiredBlocks = (accountId: string): number =>
    offlineRemovalRequiredBlocks(weightById.get(accountId) ?? 0n, totalWeight);

  const removed: string[] = [];
  let activeCount = active.length;
  for (const row of rows) {
    if (!activeIds.has(row.account_id)) continue;
    if (signers.has(row.account_id)) continue;
    const silentFor = blockTimestampSec - row.last_signed_at;
    const missedBlocks = parentHeight - row.last_signed_height;
    if (silentFor < OFFLINE_REMOVAL_AFTER_SEC || missedBlocks < requiredBlocks(row.account_id)) continue;
    if (activeCount - 1 < MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL) break;

    if (removeOfflineValidator(db, row.account_id, blockTimestampSec, blockHeight)) {
      db.prepare('DELETE FROM validator_liveness WHERE account_id = ?').run(row.account_id);
      // Sit out consensus.jail_blocks before re-registering, so an unreliable
      // machine cannot bounce in and out of the set (each re-entry shifts
      // proposer weight and the 2/3 quorum).
      const releasedAt = jailValidator(db, row.account_id, blockHeight, 'downtime');
      activeCount--;
      removed.push(row.account_id);
      logger.warn(
        'bft',
        `Validator ${row.account_id.slice(0, 12)}… removed from the active set at block ${blockHeight}: ` +
          `it has not signed a block in ${Math.floor(silentFor / 3600)}h (${missedBlocks} blocks). ` +
          `Its stake unbonds over the evidence window; it can register again from block ${releasedAt}.`,
      );
    }
  }
  return removed;
}
