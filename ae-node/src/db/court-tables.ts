// The old court's tables, in the state root registry's format. The court is
// closed (the add chain took its place, docs/add-chain-plan.md) and its code is
// gone, so nothing writes these tables any more and they stay empty. They are
// still created (db/schema.ts) and still in every block's parent state root
// (core/state-root.ts appends this list to STATE_TABLES), so every state root
// reads exactly as before. A new network could drop them.
//
// Changing this list, a column, or an order changes every state root, so it
// needs a CHAIN_RULES_VERSION bump. Append, never insert.

import { createHash } from 'node:crypto';
import type { StateTableSpec } from '../core/state-root.js';

/**
 * One digest of a court post's text, files and offers, in their stored forms.
 * The state root hashes this instead of the long text; db/schema.ts uses it
 * once, in the migration that added the column.
 */
export function courtArgumentContentHash(text: string, attachmentsJson: string | null, offersJson: string | null): string {
  return createHash('sha256')
    .update(`ae.court.argument.v1|${JSON.stringify([text, attachmentsJson ?? '', offersJson ?? ''])}`, 'utf8')
    .digest('hex');
}

export const COURT_CONSENSUS_TABLES: readonly StateTableSpec[] = [
  {
    table: 'court_cases',
    columns: [
      'id',
      'type',
      'challenger_id',
      'defendant_id',
      'counterpart_id',
      'challenger_stake',
      'challenger_stake_percent',
      'status',
      'round',
      'filed_at',
      'filed_height',
      'arbitration_deadline',
      'trial_demanded',
      'jury_seed_height',
      'seated_at',
      'commit_deadline',
      'reveal_deadline',
      'first_verdict',
      'first_verdict_at',
      'appeal_deadline',
      'appealed_by',
      'appeal_stake',
      'appeal_stake_percent',
      'final_verdict',
      'outcome',
      'outcome_reason',
      'closed_at',
      'closed_height',
    ],
    orderBy: ['id'],
    why:
      'Every case: who, what, the stakes held, where it stands and its deadlines. Status and deadlines decide ' +
      'which court operations apply and when the sweep acts.',
  },
  {
    table: 'court_case_parties',
    columns: ['case_id', 'role', 'account_id'],
    orderBy: ['case_id', 'role'],
    why: 'Who may argue, withdraw, demand a trial or appeal in a case.',
  },
  {
    table: 'court_jurors',
    columns: ['case_id', 'round', 'juror_account_id', 'miner_id', 'seat', 'stake', 'seated_at', 'stake_short'],
    orderBy: ['case_id', 'round', 'juror_account_id'],
    why: 'Who was drawn for each jury round and what they staked.',
  },
  {
    table: 'court_votes',
    columns: ['case_id', 'round', 'juror_account_id', 'commitment', 'committed_at', 'vote', 'salt', 'revealed_at'],
    orderBy: ['case_id', 'round', 'juror_account_id'],
    why: 'Sealed votes and their reveals; the verdict is counted from these.',
  },
  {
    table: 'court_arguments',
    columns: ['id', 'case_id', 'seq', 'submitter_id', 'role', 'content_hash', 'text_chars', 'created_at', 'height'],
    orderBy: ['id'],
    excludedColumns: {
      text: 'Committed through content_hash (a sha256 over text, attachments and offers), so a block re-hashes 64 characters per post, not 5,000.',
      attachments: 'Committed through content_hash.',
      offers: 'Committed through content_hash.',
    },
    why: 'The argument log of each case, signed by the party who wrote it; pruned 90 days after the case closes.',
  },
  {
    table: 'court_held_stakes',
    columns: ['case_id', 'vouch_id', 'account_id', 'amount', 'held_at'],
    orderBy: ['case_id', 'vouch_id'],
    why: 'Voucher stakes frozen while a case is open; settlement burns or releases them.',
  },
  {
    table: 'court_juror_duty',
    columns: [
      'case_id',
      'round',
      'juror_account_id',
      'miner_id',
      'committed',
      'revealed',
      'vote',
      'matched_final',
      'no_show',
      'stake',
      'paid',
      'recorded_at',
    ],
    orderBy: ['case_id', 'round', 'juror_account_id'],
    why:
      'How each juror served, written at settlement. A recent no-show keeps that juror off new juries ' +
      '(court.no_show_suspension_days).',
  },
  {
    table: 'miner_jury_service',
    columns: ['id', 'miner_id', 'case_id', 'called_at', 'voted', 'vote_matched_verdict'],
    orderBy: ['id'],
    why:
      'Jury attendance and accuracy, read by the day-boundary tier evaluation. Written only by court settlement, ' +
      'with ids derived from the case, round and miner, and called_at the seating block timestamp.',
  },
  {
    table: 'court_case_conflicts',
    columns: ['case_id', 'account_id'],
    orderBy: ['case_id', 'account_id'],
    why:
      'Who had an active vouch for the challenger or the defendant, or reviewed the panel that set the score of the defendant, ' +
      'at the filing block; the jury pool leaves them out (schema v32).',
  },
  {
    table: 'court_jury_pool',
    columns: ['case_id', 'round', 'juror_account_id', 'miner_id'],
    orderBy: ['case_id', 'round', 'juror_account_id'],
    why: 'The pool a jury round is drawn from, fixed before the seed is known (schema v32).',
  },
  {
    table: 'court_deferred_payouts',
    columns: ['id', 'case_id', 'holder_id', 'recipient_id', 'amount', 'kind', 'created_at'],
    orderBy: ['id'],
    why: "Payouts from a frozen challenger's stakes, held until the challenger's own case ends (schema v32).",
  },
  {
    table: 'court_juror_escrow',
    columns: ['account_id', 'stake', 'amount'],
    orderBy: ['account_id'],
    why: 'Each miner\'s one juror escrow, shared by its pending pools and open seats (schema v34).',
  },
  {
    table: 'court_score_history',
    columns: ['account_id', 'height', 'score_before'],
    orderBy: ['account_id', 'height'],
    why: "An account's score before its first change in a block while a case was open; a case's pool counts the score at its filing (schema v34).",
  },
];

