// Proof of human (rules 2026-12-23.1): its tables, and their place in the
// state root. docs/proof-of-human-plan.md says what the rules are.
//
// Every consensus row here is written only while a committed block applies
// (human/*.ts, panel-operation.ts, the day cycle), and every time is a block
// timestamp or a deadline computed from one, so two nodes at the same height
// hold identical rows. Each table is countsOnceUsed: it enters the state root
// only once it holds a row, so a network that ran before these rules keeps the
// roots it had, and every one of its old blocks replays unchanged.
//
// Not consensus: pending_human_operations, this node's queue of signed
// operations waiting for a block (core/state-root.ts EXCLUDED_TABLES).

import type { StateTableSpec } from '../core/state-root.js';

/** Created by a fresh database and by the schema v38 migration. Only adds. */
export const HUMAN_TABLES = `
  -- Who checks a person: a review, a re-check after a flag, or one side of a
  -- pair check. The chain draws the miners (human/seats.ts).
  CREATE TABLE IF NOT EXISTS review_draws (
    -- A panel id (review, re-check), or 'pair:<flag id>:<account id>'.
    subject TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('review', 'recheck', 'pair')),
    account_id TEXT NOT NULL,
    flag_id TEXT,
    -- The draw's seed comes from round-0 blocks after this height.
    seed_height INTEGER NOT NULL,
    -- Block time the check was asked for: who counts as a recent reviewer is
    -- judged as of then, before anyone could know the seed.
    opened_at INTEGER NOT NULL,
    seat_hours INTEGER NOT NULL,
    -- Seats to fill at once; set by the draw.
    size INTEGER,
    drawn_at INTEGER,
    drawn_height INTEGER,
    status TEXT NOT NULL CHECK(status IN ('drawing', 'open', 'closed'))
  );
  CREATE INDEX IF NOT EXISTS idx_review_draws_status ON review_draws(status);

  -- The miners a check may draw, fixed when it is asked for (human/seats.ts):
  -- nothing a block does once the seed is known changes who is in it. 'soft'
  -- ones sit only when nobody else is left. Deleted once drawn (the seats it
  -- filled, in order, are the record) or when the draw closes.
  CREATE TABLE IF NOT EXISTS draw_pool (
    subject TEXT NOT NULL,
    account_id TEXT NOT NULL,
    miner_id TEXT NOT NULL,
    soft INTEGER NOT NULL,
    PRIMARY KEY (subject, account_id)
  );
  CREATE INDEX IF NOT EXISTS idx_review_draws_account ON review_draws(account_id);

  CREATE TABLE IF NOT EXISTS review_seats (
    subject TEXT NOT NULL,
    seat INTEGER NOT NULL,
    account_id TEXT NOT NULL,
    miner_id TEXT NOT NULL,
    -- waiting: an alternate; seated: may act until its deadline; done: acted;
    -- missed: the deadline passed first; released: the check ended first
    -- (no fault of the miner's).
    status TEXT NOT NULL CHECK(status IN ('waiting', 'seated', 'done', 'missed', 'released')),
    seated_at INTEGER,
    deadline INTEGER,
    closed_at INTEGER,
    PRIMARY KEY (subject, seat)
  );
  CREATE INDEX IF NOT EXISTS idx_review_seats_account ON review_seats(account_id, status);
  CREATE INDEX IF NOT EXISTS idx_review_seats_deadline ON review_seats(status, deadline);

  CREATE TABLE IF NOT EXISTS flags (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('single', 'pair')),
    flagger_id TEXT NOT NULL,
    -- The account flagged, or the newer of a pair.
    target_id TEXT NOT NULL,
    -- The older account of a pair flag; NULL for a single one.
    other_id TEXT,
    -- Which of the two the flag pauses while it is open or failed. A single
    -- flag pauses its target; a pair flag starts with the newer, then each
    -- pair check that does not pass moves it (human/flags.ts finishPairCheck).
    target_paused INTEGER NOT NULL,
    other_paused INTEGER NOT NULL,
    -- Points of the deposit paid to the target (a passed flag, or one taken
    -- back): the two-key take-back counts them like a payment.
    paid_to_target TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    -- Locked from the flagger's earned points, rescaled by the rebase.
    deposit TEXT NOT NULL,
    -- The target spent no daily points in the 30 days before the flag.
    quiet INTEGER NOT NULL,
    -- The target's percent-human score when flagged (no finder share below the pass mark).
    target_score INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('open', 'passed', 'failed', 'cleared', 'withdrawn')),
    opened_at INTEGER NOT NULL,
    opened_height INTEGER NOT NULL,
    respond_by INTEGER NOT NULL,
    settled_at INTEGER,
    settled_height INTEGER,
    -- A later passing re-check lifts a failed flag's pause.
    cleared_at INTEGER,
    outcome TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_flags_target ON flags(target_id, status);
  CREATE INDEX IF NOT EXISTS idx_flags_other ON flags(other_id, status);
  CREATE INDEX IF NOT EXISTS idx_flags_flagger ON flags(flagger_id);
  CREATE INDEX IF NOT EXISTS idx_flags_status ON flags(status, respond_by);

  -- A miner and a person both signed that they met (human/meetings.ts).
  CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    miner_account_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    met_at INTEGER NOT NULL,
    height INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_meetings_subject ON meetings(subject);
  CREATE INDEX IF NOT EXISTS idx_meetings_miner ON meetings(miner_account_id, met_at);
  CREATE INDEX IF NOT EXISTS idx_meetings_person ON meetings(person_id);

  -- Two accounts a pair check found to be two people, until it expires.
  CREATE TABLE IF NOT EXISTS pair_clearances (
    a_id TEXT NOT NULL,
    b_id TEXT NOT NULL,
    cleared_at INTEGER NOT NULL,
    cleared_height INTEGER NOT NULL,
    PRIMARY KEY (a_id, b_id)
  );

  -- When an account's score last faded (human/fade.ts).
  CREATE TABLE IF NOT EXISTS score_fades (
    account_id TEXT PRIMARY KEY,
    -- When the fade was due (a block time from the schedule, not this computer's).
    faded_at INTEGER NOT NULL,
    score_after INTEGER NOT NULL
  );

  -- Test cases with a known answer (human/canary.ts).
  CREATE TABLE IF NOT EXISTS canaries (
    id TEXT PRIMARY KEY,
    maker_id TEXT NOT NULL,
    commit_hash TEXT NOT NULL UNIQUE,
    committed_at INTEGER NOT NULL,
    committed_height INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('committed', 'revealed', 'expired')),
    kind TEXT,
    subject_id TEXT,
    other_id TEXT,
    revealed_at INTEGER,
    revealed_height INTEGER
  );
  CREATE TABLE IF NOT EXISTS canary_grades (
    canary_id TEXT NOT NULL,
    -- The graded act: a panel review id, or a meeting id.
    ref TEXT NOT NULL,
    miner_account_id TEXT NOT NULL,
    passed INTEGER NOT NULL,
    graded_at INTEGER NOT NULL,
    graded_height INTEGER NOT NULL,
    PRIMARY KEY (canary_id, ref)
  );
  CREATE INDEX IF NOT EXISTS idx_canary_grades_miner ON canary_grades(miner_account_id, graded_height);

  -- Settled flags and two-key proofs that earn a share of block fees.
  CREATE TABLE IF NOT EXISTS findings (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('flag', 'proof')),
    finder_id TEXT NOT NULL,
    settled_at INTEGER NOT NULL,
    settled_height INTEGER NOT NULL,
    cap TEXT NOT NULL,
    paid TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_findings_settled ON findings(settled_at);

  -- Two accounts proven to have one owner (human/same-owner.ts).
  CREATE TABLE IF NOT EXISTS same_owner_proofs (
    id TEXT PRIMARY KEY,
    older_id TEXT NOT NULL,
    newer_id TEXT NOT NULL UNIQUE,
    prover_id TEXT NOT NULL,
    proved_at INTEGER NOT NULL,
    height INTEGER NOT NULL,
    newer_age_days INTEGER NOT NULL,
    passed_days INTEGER NOT NULL,
    -- JSON: the miners who scored the newer account, and the kinds of evidence it used.
    reviewers TEXT NOT NULL,
    evidence TEXT NOT NULL,
    clawback TEXT NOT NULL
  );

  -- Facts about the switch itself: 'since', the timestamp of the first block
  -- these rules applied to (written by that block's sweep, human/apply.ts sweepHuman).
  CREATE TABLE IF NOT EXISTS human_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- This node's queue of signed operations waiting for a block. Not consensus.
  CREATE TABLE IF NOT EXISTS pending_human_operations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    op_key TEXT NOT NULL UNIQUE,
    op_json TEXT NOT NULL,
    op_timestamp INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pending_human_account ON pending_human_operations(account_id);
`;

