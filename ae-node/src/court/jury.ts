// Jury draw for the on-chain court.
//
// Pool: fixed before anyone can know the seed, with every member's stake in
// escrow. When a case moves to trial (the defendant demands one, the response
// window closes, or an appeal is filed) the eligible pool for that round is
// written to court_jury_pool in that same block. The draw happens later and
// reads only that snapshot, so nothing done after the seed is known (a vouch,
// a filing, a sign-up, a payment, closing a miner, spending or locking
// savings) can add anyone to the pool, take anyone out of it, change its size,
// or change what a member has in escrow. A member who would rather risk
// nothing can only stay out of the pool, by not being able to cover the stake
// when it is fixed, never after seeing who was drawn. (The one escrow that can
// still go: a member found not human in its own case meanwhile loses
// everything to that verdict, escrow included; it stays seated with no stake
// and cannot vote, as a closed account.) Nobody can swap a seat, shrink the
// jury or knock a juror off it after seeing the draw.
//
// Escrow: one per miner (court_juror_escrow), shared by every pending pool it
// is in and every open seat it holds. The first pool a miner enters locks its
// juror stake (court.juror_stake_percent of earned, at least the floor) from
// earned into locked; later pools lock nothing more, so one case moving to
// trial never changes who can cover the stake for another (a pool escrowing
// every member separately let a sock case moved to trial in the same block
// leave honest miners below the floor for the real one, so only the rich
// accomplices were left to draw). The escrow goes back when the miner is in no
// pending pool and holds no open seat. A seat's stake is the escrow's stake.
// The escrow covers one seat: a miner drawn while it already holds another
// open seat (or whose escrow a losing seat has taken from) sits short. Short
// is not a free vote: losing, the seat forfeits its full stake, from what is
// left of the escrow and then from earned; winning, it takes no share of what
// others forfeit. (What a short seat risks beyond its escrow is the earned it
// still holds when the case settles.) A miner whose escrow a losing seat took
// from tops it back up from earned before it can enter another pool.
//
// Seed: the VRF outputs of the JURY_SEED_BLOCKS blocks after the move
// (core/consensus/block-vrf.ts), hashed together with the case and round. Each
// output is its proposer's ECVRF output over the seed the block before left:
// one value per key and input, so nothing a proposer puts in a block, and
// nothing anyone does with timestamps or certificate signatures, changes it;
// and the proposers of those blocks are drawn from rosters fixed epochs before
// the move (core/consensus/proposer-roster.ts), so nobody can steer who
// proposes them either. To know the jury in advance (and move a case to trial,
// or appeal, only when the jury suits) a validator would have to propose the
// move's block and all JURY_SEED_BLOCKS after it, JURY_SEED_BLOCKS + 1 proposer
// turns in a row. What is left is withholding: a proposer of one of those
// blocks may refuse to propose after seeing its own output, which hands the
// round to another validator with a different output (one more draw per
// refused round, never a choice). A solo validator, or a network so small that
// one validator holds most proposer turns, cannot be protected this way: it
// proposes every block and knows every output. The draw runs in the block
// after the last seed block. (A block without a proof, possible only on
// hand-built test chains since every real block after genesis must carry one,
// seeds with its hash.)
//
// Who is eligible: one seat per verified human. Active miners whose account is
// an active individual at or above court.juror_min_percent_human and who can
// cover the juror stake when the pool is fixed, read from chain tables only, so
// every node computes the same pool. Left out: the parties (and the other
// account of a duplicate case); the case's conflicts, recorded once, at
// filing (court_case_conflicts): anyone who had an ACTIVE vouch FOR the
// challenger or the defendant (a voucher's stake rides on the verdict), and
// the reviewers of the panel that set the defendant's current score (they
// judged the same question). Nothing done after the filing adds a conflict:
// vouches pulled earlier, or made later, do not count, and neither do panels
// the defendant opens later (it cannot open one while frozen) or panels that
// never set its score. A party's OWN vouches for others never exclude anyone:
// vouching needs nobody's consent and the stake comes back, so counting them
// let a challenger strike every juror but three friends, and a defendant vouch
// for enough miners that no case could ever be filed. Also left out: anyone
// already seated on this case (an appeal jury never overlaps the first) and
// jurors suspended for not voting. A member who is a defendant elsewhere
// (frozen) is NOT left out: its stake goes into escrow like anyone's, and it
// is seated if drawn. Leaving frozen members out let an ally strike honest
// miners for the price of a minimum-stake filing each, withdrawn after the
// pool was fixed. (What a frozen juror forfeits goes to the fee pool, not to
// the jurors who outvoted it: settlement.ts.)
//
// How many: 3, then 7 once 21 are eligible, then 11 once 33 are (steps of 4,
// never more than a third of the pool above the minimum of 3), capped by
// court.jury_size. Fewer than 3 and the case cannot be heard.

