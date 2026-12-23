// The on-chain court's operation rules: what each signed court operation needs
// and what it does. Applied only while a committed block applies, with the
// block's timestamp and height, reading chain state only, so every node
// writes the same rows. The same check runs three times: when an API route or
// a peer's gossip admits the operation (court/admission.ts), when a proposer
// builds a block, and again at apply, where an operation that no longer fits
// is skipped (never thrown: a throw would roll back the committed block).
//
// Case life:
//   arbitration      filed; the defendant is frozen and may answer. Ends when
//                    the challenger withdraws, the defendant demands a trial,
//                    or the response window closes.
//   jury_pending     waiting for the block that seeds the jury draw (sweep.ts)
//   voting           jurors post sealed commitments
//   revealing        jurors reveal; then the tally
//   verdict_pending  the appeal window; nothing moves yet
//   withdrawn / dismissed / settled   closed for good

import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../core/account.js';
import { isFrozen } from './freeze.js';
import { getMinerByAccount } from '../mining/registration.js';
import { getNumberParam } from '../config/params.js';
import {
  type CourtOperation,
  type CourtOpFile,
  type CourtOpArgue,
  type CourtOpWithdraw,
  type CourtOpDemandTrial,
  type CourtAttachment,
  type ArgumentOffer,
  MAX_ARGUMENTS_PER_PARTY,
  chainBinding,
  courtSignatureProblem,
  courtTimestampProblem,
  deriveArgumentId,
  deriveCaseId,
} from './court-operation.js';
import { frozenProblem, openCaseAgainst } from './freeze.js';
import { challengeFloor, courtTakeable, creditEarned, lockStake, sendCourtFeeToFeePool, stakeFor, takeLocked, unlockStake } from './stakes.js';
import { applyVoteCommit, applyVoteReveal, voteCommitProblem, voteRevealProblem } from './votes.js';
import { applyAppeal, appealProblem } from './settlement.js';
import {
  JUROR_ACTIVE_DAYS,
  MIN_JURY,
  juriesNeedActivity,
  prospectivePoolSize,
  recordCaseConflicts,
  releaseSpareEscrow,
  releaseJuryPool,
  snapshotJuryPool,
} from './jury.js';
import { courtArgumentContentHash } from './argument-hash.js';
import { humanRulesActive } from '../human/rules.js';

/**
 * How many blocks' VRF outputs seed a jury: the JURY_SEED_BLOCKS blocks after
 * the one that moves the case to trial (court/jury.ts). Knowing the jury when
 * the case moves (to move it only when the jury suits) takes proposing that
 * block and all of these, JURY_SEED_BLOCKS + 1 proposer turns in a row. A
 * protocol constant, so every node waits for the same blocks.
 */
export const JURY_SEED_BLOCKS = 16;

/**
 * Only blocks first proposed in round 0 count: any later round leaves a seed
 * that anyone can compute. Right after the voting passed to other computers
 * there can be a few dozen of those in a row, and somebody could pick the
 * moment for a jury that suits. So the draw waits until there are
 * JURY_SEED_BLOCKS that do count, for at most this many blocks (about half an
 * hour); then it takes what there is.
 */
export const JURY_SEED_MAX_BLOCKS = 10 * JURY_SEED_BLOCKS;

export type CaseStatus =
  | 'arbitration'
  | 'jury_pending'
  | 'voting'
  | 'revealing'
  | 'verdict_pending'
  | 'withdrawn'
  | 'dismissed'
  | 'settled';

export interface CourtCaseRow {
  id: string;
  type: 'not_human' | 'duplicate_account';
  challengerId: string;
  defendantId: string;
  counterpartId: string | null;
  challengerStake: bigint;
  challengerStakePercent: number;
  status: CaseStatus;
  round: number;
  filedAt: number;
  filedHeight: number;
  arbitrationDeadline: number;
  trialDemanded: boolean;
  jurySeedHeight: number | null;
  seatedAt: number | null;
  commitDeadline: number | null;
  revealDeadline: number | null;
  firstVerdict: 'guilty' | 'innocent' | null;
  firstVerdictAt: number | null;
  appealDeadline: number | null;
  appealedBy: string | null;
  appealStake: bigint;
  appealStakePercent: number;
  finalVerdict: 'guilty' | 'innocent' | null;
  outcome: string | null;
  outcomeReason: string | null;
  closedAt: number | null;
  closedHeight: number | null;
}

