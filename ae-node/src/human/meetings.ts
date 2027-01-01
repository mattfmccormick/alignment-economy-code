// Meetings (rules 2026-12-23.1): a drawn miner and the person it met both sign.
//
// On a review it is evidence only (the "met in person" mark of package 4): the
// score is what counts. On a pair check each drawn miner meets both accounts
// the flag names, one meeting each, at any time in its seat; then it says
// whether they are one person or two (human/pair-check.ts). Meeting both is
// what lets it answer, so neither account can stop the check by picking a
// moment: an account that stays away only shows that it stayed away.
//
// One meeting per seat and person: on a review the miner's score closes the
// seat, and a second meeting adds nothing; on a pair check the answer does.

import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../core/account.js';
import { chainDomain } from '../core/chain-domain.js';
import { humanRulesActive } from './rules.js';
import { humanOpId, type MeetingAttest } from './legacy-operations.js';
import { getDraw, liveSeat } from './seats.js';

/** The accounts a check meets: the person reviewed, or both accounts a same-person flag names (the newer first). */
export function checkPeople(db: DatabaseSync, subject: string): string[] {
  const draw = getDraw(db, subject);
  if (!draw) return [];
  if (draw.kind !== 'pair' || draw.flagId === null) return [draw.accountId];
  const f = db.prepare('SELECT target_id, other_id FROM flags WHERE id = ?').get(draw.flagId) as { target_id: string; other_id: string | null } | undefined;
  return f && f.other_id !== null ? [f.target_id, f.other_id] : [draw.accountId];
}

/** The people `minerAccountId` has met on `subject`. */
export function metBy(db: DatabaseSync, subject: string, minerAccountId: string): Set<string> {
  return new Set(
    (db.prepare('SELECT person_id FROM meetings WHERE subject = ? AND miner_account_id = ?').all(subject, minerAccountId) as Array<{ person_id: string }>).map(
      (r) => r.person_id,
    ),
  );
}

export function meetingProblem(db: DatabaseSync, op: MeetingAttest, atSec: number): string | null {
  if (!humanRulesActive(db)) return 'meetings start with the proof-of-human rules';
  const draw = getDraw(db, op.subject);
  if (!draw || draw.status !== 'open') return 'this check is not open';
  if (!checkPeople(db, op.subject).includes(op.personId)) return 'the person met is not one this check is for';
  if (!getAccount(db, op.personId)?.isActive) return 'the person met has no open account';
  if (!liveSeat(db, op.subject, op.accountId, atSec, op.timestamp)) return 'you do not hold a seat on this check right now';
  if (metBy(db, op.subject, op.accountId).has(op.personId)) return 'you already recorded a meeting with this person on this check';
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
  return true;
}
