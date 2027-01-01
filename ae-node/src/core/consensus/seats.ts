// Seats: every miner's computer keeps the record.
//
// What the white paper asks for
// -----------------------------
// Anyone can join by running a node: no capital requirement, no approval
// process. Validators are picked by their proof-of-human accuracy and by taking
// part, not by capital staked. So a seat takes no points and nobody appoints
// anyone. A person who is an active miner and verified as human enrolls the
// computer they run the node on, once. From then on the computer itself goes on
// duty when it is running and caught up, and off duty when it is shut down.
//
// Three messages (validator-change.ts), carried in blocks like any other:
//
//   enroll  ties a computer's keys to a person's account. Signed by the
//           account and by the computer, so neither can be claimed by the other.
//   on      "I am running and caught up", signed by the computer. Also how a
//           computer that stands by keeps saying that it is still there.
//   off     "I am shutting down", signed by the computer.
//
// on and off name a recent block, so a message copied out of an old block means
// nothing, and count up (duty_seq), so a late one cannot undo a newer one.
//
// Who votes: settleSeats
// ----------------------
// At the end of every block, from the block and the tables alone:
//
//   three or more on duty   all of them vote (quorum.ts: one of three, one of
//                           four, two of seven may then vanish without warning)
//   exactly two             one votes, the other stands by: it checks every
//                           block and takes over when the first goes off. Two
//                           voters would both have to sign every block, so
//                           either one going off would stop the network; like
//                           this only the voter vanishing without a word does.
//   one                     it votes alone
//
// A voter leaves when it says off, when it has signed nothing for
// silenceLimitBlocks, or when it may not vote any more (see dutyProblem), but
// always only once the ones that stay are seen to be there in sufficient
// number to make the next block themselves. Until then it keeps its vote, and
// the wish to leave (leaving) stands. The last voter never goes: with nobody to
// sign, no block could ever seat anyone again.
//
// Why a change is safe: the voters of block h sign block h, changes included.
// Only from block h+1 on do the new ones sign, and each block's voters are the
// ones the block before it left. So two sets can never both be in charge, and a
// part of the network that was cut off cannot vote itself into a set of its
// own: to lose a voter takes blocks, and blocks take the quorum.
//
// Everything here reads and writes chain state only, inside block apply, so
// every node seats and unseats the same computers at the same block.

import { recordSigners } from '../../people/node-bonus.js';
import { cycleStateStore } from '../stores/SqliteCycleStateStore.js';
import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../account.js';
import { getNumberParam } from '../../config/params.js';
import { getMinerByAccount } from '../../mining/registration.js';
import { logger } from '../../node/logger.js';
import type { CommitCertificate } from './commit-certificate.js';
import { jailProblem } from './jail.js';
import { quorumOf } from './quorum.js';

/**
 * A voter or a computer standing by counts as "there right now" when it signed
 * (or checked in) within this many blocks: about half a minute. More than one,
 * because a block's certificate need not hold a signature that came in late.
 */
export const PRESENT_WINDOW_BLOCKS = 3;

/** A computer standing by that has not checked in for this many blocks is off (about five minutes). */
export const STANDBY_LAPSE_BLOCKS = 30;

/** Blocks a computer stays off after going off, so that nothing can flap in and out of the voting every block (about a minute). */
export const DUTY_COOLDOWN_BLOCKS = 6;

/** The oldest block an on/off message may name, counted back from the block that carries it. */
export const DUTY_ANCHOR_MAX_AGE_BLOCKS = 20;

/** A seat that was on duty within this many blocks (about 30 days) still counts when a rule is changed (param-change.ts). */
export const ELECTORATE_WINDOW_BLOCKS = 259_200;

/**
 * The percent-human score below which a computer that was on duty within
 * ELECTORATE_WINDOW_BLOCKS has to go, and may not come back: the floor of a
 * miner (mining/tiers.ts). To come on duty for the first time takes the higher
 * consensus.validator_min_percent_human. If it were that one for both, someone
 * could vouch a little for everybody, then take all of it back in one block and
 * be the last one still above the line; and a vote that raised the line above
 * everyone's score could never be undone.
 */
export const STAY_PERCENT_HUMAN = 50;

/**
 * Blocks without a signature after which one of `voters` is taken out: ten
 * turns to propose on average, and never less than about five minutes. Short,
 * because until it is out every other one that goes missing counts on top of
 * it; it costs the computer nothing, which comes back on duty by itself.
 */
export function silenceLimitBlocks(voters: number): number {
  return Math.max(30, 10 * voters);
}