export function rowToCase(r: Record<string, unknown>): CourtCaseRow {
  return {
    id: r.id as string,
    type: r.type as CourtCaseRow['type'],
    challengerId: r.challenger_id as string,
    defendantId: r.defendant_id as string,
    counterpartId: (r.counterpart_id as string | null) ?? null,
    challengerStake: BigInt(r.challenger_stake as string),
    challengerStakePercent: r.challenger_stake_percent as number,
    status: r.status as CaseStatus,
    round: r.round as number,
    filedAt: r.filed_at as number,
    filedHeight: r.filed_height as number,
    arbitrationDeadline: r.arbitration_deadline as number,
    trialDemanded: (r.trial_demanded as number) === 1,
    jurySeedHeight: (r.jury_seed_height as number | null) ?? null,
    seatedAt: (r.seated_at as number | null) ?? null,
    commitDeadline: (r.commit_deadline as number | null) ?? null,
    revealDeadline: (r.reveal_deadline as number | null) ?? null,
    firstVerdict: (r.first_verdict as CourtCaseRow['firstVerdict']) ?? null,
    firstVerdictAt: (r.first_verdict_at as number | null) ?? null,
    appealDeadline: (r.appeal_deadline as number | null) ?? null,
    appealedBy: (r.appealed_by as string | null) ?? null,
    appealStake: BigInt((r.appeal_stake as string) ?? '0'),
    appealStakePercent: (r.appeal_stake_percent as number) ?? 0,
    finalVerdict: (r.final_verdict as CourtCaseRow['finalVerdict']) ?? null,
    outcome: (r.outcome as string | null) ?? null,
    outcomeReason: (r.outcome_reason as string | null) ?? null,
    closedAt: (r.closed_at as number | null) ?? null,
    closedHeight: (r.closed_height as number | null) ?? null,
  };
}

export function getCourtCase(db: DatabaseSync, caseId: string): CourtCaseRow | null {
  const r = db.prepare('SELECT * FROM court_cases WHERE id = ?').get(caseId) as Record<string, unknown> | undefined;
  return r ? rowToCase(r) : null;
}

export function isOpenStatus(status: CaseStatus): boolean {
  return status === 'arbitration' || status === 'jury_pending' || status === 'voting' || status === 'revealing' || status === 'verdict_pending';
}

/** Days as whole seconds (fractional days allowed, e.g. tiny windows a test genesis sets). */
export function daysToSec(db: DatabaseSync, key: string): number {
  const days = getNumberParam(db, key);
  return Math.max(0, Math.round((Number.isFinite(days) ? days : 0) * 86_400));
}

export interface CourtArgumentRow {
  id: string;
  caseId: string;
  seq: number;
  submitterId: string;
  role: 'challenger' | 'defendant';
  text: string;
  attachments: CourtAttachment[];
  offers: ArgumentOffer[];
  createdAt: number;
  height: number;
}

export function listCourtArguments(db: DatabaseSync, caseId: string): CourtArgumentRow[] {
  const rows = db.prepare('SELECT * FROM court_arguments WHERE case_id = ? ORDER BY seq').all(caseId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: r.id as string,
    caseId: r.case_id as string,
    seq: r.seq as number,
    submitterId: r.submitter_id as string,
    role: r.role as CourtArgumentRow['role'],
    text: r.text as string,
    attachments: r.attachments ? (JSON.parse(r.attachments as string) as CourtAttachment[]) : [],
    offers: r.offers ? (JSON.parse(r.offers as string) as ArgumentOffer[]) : [],
    createdAt: r.created_at as number,
    height: r.height as number,
  }));
}

/**
 * The stored form of a post's files: rebuilt field by field as {name, hash}, in
 * that order, never the object as it arrived. The signature, the lane hash and
 * the block's content digest all see a file as its two values, so two copies of
 * one block whose files list the keys in a different order (hash before name)
 * are the same block to every check. Storing the arrived JSON would write
 * different text on different nodes, and court_arguments is in the state root:
 * the roots would split. Offers need no rebuild: they are strings, in the
 * signed order.
 */
export function canonicalAttachmentsJson(attachments: CourtAttachment[]): string | null {
  if (attachments.length === 0) return null;
  return JSON.stringify(attachments.map((a) => ({ name: a.name, hash: a.hash })));
}

/** Characters (as JavaScript counts them) one party may post across one case. */
export const MAX_TEXT_CHARS_PER_PARTY = 50_000;

