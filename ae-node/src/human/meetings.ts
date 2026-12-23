// Meetings (rules 2026-12-23.1): a drawn miner and the person it met both sign.
//
// On a review it is evidence only (the "met in person" mark of package 4): the
// score is what counts. On a pair check it is the check: each of the two
// accounts meets a different drawn miner, and when both meetings land within
// flag.same_moment_blocks blocks of each other (about a minute), one person
// could not have been at both, so the pair is two people.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { humanRulesActive } from './rules.js';
import { humanOpId, type MeetingAttest } from './operations.js';
import { getDraw, liveSeat, pairCheckOf, pairDraws } from './seats.js';
import { pairCheckPassed } from './flags.js';

export function meetingProblem(db: DatabaseSync, op: MeetingAttest, atSec: number): string | null {
  if (!humanRulesActive(db)) return 'meetings start with the proof-of-human rules';
  const draw = getDraw(db, op.subject);
  if (!draw || draw.status !== 'open') return 'this check is not open';
  if (draw.accountId !== op.personId) return 'the person met is not the one this check is for';
  if (!getAccount(db, op.personId)?.isActive) return 'the person met has no open account';
  if (!liveSeat(db, op.subject, op.accountId, atSec)) return 'you do not hold a seat on this check right now';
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
    ts,
    height,
  );
  const draw = getDraw(db, op.subject)!;
  if (draw.kind !== 'pair') return true;
  const checkId = pairCheckOf(op.subject)!;
  const other = pairDraws(db, checkId).find((d) => d.subject !== op.subject);
  if (!other || other.status !== 'open') return true;
  const theirs = db.prepare('SELECT height FROM meetings WHERE subject = ? ORDER BY height DESC LIMIT 1').get(other.subject) as
    | { height: number }
    | undefined;
  if (theirs && Math.abs(height - Number(theirs.height)) <= getNumberParam(db, 'flag.same_moment_blocks')) {
    pairCheckPassed(db, checkId, ts, height);
  }
  return true;
}
