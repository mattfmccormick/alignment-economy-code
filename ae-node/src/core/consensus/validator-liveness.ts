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
//      active set and its stake is unlocked back to its earned balance. No
//      penalty: being offline is not cheating. It can rejoin with a normal
//      registration once it is back.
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
import { logger } from '../../node/logger.js';

/** Unseen for a full day of block time. */
export const OFFLINE_REMOVAL_AFTER_SEC = 24 * 60 * 60;

/** And missing from at least this many certificates in a row. */
export const OFFLINE_REMOVAL_MIN_BLOCKS = 500;

/**
 * A validator always appears in the certificate it seals itself when it next
 * proposes, but a certificate built by someone else holds only the first
 * signatures to arrive, so a slow, low-stake validator can be missing from
 * most of them while online. So never remove a validator before it has had,
 * on average, this many turns to propose (proposer choice is weighted by
 * stake): the block requirement grows for small stakes.
 */
export const OFFLINE_REMOVAL_EXPECTED_TURNS = 20n;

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

  const totalStake = active.reduce((sum, v) => sum + v.stake, 0n);
  const stakeOf = new Map(active.map((v) => [v.accountId, v.stake]));
  const requiredBlocks = (accountId: string): number => {
    const stake = stakeOf.get(accountId) ?? 0n;
    if (stake <= 0n) return OFFLINE_REMOVAL_MIN_BLOCKS;
    const turns = (OFFLINE_REMOVAL_EXPECTED_TURNS * totalStake + stake - 1n) / stake;
    return Math.max(OFFLINE_REMOVAL_MIN_BLOCKS, Number(turns));
  };

  const removed: string[] = [];
  let activeCount = active.length;
  for (const row of rows) {
    if (!activeIds.has(row.account_id)) continue;
    if (signers.has(row.account_id)) continue;
    const silentFor = blockTimestampSec - row.last_signed_at;
    const missedBlocks = parentHeight - row.last_signed_height;
    if (silentFor < OFFLINE_REMOVAL_AFTER_SEC || missedBlocks < requiredBlocks(row.account_id)) continue;
    if (activeCount - 1 < MIN_ACTIVE_VALIDATORS_AFTER_REMOVAL) break;

    if (removeOfflineValidator(db, row.account_id, blockTimestampSec)) {
      db.prepare('DELETE FROM validator_liveness WHERE account_id = ?').run(row.account_id);
      activeCount--;
      removed.push(row.account_id);
      logger.warn(
        'bft',
        `Validator ${row.account_id.slice(0, 12)}… removed from the active set at block ${blockHeight}: ` +
          `it has not signed a block in ${Math.floor(silentFor / 3600)}h (${missedBlocks} blocks). ` +
          `Its stake is unlocked; it can register again once it is back online.`,
      );
    }
  }
  return removed;
}