/** Days after a case closes before its posts are pruned from chain state (they stay in the block bodies). */
export const ARGUMENT_RETENTION_DAYS = 90;
/** Closed cases one block prunes at most. */
export const MAX_ARGUMENT_PRUNES_PER_BLOCK = 20;

/**
 * Delete the posts of cases closed more than ARGUMENT_RETENTION_DAYS ago (by
 * block time), oldest first, a bounded number of cases per block. Every node
 * runs it at the same block, so the state root stays shared; the posts remain
 * readable in the blocks that carried them.
 */
export function pruneClosedCaseArguments(db: DatabaseSync, blockTimestampSec: number): number {
  const cutoff = blockTimestampSec - ARGUMENT_RETENTION_DAYS * 86_400;
  const ids = db
    .prepare(
      `SELECT id FROM court_cases c WHERE closed_at IS NOT NULL AND closed_at < ?
         AND EXISTS (SELECT 1 FROM court_arguments a WHERE a.case_id = c.id)
       ORDER BY closed_at, id LIMIT ?`,
    )
    .all(cutoff, MAX_ARGUMENT_PRUNES_PER_BLOCK) as Array<{ id: string }>;
  const del = db.prepare('DELETE FROM court_arguments WHERE case_id = ?');
  for (const r of ids) del.run(r.id);
  return ids.length;
}

