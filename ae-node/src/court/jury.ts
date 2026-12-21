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
// accomplices were left to draw). Whenever a seat closes or a pool membership
// ends, what the escrow holds beyond the backing of the miner's open seats
// (or one stake, while it is in a pending pool) goes back to earned, and all
// of it once nothing needs it.
// Each seat is backed by its own part of the escrow, recorded as the seat's
// stake (court_jurors.stake): the escrow locked at pool entry backs one seat,
// and a miner drawn while its other open seats hold all of it (or whose
// escrow a losing seat took from) has the rest locked from its earned at the
// draw, as far as earned goes. A seat backed by less than a full juror stake
// sits short: winning, it takes no share of what others forfeit; losing, it
// forfeits exactly its backing, never more, so one seat's loss never reaches
// another seat's backing or the miner's earned. The escrow always holds at
// least the backing of every open seat. A miner whose escrow a losing seat
// took from tops it back up from earned before it can enter another pool.
//
// What is left: a miner that parks its savings (in a vouch, or by paying them
// out) before it is drawn has less locked behind extra seats, so it risks
// less on them; that lowers the cost of a colluding jury by about one stake
// per such juror. Nobody can do it to another miner, so it cannot be aimed at
// honest jurors. Holding savings, or a debt, for what extra seats lack was
// tried and removed: a flood of cheap filings could seat every miner many
// times and freeze all their savings, and a no-show piled up a debt the size
// of every seat it was given. (The flood is cheap at the root: a filer that
// files against its own throwaway accounts wins, and gets its stake back plus
// the bounty.)
//
// Seed: the seeds the JURY_SEED_BLOCKS blocks after the move leave
// (core/consensus/block-vrf.ts), hashed together with the case and round. A
// block first proposed in round 0 leaves its proposer's ECVRF output over the
// seed the block before left: one value per key and input, so nothing a
// proposer puts in a block, and nothing anyone does with timestamps or
// certificate signatures, changes it; and the round-0 proposers are drawn from
// rosters fixed epochs before the move, with the keys the roster recorded
// (core/consensus/proposer-roster.ts), so nobody can steer who proposes them
// or swap in a ground key. A block first proposed in any later round leaves a
// neutral seed, a hash of the height and the seed before it, whoever proposed
// it. Anyone can compute that one, so such blocks are hashed in but not
// counted: the draw waits until JURY_SEED_BLOCKS blocks of round 0 are there
// (JURY_SEED_MAX_BLOCKS at most, case-apply.ts). To know the jury in advance (and move a case to trial, or appeal, only
// when the jury suits) a validator would have to propose the move's block and
// all JURY_SEED_BLOCKS counted after it, JURY_SEED_BLOCKS + 1 roster turns
// in a row. What is left is withholding: the round-0 proposer refusing to
// propose, or a third of the votes refusing round 0 after seeing its output,
// swaps that block's output for the neutral seed. That is one bit per seed
// block, and only the last is a clear choice between two known juries: an
// earlier swap changes later outputs nobody outside their proposers can
// compute, except where the same group holds those later round-0 turns (k of
// them in a row give it up to 2^k juries to pick from). A solo validator, or a
// network so small that one validator holds most proposer turns, cannot be
// protected this way: it proposes every block and knows every output. The
// draw runs in the block after the last seed block. (A block without a proof,
// possible only on hand-built test chains since every real block after
// genesis must carry one, seeds with its hash.)
//
// Who is eligible: one seat per verified human. Active miners whose account
// is an active individual at or above court.juror_min_percent_human and who
// can cover the juror stake when the pool is fixed, read from chain tables
// only, so every node computes the same pool. For a case, a miner also counts
// if its score was at the minimum when the case was filed: every change to a
// score on chain (a vouch withdrawal, a review panel's verdict) while any case
// is open records the score before it (court_score_history), so nobody, party
// or not, can pull a vouch to strike a chosen miner from a filed case, and a
// score raised after the filing and then lowered again counts at neither
// peak, only as it stood at the filing. Left out: the parties (and the other
// account of a duplicate case); the case's conflicts, recorded once, at
// filing (court_case_conflicts): anyone who had an ACTIVE vouch FOR the
// challenger or the defendant (a voucher's stake rides on the verdict), and
// the reviewers of the panel that set the defendant's current score (they
// judged the same question). Nothing done after the filing adds a conflict:
// vouches pulled earlier, or made later, do not count, and neither do panels
// the defendant opens later (it cannot open one while frozen) or panels that
// never set its score. A party's OWN vouches for others never exclude anyone:
// vouching needs nobody's consent and the stake comes back, so counting them
// let a challenger strike every juror but three friends, and a defendant
// vouch for enough miners that no case could ever be filed. Also left out:
// anyone already seated on this case (an appeal jury never overlaps the
// first) and jurors suspended for not voting. A member who is a defendant
// elsewhere (frozen) is NOT left out: its stake goes into escrow like
// anyone's, and it is seated if drawn. Leaving frozen members out let an ally
// strike honest miners for the price of a minimum-stake filing each,
// withdrawn after the pool was fixed. (What a frozen juror forfeits goes to
// the fee pool, not to the jurors who outvoted it: settlement.ts.)
//
// Only miners who still take part (chain rules 2026-12-21.1, from the block
// after the chain switched to them, core/rules-upgrade.ts): a miner counts
// when, in the last 30 days, its computer was on duty (now, or it went off
// within ELECTORATE_WINDOW_BLOCKS, the test seats.ts uses for a say on
// settings), it scored a verification review, or it cast a jury vote. People
// who signed up and drifted away can no longer fill a jury and leave it
// unable to reach a verdict; one who comes back counts again with its first
// review, vote or spell on duty. Read from chain tables only, at the block that
// fixes the pool. For a case, the 30 days count back from its filing (or from
// now, whichever is earlier), the way scores count as they stood at the
// filing: a party who picks when the case goes to trial cannot wait for a
// miner's last review to grow old and so strike it. The white paper goes further (jurors from Tier 2 miners:
// uptime, every jury attended, 80% accuracy); on a small network that would
// leave no jury at all.
//
// How many: 3, then 7 once 21 are eligible, then 11 once 33 are (steps of 4,
// never more than a third of the pool above the minimum of 3), capped by
// court.jury_size. Fewer than 3 and the case cannot be heard.

