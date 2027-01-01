// The add chain (docs/add-chain-plan.md): its tables and their place in the
// state root.
//
// Every row here is written only while a committed block applies (or by the
// genesis file, for the founders), and every time is a block timestamp or a
// deadline computed from one, so two nodes at the same height hold identical
// rows. Amounts are whole storage units (points x 10^8) as decimal text.

import type { DatabaseSync } from 'node:sqlite';
import type { StateTableSpec } from '../core/state-root.js';

/** Created by a fresh database (schema v39). A database from before the add chain is refused (db/schema.ts). */
export const PEOPLE_TABLES = `
  -- Who added each account, and its standing. One row per account.
  CREATE TABLE IF NOT EXISTS adds (
    account_id TEXT PRIMARY KEY,
    -- NULL for a founder (an account in the genesis file): the roots.
    added_by TEXT,
    -- The founder at the top of this account's chain, and how many steps below
    -- it the account is (0 for a founder). Kept up to date on every add and
    -- re-add, so a flag never has to walk the chain to find them.
    founder_id TEXT NOT NULL,
    depth INTEGER NOT NULL,
    -- When the current adder took responsibility (joined or added again).
    added_at INTEGER NOT NULL,
    added_height INTEGER NOT NULL,
    -- ok: counts as a person. waiting: paused until an established account
    -- adds it again. closed: found fake, or nobody added it back in time.
    status TEXT NOT NULL CHECK(status IN ('ok', 'waiting', 'closed')),
    waiting_since INTEGER,
    waiting_until INTEGER,
    -- The case (or closing) that paused it, for the wallet to explain.
    waiting_reason TEXT,
    closed_at INTEGER,
    close_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_adds_added_by ON adds(added_by);
  CREATE INDEX IF NOT EXISTS idx_adds_status ON adds(status, waiting_until);

  -- Every add and re-add, for the explorer.
  CREATE TABLE IF NOT EXISTS add_history (
    account_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    added_by TEXT,
    kind TEXT NOT NULL CHECK(kind IN ('founder', 'join', 'readd')),
    at INTEGER NOT NULL,
    height INTEGER NOT NULL,
    PRIMARY KEY (account_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_add_history_by ON add_history(added_by, at);

  -- Invites: a code one person gives another. Only its public key is here.
  CREATE TABLE IF NOT EXISTS invites (
    id TEXT PRIMARY KEY,
    invite_key TEXT NOT NULL UNIQUE,
    inviter_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('open', 'used', 'cancelled')),
    used_by TEXT,
    used_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_invites_inviter ON invites(inviter_id, status);

  -- Flags: a case that goes up the chain until someone established decides.
  CREATE TABLE IF NOT EXISTS people_cases (
    id TEXT PRIMARY KEY,
    flagger_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    -- The target's adder when the flag was opened (NULL for none).
    adder_id TEXT,
    note_hash TEXT NOT NULL,
    deposit TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    opened_height INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('open', 'real', 'fake', 'withdrawn', 'void')),
    -- Who decides now, and by when (NULL: the founder, who has no deadline).
    decider_id TEXT,
    step_deadline INTEGER,
    adder_answer TEXT CHECK(adder_answer IS NULL OR adder_answer IN ('real', 'fake')),
    adder_answered_at INTEGER,
    decided_by TEXT,
    decided_at INTEGER,
    decided_height INTEGER,
    fake_days INTEGER,
    penalty TEXT,
    bounty TEXT,
    self_report INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_people_cases_target ON people_cases(target_id, status);
  CREATE INDEX IF NOT EXISTS idx_people_cases_status ON people_cases(status, step_deadline);
  CREATE INDEX IF NOT EXISTS idx_people_cases_decider ON people_cases(decider_id, status);
  CREATE INDEX IF NOT EXISTS idx_people_cases_flagger ON people_cases(flagger_id, status);

  -- Each account a case was put to, in order.
  CREATE TABLE IF NOT EXISTS case_steps (
    case_id TEXT NOT NULL,
    step INTEGER NOT NULL,
    account_id TEXT NOT NULL,
    asked_at INTEGER NOT NULL,
    deadline INTEGER,
    outcome TEXT NOT NULL CHECK(outcome IN ('asked', 'decided', 'passed', 'skipped')),
    PRIMARY KEY (case_id, step)
  );

  -- Daily points an adder still owes for a fake it added.
  CREATE TABLE IF NOT EXISTS daily_owed (
    account_id TEXT PRIMARY KEY,
    owed TEXT NOT NULL
  );

  -- Finder bounties, paid in order from the finder pot.
  CREATE TABLE IF NOT EXISTS bounties (
    case_id TEXT PRIMARY KEY,
    hunter_id TEXT NOT NULL,
    amount TEXT NOT NULL,
    paid TEXT NOT NULL,
    -- The adder whose penalty backs this bounty. A bounty is paid only as far
    -- as that adder's penalty has actually been taken from its daily points
    -- (released), so the finder pot never pays more than fakes cost.
    debtor_id TEXT NOT NULL,
    released TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_height INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('waiting', 'paid', 'void'))
  );
  CREATE INDEX IF NOT EXISTS idx_bounties_status ON bounties(status, created_height, case_id);
  CREATE INDEX IF NOT EXISTS idx_bounties_debtor ON bounties(debtor_id, status);
  CREATE INDEX IF NOT EXISTS idx_bounties_payable ON bounties(created_height, case_id) WHERE status = 'waiting' AND released <> paid;

  -- The finder pot and the miner pot.
  CREATE TABLE IF NOT EXISTS pots (
    name TEXT PRIMARY KEY CHECK(name IN ('finder', 'miner')),
    balance TEXT NOT NULL
  );

  -- Blocks in each chain day, and how many of them each computer signed on time.
  CREATE TABLE IF NOT EXISTS day_blocks (
    day INTEGER PRIMARY KEY,
    blocks INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS signing_days (
    day INTEGER NOT NULL,
    account_id TEXT NOT NULL,
    signed INTEGER NOT NULL,
    PRIMARY KEY (day, account_id)
  );

  -- Who earned the node bonus on which day: one lottery ticket each.
  CREATE TABLE IF NOT EXISTS bonus_days (
    day INTEGER NOT NULL,
    account_id TEXT NOT NULL,
    PRIMARY KEY (day, account_id)
  );
  CREATE INDEX IF NOT EXISTS idx_bonus_days_account ON bonus_days(account_id, day);

  -- The daily drawing.
  CREATE TABLE IF NOT EXISTS drawings (
    day INTEGER PRIMARY KEY,
    pot TEXT NOT NULL,
    winner_id TEXT,
    prize TEXT NOT NULL,
    even_each TEXT NOT NULL,
    even_count INTEGER NOT NULL,
    tickets INTEGER NOT NULL,
    at INTEGER NOT NULL,
    height INTEGER NOT NULL
  );
`;