import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../core/crypto.js';
import { blockStore } from '../core/block.js';
import { blockSeed } from '../core/consensus/block-vrf.js';
import { getNumberParam } from '../config/params.js';
import type { CourtCaseRow } from './case-apply.js';
import { daysToSec } from './case-apply.js';
import { jurorFloor, lockStake, stakeFor, takeLocked, unlockStake } from './stakes.js';
import { OPEN_CASE_STATUSES } from './freeze.js';
import { JURY_SEED_BLOCKS } from './case-apply.js';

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
  /** Its juror stake per seat: its escrow's, or the one it would lock now. */
  stake: bigint;
  /** What fixing a pool now would lock from its earned (0 with an intact escrow). */
  lock: bigint;
}

// ─── Escrow ────────────────────────────────────────────────────────────────

export interface JurorEscrow {
  /** The juror stake per seat, fixed when the escrow was locked. */
  stake: bigint;
  /** What is still locked (less than stake after a losing seat took from it). */
  amount: bigint;
}

/** A miner's juror escrow (see the top of this file), or null when it has none. */
export function jurorEscrow(db: DatabaseSync, accountId: string): JurorEscrow | null {
  const r = db.prepare('SELECT stake, amount FROM court_juror_escrow WHERE account_id = ?').get(accountId) as
    | { stake: string; amount: string }
    | undefined;
  return r ? { stake: BigInt(r.stake), amount: BigInt(r.amount) } : null;
}

const OPEN_LIST = OPEN_CASE_STATUSES.map((s) => `'${s}'`).join(', ');

/** Seats the account holds in open cases. */
export function openSeatCount(db: DatabaseSync, accountId: string): number {
  const r = db
    .prepare(
      `SELECT COUNT(*) AS n FROM court_jurors j JOIN court_cases c ON c.id = j.case_id
        WHERE j.juror_account_id = ? AND c.status IN (${OPEN_LIST})`,
    )
    .get(accountId) as { n: number };
  return r.n;
}

/**
 * Give a miner its escrow back once nothing needs it: it is in no pending pool
 * and holds no open seat. Every place that ends a pool membership or a seat
 * calls this (with the block timestamp).
 */
export function releaseIdleEscrow(db: DatabaseSync, accountId: string, ref: string, now: number): void {
  const escrow = jurorEscrow(db, accountId);
  if (!escrow) return;
  if (db.prepare('SELECT 1 FROM court_jury_pool WHERE juror_account_id = ? LIMIT 1').get(accountId)) return;
  if (openSeatCount(db, accountId) > 0) return;
  unlockStake(db, accountId, escrow.amount, ref, now);
  db.prepare('DELETE FROM court_juror_escrow WHERE account_id = ?').run(accountId);
}

/** Take up to `amount` out of a miner's escrow (and its locked balance). Returns what was taken. */
export function takeFromEscrow(db: DatabaseSync, accountId: string, amount: bigint): bigint {
  const escrow = jurorEscrow(db, accountId);
  if (!escrow || amount <= 0n) return 0n;
  const taken = takeLocked(db, accountId, amount < escrow.amount ? amount : escrow.amount);
  db.prepare('UPDATE court_juror_escrow SET amount = ? WHERE account_id = ?').run((escrow.amount - taken).toString(), accountId);
  return taken;
}

/**
 * Everyone with an active vouch FOR the challenger or the defendant, right now
 * (recorded at filing). The vouches the parties gave others do not count (see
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

/**
 * The reviewers of the panel that set the defendant's current score: its most
 * recently completed panel. Panels that never completed (withdrawn, expired,
 * still open, or refused) set no score and do not count, so a defendant cannot
 * strike miners by opening panels, letting them score, and withdrawing.
 */
export function panelConflicts(db: DatabaseSync, defendantId: string): Set<string> {
  const panel = db
    .prepare(
      "SELECT id FROM verification_panels WHERE account_id = ? AND status = 'complete' ORDER BY completed_at DESC, id DESC LIMIT 1",
    )
    .get(defendantId) as { id: string } | undefined;
  const out = new Set<string>();
  if (!panel) return out;
  for (const r of db
    .prepare('SELECT m.account_id FROM panel_reviews pr JOIN miners m ON m.id = pr.miner_id WHERE pr.panel_id = ?')
    .all(panel.id) as Array<{ account_id: string }>) {
    out.add(r.account_id);
  }
  out.delete(defendantId);
  return out;
}