import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../core/crypto.js';
import { blockStore } from '../core/block.js';
import { blockSeed, VRF_SEED_LAST_ROUND } from '../core/consensus/block-vrf.js';
import { getNumberParam } from '../config/params.js';
import type { CourtCaseRow } from './case-apply.js';
import { daysToSec } from './case-apply.js';
import { jurorFloor, lockStake, stakeFor, takeLocked, unlockStake } from './stakes.js';
import { getAccount } from '../core/account.js';
import { OPEN_CASE_STATUSES } from './freeze.js';
import { JURY_SEED_BLOCKS, JURY_SEED_MAX_BLOCKS } from './case-apply.js';
import { getLatestBlock } from '../core/block.js';
import { upgradeActive } from '../core/rules-upgrade.js';
import { ELECTORATE_WINDOW_BLOCKS } from '../core/consensus/seats.js';

export const MIN_JURY = 3;

/** The rules from which only miners who still take part sit on juries (see the top of this file). */
export const JURY_ACTIVITY_RULES = '2026-12-21.1';

/** How far back a review or a jury vote counts as taking part. */
export const JUROR_ACTIVE_DAYS = 30;

/** Does this chain draw juries only from miners who still take part? */
export function juriesNeedActivity(db: DatabaseSync): boolean {
  return upgradeActive(db, JURY_ACTIVITY_RULES);
}

/** The block an operation admitted now would go in: the one after the chain's tip. */
export function nextBlockHeight(db: DatabaseSync): number {
  return (getLatestBlock(db)?.number ?? 0) + 1;
}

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
  /** What is locked: at least the backing of every open seat (see the top of this file). */
  amount: bigint;
}

/** A miner's juror escrow (see the top of this file), or null when it has none. */
export function jurorEscrow(db: DatabaseSync, accountId: string): JurorEscrow | null {
  const r = db.prepare('SELECT stake, amount FROM court_juror_escrow WHERE account_id = ?').get(accountId) as
    | { stake: string; amount: string }
    | undefined;
  return r ? { stake: BigInt(r.stake), amount: BigInt(r.amount) } : null;
}

function writeEscrow(db: DatabaseSync, accountId: string, amount: bigint): void {
  db.prepare('UPDATE court_juror_escrow SET amount = ? WHERE account_id = ?').run(amount.toString(), accountId);
}

/** What a miner's open seats hold of its escrow: the sum of their recorded backing. */
function backingHeld(db: DatabaseSync, accountId: string): bigint {
  let held = 0n;
  for (const r of db
    .prepare(
      `SELECT j.stake FROM court_jurors j JOIN court_cases c ON c.id = j.case_id
        WHERE j.juror_account_id = ? AND c.status IN (${OPEN_LIST})`,
    )
    .all(accountId) as Array<{ stake: string }>) {
    held += BigInt(r.stake);
  }
  return held;
}

