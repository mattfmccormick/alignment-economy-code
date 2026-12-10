// Jury draw for the on-chain court.
//
// Pool: fixed before anyone can know the seed. When a case moves to trial (the
// defendant demands one, the response window closes, or an appeal is filed)
// the eligible pool for that round is written to court_jury_pool, in that same
// block. The draw happens later and reads only that snapshot, so nothing done
// after the seed is known (a vouch, a filing, a sign-up, a payment, closing a
// miner) can add anyone to the pool, take anyone out of it, or change its size.
// Whoever the seed picks from the snapshot is seated, whatever they did since:
// a member who emptied their savings (or is frozen now) still votes, stakes
// what they can (nothing while frozen, since a lost stake would leave a frozen
// account), and takes no share of what other jurors forfeit (stake_short); a
// member who closed their miner still holds the seat and is a no-show if they
// do not vote. Nobody can swap a seat, shrink the jury or knock a juror off it
// (by filing against them, say) after seeing the draw.
//
// Seed: the hash of the seed block (JURY_SEED_DELAY blocks after the move)
// together with the hash of that block's commit certificate as sealed in the
// next block. The certificate holds the precommit signatures of at least two
// thirds of the validators over the seed block's hash, and nobody can compute
// another validator's signature, so the seed block's proposer cannot try out
// block contents until the jury suits it. What is left: the next block's
// proposer chooses which quorum of signatures to seal (a few choices on a small
// validator set, not unlimited retries). Blocks carry no VRF output yet; when
// they do, that output is the better seed. The draw runs at least one block
// after the certificate is sealed, never in the block that seals it. A chain
// without sealed certificates (single-node test chains) uses the next block's
// hash instead.
//
// Who is eligible: one seat per verified human. Active miners whose account is
// an active individual at or above court.juror_min_percent_human, read from
// chain tables only, so every node computes the same pool. Left out: the
// parties (and the other account of a duplicate case); anyone who had an
// ACTIVE vouch FOR the challenger or the defendant when the case was filed
// (court_case_conflicts, written at filing: a voucher's stake rides on the
// verdict, and vouches pulled earlier, or made later, do not count). A party's
// OWN vouches for others never exclude anyone: vouching needs nobody's
// consent and the stake comes back, so counting them let a challenger strike
// every juror but three friends, and a defendant vouch for enough miners that
// no case could ever be filed. Also left out: anyone who reviewed the
// defendant's verification panels; anyone already seated on this case (an
// appeal jury never overlaps the first); frozen accounts (a defendant in an
// open case); jurors suspended for not voting; and anyone who cannot cover the
// juror stake when the pool is fixed.
//
// How many: 3, then 7 once 21 are eligible, then 11 once 33 are (steps of 4,
// never more than a third of the pool above the minimum of 3), capped by
// court.jury_size. Fewer than 3 and the case cannot be heard.

import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../core/crypto.js';
import { getAccount } from '../core/account.js';
import { getNumberParam } from '../config/params.js';
import type { CourtCaseRow } from './case-apply.js';
import { daysToSec } from './case-apply.js';
import { OPEN_CASE_STATUSES } from './freeze.js';
import { jurorFloor, lockStake, stakeFor } from './stakes.js';

export const MIN_JURY = 3;

/** Jury draws one block may run; the rest wait for the next block (their seed is fixed, so the order changes nothing). */
export const MAX_JURY_DRAWS_PER_BLOCK = 10;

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

/**
 * Everyone with an active vouch FOR the challenger or the defendant, right now
 * (written at filing). The vouches the parties gave others do not count (see
 * the top of this file).
 */
export function vouchConflicts(db: DatabaseSync, challengerId: string, defendantId: string): Set<string> {
  const out = new Set<string>();
  for (const r of db
    .prepare('SELECT voucher_id FROM vouches WHERE is_active = 1 AND vouched_id IN (?, ?)')
    .all(challengerId, defendantId) as Array<{ voucher_id: string }>) {
    out.add(r.voucher_id);
  }
  out.delete(challengerId);
  out.delete(defendantId);
  return out;
}

/** Record a new case's conflicts: who had an active vouch for the challenger or the defendant at the filing block. */
export function recordCaseConflicts(db: DatabaseSync, caseId: string, challengerId: string, defendantId: string): void {
  const insert = db.prepare('INSERT OR IGNORE INTO court_case_conflicts (case_id, account_id) VALUES (?, ?)');
  for (const id of [...vouchConflicts(db, challengerId, defendantId)].sort()) insert.run(caseId, id);
}