const ONCE = { countsOnceUsed: true } as const;

/** Appended to STATE_TABLES last. Append, never insert: the order is the root's. */
export const HUMAN_CONSENSUS_TABLES: readonly StateTableSpec[] = [
  {
    table: 'review_draws',
    columns: ['subject', 'kind', 'account_id', 'flag_id', 'seed_height', 'opened_at', 'seat_hours', 'size', 'drawn_at', 'drawn_height', 'status'],
    orderBy: ['subject'],
    ...ONCE,
    why: 'Which checks wait for drawn reviewers and how many seats each fills (human/seats.ts).',
  },
  {
    table: 'review_seats',
    columns: ['subject', 'seat', 'account_id', 'miner_id', 'status', 'seated_at', 'deadline', 'closed_at'],
    orderBy: ['subject', 'seat'],
    ...ONCE,
    why: 'The miners the chain drew for each check, in draw order, and what each did.',
  },
  {
    table: 'flags',
    columns: [
      'id', 'kind', 'flagger_id', 'target_id', 'other_id', 'target_paused', 'other_paused', 'paid_to_target', 'evidence_hash', 'deposit',
      'quiet', 'target_score', 'status', 'opened_at', 'opened_height', 'respond_by', 'settled_at', 'settled_height', 'cleared_at', 'outcome',
    ],
    orderBy: ['id'],
    ...ONCE,
    why: 'Flags pause daily points and hold a deposit (human/flags.ts).',
  },
  {
    table: 'meetings',
    columns: ['id', 'subject', 'miner_account_id', 'person_id', 'met_at', 'height'],
    orderBy: ['id'],
    ...ONCE,
    why: 'Meetings a drawn miner and a person both signed; a pair check passes on them.',
  },
  {
    table: 'pair_clearances',
    columns: ['a_id', 'b_id', 'cleared_at', 'cleared_height'],
    orderBy: ['a_id', 'b_id'],
    ...ONCE,
    why: 'Pairs found to be two people cannot be flagged as one again until this expires.',
  },
  {
    table: 'score_fades',
    columns: ['account_id', 'faded_at', 'score_after'],
    orderBy: ['account_id'],
    ...ONCE,
    why: 'When each score last faded, so the next fade comes a month later (human/fade.ts).',
  },
  {
    table: 'canaries',
    columns: ['id', 'maker_id', 'commit_hash', 'committed_at', 'committed_height', 'status', 'kind', 'subject_id', 'other_id', 'revealed_at', 'revealed_height'],
    orderBy: ['id'],
    ...ONCE,
    why: 'Test cases with a known answer, committed before and revealed after (human/canary.ts).',
  },
  {
    table: 'canary_grades',
    columns: ['canary_id', 'ref', 'miner_account_id', 'passed', 'graded_at', 'graded_height'],
    orderBy: ['canary_id', 'ref'],
    ...ONCE,
    why: 'Each miner check a revealed test case graded; Tier 2 reads the pass rate.',
  },
  {
    table: 'findings',
    columns: ['id', 'kind', 'finder_id', 'settled_at', 'settled_height', 'cap', 'paid'],
    orderBy: ['id'],
    ...ONCE,
    why: 'Settled flags and proofs, and how much of their finder share block fees have paid.',
  },
  {
    table: 'same_owner_proofs',
    columns: ['id', 'older_id', 'newer_id', 'prover_id', 'proved_at', 'height', 'newer_age_days', 'passed_days', 'reviewers', 'evidence', 'clawback'],
    orderBy: ['id'],
    ...ONCE,
    why: 'Accounts proven to share an owner, and what each proof took back (human/same-owner.ts).',
  },
  {
    table: 'human_meta',
    columns: ['key', 'value'],
    orderBy: ['key'],
    ...ONCE,
    why: 'When these rules first applied (a block timestamp): the start of every score\'s first hold.',
  },
  {
    table: 'draw_pool',
    columns: ['subject', 'account_id', 'miner_id', 'soft'],
    orderBy: ['subject', 'account_id'],
    ...ONCE,
    why: 'The miners each waiting check may draw, fixed when it was asked for (human/seats.ts).',
  },
];