function insertArgument(
  db: DatabaseSync,
  id: string,
  caseId: string,
  submitterId: string,
  role: 'challenger' | 'defendant',
  text: string,
  attachments: CourtAttachment[],
  offers: ArgumentOffer[],
  now: number,
  height: number,
): void {
  const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM court_arguments WHERE case_id = ?').get(caseId) as { s: number }).s;
  const attachmentsJson = canonicalAttachmentsJson(attachments);
  const offersJson = offers.length > 0 ? JSON.stringify(offers) : null;
  db.prepare(
    `INSERT INTO court_arguments (id, case_id, seq, submitter_id, role, text, attachments, offers, created_at, height, content_hash, text_chars)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    caseId,
    seq,
    submitterId,
    role,
    text,
    attachmentsJson,
    offersJson,
    now,
    height,
    courtArgumentContentHash(text, attachmentsJson, offersJson),
    text.length,
  );
}

// ─── Held voucher stakes ───────────────────────────────────────────────────

/**
 * A vouch on a defendant pulled after the filing stops counting at once, but
 * its stake stays locked with the case and goes with the verdict (burned on
 * guilty, released otherwise). Called by the vouch lane when it withdraws such
 * a vouch without unlocking it.
 */
export function holdVouchStake(db: DatabaseSync, caseId: string, vouchId: string, voucherId: string, amount: bigint, now: number): void {
  db.prepare('INSERT OR IGNORE INTO court_held_stakes (case_id, vouch_id, account_id, amount, held_at) VALUES (?, ?, ?, ?, ?)').run(
    caseId,
    vouchId,
    voucherId,
    amount.toString(),
    now,
  );
}

export interface HeldStake {
  vouchId: string;
  accountId: string;
  amount: bigint;
}

export function heldStakes(db: DatabaseSync, caseId: string): HeldStake[] {
  return (
    db.prepare('SELECT vouch_id, account_id, amount FROM court_held_stakes WHERE case_id = ? ORDER BY vouch_id').all(caseId) as Array<{
      vouch_id: string;
      account_id: string;
      amount: string;
    }>
  ).map((r) => ({ vouchId: r.vouch_id, accountId: r.account_id, amount: BigInt(r.amount) }));
}

/** Give every held voucher stake of a case back to its voucher. */
export function releaseHeldStakes(db: DatabaseSync, caseId: string, now: number): void {
  for (const h of heldStakes(db, caseId)) unlockStake(db, h.accountId, h.amount, `court:${caseId}:held-release:${h.vouchId}`, now);
  db.prepare('DELETE FROM court_held_stakes WHERE case_id = ?').run(caseId);
}

// ─── Payouts from a frozen challenger ──────────────────────────────────────
//
// A challenger who is a defendant elsewhere is frozen: their points cannot
// leave. Without this, ending their own earlier case would still pay the other
// side out of their stakes (the share of a lost case), and an accomplice could
// collect points the freeze should hold. (Withdrawal and dismissal fees go to
// the fee pool, which is nobody's accomplice, so they are paid at once.)
// So while the payer is frozen the payout stays in the payer's locked balance,
// recorded in court_deferred_payouts, until the payer's own case ends.

/**
 * Pay `amount` of `payerId`'s locked stake to `recipientId`, or, while the
 * payer is frozen, hold it. Returns the amount accounted for (paid or held),
 * at most what is locked.
 */
export function payFromStake(
  db: DatabaseSync,
  caseId: string,
  kind: string,
  payerId: string,
  recipientId: string,
  amount: bigint,
  now: number,
): bigint {
  if (amount <= 0n) return 0n;
  const locked = courtTakeable(db, payerId);
  const due = amount < locked ? amount : locked;
  if (due <= 0n) return 0n;
  if (isFrozen(db, payerId)) {
    db.prepare(
      'INSERT INTO court_deferred_payouts (id, case_id, holder_id, recipient_id, amount, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(`${caseId}:${kind}`, caseId, payerId, recipientId, due.toString(), kind, now);
    return due;
  }
  creditEarned(db, recipientId, takeLocked(db, payerId, due), 'court_compensation', `court:${caseId}:${kind}`, now);
  return due;
}

export interface DeferredPayout {
  id: string;
  caseId: string;
  recipientId: string;
  amount: bigint;
  kind: string;
}

export function deferredPayoutsHeldBy(db: DatabaseSync, holderId: string): DeferredPayout[] {
  return (
    db.prepare('SELECT id, case_id, recipient_id, amount, kind FROM court_deferred_payouts WHERE holder_id = ? ORDER BY id').all(holderId) as Array<{
      id: string;
      case_id: string;
      recipient_id: string;
      amount: string;
      kind: string;
    }>
  ).map((r) => ({ id: r.id, caseId: r.case_id, recipientId: r.recipient_id, amount: BigInt(r.amount), kind: r.kind }));
}

/**
 * The holder's own case has ended. `release`: pay every held payout to its
 * recipient. Otherwise (found not human) the rows go and the amounts are taken
 * with the rest of the holder's locked balance by the caller.
 */
export function endDeferredPayouts(db: DatabaseSync, holderId: string, release: boolean, now: number): void {
  if (release) {
    for (const p of deferredPayoutsHeldBy(db, holderId)) {
      creditEarned(db, p.recipientId, takeLocked(db, holderId, p.amount), 'court_compensation', `court:${p.caseId}:${p.kind}:released`, now);
    }
  }
  db.prepare('DELETE FROM court_deferred_payouts WHERE holder_id = ?').run(holderId);
}

/**
 * Close a case for good. Its working rows go with it: filing-time conflicts
 * and any pool snapshot. What its jurors' and pool members' escrow holds
 * beyond what their other seats and pools need goes back (court/jury.ts).
 */
export function closeCase(
  db: DatabaseSync,
  caseId: string,
  status: 'withdrawn' | 'dismissed' | 'settled',
  outcome: string,
  reason: string,
  now: number,
  height: number,
): void {
  db.prepare(
    'UPDATE court_cases SET status = ?, outcome = ?, outcome_reason = ?, closed_at = ?, closed_height = ? WHERE id = ?',
  ).run(status, outcome, reason, now, height, caseId);
  db.prepare('DELETE FROM court_case_conflicts WHERE case_id = ?').run(caseId);
  releaseJuryPool(db, caseId, now);
  for (const r of db.prepare('SELECT DISTINCT juror_account_id FROM court_jurors WHERE case_id = ? ORDER BY juror_account_id').all(caseId) as Array<{
    juror_account_id: string;
  }>) {
    releaseSpareEscrow(db, r.juror_account_id, `court:${caseId}:juror-escrow-return`, now);
  }
}

/**
 * Move a case to trial: the jury is drawn with a seed from the next
 * JURY_SEED_BLOCKS blocks, none of which exists yet, out of the pool fixed
 * here, in this block, with every member's stake in its escrow (court/jury.ts).
 */
export function moveToJury(db: DatabaseSync, caseId: string, height: number, now: number): void {
  db.prepare("UPDATE court_cases SET status = 'jury_pending', jury_seed_height = ? WHERE id = ?").run(height + JURY_SEED_BLOCKS, caseId);
  const c = getCourtCase(db, caseId)!;
  snapshotJuryPool(db, c, c.round, now, height);
}

// ─── Filing ────────────────────────────────────────────────────────────────

function fileProblem(db: DatabaseSync, op: CourtOpFile, now: number, height?: number): string | null {
  const challenger = getAccount(db, op.accountId);
  if (!challenger) return 'challenger account not found';
  if (!challenger.isActive) return 'a closed account cannot file a challenge';
  const miner = getMinerByAccount(db, op.accountId);
  if (!miner || !miner.isActive) return 'only active miners can file challenges';
  // A defendant may not file: filing locks savings, which would walk them out
  // from under the defendant's own verdict.
  const frozen = frozenProblem(db, op.accountId);
  if (frozen) return frozen;
  if (op.defendantId === op.accountId) return 'cannot challenge yourself';
  const defendant = getAccount(db, op.defendantId);
  if (!defendant) return 'defendant account not found';
  if (!defendant.isActive) return 'defendant account is already closed';
  if (defendant.type !== 'individual') return 'only individual accounts can be challenged';
  if (op.caseType === 'duplicate_account') {
    if (op.counterpartId === op.accountId || op.counterpartId === op.defendantId) return 'the other account must be a third account';
    // The earlier account of the same person: a real, open individual account
    // that joined before the defendant. Without this rule the challenger could
    // name any well-connected account as the counterpart and empty the jury
    // pool through its vouches.
    const counterpart = getAccount(db, op.counterpartId);
    if (!counterpart) return 'the other account does not exist';
    if (!counterpart.isActive || counterpart.type !== 'individual') return 'the other account must be an open individual account';
    if (!(counterpart.createdAt < defendant.createdAt)) return 'the other account must have joined before the defendant';
  }
  if (openCaseAgainst(db, op.defendantId)) return 'this account already has an open case against it';
  // Found human: protected from the same challenger for
  // court.protection_window_days, and from everyone else for the shorter
  // court.protection_window_others_days, so a friendly miner cannot buy a
  // long immunity with a weak case, and a real problem can still be raised.
  const innocent = (challenger: string | null) =>
    (
      db
        .prepare(
          "SELECT MAX(closed_at) AS t FROM court_cases WHERE defendant_id = ? AND status = 'settled' AND final_verdict = 'innocent'" +
            (challenger === null ? '' : ' AND challenger_id = ?'),
        )
        .get(...(challenger === null ? [op.defendantId] : [op.defendantId, challenger])) as { t: number | null }
    ).t;
  const bySameChallenger = innocent(op.accountId);
  if (bySameChallenger !== null && now < bySameChallenger + daysToSec(db, 'court.protection_window_days')) {
    return 'you challenged this account before and it was found human; it is protected from your challenges for now';
  }
  const byAnyone = innocent(null);
  if (byAnyone !== null && now < byAnyone + daysToSec(db, 'court.protection_window_others_days')) {
    return 'this account was found human recently and is protected from new challenges';
  }
  // A withdrawal or a dismissal starts the same cooldown: the same challenger
  // cannot freeze the same account again right away.
  const ended = db
    .prepare("SELECT MAX(closed_at) AS t FROM court_cases WHERE challenger_id = ? AND defendant_id = ? AND status IN ('withdrawn', 'dismissed')")
    .get(op.accountId, op.defendantId) as { t: number | null };
  if (ended.t !== null && now < ended.t + daysToSec(db, 'court.refile_cooldown_days')) {
    return 'your last case against this account ended without a verdict recently; wait before filing again';
  }
  const binding = chainBinding(db);
  if (db.prepare('SELECT 1 FROM court_cases WHERE id = ?').get(deriveCaseId(op, binding))) return 'this filing was already applied';
  if (stakeFor(challenger.earnedBalance, op.stakePercent, challengeFloor(db)) === null) {
    return 'not enough earned points for the stake (the minimum stake applies whatever percentage is chosen)';
  }
  // A case nobody could hear is only a free freeze. Refuse it now rather than
  // dismiss it a week later.
  if (prospectivePoolSize(db, op.accountId, op.defendantId, op.counterpartId === '' ? null : op.counterpartId, now, height) < MIN_JURY) {
    return juriesNeedActivity(db)
      ? `fewer than ${MIN_JURY} miners could sit on a jury for this case right now (it takes miners who kept a computer on duty, ` +
          `reviewed someone or voted on a jury in the last ${JUROR_ACTIVE_DAYS} days), so it cannot be filed`
      : `fewer than ${MIN_JURY} miners could sit on a jury for this case right now, so it cannot be filed`;
  }
  return null;
}

function applyFile(db: DatabaseSync, op: CourtOpFile, now: number, height: number): void {
  const binding = chainBinding(db);
  const caseId = deriveCaseId(op, binding);
  const challenger = getAccount(db, op.accountId)!;
  const stake = stakeFor(challenger.earnedBalance, op.stakePercent, challengeFloor(db))!;
  db.prepare(
    `INSERT INTO court_cases (id, type, challenger_id, defendant_id, counterpart_id, challenger_stake, challenger_stake_percent,
       status, round, filed_at, filed_height, arbitration_deadline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'arbitration', 1, ?, ?, ?)`,
  ).run(
    caseId,
    op.caseType,
    op.accountId,
    op.defendantId,
    op.counterpartId === '' ? null : op.counterpartId,
    stake.toString(),
    op.stakePercent,
    now,
    height,
    now + daysToSec(db, 'court.arbitration_response_days'),
  );
  const party = db.prepare('INSERT INTO court_case_parties (case_id, role, account_id) VALUES (?, ?, ?)');
  party.run(caseId, 'challenger', op.accountId);
  party.run(caseId, 'defendant', op.defendantId);
  if (op.counterpartId !== '') party.run(caseId, 'counterpart', op.counterpartId);
  recordCaseConflicts(db, caseId, op.accountId, op.defendantId);
  lockStake(db, op.accountId, stake, `court:${caseId}:challenger-stake`, now);
  if (op.text.trim() !== '' || op.attachments.length > 0) {
    insertArgument(db, deriveArgumentId(op, binding), caseId, op.accountId, 'challenger', op.text, op.attachments, [], now, height);
  }
}

// ─── Arguments ─────────────────────────────────────────────────────────────

function partyRole(c: CourtCaseRow, accountId: string): 'challenger' | 'defendant' | null {
  if (accountId === c.challengerId) return 'challenger';
  if (accountId === c.defendantId) return 'defendant';
  return null;
}

function argueProblem(db: DatabaseSync, op: CourtOpArgue): string | null {
  const c = getCourtCase(db, op.caseId);
  if (!c) return 'case not found';
  if (!isOpenStatus(c.status)) return 'this case is closed';
  const role = partyRole(c, op.accountId);
  if (!role) return 'only the challenger or the defendant can add to a case';
  const count = (
    db.prepare('SELECT COUNT(*) AS n FROM court_arguments WHERE case_id = ? AND submitter_id = ?').get(op.caseId, op.accountId) as { n: number }
  ).n;
  if (count >= MAX_ARGUMENTS_PER_PARTY) return `at most ${MAX_ARGUMENTS_PER_PARTY} posts per party per case`;
  // From the stored lengths, which the state root covers, never from the
  // text, which it does not: a node holding different text must still accept
  // and skip exactly the posts every other node does.
  const stored = (
    db.prepare('SELECT COALESCE(SUM(text_chars), 0) AS n FROM court_arguments WHERE case_id = ? AND submitter_id = ?').get(op.caseId, op.accountId) as {
      n: number;
    }
  ).n;
  const used = op.text.length + stored;
  if (used > MAX_TEXT_CHARS_PER_PARTY) return `at most ${MAX_TEXT_CHARS_PER_PARTY} characters per party per case`;
  if (db.prepare('SELECT 1 FROM court_arguments WHERE id = ?').get(deriveArgumentId(op, chainBinding(db)))) {
    return 'this post was already applied';
  }
  return null;
}

function applyArgue(db: DatabaseSync, op: CourtOpArgue, now: number, height: number): void {
  const c = getCourtCase(db, op.caseId)!;
  insertArgument(db, deriveArgumentId(op, chainBinding(db)), c.id, op.accountId, partyRole(c, op.accountId)!, op.text, op.attachments, op.offers, now, height);
}

// ─── Withdraw / demand trial ───────────────────────────────────────────────

function withdrawProblem(db: DatabaseSync, op: CourtOpWithdraw): string | null {
  const c = getCourtCase(db, op.caseId);
  if (!c) return 'case not found';
  if (c.challengerId !== op.accountId) return 'only the challenger can withdraw a case';
  if (c.status !== 'arbitration') return 'a case can only be withdrawn before it goes to a jury';
  // Frozen (a defendant elsewhere): the case waits for the challenger's own
  // case to end, so its stake stays where that verdict can reach it.
  if (isFrozen(db, op.accountId)) return 'you cannot withdraw while a case against your own account is open';
  return null;
}

/**
 * Withdrawing costs the challenger the minimum stake, paid into the fee pool
 * (not to the defendant: a friend who files and withdraws to keep the account
 * shielded must not hand the defendant its fee back); the rest of the stake
 * comes back. The same challenger cannot refile against the same defendant
 * until court.refile_cooldown_days pass.
 */
function applyWithdraw(db: DatabaseSync, op: CourtOpWithdraw, now: number, height: number): void {
  const c = getCourtCase(db, op.caseId)!;
  const floor = challengeFloor(db);
  const fee = takeLocked(db, c.challengerId, floor < c.challengerStake ? floor : c.challengerStake);
  sendCourtFeeToFeePool(db, c.challengerId, fee, `court:${c.id}:withdrawal-fee`, now);
  unlockStake(db, c.challengerId, c.challengerStake - fee, `court:${c.id}:withdrawn`, now);
  releaseHeldStakes(db, c.id, now);
  // The defendant's freeze ends: payouts held from their own stakes go out.
  endDeferredPayouts(db, c.defendantId, true, now);
  closeCase(db, c.id, 'withdrawn', 'withdrawn', 'the challenger withdrew the case', now, height);
}

function demandTrialProblem(db: DatabaseSync, op: CourtOpDemandTrial): string | null {
  const c = getCourtCase(db, op.caseId);
  if (!c) return 'case not found';
  // Only the defendant: the response window is the defendant's time, so only
  // the defendant may give it up. A challenger who could skip it would rush
  // the case to a jury before the defendant could answer.
  if (c.defendantId !== op.accountId) return 'only the defendant can ask for a jury trial early';
  if (c.status !== 'arbitration') return 'this case is no longer in arbitration';
  return null;
}

function applyDemandTrial(db: DatabaseSync, op: CourtOpDemandTrial, now: number, height: number): void {
  db.prepare('UPDATE court_cases SET trial_demanded = 1 WHERE id = ?').run(op.caseId);
  moveToJury(db, op.caseId, height, now);
}

// ─── Dispatch ──────────────────────────────────────────────────────────────

/**
 * Can this operation apply against current chain state at `now` (the block
 * timestamp at apply; the node clock at admission)? Returns the reason it
 * cannot, or null. Checks the signature too, so every caller gets the full
 * check from one place.
 */
export function validateCourtOperationApplicable(db: DatabaseSync, op: CourtOperation, now: number, height?: number): string | null {
  const sig = courtSignatureProblem(db, op);
  if (sig) return sig;
  const fresh = courtTimestampProblem(op, now);
  if (fresh) return fresh;
  switch (op.type) {
    case 'court_file':
      // Flags take the court's place for new cases (human/flags.ts); cases
      // already open finish under the court's rules.
      if (humanRulesActive(db)) return 'the court takes no new cases now; flag the account instead';
      return fileProblem(db, op, now, height);
    case 'court_argue':
      return argueProblem(db, op);
    case 'court_withdraw':
      return withdrawProblem(db, op);
    case 'court_demand_trial':
      return demandTrialProblem(db, op);
    case 'court_vote_commit':
      return voteCommitProblem(db, op, now);
    case 'court_vote_reveal':
      return voteRevealProblem(db, op, now);
    case 'court_appeal':
      return appealProblem(db, op, now);
  }
}

/**
 * Apply one court operation from a committed block. Returns false (changing
 * nothing) when it does not fit current state; the caller skips it.
 */
export function applyCourtOperation(db: DatabaseSync, op: CourtOperation, blockTimestampSec: number, height: number): boolean {
  if (validateCourtOperationApplicable(db, op, blockTimestampSec, height) !== null) return false;
  switch (op.type) {
    case 'court_file':
      applyFile(db, op, blockTimestampSec, height);
      break;
    case 'court_argue':
      applyArgue(db, op, blockTimestampSec, height);
      break;
    case 'court_withdraw':
      applyWithdraw(db, op, blockTimestampSec, height);
      break;
    case 'court_demand_trial':
      applyDemandTrial(db, op, blockTimestampSec, height);
      break;
    case 'court_vote_commit':
      applyVoteCommit(db, op, blockTimestampSec);
      break;
    case 'court_vote_reveal':
      applyVoteReveal(db, op, blockTimestampSec);
      break;
    case 'court_appeal':
      applyAppeal(db, op, blockTimestampSec, height);
      break;
  }
  return true;
}
