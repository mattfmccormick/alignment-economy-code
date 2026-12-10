// SQLite-backed implementation of IValidatorSet. All SQL against the
// `validators` table lives here.

import { DatabaseSync } from 'node:sqlite';
import type {
  IValidatorSet,
  ValidatorInfo,
  ValidatorRegistration,
} from './IValidatorSet.js';
import { getMinerByAccount } from '../../mining/registration.js';
import { getCompositeAccuracy } from '../../mining/accuracy.js';

function rowToValidator(row: Record<string, unknown>): ValidatorInfo {
  return {
    accountId: row.account_id as string,
    nodePublicKey: row.node_public_key as string,
    vrfPublicKey: row.vrf_public_key as string,
    stake: BigInt(row.stake as string),
    isActive: (row.is_active as number) === 1,
    registeredAt: row.registered_at as number,
    deregisteredAt:
      row.deregistered_at === null ? null : (row.deregistered_at as number),
  };
}

export class SqliteValidatorSet implements IValidatorSet {
  constructor(private readonly db: DatabaseSync) {}

  insert(info: ValidatorRegistration): void {
    this.db
      .prepare(
        `INSERT INTO validators
           (account_id, node_public_key, vrf_public_key, stake, is_active, registered_at, bonded_height, double_sign_slashed)
         VALUES (?, ?, ?, ?, 1, ?, ?, 0)`,
      )
      .run(
        info.accountId,
        info.nodePublicKey,
        info.vrfPublicKey,
        info.stake.toString(),
        info.registeredAt,
        info.bondedHeight ?? 0,
      );
  }

  /**
   * The current seat of a validator: the height of the block that seated it
   * and whether its active stake was already slashed for double-signing in
   * this seat (only the last validator keeps a seat after a slash). Null when
   * the account was never a validator.
   */
  findSeat(accountId: string): { bondedHeight: number; doubleSignSlashed: boolean } | null {
    const row = this.db
      .prepare('SELECT bonded_height, double_sign_slashed FROM validators WHERE account_id = ?')
      .get(accountId) as { bonded_height: number; double_sign_slashed: number } | undefined;
    return row ? { bondedHeight: Number(row.bonded_height), doubleSignSlashed: Number(row.double_sign_slashed) === 1 } : null;
  }

  /** Record that this seat's active stake has been slashed for double-signing (it is not slashed again). */
  markSeatSlashed(accountId: string): void {
    this.db.prepare('UPDATE validators SET double_sign_slashed = 1 WHERE account_id = ?').run(accountId);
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

  /**
   * Bring a deregistered validator back with fresh keys and stake. The row is
   * kept (not deleted) on deregister for audit history, so a returning
   * validator updates it in place; an INSERT would hit the UNIQUE account_id.
   */
  reactivate(info: ValidatorRegistration): void {
    this.db
      .prepare(
        `UPDATE validators
            SET node_public_key = ?, vrf_public_key = ?, stake = ?, is_active = 1,
                registered_at = ?, deregistered_at = NULL, bonded_height = ?, double_sign_slashed = 0
          WHERE account_id = ? AND is_active = 0`,
      )
      .run(
        info.nodePublicKey,
        info.vrfPublicKey,
        info.stake.toString(),
        info.registeredAt,
        info.bondedHeight ?? 0,
        info.accountId,
      );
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
   * validator's miner accuracy from committed on-chain state, so every node
   * computes the same weight at the same height (deterministic). A validator
   * with no miner record yet — or a brand-new miner — gets 100 (the same
   * benefit-of-the-doubt `getCompositeAccuracy` gives new miners), so a fresh
   * network behaves as equal-weight round-robin until accuracy diverges.
   * Clamped to a minimum of 1 so a validator is never fully excluded and the
   * total weight is never zero.
   */
  private proposerWeightFor(accountId: string): bigint {
    const miner = getMinerByAccount(this.db, accountId);
    const accuracy = miner ? getCompositeAccuracy(this.db, miner.id) : 100;
    return BigInt(Math.max(1, Math.round(accuracy)));
  }

  listAll(): ValidatorInfo[] {
    const rows = this.db
      .prepare(`SELECT * FROM validators ORDER BY account_id`)
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToValidator);
  }

  totalActiveStake(): bigint {
    const rows = this.db
      .prepare(`SELECT stake FROM validators WHERE is_active = 1`)
      .all() as Array<{ stake: string }>;
    let total = 0n;
    for (const r of rows) total += BigInt(r.stake);
    return total;
  }

  activeCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM validators WHERE is_active = 1`)
      .get() as { cnt: number };
    return row.cnt;
  }

  quorumCount(): number {
    const n = this.activeCount();
    if (n === 0) return 0;
    // floor(2N/3) + 1 — matches Tendermint-style 2/3+ majority.
    return Math.floor((2 * n) / 3) + 1;
  }
}