/**
 * Back a seat a miner is about to take (the draw): the part of its escrow its
 * open seats do not hold, and what that lacks of a full juror stake locked
 * from its earned now, as far as earned goes (see the top of this file).
 * Returns the juror stake and the new seat's backing, or null without an
 * escrow.
 */
function backNewSeat(db: DatabaseSync, accountId: string, ref: string, now: number): { stake: bigint; backing: bigint } | null {
  const e = jurorEscrow(db, accountId);
  if (!e) return null;
  const held = backingHeld(db, accountId);
  const free = e.amount > held ? e.amount - held : 0n;
  let backing = free < e.stake ? free : e.stake;
  const earned = getAccount(db, accountId)?.earnedBalance ?? 0n;
  const lock = e.stake - backing < earned ? e.stake - backing : earned;
  if (lock > 0n) {
    lockStake(db, accountId, lock, `${ref}:backing`, now);
    writeEscrow(db, accountId, e.amount + lock);
    backing += lock;
  }
  return { stake: e.stake, backing };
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
 * Give back what a miner's escrow holds beyond what it still needs: the
 * backing of its open seats, or one juror stake while it is in any pending
 * pool, whichever is more; all of it, and the record, once it needs nothing.
 * Every place that ends a pool membership or a seat calls this (with the
 * block timestamp), so a trickle of overlapping cases cannot keep savings
 * locked that no seat or pool needs. The escrow still holds the backing of
 * every open seat; what goes back moves from locked to earned in the same
 * account.
 */
export function releaseSpareEscrow(db: DatabaseSync, accountId: string, ref: string, now: number): void {
  const escrow = jurorEscrow(db, accountId);
  if (!escrow) return;
  const inPool = db.prepare('SELECT 1 FROM court_jury_pool WHERE juror_account_id = ? LIMIT 1').get(accountId) !== undefined;
  if (!inPool && openSeatCount(db, accountId) === 0) {
    unlockStake(db, accountId, escrow.amount, ref, now);
    db.prepare('DELETE FROM court_juror_escrow WHERE account_id = ?').run(accountId);
    return;
  }
  const held = backingHeld(db, accountId);
  const need = inPool && escrow.stake > held ? escrow.stake : held;
  if (escrow.amount <= need) return;
  unlockStake(db, accountId, escrow.amount - need, ref, now);
  writeEscrow(db, accountId, need);
}

/** Take up to `amount` out of a miner's escrow (and its locked balance): a losing seat's backing. Returns what was taken. */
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

/**
 * Something applied in the block at `height` (a vouch withdrawal, a review
 * panel's verdict: every writer of a score on chain) took an account's score
 * from `before` to what it is now. While any case is open, remember the
 * score the account had before its first change in this block. A case filed
 * at height F reads the first change at or after F, which tells it the score
 * at its filing (filings apply before every lane that changes a score in the
 * same block); with none, the score is as it was then. Recorded for every
 * account, miner or not yet, so registering as a miner after the filing
 * changes nothing.
 */
export function recordScoreChange(db: DatabaseSync, accountId: string, before: number, height: number): void {
  const after = getAccount(db, accountId)?.percentHuman ?? 0;
  if (after === before) return;
  if (!db.prepare(`SELECT 1 FROM court_cases WHERE status IN (${OPEN_LIST}) LIMIT 1`).get()) return;
  db.prepare(
    `INSERT INTO court_score_history (account_id, height, score_before) VALUES (?, ?, ?)
       ON CONFLICT(account_id, height) DO NOTHING`,
  ).run(accountId, height, before);
}

/** Every block: forget score changes older than the filing of every open case (none can read them). */
export function pruneScoreHistory(db: DatabaseSync): void {
  const r = db.prepare(`SELECT MIN(filed_height) AS h FROM court_cases WHERE status IN (${OPEN_LIST})`).get() as { h: number | null };
  if (r.h === null) db.prepare('DELETE FROM court_score_history').run();
  else db.prepare('DELETE FROM court_score_history WHERE height < ?').run(r.h);
}

interface PoolInput {
  caseId: string | null;
  /** The case's filing height: a score counts as it stood then (recordScoreChange). Null before a filing. */
  filedHeight: number | null;
  /** The case's filing time: taking part counts back 30 days from it. Null before a filing. */
  filedAt: number | null;
  parties: string[];
  /** The case's recorded conflicts, or (before a filing applies) the current ones. */
  conflicts: Set<string>;
  /** The block the pool is for: what "lately" counts back from for a computer on duty. */
  height: number;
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
  // The score that counts: now, or for a case, the one a miner had at its
  // filing (the score before its first change since, recordScoreChange).
  // Once the chain runs JURY_ACTIVITY_RULES, only a miner that took part in
  // the last 30 days (see the top of this file).
  const active = juriesNeedActivity(db);
  const since = Math.min(now, input.filedAt ?? now) - JUROR_ACTIVE_DAYS * 86_400;
  const sinceHeight = Math.min(input.height, input.filedHeight ?? input.height) - ELECTORATE_WINDOW_BLOCKS;
  const activity = active
    ? `
          AND (EXISTS (SELECT 1 FROM validators v WHERE v.account_id = a.id
                        AND (v.present_since IS NOT NULL OR (v.off_height > 0 AND v.off_height >= ?)))
            OR EXISTS (SELECT 1 FROM panel_reviews r WHERE r.miner_id = m.id AND r.submitted_at >= ?)
            OR EXISTS (SELECT 1 FROM court_votes cv WHERE cv.juror_account_id = a.id AND cv.committed_at >= ?)
            OR EXISTS (SELECT 1 FROM court_juror_duty d WHERE d.juror_account_id = a.id AND d.no_show = 0 AND d.recorded_at >= ?))`
    : '';
  const candidates = db
    .prepare(
      `SELECT m.id AS miner_id, a.id AS account_id, a.earned_balance AS earned FROM miners m JOIN accounts a ON a.id = m.account_id
        WHERE m.is_active = 1 AND a.is_active = 1 AND a.type = 'individual'
          AND (a.percent_human >= ? OR (
            SELECT h.score_before FROM court_score_history h WHERE h.account_id = a.id AND h.height >= ? ORDER BY h.height LIMIT 1) >= ?)${activity}
        ORDER BY a.id`,
    )
    .all(
      minPh,
      input.filedHeight ?? Number.MAX_SAFE_INTEGER,
      minPh,
      ...(active ? [sinceHeight, since, since, since] : []),
    ) as Array<{ miner_id: string; account_id: string; earned: string }>;
  const out: EligibleJuror[] = [];
  for (const cand of candidates) {
    if (excluded.has(cand.account_id)) continue;
    const earned = BigInt(cand.earned);
    const escrow = jurorEscrow(db, cand.account_id);
    if (escrow) {
      // Its escrow covers this pool too. Only a losing seat makes it short, and
      // then it must top it back up to enter another pool.
      const lock = escrow.stake > escrow.amount ? escrow.stake - escrow.amount : 0n;
      if (lock > earned) continue;
      out.push({ accountId: cand.account_id, minerId: cand.miner_id, stake: escrow.stake, lock });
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

/** The pool for this case at `now` (in block `height`), in account-id order, each with the stake it would put in escrow. */
export function eligibleJurors(db: DatabaseSync, c: CourtCaseRow, now: number, height: number = nextBlockHeight(db)): EligibleJuror[] {
  const conflicts = new Set(
    (db.prepare('SELECT account_id FROM court_case_conflicts WHERE case_id = ?').all(c.id) as Array<{ account_id: string }>).map((r) => r.account_id),
  );
  return poolFor(db, { caseId: c.id, filedHeight: c.filedHeight, filedAt: c.filedAt, parties: partiesOf(c), conflicts, height }, now);
}

/** How many could sit on a case these parties would bring now, in block `height` (a filing is refused below MIN_JURY). */
export function prospectivePoolSize(
  db: DatabaseSync,
  challengerId: string,
  defendantId: string,
  counterpartId: string | null,
  now: number,
  height: number = nextBlockHeight(db),
): number {
  const parties = partiesOf({ challengerId, defendantId, counterpartId });
  return poolFor(db, { caseId: null, filedHeight: null, filedAt: null, parties, conflicts: currentConflicts(db, challengerId, defendantId), height }, now)
    .length;
}

/**
 * Write the case's pool for its current round, locking the escrow of each
 * member that has none yet, or topping up one a losing seat took from (called
 * in the block that moves it to trial).
 */
export function snapshotJuryPool(db: DatabaseSync, c: CourtCaseRow, round: number, now: number, height: number = nextBlockHeight(db)): number {
  const before = poolSnapshot(db, c.id, round);
  db.prepare('DELETE FROM court_jury_pool WHERE case_id = ? AND round = ?').run(c.id, round);
  const insert = db.prepare('INSERT INTO court_jury_pool (case_id, round, juror_account_id, miner_id) VALUES (?, ?, ?, ?)');
  const pool = eligibleJurors(db, c, now, height);
  for (const j of pool) {
    insert.run(c.id, round, j.accountId, j.minerId);
    if (j.lock > 0n) enterPoolEscrow(db, j, `court:${c.id}:juror-escrow:${round}`, now);
  }
  for (const m of before) releaseSpareEscrow(db, m.accountId, `court:${c.id}:juror-escrow-return:${round}`, now);
  return pool.length;
}

/** Lock what a pool member's entry needs (poolFor checked earned covers it): a new escrow of one stake, or the top-up back to a stake. */
function enterPoolEscrow(db: DatabaseSync, j: EligibleJuror, ref: string, now: number): void {
  lockStake(db, j.accountId, j.lock, ref, now);
  const e = jurorEscrow(db, j.accountId);
  if (e) writeEscrow(db, j.accountId, e.amount + j.lock);
  else db.prepare('INSERT INTO court_juror_escrow (account_id, stake, amount) VALUES (?, ?, ?)').run(j.accountId, j.stake.toString(), j.lock.toString());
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
 * and give back what each member's escrow holds beyond what else needs it. Used when a
 * case closes with a pool still fixed, and when a draw cannot fill its seats.
 */
export function releaseJuryPool(db: DatabaseSync, caseId: string, now: number, round?: number): void {
  const rounds = round === undefined ? [1, 2] : [round];
  for (const r of rounds) {
    const members = poolSnapshot(db, caseId, r);
    db.prepare('DELETE FROM court_jury_pool WHERE case_id = ? AND round = ?').run(caseId, r);
    for (const m of members) releaseSpareEscrow(db, m.accountId, `court:${caseId}:juror-escrow-return:${r}`, now);
  }
}

/**
 * The last block that goes into the seed of a case waiting for its jury (see
 * the top of this file), or null while there are not enough yet. The draw runs
 * in a later block. Read from the chain's own blocks, so it is the same on
 * every node; `jury_seed_height` is the first block it can be.
 */
export function jurySeedEnd(db: DatabaseSync, c: Pick<CourtCaseRow, 'jurySeedHeight'>): number | null {
  if (c.jurySeedHeight === null) return null;
  const first = c.jurySeedHeight - JURY_SEED_BLOCKS + 1;
  const limit = first + JURY_SEED_MAX_BLOCKS - 1;
  const enough = db
    .prepare(
      `SELECT number FROM blocks WHERE number BETWEEN ? AND ? AND (proposer_round IS NULL OR proposer_round <= ?)
        ORDER BY number LIMIT 1 OFFSET ?`,
    )
    .get(first, limit, VRF_SEED_LAST_ROUND, JURY_SEED_BLOCKS - 1) as { number: number } | undefined;
  if (enough) return enough.number;
  return blockStore(db).findByNumber(limit) ? limit : null;
}

/**
 * The seed for a round's draw (see the top of this file): what the blocks from
 * the one after the case moved up to jurySeedEnd leave, hashed together with
 * the case and round. Null while they are not all there.
 */
export function jurySeed(db: DatabaseSync, c: CourtCaseRow, round: number): string | null {
  const end = jurySeedEnd(db, c);
  if (end === null) return null;
  const store = blockStore(db);
  const outputs: string[] = [];
  for (let h = c.jurySeedHeight! - JURY_SEED_BLOCKS + 1; h <= end; h++) {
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
  // A seat's stake is its backing (see the top of this file): what of its
  // juror's escrow the other open seats do not hold, topped up from earned now
  // as far as earned goes, at most one juror stake. Less than a full stake
  // sits short; a juror with no escrow (a guilty verdict elsewhere took it)
  // sits with nothing at risk. Everyone else keeps only what of its escrow
  // something else needs.
  order.forEach(({ j }, i) => {
    if (i >= size) return;
    const seat = backNewSeat(db, j.accountId, `court:${c.id}:juror-escrow:${c.round}`, now);
    const backing = seat ? seat.backing : 0n;
    const covered = seat !== null && seat.stake > 0n && backing >= seat.stake;
    insert.run(c.id, c.round, j.accountId, j.minerId, i, backing.toString(), now, covered ? 0 : 1);
  });
  db.prepare('DELETE FROM court_jury_pool WHERE case_id = ? AND round = ?').run(c.id, c.round);
  order.slice(size).forEach(({ j }) => releaseSpareEscrow(db, j.accountId, `court:${c.id}:juror-escrow-return:${c.round}`, now));
  db.prepare("UPDATE court_cases SET status = 'voting', seated_at = ?, commit_deadline = ?, reveal_deadline = NULL WHERE id = ?").run(
    now,
    now + daysToSec(db, 'court.court_voting_days'),
    c.id,
  );
  return size;
}