/** One enrolled computer, as the chain records it (schema.ts, table validators). */
export interface Seat {
  accountId: string;
  nodePublicKey: string;
  vrfPublicKey: string;
  /** On duty and voting. */
  voting: boolean;
  /** Block time it was enrolled. */
  enrolledAt: number;
  /** The block that last made it a voter. It signs from the next one on. */
  seatedHeight: number;
  /** The newest block whose certificate holds its signature; until it has signed one, the block of its last check-in. */
  lastSignedHeight: number;
  /** The newest on/off message applied. */
  dutySeq: number;
  /** Standing by: the block of its last check-in. Null while voting or off. */
  readyHeight: number | null;
  /** The block it came on duty in this unbroken spell. Null while off. */
  presentSince: number | null;
  /** Voting, and asked to go off. */
  leaving: boolean;
  /** The block it last went off duty (0: never). */
  offHeight: number;
}

/** What a computer is doing: voting, standing by, or off. */
export type DutyState = 'voting' | 'standby' | 'off';

export function dutyState(seat: Seat | null): DutyState {
  if (!seat) return 'off';
  if (seat.voting) return 'voting';
  return seat.readyHeight !== null ? 'standby' : 'off';
}

interface SeatRow {
  account_id: string;
  node_public_key: string;
  vrf_public_key: string;
  is_active: number;
  registered_at: number;
  seated_height: number;
  last_signed_height: number;
  duty_seq: number;
  ready_height: number | null;
  present_since: number | null;
  leaving: number;
  off_height: number;
}

function toSeat(r: SeatRow): Seat {
  return {
    accountId: r.account_id,
    nodePublicKey: r.node_public_key,
    vrfPublicKey: r.vrf_public_key,
    voting: r.is_active === 1,
    enrolledAt: r.registered_at,
    seatedHeight: r.seated_height,
    lastSignedHeight: r.last_signed_height,
    dutySeq: r.duty_seq,
    readyHeight: r.ready_height,
    presentSince: r.present_since,
    leaving: r.leaving === 1,
    offHeight: r.off_height,
  };
}

/** The seat of an account, or null when it never enrolled a computer. */
export function getSeat(db: DatabaseSync, accountId: string): Seat | null {
  const row = db.prepare('SELECT * FROM validators WHERE account_id = ?').get(accountId) as SeatRow | undefined;
  return row ? toSeat(row) : null;
}

/** The seat a computer is enrolled for, by its node key, or null. */
export function getSeatByNodeKey(db: DatabaseSync, nodePublicKey: string): Seat | null {
  const row = db.prepare('SELECT * FROM validators WHERE node_public_key = ?').get(nodePublicKey) as SeatRow | undefined;
  return row ? toSeat(row) : null;
}

/** Every seat on duty (voting or standing by), by account id. */
export function seatsOnDuty(db: DatabaseSync): Seat[] {
  const rows = db
    .prepare('SELECT * FROM validators WHERE is_active = 1 OR ready_height IS NOT NULL ORDER BY account_id')
    .all() as unknown as SeatRow[];
  return rows.map(toSeat);
}

/** How many computers may vote at once. */
export function maxVoters(db: DatabaseSync): number {
  return getNumberParam(db, 'consensus.max_active_validators');
}

/** Was this computer on duty within the last 30 days? Then it keeps its say, and the lower bar holds for it. */
function wasOnDutyLately(seat: Seat | null, height: number): boolean {
  return seat !== null && (seat.presentSince !== null || (seat.offHeight > 0 && seat.offHeight >= height - ELECTORATE_WINDOW_BLOCKS));
}

/**
 * Why this person's computer may not be on duty in a block at `height`, or
 * null: the account is open, is an active miner, is verified as human (see
 * STAY_PERCENT_HUMAN), and was not caught signing two different blocks. It is
 * the same for coming on duty and for staying on it.
 *
 * A court case that is still open does not count. It must not: anyone could
 * then take a computer off duty by filing one. A verdict does, since it closes
 * the account.
 */
export function dutyProblem(db: DatabaseSync, accountId: string, height: number, seat: Seat | null = getSeat(db, accountId)): string | null {
  const account = getAccount(db, accountId);
  if (!account) return `Account not found: ${accountId}`;
  if (!account.isActive) return 'This account is closed';
  if (!getMinerByAccount(db, accountId)?.isActive) return 'This account is not a miner yet: register as a miner first';
  const first = getNumberParam(db, 'consensus.validator_min_percent_human');
  const min = wasOnDutyLately(seat, height) ? Math.min(first, STAY_PERCENT_HUMAN) : first;
  if (account.percentHuman < min) {
    return `Its percent-human score is ${account.percentHuman}, and keeping the record takes ${min}. On the add chain a person's account is 100 and a business's 0, so only a person's computer keeps the record`;
  }
  return jailProblem(db, accountId, height);
}