const OPEN_LIST = OPEN_CASE_STATUSES.map((s) => `'${s}'`).join(', ');

/** Accounts frozen right now (defendants of open cases), in one query. */
function frozenAccounts(db: DatabaseSync): Set<string> {
  return new Set(
    (db.prepare(`SELECT defendant_id FROM court_cases WHERE status IN (${OPEN_LIST})`).all() as Array<{ defendant_id: string }>).map((r) => r.defendant_id),
  );
}

interface PoolInput {
  caseId: string | null;
  parties: string[];
  defendantId: string;
  /** Vouch conflicts: the case's recorded ones, or (before a filing applies) the current ones. */
  conflicts: Set<string>;
}

function poolFor(db: DatabaseSync, input: PoolInput, now: number): EligibleJuror[] {
  const minPh = getNumberParam(db, 'court.juror_min_percent_human');
  const stakePct = getNumberParam(db, 'court.juror_stake_percent');
  const floor = jurorFloor(db);
  const suspensionSec = daysToSec(db, 'court.no_show_suspension_days');
  const excluded = new Set<string>([...input.parties, ...input.conflicts]);
  for (const r of db
    .prepare(
      `SELECT m.account_id FROM panel_reviews pr
         JOIN verification_panels vp ON vp.id = pr.panel_id
         JOIN miners m ON m.id = pr.miner_id
        WHERE vp.account_id = ?`,
    )
    .all(input.defendantId) as Array<{ account_id: string }>) {
    excluded.add(r.account_id);
  }
  if (input.caseId !== null) {
    for (const r of db.prepare('SELECT juror_account_id FROM court_jurors WHERE case_id = ?').all(input.caseId) as Array<{ juror_account_id: string }>) {
      excluded.add(r.juror_account_id);
    }
  }
  for (const r of db
    .prepare('SELECT DISTINCT juror_account_id FROM court_juror_duty WHERE no_show = 1 AND recorded_at > ?')
    .all(now - suspensionSec) as Array<{ juror_account_id: string }>) {
    excluded.add(r.juror_account_id);
  }
  const candidates = db
    .prepare(
      `SELECT m.id AS miner_id, a.id AS account_id, a.earned_balance AS earned FROM miners m JOIN accounts a ON a.id = m.account_id
        WHERE m.is_active = 1 AND a.is_active = 1 AND a.type = 'individual' AND a.percent_human >= ?
        ORDER BY a.id`,
    )
    .all(minPh) as Array<{ miner_id: string; account_id: string; earned: string }>;
  const frozen = frozenAccounts(db);
  const out: EligibleJuror[] = [];
  for (const cand of candidates) {
    if (excluded.has(cand.account_id)) continue;
    if (frozen.has(cand.account_id)) continue;
    const stake = stakeFor(BigInt(cand.earned), stakePct, floor);
    if (stake === null) continue;
    out.push({ accountId: cand.account_id, minerId: cand.miner_id, stake });
  }
  return out;
}

function partiesOf(c: Pick<CourtCaseRow, 'challengerId' | 'defendantId' | 'counterpartId'>): string[] {
  return [c.challengerId, c.defendantId, c.counterpartId].filter((p): p is string => p !== null);
}

/** The pool for this case at `now`, in account-id order. */
export function eligibleJurors(db: DatabaseSync, c: CourtCaseRow, now: number): EligibleJuror[] {
  const conflicts = new Set(
    (db.prepare('SELECT account_id FROM court_case_conflicts WHERE case_id = ?').all(c.id) as Array<{ account_id: string }>).map((r) => r.account_id),
  );
  return poolFor(db, { caseId: c.id, parties: partiesOf(c), defendantId: c.defendantId, conflicts }, now);
}

/** How many could sit on a case these parties would bring now (a filing is refused below MIN_JURY). */
export function prospectivePoolSize(db: DatabaseSync, challengerId: string, defendantId: string, counterpartId: string | null, now: number): number {
  const parties = partiesOf({ challengerId, defendantId, counterpartId });
  return poolFor(db, { caseId: null, parties, defendantId, conflicts: vouchConflicts(db, challengerId, defendantId) }, now).length;
}

/** Write the case's pool for its current round (called in the block that moves it to trial). */
export function snapshotJuryPool(db: DatabaseSync, c: CourtCaseRow, round: number, now: number): number {
  db.prepare('DELETE FROM court_jury_pool WHERE case_id = ? AND round = ?').run(c.id, round);
  const insert = db.prepare('INSERT INTO court_jury_pool (case_id, round, juror_account_id, miner_id) VALUES (?, ?, ?, ?)');
  const pool = eligibleJurors(db, c, now);
  for (const j of pool) insert.run(c.id, round, j.accountId, j.minerId);
  return pool.length;
}