const ONCE = { countsOnceUsed: true } as const;

/** Appended to STATE_TABLES last. Append, never insert: the order is the root's. */
export const PEOPLE_CONSENSUS_TABLES: readonly StateTableSpec[] = [
  {
    table: 'adds',
    columns: [
      'account_id', 'added_by', 'founder_id', 'depth', 'added_at', 'added_height', 'status', 'waiting_since', 'waiting_until', 'waiting_reason', 'closed_at', 'close_reason',
    ],
    orderBy: ['account_id'],
    ...ONCE,
    why: 'Who added each account and whether it counts as a person now (people/adds.ts).',
  },
  {
    table: 'add_history',
    columns: ['account_id', 'seq', 'added_by', 'kind', 'at', 'height'],
    orderBy: ['account_id', 'seq'],
    ...ONCE,
    why: 'Every add and re-add.',
  },
  {
    table: 'invites',
    columns: ['id', 'invite_key', 'inviter_id', 'created_at', 'expires_at', 'status', 'used_by', 'used_at'],
    orderBy: ['id'],
    ...ONCE,
    why: 'Invites an account made, and which were used (people/invites.ts).',
  },
  {
    table: 'people_cases',
    columns: [
      'id', 'flagger_id', 'target_id', 'adder_id', 'note_hash', 'deposit', 'opened_at', 'opened_height', 'status', 'decider_id', 'step_deadline',
      'adder_answer', 'adder_answered_at', 'decided_by', 'decided_at', 'decided_height', 'fake_days', 'penalty', 'bounty', 'self_report',
    ],
    orderBy: ['id'],
    ...ONCE,
    why: 'Flags, who decides each, and what a decision did (people/cases.ts).',
  },
  {
    table: 'case_steps',
    columns: ['case_id', 'step', 'account_id', 'asked_at', 'deadline', 'outcome'],
    orderBy: ['case_id', 'step'],
    ...ONCE,
    why: 'The accounts each case was put to, in order.',
  },
  {
    table: 'daily_owed',
    columns: ['account_id', 'owed'],
    orderBy: ['account_id'],
    ...ONCE,
    why: 'Daily points an adder still owes for a fake it added; the mint keeps them back.',
  },
  {
    table: 'bounties',
    columns: ['case_id', 'hunter_id', 'amount', 'paid', 'debtor_id', 'released', 'created_at', 'created_height', 'status'],
    orderBy: ['case_id'],
    ...ONCE,
    why: 'Finder bounties and how much of each the finder pot has paid.',
  },
  {
    table: 'pots',
    columns: ['name', 'balance'],
    orderBy: ['name'],
    ...ONCE,
    why: 'Fees held for finders and for the daily miner drawing (people/pots.ts).',
  },
  {
    table: 'day_blocks',
    columns: ['day', 'blocks'],
    orderBy: ['day'],
    ...ONCE,
    why: 'Blocks in each chain day: the node bonus is measured against it.',
  },
  {
    table: 'signing_days',
    columns: ['day', 'account_id', 'signed'],
    orderBy: ['day', 'account_id'],
    ...ONCE,
    why: 'Blocks each computer signed on time, per day, read from commit certificates.',
  },
  {
    table: 'bonus_days',
    columns: ['day', 'account_id'],
    orderBy: ['day', 'account_id'],
    ...ONCE,
    why: 'Who earned the node bonus on which day: the drawing\'s tickets.',
  },
  {
    table: 'drawings',
    columns: ['day', 'pot', 'winner_id', 'prize', 'even_each', 'even_count', 'tickets', 'at', 'height'],
    orderBy: ['day'],
    ...ONCE,
    why: 'Each day\'s drawing from the miner pot.',
  },
];

/** The founders: accounts in the genesis file, at the top of the chain. */
export function insertFounder(db: DatabaseSync, accountId: string, at: number): void {
  db.prepare("INSERT OR IGNORE INTO adds (account_id, added_by, founder_id, depth, added_at, added_height, status) VALUES (?, NULL, ?, 0, ?, 0, 'ok')").run(
    accountId,
    accountId,
    at,
  );
  db.prepare("INSERT OR IGNORE INTO add_history (account_id, seq, added_by, kind, at, height) VALUES (?, 1, NULL, 'founder', ?, 0)").run(accountId, at);
}