// ─── Settling ─────────────────────────────────────────────────────────────

/** What settleSeats changed, for the log and for tests. */
export interface Settlement {
  /** Now voting, were not before. */
  seated: string[];
  /** Were voting, now standing by. */
  stoodDown: string[];
  /** Were voting or standing by, now off. */
  off: Array<{ accountId: string; reason: 'asked' | 'silent' | 'unfit' | 'lapsed' }>;
}

/** Did this seat sign or check in within PRESENT_WINDOW_BLOCKS before block `height`? */
function isPresent(s: Seat, height: number): boolean {
  return (s.voting ? s.lastSignedHeight : (s.readyHeight ?? -1)) >= height - PRESENT_WINDOW_BLOCKS;
}

function lastSeen(s: Seat): number {
  return s.voting ? s.lastSignedHeight : (s.readyHeight ?? 0);
}

function byId(a: Seat, b: Seat): number {
  return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
}

/** Ones there right now first, then ones already voting, then the longest on duty. */
function byStanding(height: number) {
  return (a: Seat, b: Seat): number =>
    Number(isPresent(b, height)) - Number(isPresent(a, height)) ||
    Number(b.voting) - Number(a.voting) ||
    (a.presentSince ?? height) - (b.presentSince ?? height) ||
    byId(a, b);
}

/**
 * Who votes from the block after `height` on, given the seats on duty and what
 * the block recorded. Pure, so the simulation tests can run it alone.
 *
 * `stays` are the ones that could vote and mean to: voters neither leaving, nor
 * silent too long, nor unfit, and the ones standing by. Returns null when there
 * is no set of them that is sure to carry on: then everyone keeps voting.
 */
export function chooseVoters(stays: readonly Seat[], height: number, cap: number): Seat[] | null {
  const ranked = [...stays].sort(byStanding(height));
  if (ranked.length === 0) return null;
  let next = ranked.length === 2 ? ranked.slice(0, 1) : ranked.slice(0, Math.max(1, cap));
  // The next block takes a quorum of the new set. Ones there right now have to
  // be enough for it; otherwise leave out the ones not heard from, the longest
  // silent first. They come back by themselves.
  const there = next.filter((s) => isPresent(s, height)).length;
  if (there === 0) return null;
  while (there < quorumOf(next.length)) {
    const missing = next.filter((s) => !isPresent(s, height)).sort((a, b) => lastSeen(a) - lastSeen(b) || byId(a, b));
    next = next.filter((s) => s !== missing[0]);
  }
  // Leaving some out can end at two, and two is one voting and one standing by.
  return next.length === 2 ? next.slice(0, 1) : next;
}

/**
 * Last of a block's operations: write down who signed the parent block, then
 * decide who votes from the next block on (see the top of this file).
 *
 * `parentCertificate` must be the one sealed into this block's hash. A block
 * without one (block 1, and test chains built by hand) says nothing about who
 * was there, so every voter counts as having signed.
 */