/** A case's conflicts as they stand now: vouches for either party, and the reviewers of the defendant's scoring panel. */
function currentConflicts(db: DatabaseSync, challengerId: string, defendantId: string): Set<string> {
  return new Set([...vouchConflicts(db, challengerId, defendantId), ...panelConflicts(db, defendantId)]);
}

/** Record a new case's conflicts, once, at the filing block (see the top of this file). */
export function recordCaseConflicts(db: DatabaseSync, caseId: string, challengerId: string, defendantId: string): void {
  const insert = db.prepare('INSERT OR IGNORE INTO court_case_conflicts (case_id, account_id) VALUES (?, ?)');
  for (const id of [...currentConflicts(db, challengerId, defendantId)].sort()) insert.run(caseId, id);
}

interface PoolInput {
  caseId: string | null;
  parties: string[];
  /** The case's recorded conflicts, or (before a filing applies) the current ones. */
  conflicts: Set<string>;
}

function poolFor(db: DatabaseSync, input: PoolInput, now: number): EligibleJuror[] {
  const minPh = getNumberParam(db, 'court.juror_min_percent_human');
  const stakePct = getNumberParam(db, 'court.juror_stake_percent');
  const floor = jurorFloor(db);
  const suspensionSec = daysToSec(db, 'court.no_show_suspension_days');
  const excluded = new Set<string>([...input.parties, ...input.conflicts]);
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
  const out: EligibleJuror[] = [];
  for (const cand of candidates) {
    if (excluded.has(cand.account_id)) continue;
    const earned = BigInt(cand.earned);
    const escrow = jurorEscrow(db, cand.account_id);
    if (escrow) {
      // Its escrow covers this pool too. Only a losing seat makes it short, and
      // then it must top it back up to enter another pool.
      const lock = escrow.stake - escrow.amount;
      if (lock > earned) continue;
      out.push({ accountId: cand.account_id, minerId: cand.miner_id, stake: escrow.stake, lock: lock > 0n ? lock : 0n });
      continue;
    }
    const stake = stakeFor(earned, stakePct, floor);
    if (stake === null) continue;
    out.push({ accountId: cand.account_id, minerId: cand.miner_id, stake, lock: stake });
  }
  return out;
}

function partiesOf(c: Pick<CourtCaseRow, 'challengerId' | 'defendantId' | 'counterpartId'>): string[] {
  return [c.challengerId, c.defendantId, c.counterpartId].filter((p): p is string => p !== null);
}

/** The pool for this case at `now`, in account-id order, each with the stake it would put in escrow. */
export function eligibleJurors(db: DatabaseSync, c: CourtCaseRow, now: number): EligibleJuror[] {
  const conflicts = new Set(
    (db.prepare('SELECT account_id FROM court_case_conflicts WHERE case_id = ?').all(c.id) as Array<{ account_id: string }>).map((r) => r.account_id),
  );
  return poolFor(db, { caseId: c.id, parties: partiesOf(c), conflicts }, now);
}

/** How many could sit on a case these parties would bring now (a filing is refused below MIN_JURY). */
export function prospectivePoolSize(db: DatabaseSync, challengerId: string, defendantId: string, counterpartId: string | null, now: number): number {
  const parties = partiesOf({ challengerId, defendantId, counterpartId });
  return poolFor(db, { caseId: null, parties, conflicts: currentConflicts(db, challengerId, defendantId) }, now).length;
}

/**
 * Write the case's pool for its current round, locking the escrow of each
 * member that has none yet, or topping up one a losing seat took from (called
 * in the block that moves it to trial).
 */
export function snapshotJuryPool(db: DatabaseSync, c: CourtCaseRow, round: number, now: number): number {
  const before = poolSnapshot(db, c.id, round);
  db.prepare('DELETE FROM court_jury_pool WHERE case_id = ? AND round = ?').run(c.id, round);
  const insert = db.prepare('INSERT INTO court_jury_pool (case_id, round, juror_account_id, miner_id) VALUES (?, ?, ?, ?)');
  const upsert = db.prepare(
    'INSERT INTO court_juror_escrow (account_id, stake, amount) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET amount = excluded.amount',
  );
  const pool = eligibleJurors(db, c, now);
  for (const j of pool) {
    insert.run(c.id, round, j.accountId, j.minerId);
    if (j.lock > 0n) {
      lockStake(db, j.accountId, j.lock, `court:${c.id}:juror-escrow:${round}`, now);
      upsert.run(j.accountId, j.stake.toString(), j.stake.toString());
    }
  }
  for (const m of before) releaseIdleEscrow(db, m.accountId, `court:${c.id}:juror-escrow-return:${round}`, now);
  return pool.length;
}

