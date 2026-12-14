// SQLite-backed implementation of IValidatorSet. All SQL against the
// `validators` table lives here.

import { DatabaseSync } from 'node:sqlite';
import type {
  IValidatorSet,
  ValidatorInfo,
  ValidatorRegistration,
} from './IValidatorSet.js';
import { getMinerByAccount } from '../../mining/registration.js';
import { getProposerAccuracy } from '../../mining/accuracy.js';
import { quorumOf } from './quorum.js';

function rowToValidator(row: Record<string, unknown>): ValidatorInfo {
  return {
    accountId: row.account_id as string,
    nodePublicKey: row.node_public_key as string,
    vrfPublicKey: row.vrf_public_key as string,
    isActive: (row.is_active as number) === 1,
    registeredAt: row.registered_at as number,
    deregisteredAt:
      row.deregistered_at === null ? null : (row.deregistered_at as number),
  };
}

export class SqliteValidatorSet implements IValidatorSet {
  constructor(private readonly db: DatabaseSync) {}

  /** Seat a computer as a voter straight away: genesis and tests (registration.ts). */
  insert(info: ValidatorRegistration): void {
    const height = info.seatedHeight ?? 0;
    const { changes } = this.db
      .prepare(
        `INSERT INTO validators
           (account_id, node_public_key, vrf_public_key, is_active, registered_at, seated_height, last_signed_height, present_since)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET node_public_key = excluded.node_public_key, vrf_public_key = excluded.vrf_public_key,
           is_active = 1, registered_at = excluded.registered_at, deregistered_at = NULL, seated_height = excluded.seated_height,
           last_signed_height = excluded.last_signed_height, present_since = excluded.present_since, ready_height = NULL, leaving = 0
         WHERE validators.is_active = 0`,
      )
      .run(info.accountId, info.nodePublicKey, info.vrfPublicKey, info.registeredAt, height, height, height);
    if (Number(changes) === 0) throw new Error(`${info.accountId} is voting already`);
  }

  markInactive(accountId: string, deregisteredAt: number): void {
    this.db
      .prepare(
        `UPDATE validators SET is_active = 0, deregistered_at = ? WHERE account_id = ?`,
      )
      .run(deregisteredAt, accountId);
  }

  markActive(accountId: string): void {
    this.db
      .prepare(
        `UPDATE validators SET is_active = 1, deregistered_at = NULL WHERE account_id = ?`,
      )
      .run(accountId);
  }

  findByAccountId(accountId: string): ValidatorInfo | null {
    const row = this.db
      .prepare(`SELECT * FROM validators WHERE account_id = ?`)
      .get(accountId) as Record<string, unknown> | undefined;
    return row ? rowToValidator(row) : null;
  }

  findByNodePublicKey(publicKey: string): ValidatorInfo | null {
    const row = this.db
      .prepare(`SELECT * FROM validators WHERE node_public_key = ?`)
      .get(publicKey) as Record<string, unknown> | undefined;
    return row ? rowToValidator(row) : null;
  }

  listActive(): ValidatorInfo[] {
    const rows = this.db
      .prepare(`SELECT * FROM validators WHERE is_active = 1 ORDER BY account_id`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const v = rowToValidator(row);
      return { ...v, proposerWeight: this.proposerWeightFor(v.accountId) };
    });
  }

  /**
   * Accuracy-derived proposer weight for a validator (WP §8.4). Reads the
   * validator's jury accuracy from consensus tables only (getProposerAccuracy),
   * so every node computes the same weight at the same height. A validator
   * with no miner record yet, or a miner with no jury record, gets 100, so a
   * fresh network behaves as equal-weight round-robin until accuracy diverges.
   * Clamped to a minimum of 1 so a validator is never fully excluded and the
   * total weight is never zero.
   */
  private proposerWeightFor(accountId: string): bigint {
    const miner = getMinerByAccount(this.db, accountId);
    const accuracy = miner ? getProposerAccuracy(this.db, miner.id) : 100;
    return BigInt(Math.max(1, Math.round(accuracy)));
  }

  listAll(): ValidatorInfo[] {
    const rows = this.db
      .prepare(`SELECT * FROM validators ORDER BY account_id`)
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToValidator);
  }

  activeCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM validators WHERE is_active = 1`)
      .get() as { cnt: number };
    return row.cnt;
  }

  quorumCount(): number {
    return quorumOf(this.activeCount());
  }
}
