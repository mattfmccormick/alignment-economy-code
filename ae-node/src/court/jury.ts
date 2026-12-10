// Jury draw for the on-chain court.
//
// When: a case that moves to trial at block h is drawn at the first block after
// h + JURY_SEED_DELAY, seeded by that block's hash. Nobody who moved the case
// (a demand for trial, or the response window closing) could know that hash, so
// nobody can time the move to pick the jury.
//
// Who: one seat per verified human. The pool is active miners whose account is
// an active individual at or above court.juror_min_percent_human, read from
// chain tables only (miners, accounts, vouches, panel reviews, earlier seats and
// duty records), so every node draws the same jury. Left out: the parties (and
// the other account of a duplicate case), anyone with a vouch either way with a
// party, anyone who reviewed the defendant's verification panels, anyone already
// seated on this case (so an appeal jury never overlaps the first), frozen
// accounts (a defendant in an open case), jurors suspended for not voting, and
// anyone who cannot cover the juror stake.
//
// How many: 3, then 7 once 21 are eligible, then 11 once 33 are (steps of 4,
// never more than a third of the pool above the minimum of 3), capped by
// court.jury_size. Fewer than 3 eligible and the case cannot be heard.

import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../core/crypto.js';
import { getAccount } from '../core/account.js';
import { getParam } from '../config/params.js';
import type { CourtCaseRow } from './case-apply.js';
import { daysToSec } from './case-apply.js';
import { isFrozen } from './freeze.js';
import { jurorFloor, lockStake, stakeFor } from './stakes.js';

export const MIN_JURY = 3;

/** Seats for a pool of `eligible`, capped by `maxSize`. 0 when the case cannot be heard. */
export function jurySizeFor(eligible: number, maxSize: number): number {
  if (eligible < MIN_JURY) return 0;
  const cap = Math.max(MIN_JURY, Math.floor(Number.isFinite(maxSize) ? maxSize : MIN_JURY));
  let size = MIN_JURY;
  while (size + 4 <= cap && eligible >= (size + 4) * 3) size += 4;
  return size;
}

export interface EligibleJuror {
  accountId: string;
  minerId: string;
  stake: bigint;
}

/** The pool for this case at `now`, in account-id order. */
export function eligibleJurors(db: DatabaseSync, c: CourtCaseRow, now: number): EligibleJuror[] {
  const minPh = getParam<number>(db, 'court.juror_min_percent_human');
  const stakePct = getParam<number>(db, 'court.juror_stake_percent');
  const floor = jurorFloor(db);
  const suspensionSec = daysToSec(db, 'court.no_show_suspension_days');
  const parties = [c.challengerId, c.defendantId, c.counterpartId].filter((p): p is string => p !== null);
  const partySet = new Set(parties);

  const conflicted = new Set<string>();
  const ph = parties.map(() => '?').join(', ');
  for (const r of db
    .prepare(`SELECT voucher_id, vouched_id FROM vouches WHERE voucher_id IN (${ph}) OR vouched_id IN (${ph})`)
    .all(...parties, ...parties) as Array<{ voucher_id: string; vouched_id: string }>) {
    conflicted.add(r.voucher_id);
    conflicted.add(r.vouched_id);
  }
  for (const r of db
    .prepare(
      `SELECT m.account_id FROM panel_reviews pr
         JOIN verification_panels vp ON vp.id = pr.panel_id
         JOIN miners m ON m.id = pr.miner_id
        WHERE vp.account_id = ?`,
    )
    .all(c.defendantId) as Array<{ account_id: string }>) {
    conflicted.add(r.account_id);
  }
  for (const r of db.prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ?').all(c.id) as Array<{ juror_account_id: string }>) {
    conflicted.add(r.juror_account_id);
  }
  for (const r of db
    .prepare('SELECT DISTINCT juror_account_id FROM court_juror_duty WHERE no_show = 1 AND recorded_at > ?')
    .all(now - suspensionSec) as Array<{ juror_account_id: string }>) {
    conflicted.add(r.juror_account_id);
  }

  const candidates = db
    .prepare(
      `SELECT m.id AS miner_id, a.id AS account_id FROM miners m JOIN accounts a ON a.id = m.account_id
        WHERE m.is_active = 1 AND a.is_active = 1 AND a.type = 'individual' AND a.percent_human >= ?
        ORDER BY a.id`,
    )
    .all(minPh) as Array<{ miner_id: string; account_id: string }>;

  const out: EligibleJuror[] = [];
  for (const cand of candidates) {
    if (partySet.has(cand.account_id) || conflicted.has(cand.account_id)) continue;
    if (isFrozen(db, cand.account_id)) continue;
    const acct = getAccount(db, cand.account_id);
    if (!acct) continue;
    const stake = stakeFor(acct.earnedBalance, stakePct, floor);
    if (stake === null) continue;
    out.push({ accountId: cand.account_id, minerId: cand.miner_id, stake });
  }
  return out;
}

/** The seed for a round's draw: the hash of the seed block, bound to the case and round. */
export function jurySeed(db: DatabaseSync, c: CourtCaseRow, round: number): string | null {
  if (c.jurySeedHeight === null) return null;
  const row = db.prepare('SELECT hash FROM blocks WHERE number = ?').get(c.jurySeedHeight) as { hash: string } | undefined;
  if (!row) return null;
  return sha256(`ae.court.jury.v1|${c.id}|${round}|${row.hash}`);
}

/**
 * Seat the jury for the case's current round. `size` is forced for an appeal
 * (same size as the first jury). Returns the number seated, or 0 when the pool
 * cannot fill the seats (nothing is written then).
 */
export function drawJury(db: DatabaseSync, c: CourtCaseRow, now: number, forcedSize?: number): number {
  const seed = jurySeed(db, c, c.round);
  if (seed === null) return 0;
  const pool = eligibleJurors(db, c, now);
  const size = forcedSize ?? jurySizeFor(pool.length, getParam<number>(db, 'court.jury_size'));
  if (size === 0 || pool.length < size) return 0;
  const order = pool
    .map((j) => ({ j, score: sha256(`${seed}|${j.accountId}`) }))
    .sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : a.j.accountId < b.j.accountId ? -1 : 1))
    .slice(0, size);
  const insert = db.prepare(
    'INSERT INTO court_jurors (case_id, round, juror_account_id, miner_id, seat, stake, seated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  order.forEach(({ j }, seat) => {
    insert.run(c.id, c.round, j.accountId, j.minerId, seat, j.stake.toString(), now);
    lockStake(db, j.accountId, j.stake, `court:${c.id}:juror-stake:${c.round}`, now);
  });
  db.prepare("UPDATE court_cases SET status = 'voting', seated_at = ?, commit_deadline = ?, reveal_deadline = NULL WHERE id = ?").run(
    now,
    now + daysToSec(db, 'court.court_voting_days'),
    c.id,
  );
  return size;
}