export interface PoolMember {
  accountId: string;
  minerId: string;
}

/** Every member of a round's pool snapshot, account-id order. Nobody is passed over (see the top of this file). */
export function poolSnapshot(db: DatabaseSync, caseId: string, round: number): PoolMember[] {
  return (
    db
      .prepare('SELECT juror_account_id, miner_id FROM court_jury_pool WHERE case_id = ? AND round = ? ORDER BY juror_account_id')
      .all(caseId, round) as Array<{ juror_account_id: string; miner_id: string }>
  ).map((r) => ({ accountId: r.juror_account_id, minerId: r.miner_id }));
}

/**
 * Delete a case's pool rows, one round's (`round` given) or every round's,
 * and give back the escrow of every member nothing else needs. Used when a
 * case closes with a pool still fixed, and when a draw cannot fill its seats.
 */
export function releaseJuryPool(db: DatabaseSync, caseId: string, now: number, round?: number): void {
  const rounds = round === undefined ? [1, 2] : [round];
  for (const r of rounds) {
    const members = poolSnapshot(db, caseId, r);
    db.prepare('DELETE FROM court_jury_pool WHERE case_id = ? AND round = ?').run(caseId, r);
    for (const m of members) releaseIdleEscrow(db, m.accountId, `court:${caseId}:juror-escrow-return:${r}`, now);
  }
}

/** The height of the first block that may draw this case's jury: the one after the last seed block. */
export function juryDrawHeight(c: Pick<CourtCaseRow, 'jurySeedHeight'>): number | null {
  return c.jurySeedHeight === null ? null : c.jurySeedHeight + 1;
}

/**
 * The seed for a round's draw (see the top of this file): the VRF outputs of
 * the JURY_SEED_BLOCKS blocks ending at jury_seed_height, hashed together with
 * the case and round. Null when one of them is not there yet.
 */
export function jurySeed(db: DatabaseSync, c: CourtCaseRow, round: number): string | null {
  if (c.jurySeedHeight === null) return null;
  const store = blockStore(db);
  const outputs: string[] = [];
  for (let h = c.jurySeedHeight - JURY_SEED_BLOCKS + 1; h <= c.jurySeedHeight; h++) {
    const b = h >= 0 ? store.findByNumber(h) : null;
    if (!b) return null;
    outputs.push(blockSeed(b));
  }
  return sha256(`ae.court.jury.v4|${c.id}|${round}|${outputs.join('|')}`);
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
  const size = forcedSize ?? jurySizeFor(pool.length, getNumberParam(db, 'court.jury_size'));
  if (size === 0 || pool.length < size) {
    releaseJuryPool(db, c.id, now, c.round);
    return 0;
  }
  const order = pool
    .map((j) => ({ j, score: sha256(`${seed}|${j.accountId}`) }))
    .sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : a.j.accountId < b.j.accountId ? -1 : 1));
  const insert = db.prepare(
    'INSERT INTO court_jurors (case_id, round, juror_account_id, miner_id, seat, stake, seated_at, stake_short) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  // A seat's stake is its juror's escrow stake. The escrow covers one seat: a
  // juror already holding another open seat, or whose escrow a losing seat
  // took from, sits short; one with no escrow (a guilty verdict elsewhere took
  // it) sits with nothing at risk. Everyone else keeps its escrow only while
  // something else needs it.
  order.forEach(({ j }, i) => {
    if (i >= size) return;
    const escrow = jurorEscrow(db, j.accountId);
    const stake = escrow ? escrow.stake : 0n;
    const covered = escrow !== null && escrow.amount >= escrow.stake && escrow.stake > 0n && openSeatCount(db, j.accountId) === 0;
    insert.run(c.id, c.round, j.accountId, j.minerId, i, stake.toString(), now, covered ? 0 : 1);
  });
  db.prepare('DELETE FROM court_jury_pool WHERE case_id = ? AND round = ?').run(c.id, c.round);
  order.slice(size).forEach(({ j }) => releaseIdleEscrow(db, j.accountId, `court:${c.id}:juror-escrow-return:${c.round}`, now));
  db.prepare("UPDATE court_cases SET status = 'voting', seated_at = ?, commit_deadline = ?, reveal_deadline = NULL WHERE id = ?").run(
    now,
    now + daysToSec(db, 'court.court_voting_days'),
    c.id,
  );
  return size;
}
