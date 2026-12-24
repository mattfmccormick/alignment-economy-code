// Pair checks (rules 2026-12-23.1): are two accounts one person or two?
//
// A same-person flag names two accounts and pauses the newer to start with.
// The paused account asks for a pair check (human/flags.ts). The chain draws
// mining.panel_size miners and two alternates, as for a review (human/seats.ts),
// each with flag.pair_check_hours. Each seated miner meets both accounts, one
// meeting each, at any time in its seat (human/meetings.ts), and then signs
// its answer: one person, or two (PairVerdict).
//
// A majority of the seats (2 of 3) giving one answer settles the flag at once:
//
//   two people  the flag passes: the deposit goes to the flagged account, the
//               pause lifts, and the pair cannot be flagged as one again for
//               flag.pair_clear_days.
//   one person  the flag fails: the newer stays paused, the older is free, and
//               the flagger gets the deposit back with a finder share.
//
// With no such majority once no seat is left seated, who came decides the
// pause, since a miner can only answer after meeting both. Of the seats that
// met anyone, if most met only the newer, the older is paused and the newer
// is free; if most met only the older, the newer is paused and the older is
// free; otherwise (nobody came, both came, or the seats split) nothing
// changes. The account that came is then kept free by this flag for good
// (came_id): a later check it stays away from changes nothing, so the other
// cannot call it to check after check. A seat that met both counts against moving the pause either way,
// so one miner who claims only one account came cannot move it alone. The
// flag stays open until its deadline, which never pays a finder share on a
// same-person flag: only a majority saying "one person" does.
//
// Only an account the flag pauses can ask for a pair check, so the free one
// cannot pick the windows the paused one must come in. An account that comes
// to every drawn miner can only end free or cleared, unless a majority of the
// miners says it is one person with the other, or a miner claims it never came
// and the seats split (then it stays paused and asks again after the wait).
// An account that stays away from most of the miners only pauses itself. One
// person with two accounts keeps at most one of them going, or proves both
// theirs and closes the newer (human/same-owner.ts). Every value here comes
// from chain state and block timestamps.

import type { DatabaseSync } from 'node:sqlite';
import { humanRulesActive } from './rules.js';
import type { PairVerdict } from './operations.js';
import { getDraw, liveSeat, seatDone, seatsOf, closeDraw } from './seats.js';
import { checkPeople, metBy } from './meetings.js';
import { getFlag, settleFlag } from './flags.js';

export function pairVerdictProblem(db: DatabaseSync, op: PairVerdict, atSec: number): string | null {
  if (!humanRulesActive(db)) return 'pair checks start with the proof-of-human rules';
  const draw = getDraw(db, op.subject);
  if (!draw || draw.kind !== 'pair' || draw.status !== 'open') return 'this pair check is not open';
  if (!liveSeat(db, op.subject, op.accountId, atSec, op.timestamp)) return 'you do not hold a seat on this pair check right now';
  const met = metBy(db, op.subject, op.accountId);
  if (!checkPeople(db, op.subject).every((id) => met.has(id))) return 'meet both accounts before you say whether they are one person or two';
  return null;
}

export function applyPairVerdict(db: DatabaseSync, op: PairVerdict, ts: number, height: number): boolean {
  if (pairVerdictProblem(db, op, ts) !== null) return false;
  seatDone(db, op.subject, op.accountId, ts, height, op.verdict);
  const left = seatsOf(db, op.subject).some((s) => s.status === 'seated');
  settlePairCheck(db, op.subject, ts, height, !left);
  return true;
}

/** How many seats a decision needs: a majority of the seats drawn. */
const majority = (size: number): number => Math.floor(size / 2) + 1;

/**
 * Settle the pair check `subject` if its answers decide it, or, when `over`
 * (no seat left seated), by who came (see the top of this file). Closes it
 * either way once decided or over.
 */
export function settlePairCheck(db: DatabaseSync, subject: string, ts: number, height: number, over: boolean): void {
  const draw = getDraw(db, subject);
  if (!draw || draw.kind !== 'pair' || draw.status !== 'open') return;
  const flag = draw.flagId === null ? null : getFlag(db, draw.flagId);
  if (!flag || flag.kind !== 'pair' || flag.otherId === null || (flag.status !== 'open' && flag.status !== 'failed')) {
    closeDraw(db, subject, ts);
    return;
  }
  const seats = seatsOf(db, subject);
  const need = majority(draw.size ?? 0);
  const said = (v: 'one' | 'two') => seats.filter((s) => s.verdict === v).length;
  const met = seats.filter((s) => s.seatedAt !== null).map((s) => metBy(db, subject, s.accountId));
  if (said('two') >= need) {
    closeDraw(db, subject, ts);
    settleFlag(db, flag.id, 'passed', `two people, said ${said('two')} of ${draw.size} miners who met both`, true, ts, height);
    return;
  }
  if (said('one') >= need) {
    closeDraw(db, subject, ts);
    setPauses(db, flag.id, true, false);
    settleFlag(db, flag.id, 'failed', `one person, said ${said('one')} of ${draw.size} miners who met both`, true, ts, height);
    return;
  }
  if (!over) return;
  closeDraw(db, subject, ts);
  // Of the seats that met anyone, most met only one side: the other stayed away.
  const bar = majority(met.filter((m) => m.size > 0).length);
  const onlyNewer = met.filter((m) => m.size === 1 && m.has(flag.targetId)).length;
  const onlyOlder = met.filter((m) => m.size === 1 && m.has(flag.otherId!)).length;
  // The one that came is kept free by this flag from then on, so whoever
  // stayed away cannot call it to check after check: it pauses the other, or
  // (if it came before) changes nothing.
  if (onlyNewer >= bar) {
    if (flag.cameId !== flag.otherId) setPauses(db, flag.id, false, true);
    if (flag.cameId === null) setCame(db, flag.id, flag.targetId);
  } else if (onlyOlder >= bar) {
    if (flag.cameId !== flag.targetId) setPauses(db, flag.id, true, false);
    if (flag.cameId === null) setCame(db, flag.id, flag.otherId);
  }
}

function setCame(db: DatabaseSync, flagId: string, accountId: string): void {
  db.prepare('UPDATE flags SET came_id = ? WHERE id = ?').run(accountId, flagId);
}

function setPauses(db: DatabaseSync, flagId: string, newer: boolean, older: boolean): void {
  db.prepare('UPDATE flags SET target_paused = ?, other_paused = ? WHERE id = ?').run(newer ? 1 : 0, older ? 1 : 0, flagId);
}