/** Every member of a round's pool snapshot, account-id order. Nobody is passed over (see the top of this file). */
export function poolSnapshot(db: DatabaseSync, caseId: string, round: number): Array<{ accountId: string; minerId: string }> {
  return (
    db
      .prepare('SELECT juror_account_id, miner_id FROM court_jury_pool WHERE case_id = ? AND round = ? ORDER BY juror_account_id')
      .all(caseId, round) as Array<{ juror_account_id: string; miner_id: string }>
  ).map((r) => ({ accountId: r.juror_account_id, minerId: r.miner_id }));
}

/**
 * The stake a drawn juror posts at seating: the usual juror stake when they
 * can cover it (short: false); else whatever earned points they have left;
 * nothing while they are frozen (their savings may not leave, and a lost juror
 * stake leaves).
 */
function stakeAtSeating(db: DatabaseSync, accountId: string, frozen: Set<string>): { stake: bigint; short: boolean } {
  if (frozen.has(accountId)) return { stake: 0n, short: true };
  const earned = getAccount(db, accountId)?.earnedBalance ?? 0n;
  const full = stakeFor(earned, getNumberParam(db, 'court.juror_stake_percent'), jurorFloor(db));
  if (full !== null) return { stake: full, short: false };
  return { stake: earned > 0n ? earned : 0n, short: true };
}

/** The height of the first block that may draw this case's jury (the certificate of the seed block must already be sealed). */
export function juryDrawHeight(c: Pick<CourtCaseRow, 'jurySeedHeight'>): number | null {
  return c.jurySeedHeight === null ? null : c.jurySeedHeight + 2;
}

/** The seed for a round's draw (see the top of this file), or null when its blocks are not there yet. */
export function jurySeed(db: DatabaseSync, c: CourtCaseRow, round: number): string | null {
  if (c.jurySeedHeight === null) return null;
  const seedBlock = db.prepare('SELECT hash FROM blocks WHERE number = ?').get(c.jurySeedHeight) as { hash: string } | undefined;
  const next = db.prepare('SELECT hash, prev_commit_cert_hash FROM blocks WHERE number = ?').get(c.jurySeedHeight + 1) as
    | { hash: string; prev_commit_cert_hash: string | null }
    | undefined;
  if (!seedBlock || !next) return null;
  const certPart = next.prev_commit_cert_hash ? `cert:${next.prev_commit_cert_hash}` : `next:${next.hash}`;
  return sha256(`ae.court.jury.v2|${c.id}|${round}|${seedBlock.hash}|${certPart}`);
}

/**
 * Seat the jury for the case's current round from its pool snapshot. `size` is
 * forced for an appeal (same size as the first jury). Returns the number
 * seated, or 0 when the pool cannot fill the seats (no seat is written then).
 * The round's snapshot is deleted either way: it is only needed for the draw.
 */
export function drawJury(db: DatabaseSync, c: CourtCaseRow, now: number, forcedSize?: number): number {
  const seed = jurySeed(db, c, c.round);
  if (seed === null) return 0;
  const pool = poolSnapshot(db, c.id, c.round);
  db.prepare('DELETE FROM court_jury_pool WHERE case_id = ? AND round = ?').run(c.id, c.round);
  const size = forcedSize ?? jurySizeFor(pool.length, getNumberParam(db, 'court.jury_size'));
  if (size === 0 || pool.length < size) return 0;
  const order = pool
    .map((j) => ({ j, score: sha256(`${seed}|${j.accountId}`) }))
    .sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : a.j.accountId < b.j.accountId ? -1 : 1))
    .slice(0, size);
  const insert = db.prepare(
    'INSERT INTO court_jurors (case_id, round, juror_account_id, miner_id, seat, stake, seated_at, stake_short) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const frozen = frozenAccounts(db);
  order.forEach(({ j }, seat) => {
    const { stake, short } = stakeAtSeating(db, j.accountId, frozen);
    insert.run(c.id, c.round, j.accountId, j.minerId, seat, stake.toString(), now, short ? 1 : 0);
    lockStake(db, j.accountId, stake, `court:${c.id}:juror-stake:${c.round}`, now);
  });
  db.prepare("UPDATE court_cases SET status = 'voting', seated_at = ?, commit_deadline = ?, reveal_deadline = NULL WHERE id = ?").run(
    now,
    now + daysToSec(db, 'court.court_voting_days'),
    c.id,
  );
  return size;
}
