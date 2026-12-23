// Meetings (rules 2026-12-23.1): a drawn miner and the person it met both sign.
//
// On a review it is evidence only (the "met in person" mark of package 4): the
// score is what counts. On a pair check it is the check: each of the two
// accounts meets a different drawn miner, and when the two miners signed their
// meetings within flag.same_moment_seconds of each other (a minute), one person
// could not have been at both, so the pair is two people.
//
// The time that counts is the one each miner signed (met_at), not the block a
// meeting lands in: the person countersigns too and could hold one meeting back
// to send both together. An honest miner signs the moment it meets; a signed
// meeting must land within 10 minutes (operations.ts MEETING_MAX_AGE_SEC), so
// neither a held-back meeting nor a backdated one stretches the minute far.
//
// One meeting per seat: on a pair check the meeting is the seat's work and
// closes it (done); on a review the miner's score closes it, and a second
// meeting by the same miner adds nothing. A pair check is over once neither
// side has a seat left to act: both met at the same moment (it passes), or not
// (flags.ts finishPairCheck says who came and moves the pause).

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { humanRulesActive } from './rules.js';
import { humanOpId, type MeetingAttest } from './operations.js';
import { getDraw, liveSeat, pairCheckOf, pairDraws, seatDone } from './seats.js';
import { finishPairCheck, pairCheckOver, pairCheckPassed } from './flags.js';

export function meetingProblem(db: DatabaseSync, op: MeetingAttest, atSec: number): string | null {
  if (!humanRulesActive(db)) return 'meetings start with the proof-of-human rules';
  const draw = getDraw(db, op.subject);
  if (!draw || draw.status !== 'open') return 'this check is not open';
  if (draw.accountId !== op.personId) return 'the person met is not the one this check is for';
  if (!getAccount(db, op.personId)?.isActive) return 'the person met has no open account';
  if (!liveSeat(db, op.subject, op.accountId, atSec)) return 'you do not hold a seat on this check right now';
  if (db.prepare('SELECT 1 FROM meetings WHERE subject = ? AND miner_account_id = ? LIMIT 1').get(op.subject, op.accountId)) {
    return 'you already recorded a meeting on this check';
  }
  return null;
}

export function applyMeeting(db: DatabaseSync, op: MeetingAttest, ts: number, height: number): boolean {
  if (meetingProblem(db, op, ts) !== null) return false;
  const id = humanOpId(op, chainDomain(db), 'human.meeting.v1');
  if (db.prepare('SELECT 1 FROM meetings WHERE id = ?').get(id)) return false;
  db.prepare('INSERT INTO meetings (id, subject, miner_account_id, person_id, met_at, height) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    op.subject,
    op.accountId,
    op.personId,
    op.timestamp,
    height,
  );
  const draw = getDraw(db, op.subject)!;
  if (draw.kind !== 'pair') return true;
  seatDone(db, op.subject, op.accountId, ts, height);
  const checkId = pairCheckOf(op.subject)!;
  const other = pairDraws(db, checkId).find((d) => d.subject !== op.subject);
  if (!other || other.status !== 'open') return true;
  const window = Math.round(getNumberParam(db, 'flag.same_moment_seconds'));
  const together = db
    .prepare('SELECT 1 FROM meetings WHERE subject = ? AND met_at BETWEEN ? AND ? LIMIT 1')
    .get(other.subject, op.timestamp - window, op.timestamp + window);
  if (together) pairCheckPassed(db, checkId, ts, height);
  else if (pairCheckOver(db, checkId)) finishPairCheck(db, checkId, ts);
  return true;
}