export function settleSeats(
  db: DatabaseSync,
  parentCertificate: CommitCertificate | null | undefined,
  height: number,
  blockTimestampSec: number,
): Settlement {
  const result: Settlement = { seated: [], stoodDown: [], off: [] };
  const parentHeight = height - 1;
  const signers = new Set<string>();
  for (const vote of parentCertificate?.precommits ?? []) {
    if (vote && vote.blockHash === parentCertificate!.blockHash) signers.add(vote.validatorAccountId);
  }
  const signed = db.prepare('UPDATE validators SET last_signed_height = MAX(last_signed_height, ?) WHERE account_id = ? AND is_active = 1');
  // The node bonus (people/node-bonus.ts) counts, per chain day, the blocks and
  // who signed each one's parent on time: the certificate is in this block's hash.
  if (parentCertificate) recordSigners(db, cycleStateStore(db).getState().currentDay, signers);

  const seats = seatsOnDuty(db);
  for (const s of seats) {
    if (!s.voting || (parentCertificate && !signers.has(s.accountId)) || s.lastSignedHeight >= parentHeight) continue;
    signed.run(parentHeight, s.accountId);
    s.lastSignedHeight = parentHeight;
  }

  const voters = seats.filter((s) => s.voting);
  const limit = silenceLimitBlocks(voters.length);
  const why = new Map<string, Settlement['off'][number]['reason']>();
  for (const s of seats) {
    if (s.leaving) why.set(s.accountId, 'asked');
    else if (dutyProblem(db, s.accountId, height, s) !== null) why.set(s.accountId, 'unfit');
    else if (s.voting && parentHeight - Math.max(s.lastSignedHeight, s.seatedHeight) >= limit) why.set(s.accountId, 'silent');
    else if (!s.voting && height - s.readyHeight! >= STANDBY_LAPSE_BLOCKS) why.set(s.accountId, 'lapsed');
  }

  const stays = seats.filter((s) => !why.has(s.accountId));
  const chosen = chooseVoters(stays, height, maxVoters(db));
  // Nobody sure to carry on: the voters stay as they are, whatever their wish.
  const next = new Set((chosen ?? voters).map((s) => s.accountId));
  // Two left, one votes: the other stands by, heard from just now or not. It may
  // have been started a moment ago and not be in a certificate yet, and off duty
  // it could not take over for a minute. If it is gone, it lapses. With more,
  // one that is left out was not there.
  const standsBy = (s: Seat) => !why.has(s.accountId) && (!s.voting || stays.length === 2 || isPresent(s, height));

  const seat = db.prepare(
    `UPDATE validators SET is_active = 1, deregistered_at = NULL, seated_height = ?, last_signed_height = ?,
            ready_height = NULL, leaving = 0 WHERE account_id = ?`,
  );
  const standDown = db.prepare(
    'UPDATE validators SET is_active = 0, deregistered_at = ?, ready_height = last_signed_height, leaving = 0 WHERE account_id = ?',
  );
  const goOff = db.prepare(
    `UPDATE validators SET is_active = 0, deregistered_at = CASE WHEN is_active = 1 THEN ? ELSE deregistered_at END,
            ready_height = NULL, present_since = NULL, leaving = 0, off_height = ? WHERE account_id = ?`,
  );
  for (const s of seats) {
    if (next.has(s.accountId)) {
      if (s.voting) continue;
      // Last heard from when it checked in, not now: one that has gone since
      // must not count as there, or the network could be handed to it.
      seat.run(height, s.readyHeight, s.accountId);
      result.seated.push(s.accountId);
    } else if (standsBy(s)) {
      if (!s.voting) continue;
      standDown.run(blockTimestampSec, s.accountId);
      result.stoodDown.push(s.accountId);
    } else {
      goOff.run(blockTimestampSec, height, s.accountId);
      result.off.push({ accountId: s.accountId, reason: why.get(s.accountId) ?? 'silent' });
    }
  }
  logSettlement(result, height, next.size);
  return result;
}

const OFF_REASON: Record<Settlement['off'][number]['reason'], string> = {
  asked: 'it was shut down',
  silent: 'it stopped signing',
  unfit: 'it may not be on duty any more',
  lapsed: 'it stopped checking in',
};

function logSettlement(r: Settlement, height: number, voting: number): void {
  const short = (id: string) => `${id.slice(0, 12)}…`;
  const parts = [
    ...r.seated.map((id) => `${short(id)} votes now`),
    ...r.stoodDown.map((id) => `${short(id)} stands by`),
    ...r.off.map((o) => `${short(o.accountId)} is off duty (${OFF_REASON[o.reason]})`),
  ];
  if (parts.length > 0) logger.info('bft', `Block ${height}: ${parts.join('; ')}. ${voting} voting.`);
}

// ─── Rule changes ─────────────────────────────────────────────────────────

/**
 * The seats that decide on a rule change in block `height` (param-change.ts):
 * everyone on duty since before that block, and everyone who was within the last
 * 30 days, as long as they still may be (STAY_PERCENT_HUMAN). Not just the ones voting on blocks at
 * the moment: at night that may be a single computer.
 */
export function rulesElectorate(db: DatabaseSync, height: number): Seat[] {
  const rows = db
    .prepare(
      `SELECT * FROM validators
        WHERE (present_since IS NOT NULL AND present_since < ?) OR (off_height > 0 AND off_height >= ?)
        ORDER BY account_id`,
    )
    .all(height, height - ELECTORATE_WINDOW_BLOCKS) as unknown as SeatRow[];
  return rows.map(toSeat).filter((s) => dutyProblem(db, s.accountId, height, s) === null);
}
