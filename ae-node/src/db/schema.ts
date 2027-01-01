import { DatabaseSync } from 'node:sqlite';
import { courtArgumentContentHash } from './court-tables.js';
import { assertHumanTables, HUMAN_TABLES } from '../human/tables.js';
import { PEOPLE_TABLES } from '../people/tables.js';

export const SCHEMA_VERSION = 39;

// The court, vouches, verification panels and the December 23 proof of human
// are closed (the add chain, docs/add-chain-plan.md, took their place). Their
// code was removed on January 1, 2027, so comments below that name files under
// court/, verification/ or human/ describe what wrote those tables then. The
// tables stay, empty, because the state root still hashes them and the block
// format keeps their lanes (core/consensus/closed-lanes.ts); they can go at the
// next new network. Evidence files never lived in this database after v28.

// Indexes on columns added in v31 (kept out of INDEXES, like the two below).
// Computers standing by (core/consensus/seats.ts settleSeats reads them every block).
const V35_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_validators_ready ON validators(ready_height) WHERE ready_height IS NOT NULL;
`;

const V31_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_pending_panel_ops_type ON pending_panel_operations(op_type, source);
`;

// Indexes on columns added in v28. Kept out of INDEXES for the same reason as
// V26_INDEXES: older migrations re-run INDEXES before the v28 columns exist.
const V28_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_pending_account_regs_source ON pending_account_registrations(source, id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_panel_ops_key
    ON pending_panel_operations(op_key) WHERE op_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_pending_panel_ops_account ON pending_panel_operations(account_id);
  CREATE INDEX IF NOT EXISTS idx_pending_panel_ops_panel ON pending_panel_operations(panel_id);
  CREATE INDEX IF NOT EXISTS idx_accounts_created_at ON accounts(created_at);
`;

// Indexes on columns added in v26. Kept out of INDEXES because older
// migrations re-run INDEXES before the v26 columns exist.
const V26_INDEXES = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_param_changes_proposal
    ON protocol_param_changes(proposal_id) WHERE proposal_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_pending_evidence_height ON pending_evidence(height);
`;

// Notes a miner sends an applicant about a live verification call, usually a
// meeting link made on the miner's own call tool. Node-local like
// vouch_requests: it introduces two people and moves no points or score.
// Shared by TABLES and the v21 migration.
const PANEL_CALL_MESSAGES = `
  CREATE TABLE IF NOT EXISTS panel_call_messages (
    id TEXT PRIMARY KEY,
    panel_id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (from_id) REFERENCES accounts(id),
    FOREIGN KEY (to_id) REFERENCES accounts(id)
  );
  CREATE INDEX IF NOT EXISTS idx_panel_call_messages_to ON panel_call_messages(to_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_panel_call_messages_from ON panel_call_messages(from_id, created_at);
`;

// Single-use nonces of signed API requests and WebSocket subscribe handshakes
// this node has accepted (api/middleware/nonce-cache.ts), kept on disk so a
// restart does not reopen a replay window. Node-local: never in a block, the
// state root or any consensus check. A row is needed only until its signed
// timestamp leaves the signature window (expires_at); after that the
// timestamp check alone refuses a replay, and the row is pruned. Shared by
// TABLES and nonce-cache.ts, which also creates it on a database made before
// the table existed.
export const REQUEST_NONCES_TABLE = `
  CREATE TABLE IF NOT EXISTS request_nonces (
    nonce_key TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_request_nonces_expiry ON request_nonces(expires_at);
`;

// The court, on chain (schema v30). Every row here is written only while a
// committed block applies (court/case-apply.ts, court/jury.ts,
// court/settlement.ts), from the block's own operations and timestamp, so every
// node holds the same rows. court/tables.ts lists them (COURT_CONSENSUS_TABLES)
// and core/state-root.ts hashes every column of them into each block's parent
// state root. pending_court_operations is the node-local queue a proposer
// drains into the next block, like the other op lanes. Run by a fresh database
// and by the v30 migration.
export const COURT_TABLES = `
  CREATE TABLE IF NOT EXISTS court_cases (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    challenger_id TEXT NOT NULL,
    defendant_id TEXT NOT NULL,
    counterpart_id TEXT,
    challenger_stake TEXT NOT NULL,
    challenger_stake_percent REAL NOT NULL,
    status TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 1,
    filed_at INTEGER NOT NULL,
    filed_height INTEGER NOT NULL,
    arbitration_deadline INTEGER NOT NULL,
    trial_demanded INTEGER NOT NULL DEFAULT 0,
    jury_seed_height INTEGER,
    seated_at INTEGER,
    commit_deadline INTEGER,
    reveal_deadline INTEGER,
    first_verdict TEXT,
    first_verdict_at INTEGER,
    appeal_deadline INTEGER,
    appealed_by TEXT,
    appeal_stake TEXT NOT NULL DEFAULT '0',
    appeal_stake_percent REAL NOT NULL DEFAULT 0,
    final_verdict TEXT,
    outcome TEXT,
    outcome_reason TEXT,
    closed_at INTEGER,
    closed_height INTEGER
  );
  CREATE TABLE IF NOT EXISTS court_case_parties (
    case_id TEXT NOT NULL,
    role TEXT NOT NULL,
    account_id TEXT NOT NULL,
    PRIMARY KEY (case_id, role)
  );
  CREATE TABLE IF NOT EXISTS court_jurors (
    case_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    juror_account_id TEXT NOT NULL,
    miner_id TEXT NOT NULL,
    seat INTEGER NOT NULL,
    -- The seat's backing: its own part of the juror's escrow (court/jury.ts),
    -- at most one juror stake. What it forfeits if it loses.
    stake TEXT NOT NULL,
    seated_at INTEGER NOT NULL,
    -- 1 when the seat is short (schema v34, court/jury.ts): its backing was
    -- less than a full juror stake when it was drawn (the juror's other open
    -- seats held its escrow, or a losing seat had taken from it, and its earned
    -- could not make up the rest), or a guilty verdict in its own case took
    -- the escrow (stake '0'; a closed account cannot vote). A short seat takes
    -- no share of what others forfeit; losing, it forfeits only its backing.
    stake_short INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (case_id, round, juror_account_id)
  );
  CREATE TABLE IF NOT EXISTS court_votes (
    case_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    juror_account_id TEXT NOT NULL,
    commitment TEXT NOT NULL,
    committed_at INTEGER NOT NULL,
    vote TEXT,
    salt TEXT,
    revealed_at INTEGER,
    PRIMARY KEY (case_id, round, juror_account_id)
  );
  CREATE TABLE IF NOT EXISTS court_arguments (
    id TEXT PRIMARY KEY,
    case_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    submitter_id TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    attachments TEXT,
    offers TEXT,
    created_at INTEGER NOT NULL,
    height INTEGER NOT NULL,
    -- sha256 over text, attachments and offers (schema v32): the state root
    -- hashes this instead of the long text (court/case-apply.ts).
    content_hash TEXT NOT NULL DEFAULT '',
    -- The text's length in UTF-16 code units (schema v34). The per-party
    -- character limit reads this, never the text, which the state root does
    -- not cover.
    text_chars INTEGER NOT NULL DEFAULT 0,
    UNIQUE (case_id, seq)
  );
  CREATE TABLE IF NOT EXISTS court_held_stakes (
    case_id TEXT NOT NULL,
    vouch_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    amount TEXT NOT NULL,
    held_at INTEGER NOT NULL,
    PRIMARY KEY (case_id, vouch_id)
  );
  CREATE TABLE IF NOT EXISTS court_juror_duty (
    case_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    juror_account_id TEXT NOT NULL,
    miner_id TEXT NOT NULL,
    committed INTEGER NOT NULL,
    revealed INTEGER NOT NULL,
    vote TEXT,
    matched_final INTEGER,
    no_show INTEGER NOT NULL,
    stake TEXT NOT NULL,
    paid TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (case_id, round, juror_account_id)
  );
  -- Who had an active vouch FOR the challenger or the defendant at the filing
  -- block (schema v32; since v34 a party's own vouches for others do not
  -- count), and who reviewed the panel that set the defendant's score (v34).
  -- The jury pool leaves them out; vouches and panels made or ended later
  -- change nothing. Deleted when the case closes.
  CREATE TABLE IF NOT EXISTS court_case_conflicts (
    case_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    PRIMARY KEY (case_id, account_id)
  );
  -- The eligible pool of a case's jury round, fixed in the block that moves the
  -- case to trial, before the seed is known (schema v32). The draw reads only
  -- this; it is deleted once the draw has run. Members' stakes are in their
  -- one escrow each (court_juror_escrow).
  CREATE TABLE IF NOT EXISTS court_jury_pool (
    case_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    juror_account_id TEXT NOT NULL,
    miner_id TEXT NOT NULL,
    PRIMARY KEY (case_id, round, juror_account_id)
  );
  -- An account's percent-human score just before its first change in a block
  -- (a vouch withdrawal, a review panel's verdict), written while any case is
  -- open (schema v34). A case's jury pool counts a miner whose score was at
  -- the minimum at the filing (court/jury.ts), so pulling a vouch cannot
  -- strike a chosen miner from a case already filed. Rows older than every
  -- open case's filing are deleted.
  CREATE TABLE IF NOT EXISTS court_score_history (
    account_id TEXT NOT NULL,
    height INTEGER NOT NULL,
    score_before INTEGER NOT NULL,
    PRIMARY KEY (account_id, height)
  );
  -- One juror escrow per miner (schema v34), shared by every pending pool it
  -- is in and every open seat it holds (court/jury.ts): stake is its juror
  -- stake per seat, fixed when the escrow was locked; amount is what is
  -- locked, at least the backing of every open seat (court_jurors.stake).
  CREATE TABLE IF NOT EXISTS court_juror_escrow (
    account_id TEXT PRIMARY KEY,
    stake TEXT NOT NULL,
    amount TEXT NOT NULL
  );
  -- Payouts held back from the stakes of a challenger who is frozen (a
  -- defendant in another case) when their own case ends (schema v32). The
  -- amount stays in the holder's locked balance until the holder's case ends:
  -- found human (or dismissed, or withdrawn) pays the recipient; found not
  -- human takes it with the rest of the holder's points.
  CREATE TABLE IF NOT EXISTS court_deferred_payouts (
    id TEXT PRIMARY KEY,
    case_id TEXT NOT NULL,
    holder_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    amount TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  -- This node's queue (schema v32 shape). source: 'local' (this node's API) or
  -- 'peer:<key>' (gossip, by the sender's authenticated key), for per-source
  -- shares. op_key: hash of the operation's canonical fields, one row per
  -- operation however its signature is written. op_timestamp: when it was
  -- signed (staleness is judged on this, not on created_at). op_bytes: its
  -- wire size, for the block lane's byte budget.
  CREATE TABLE IF NOT EXISTS pending_court_operations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    signature TEXT NOT NULL UNIQUE,
    op_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'local',
    op_key TEXT NOT NULL UNIQUE,
    op_timestamp INTEGER NOT NULL,
    op_bytes INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_court_cases_defendant ON court_cases(defendant_id, status);
  CREATE INDEX IF NOT EXISTS idx_court_cases_status ON court_cases(status);
  CREATE INDEX IF NOT EXISTS idx_court_parties_account ON court_case_parties(account_id);
  CREATE INDEX IF NOT EXISTS idx_court_jurors_account ON court_jurors(juror_account_id);
  CREATE INDEX IF NOT EXISTS idx_court_arguments_case ON court_arguments(case_id, seq);
  CREATE INDEX IF NOT EXISTS idx_court_cases_closed ON court_cases(closed_at);
  CREATE INDEX IF NOT EXISTS idx_court_deferred_holder ON court_deferred_payouts(holder_id);
  CREATE INDEX IF NOT EXISTS idx_court_held_account ON court_held_stakes(account_id);
  CREATE INDEX IF NOT EXISTS idx_court_duty_account ON court_juror_duty(juror_account_id, recorded_at);
  CREATE INDEX IF NOT EXISTS idx_pending_court_ops_created ON pending_court_operations(created_at);
  CREATE INDEX IF NOT EXISTS idx_pending_court_ops_source ON pending_court_operations(source, id);
  CREATE INDEX IF NOT EXISTS idx_pending_court_ops_signed ON pending_court_operations(op_timestamp);
`;

// Rule changes on a running chain (schema v37, core/rules-upgrade.ts). Run by a
// fresh database and by the v37 migration.
const UPGRADE_TABLES = `
  -- On-chain: one row per marker block (rulesUpgrade), written only while
  -- applying blocks, and hashed into the state root once it holds a row.
  CREATE TABLE IF NOT EXISTS chain_upgrades (
    version TEXT PRIMARY KEY,
    height INTEGER NOT NULL
  );
  -- Who took part lately, read when a jury pool is fixed (court/jury.ts).
  CREATE INDEX IF NOT EXISTS idx_panel_reviews_miner ON panel_reviews(miner_id, submitted_at);
  CREATE INDEX IF NOT EXISTS idx_court_votes_juror ON court_votes(juror_account_id, committed_at);
`;

// Standing orders (schema v36, core/standing-order.ts). Run by a fresh database
// and by the v36 migration.
const STANDING_TABLES = `
  -- On-chain: written only while applying blocks, and hashed into the state root
  -- once it holds a row. An order that is stopped is deleted.
  CREATE TABLE IF NOT EXISTS standing_orders (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL REFERENCES accounts(id),
    to_id TEXT NOT NULL REFERENCES accounts(id),
    kind TEXT NOT NULL,
    point_type TEXT NOT NULL,
    amount TEXT,
    schedule TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_day INTEGER,
    last_result TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_standing_orders_from ON standing_orders(from_id);
  -- What they paid, for people's history. The same on every node, not hashed.
  CREATE TABLE IF NOT EXISTS standing_payments (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    day INTEGER NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    amount TEXT NOT NULL,
    fee TEXT NOT NULL,
    net_amount TEXT NOT NULL,
    point_type TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    timestamp INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_standing_payments_from ON standing_payments(from_id, timestamp);
  CREATE INDEX IF NOT EXISTS idx_standing_payments_to ON standing_payments(to_id, timestamp);
  CREATE INDEX IF NOT EXISTS idx_standing_payments_block ON standing_payments(block_number);
  -- This node's queue of signed operations waiting for a block.
  CREATE TABLE IF NOT EXISTS pending_standing_operations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    op_key TEXT NOT NULL UNIQUE,
    op_json TEXT NOT NULL,
    op_timestamp INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pending_standing_account ON pending_standing_operations(account_id);
`;

const TABLES = `
  CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    public_key TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK(type IN ('individual', 'company', 'government', 'ai_bot')),
    earned_balance TEXT NOT NULL DEFAULT '0',
    active_balance TEXT NOT NULL DEFAULT '0',
    supportive_balance TEXT NOT NULL DEFAULT '0',
    ambient_balance TEXT NOT NULL DEFAULT '0',
    locked_balance TEXT NOT NULL DEFAULT '0',
    percent_human INTEGER NOT NULL DEFAULT 0,
    joined_day INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    protection_window_end INTEGER,
    created_at INTEGER NOT NULL,
    -- Phase 69: dead-man-switch inheritance.
    --   last_activity_at: unix sec of the owner's last outbound action.
    --     NULL until the first such action. Drives the dead-man-switch.
    --   inheritance: JSON config or NULL when not configured. Shape:
    --     {beneficiaries:[id,...], threshold:n, deadManSwitchDays:d,
    --      configuredAt:ts}
    last_activity_at INTEGER,
    inheritance TEXT,
    is_escrowed INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    "from" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    amount TEXT NOT NULL,
    fee TEXT NOT NULL,
    net_amount TEXT NOT NULL,
    point_type TEXT NOT NULL CHECK(point_type IN ('active', 'supportive', 'ambient', 'earned')),
    is_in_person INTEGER NOT NULL DEFAULT 0,
    -- WP v2: sender attests the recipient is human. Each tag feeds the
    -- decay-offset engine weighted by the sender's percentHuman.
    recipient_is_human INTEGER NOT NULL DEFAULT 0,
    -- Receiver's countersignature on isInPerson transactions. NULL for
    -- normal (non-in-person) transactions. NOT NULL would break existing
    -- rows from before schema v8.
    receiver_signature TEXT,
    memo TEXT NOT NULL DEFAULT '',
    signature TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    block_number INTEGER,
    -- Has this transaction's effect on balances been applied? (schema v14)
    --
    -- Under receipt-time execution (the historical default) every accepted
    -- transaction moves balances the moment the API or gossip sees it, so
    -- every row is applied=1 and this column is inert.
    --
    -- Under commit-time execution the row is written applied=0 and no balance
    -- moves until the block carrying it commits. That is what makes state a
    -- function of the chain rather than of message arrival order — see
    -- AE_EXECUTION_MODE in node/config.ts for why that matters.
    applied INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY ("from") REFERENCES accounts(id),
    FOREIGN KEY ("to") REFERENCES accounts(id)
  );

  CREATE TABLE IF NOT EXISTS transaction_log (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    change_type TEXT NOT NULL,
    point_type TEXT NOT NULL,
    amount TEXT NOT NULL,
    balance_before TEXT NOT NULL,
    balance_after TEXT NOT NULL,
    reference_id TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(id)
  );

  CREATE TABLE IF NOT EXISTS fee_pool (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    total_accumulated TEXT NOT NULL DEFAULT '0',
    total_distributed TEXT NOT NULL DEFAULT '0',
    current_balance TEXT NOT NULL DEFAULT '0'
  );

  CREATE TABLE IF NOT EXISTS blocks (
    number INTEGER PRIMARY KEY,
    day INTEGER NOT NULL,
    timestamp INTEGER NOT NULL,
    previous_hash TEXT NOT NULL,
    hash TEXT NOT NULL,
    merkle_root TEXT NOT NULL,
    transaction_count INTEGER NOT NULL,
    rebase_event TEXT,
    -- BFT commit certificate (JSON-encoded CommitCertificate). NULL for
    -- genesis. Populated for every BFT-committed block;
    -- ChainSync uses this to ship a parent cert in sync replies so a fresh
    -- BFT validator can catch up to the chain head with full cert
    -- verification on every block.
    commit_certificate TEXT,
    -- Snapshot of the validator set at this block height (JSON-encoded
    -- ValidatorInfo[]). NULL for genesis. Used to
    -- verify a historical cert against the validators-as-they-were-then,
    -- not the current set — critical once validators get slashed or
    -- deregister, since their old precommit signatures must still
    -- verify when syncing past blocks.
    validator_snapshot TEXT,
    -- Hash of the parent block's commit certificate, folded into THIS
    -- block's canonical hash via computeBlockHash. Defense-in-depth on
    -- finality: tampering with a stored cert (swapping signatures,
    -- altering height/round, dropping a vote) changes computeCertHash
    -- and breaks every descendant block's hash. NULL for genesis,
    -- and block 1.
    prev_commit_cert_hash TEXT,
    -- Validator-set changes carried by THIS block (Session 51). JSON-
    -- encoded ValidatorChange[]. NULL when no changes rode the block,
    -- which is the steady state — non-null only on the rare blocks
    -- that include register/deregister activity. Persisted so a node
    -- syncing past blocks can re-apply the changes and arrive at the
    -- correct CURRENT validator set.
    validator_changes TEXT,
    -- Accounts that joined the ledger in THIS block (schema v13). JSON-
    -- encoded AccountRegistration[]. NULL when none rode the block.
    --
    -- The only way an account comes to exist on a running network: a node
    -- syncing months later replays these like any other state change
    -- (core/account-registration.ts).
    account_registrations TEXT,
    -- This node's state root as it stood AFTER this block was applied
    -- (schema v16; core/state-root.ts), written inside the block's own apply
    -- transaction. Queryable, so two operators can compare a height, and the
    -- anchor snapshots and continuation files are checked against.
    --
    -- The NEXT block carries this same value as its parent_state_root, which
    -- is folded into that block's hash and enforced (schema v27), so for every
    -- block but the head this value is fixed by the chain.
    state_root TEXT,
    -- Signed vouch operations carried by THIS block (schema v17). JSON-encoded
    -- VouchOperation[]. NULL when none rode the block, which is the steady
    -- state. Persisted so a node syncing past blocks re-applies them like any
    -- other on-chain state change. Folded into the block hash the same way
    -- validator_changes and account_registrations are.
    vouch_operations TEXT,
    -- Signed miner operations carried by THIS block (schema v18). JSON-encoded
    -- MinerOperation[]. NULL when none rode the block. Folded into the block hash
    -- like the lanes above.
    miner_operations TEXT,
    -- Signed verification-panel operations carried by THIS block (schema v19).
    -- JSON-encoded PanelOperation[] (panel_create + panel_score). NULL when none
    -- rode the block. Folded into the block hash like the lanes above. Panel
    -- completion (median → percentHuman) is the last percentHuman writer, so
    -- this lane is what makes percentHuman a pure function of the chain.
    panel_operations TEXT,
    -- Signed tagging operations carried by THIS block (schema v20). JSON-encoded
    -- TaggingOperation[] (product_register, space_register, supportive_tag_submit,
    -- ambient_tag_submit). NULL when none rode the block. Folded into the block
    -- hash like the lanes above. These carry the products/spaces/tag rows that
    -- day-boundary finalization reads, so this lane is what stops finalization
    -- from forking across nodes.
    tagging_operations TEXT,
    -- Double-sign evidence carried by THIS block (schema v25). JSON-encoded
    -- EquivocationEvidence[]: two conflicting signed votes from one validator.
    -- Applying it slashes and removes that validator on every node. NULL when
    -- none. Folded into the block hash like the lanes above.
    evidence TEXT,
    -- Approved protocol-param changes carried by THIS block (schema v25).
    -- JSON-encoded ParamChange[]. Applied last in the block. NULL when none.
    -- Folded into the block hash like the lanes above.
    param_changes TEXT,
    -- State root after the PARENT block applied (schema v27). Folded into this
    -- block's hash; validators vote NIL and syncing nodes refuse the block
    -- when it differs from their own (core/state-root.ts). NULL on genesis.
    parent_state_root TEXT,
    -- Signed court operations carried by THIS block (schema v30). JSON-encoded
    -- CourtOperation[] (court/court-operation.ts). NULL when none. Folded into
    -- the block hash, appended after the state root.
    court_operations TEXT,
    -- The validator that proposed THIS block, the round it first proposed it
    -- in, and its ECVRF proof over the parent's seed (schema v34,
    -- core/consensus/block-vrf.ts); a block first proposed after round 0 also
    -- carries its parent's seed. All folded into the block hash. The block's
    -- seed (the proof's output for round 0, else a neutral seed derived from
    -- parent_seed) picks the next proposer and seeds jury draws. NULL on
    -- genesis.
    proposer_id TEXT,
    vrf_proof TEXT,
    proposer_round INTEGER,
    parent_seed TEXT,
    -- Standing orders set, changed or stopped by THIS block (schema v36). JSON-
    -- encoded StandingOperation[] (core/standing-order.ts). NULL when none.
    standing_operations TEXT,
    -- The rules THIS block switches the chain to (schema v37,
    -- core/rules-upgrade.ts), folded into its hash. NULL on almost every block.
    rules_upgrade TEXT,
    -- Proof-of-human operations (schema v38, human/operations.ts): flags,
    -- meetings, test cases, two-key proofs. JSON, NULL when none.
    human_operations TEXT
  );

  CREATE TABLE IF NOT EXISTS rebase_events (
    day INTEGER PRIMARY KEY,
    participant_count INTEGER NOT NULL,
    pre_rebase_total TEXT NOT NULL,
    target_total TEXT NOT NULL,
    rebase_multiplier REAL NOT NULL,
    post_rebase_total TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS day_cycle_state (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    current_day INTEGER NOT NULL DEFAULT 1,
    cycle_phase TEXT NOT NULL DEFAULT 'idle',
    phase_started_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS protocol_params (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT,
    signature TEXT
  );

  CREATE TABLE IF NOT EXISTS protocol_param_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT,
    signature TEXT,
    -- Schema v25. Set for a change that rode a block (param-change.ts): the
    -- block that carried it and the proposal id, which may apply only once.
    -- NULL for a local write (tests, tools).
    block_number INTEGER,
    proposal_id TEXT
  );

  -- Approved param changes waiting for a block this node proposes (schema v25).
  -- Node-local queue, same lifecycle as pending_validator_changes.
  CREATE TABLE IF NOT EXISTS pending_param_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proposal_id TEXT NOT NULL UNIQUE,
    change_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- Double-sign evidence waiting for a block this node proposes (schema v25).
  -- Node-local queue. evidence_hash identifies the offense (one validator, one
  -- vote slot), so a second pair of votes for the same slot is not queued twice.
  CREATE TABLE IF NOT EXISTS pending_evidence (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    evidence_hash TEXT NOT NULL UNIQUE,
    height INTEGER NOT NULL,
    evidence_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- Double-sign evidence a committed block applied (schema v25). Chain state:
  -- written only while applying a block, so every node holds the same rows.
  -- The primary key is what stops one offense being punished twice.
  CREATE TABLE IF NOT EXISTS applied_evidence (
    evidence_hash TEXT PRIMARY KEY,
    validator_account_id TEXT NOT NULL,
    evidence_height INTEGER NOT NULL,
    block_number INTEGER NOT NULL
  );

  -- Validators that may not go on duty again until a block height (schema v25):
  -- caught double-signing. Being offline is not an offense and jails nobody
  -- (since schema v35). Chain state, written only while applying a block.
  CREATE TABLE IF NOT EXISTS validator_jail (
    account_id TEXT PRIMARY KEY,
    jailed_at_height INTEGER NOT NULL,
    jailed_until_height INTEGER NOT NULL,
    reason TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS verification_evidence (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    evidence_type_id TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    submitted_at INTEGER NOT NULL,
    reviewed_by TEXT,
    FOREIGN KEY (account_id) REFERENCES accounts(id)
  );

  CREATE TABLE IF NOT EXISTS verification_panels (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    median_score INTEGER,
    -- Completion threshold snapshotted at creation from chain state (schema
    -- v19): min(panel_size, active miner count). Fixed per panel so every node
    -- completes it at the same score. NULL on pre-v19 rows (node-local flow).
    target_reviews INTEGER,
    -- Block-timestamp deadline (schema v19), created_at + verification_deadline
    -- _hours. A score in a later block is skipped and the panel is marked
    -- 'expired' (schema v25). Status is pending, in_progress, complete,
    -- withdrawn (by the applicant) or expired.
    deadline INTEGER,
    -- What the applicant committed to (schema v25): a JSON array of the sha256
    -- of each evidence file, and the public API base URL of the node holding
    -- the files. The files themselves never ride the chain.
    evidence_hashes TEXT,
    evidence_host TEXT,
    FOREIGN KEY (account_id) REFERENCES accounts(id)
  );

  CREATE TABLE IF NOT EXISTS panel_reviews (
    id TEXT PRIMARY KEY,
    panel_id TEXT NOT NULL,
    miner_id TEXT NOT NULL,
    score INTEGER NOT NULL,
    evidence_hash_of_review TEXT NOT NULL,
    submitted_at INTEGER NOT NULL,
    FOREIGN KEY (panel_id) REFERENCES verification_panels(id)
  );

  CREATE TABLE IF NOT EXISTS vouches (
    id TEXT PRIMARY KEY,
    voucher_id TEXT NOT NULL,
    vouched_id TEXT NOT NULL,
    stake_amount TEXT NOT NULL,
    staked_percentage REAL NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    withdrawn_at INTEGER,
    FOREIGN KEY (voucher_id) REFERENCES accounts(id),
    FOREIGN KEY (vouched_id) REFERENCES accounts(id)
  );

  CREATE TABLE IF NOT EXISTS miners (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL UNIQUE,
    tier INTEGER NOT NULL DEFAULT 1,
    is_active INTEGER NOT NULL DEFAULT 1,
    registered_at INTEGER NOT NULL,
    deactivated_at INTEGER,
    -- Was this miner admitted under the bootstrap exemption? (schema v15)
    --
    -- registerMiner lets the first "mining.bootstrap_miner_count" miners join
    -- below the 50% percentHuman floor, because a new network cannot raise a
    -- score without a panel, run a panel without a miner, or have a miner
    -- without a score. Nothing recorded WHY a miner was admitted, so the tier
    -- evaluator could not tell "never cleared the floor, admitted deliberately"
    -- apart from "cleared it once and has since fallen below" — and those two
    -- deserve opposite treatment. It deactivated both, which silently undid the
    -- exemption registration had just granted.
    --
    -- Set to 1 only when the exemption was actually used. Cleared the first
    -- time the miner reaches 50, so the grace ends at real verification rather
    -- than lasting forever.
    bootstrap_admitted INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (account_id) REFERENCES accounts(id)
  );

  -- miner_heartbeats is no longer created (December 2026). Self-reported,
  -- node-local heartbeats fed an uptime rule for miner tiers, which are
  -- consensus state; tiers now come from chain state only. An older database
  -- may still hold the table. Nothing reads or writes it.

  CREATE TABLE IF NOT EXISTS miner_tier_changes (
    id TEXT PRIMARY KEY,
    miner_id TEXT NOT NULL,
    from_tier INTEGER NOT NULL,
    to_tier INTEGER NOT NULL,
    reason TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    FOREIGN KEY (miner_id) REFERENCES miners(id)
  );

  CREATE TABLE IF NOT EXISTS fee_distributions (
    block_number INTEGER PRIMARY KEY,
    total_fees TEXT NOT NULL,
    tier1_pool TEXT NOT NULL,
    tier2_pool TEXT NOT NULL,
    tier2_lottery TEXT NOT NULL,
    tier2_baseline TEXT NOT NULL,
    lottery_winner_id TEXT,
    tier1_miner_count INTEGER NOT NULL,
    tier2_miner_count INTEGER NOT NULL,
    per_tier1_miner TEXT NOT NULL,
    per_tier2_miner_baseline TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS miner_verification_assignments (
    id TEXT PRIMARY KEY,
    miner_id TEXT NOT NULL,
    panel_id TEXT NOT NULL,
    assigned_at INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    completed INTEGER NOT NULL DEFAULT 0,
    missed INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (miner_id) REFERENCES miners(id)
  );

  CREATE TABLE IF NOT EXISTS miner_jury_service (
    id TEXT PRIMARY KEY,
    miner_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    called_at INTEGER NOT NULL,
    voted INTEGER NOT NULL DEFAULT 0,
    vote_matched_verdict INTEGER,
    FOREIGN KEY (miner_id) REFERENCES miners(id)
  );

  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    manufacturer_id TEXT,
    created_by TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS spaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    parent_id TEXT,
    entity_id TEXT,
    collection_rate REAL NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS supportive_tags (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    day INTEGER NOT NULL,
    product_id TEXT NOT NULL,
    minutes_used INTEGER NOT NULL,
    points_allocated TEXT NOT NULL DEFAULT '0',
    status TEXT NOT NULL DEFAULT 'active',
    FOREIGN KEY (account_id) REFERENCES accounts(id),
    FOREIGN KEY (product_id) REFERENCES products(id)
  );

  CREATE TABLE IF NOT EXISTS ambient_tags (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    day INTEGER NOT NULL,
    space_id TEXT NOT NULL,
    minutes_occupied INTEGER NOT NULL,
    points_allocated TEXT NOT NULL DEFAULT '0',
    status TEXT NOT NULL DEFAULT 'active',
    FOREIGN KEY (account_id) REFERENCES accounts(id),
    FOREIGN KEY (space_id) REFERENCES spaces(id)
  );

  CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    contact_account_id TEXT NOT NULL,
    nickname TEXT NOT NULL DEFAULT '',
    is_favorite INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (owner_id) REFERENCES accounts(id),
    FOREIGN KEY (contact_account_id) REFERENCES accounts(id),
    UNIQUE(owner_id, contact_account_id)
  );

  CREATE TABLE IF NOT EXISTS recurring_transfers (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    amount TEXT NOT NULL,
    point_type TEXT NOT NULL DEFAULT 'active',
    schedule TEXT NOT NULL DEFAULT 'daily',
    is_active INTEGER NOT NULL DEFAULT 1,
    last_executed_day INTEGER,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (from_id) REFERENCES accounts(id),
    FOREIGN KEY (to_id) REFERENCES accounts(id)
  );

  CREATE TABLE IF NOT EXISTS vouch_requests (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    message TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    responded_at INTEGER,
    FOREIGN KEY (from_id) REFERENCES accounts(id),
    FOREIGN KEY (to_id) REFERENCES accounts(id)
  );
${PANEL_CALL_MESSAGES}
${REQUEST_NONCES_TABLE}
  -- WP v2: human-tag credits. When a sender marks recipientIsHuman=true
  -- on a transaction, we snapshot the tagger's percentHuman and compute
  -- the credit (2.5 * tagger_ph / 100). The decay engine sums credits
  -- in the window instead of counting in-person transactions.
  CREATE TABLE IF NOT EXISTS human_tags (
    id TEXT PRIMARY KEY,
    recipient_id TEXT NOT NULL,
    tagger_id TEXT NOT NULL,
    tagger_percent_human INTEGER NOT NULL,
    credit REAL NOT NULL,
    transaction_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (recipient_id) REFERENCES accounts(id),
    FOREIGN KEY (tagger_id) REFERENCES accounts(id),
    FOREIGN KEY (transaction_id) REFERENCES transactions(id)
  );

  -- Seats: which computer keeps the record for which person (schema v35,
  -- core/consensus/seats.ts).
  --
  -- A row means: this account's computer is enrolled. It takes no points. The
  -- validator set is the rows where is_active=1: the computers on duty that
  -- vote on blocks. The others are standing by (ready_height set) or off.
  --
  -- Why three keys per seat:
  --   account_id          : ML-DSA-65 account, signs transactions (existing column)
  --   node_public_key     : Ed25519 P2P-layer key, signs handshakes + gossip
  --                         (Session 8). Identifies them on the wire.
  --   vrf_public_key      : Ed25519 VRF key, used by the lottery / proposer
  --                         selection. Same construction as Ed25519VrfProvider.
  --
  -- registered_at    : block time it was enrolled (with these keys).
  -- deregistered_at  : block time it last stopped voting; NULL while voting or
  --                    if it never voted.
  -- seated_height    : the block that last made it a voter (0 for genesis). It
  --                    signs from the next block on.
  -- last_signed_height: the newest block whose certificate holds its signature
  --                    (its seated_height until then).
  -- duty_seq         : the newest on/off message applied; older ones are stale.
  -- ready_height     : standing by: the block of its last check-in. NULL while
  --                    voting or off.
  -- present_since    : the block it came on duty in this unbroken spell
  --                    (voting or standing by). NULL while off.
  -- leaving          : 1 = voting, and asked to go off. It leaves as soon as
  --                    the others can carry on without it.
  -- off_height       : the block it last went off duty (0: never).
  CREATE TABLE IF NOT EXISTS validators (
    account_id TEXT PRIMARY KEY,
    node_public_key TEXT NOT NULL UNIQUE,
    vrf_public_key TEXT NOT NULL UNIQUE,
    is_active INTEGER NOT NULL DEFAULT 0,
    registered_at INTEGER NOT NULL,
    deregistered_at INTEGER,
    seated_height INTEGER NOT NULL DEFAULT 0,
    last_signed_height INTEGER NOT NULL DEFAULT 0,
    duty_seq INTEGER NOT NULL DEFAULT 0,
    ready_height INTEGER,
    present_since INTEGER,
    leaving INTEGER NOT NULL DEFAULT 0,
    off_height INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (account_id) REFERENCES accounts(id)
  );

  -- Pending validator changes that haven't yet ridden a block.
  --
  -- Session 49: when a validator-change request lands (via API or
  -- direct enqueue), it goes here first. The BFT proposer drains the
  -- queue when building each candidate block, including the changes
  -- in the block payload. After the block commits on every node, the
  -- proposer's onValidatorChangesApplied callback removes the drained
  -- entries from this table.
  --
  -- The table is local-only — every operator has their own queue. A
  -- change submitted to operator A's API enters A's queue; only when
  -- A is the proposer does it land in a block. Other operators don't
  -- see the queue, but they DO see the change once the block lands
  -- (and they apply it via the block payload, no queue interaction).
  --
  -- The change_json field holds the full signed ValidatorChange
  -- (validator-change.ts): an enrollment, or a computer going on or off duty.
  -- source: 'local' (this node) or 'peer:<key>' (gossip, by the sender's
  -- authenticated key), for per-source shares of the queue.
  --
  -- Facts about the chain this database holds, written once.
  -- network_id: bound on first boot (core/network-id.ts bindNetworkId), so a
  -- restart without the genesis file cannot quietly switch networks.
  -- The timestamp of the last signed validator / miner change applied per
  -- account. A change applies only if it is newer, so an old signed change
  -- copied out of block data cannot be replayed (signed-op-sequence.ts).
  CREATE TABLE IF NOT EXISTS signed_op_sequence (
    lane TEXT NOT NULL,
    account_id TEXT NOT NULL,
    last_timestamp INTEGER NOT NULL,
    PRIMARY KEY (lane, account_id)
  );

  CREATE TABLE IF NOT EXISTS chain_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- The proposer roster in force from each epoch boundary (schema v34,
  -- core/consensus/proposer-roster.ts): the active validators and their
  -- proposer weights after that block, as JSON [[accountId, weight], ...].
  -- Proposers of an epoch are drawn from the roster of two epochs earlier.
  CREATE TABLE IF NOT EXISTS proposer_rosters (
    height INTEGER PRIMARY KEY,
    roster TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pending_validator_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    change_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'local'
  );

  -- Account registrations (from POST /accounts or gossip) awaiting inclusion
  -- in a block this node proposes (schema v13). Same shape and lifecycle as
  -- pending_validator_changes: only the proposer's own queue feeds a block,
  -- but every node applies the result from the block payload, so all nodes
  -- converge without anyone reading anyone else's queue.
  --
  -- source (schema v28): 'local' for one sent to this node's API, otherwise
  -- 'peer:<nodeId>' of the peer that gossiped it. The proposer drains local
  -- ones first and each peer may hold only a share of the queue, so one
  -- sender cannot crowd out everyone else's sign-ups.
  --
  -- pow_bits and gossiped_at (schema v31): how many leading zero bits the
  -- entry's proof of work really has, so the periodic re-check
  -- (account-registration.ts maintainAccountRegistrationQueue) drops entries
  -- a busier hour no longer accepts with one comparison (NULL on older rows:
  -- worked out then), and when this node last sent it to its peers, so the
  -- re-check sends the longest-silent survivors again.
  CREATE TABLE IF NOT EXISTS pending_account_registrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL UNIQUE,
    registration_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'local',
    pow_bits INTEGER,
    gossiped_at INTEGER
  );

  -- Signed vouch operations (create / withdraw) awaiting inclusion in a block
  -- this node proposes (schema v17). Same shape and lifecycle as
  -- pending_validator_changes: the proposer drains its own queue into a block,
  -- and every node applies the result from the block payload. Vouching moves
  -- consensus state (the voucher's locked balance, and on withdrawal the
  -- vouched account's percentHuman), so it must ride the chain rather than be
  -- applied node-locally, or the ledgers fork. See verification/vouch-operation.ts.
  CREATE TABLE IF NOT EXISTS pending_vouch_operations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    voucher_id TEXT NOT NULL,
    op_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- Signed miner register/deregister operations awaiting inclusion in a block
  -- this node proposes (schema v18). Same shape and lifecycle as
  -- pending_vouch_operations. Who is a miner is consensus state (fee split, fee
  -- lottery, panel assignment), so it must ride the chain rather than be applied
  -- node-locally. See mining/miner-operation.ts.
  CREATE TABLE IF NOT EXISTS pending_miner_operations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    op_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- Signed verification-panel operations (panel_create / panel_score) awaiting
  -- inclusion in a block this node proposes (schema v19). Same shape and
  -- lifecycle as pending_miner_operations. Panel completion writes percentHuman
  -- (the median of the scores), the last percentHuman writer that ran
  -- node-locally, so it must ride the chain or the ledgers fork. See
  -- verification/panel-operation.ts.
  --
  -- panel_id (schema v28): the panel the op creates, scores or withdraws, so
  -- evidence cleanup can tell a request still waiting for a block from one
  -- that will never land. op_key: sha256 of the signature, so the same op
  -- gossiped twice is queued once.
  --
  -- op_type and source (schema v31): each op type has its own share of the
  -- queue (a flood of requests cannot crowd out miners' scores), and source is
  -- 'local' for this node's API or 'peer:<public key>' for gossip, so each peer
  -- gets a bounded share of the requests and this node's own users go first.
  CREATE TABLE IF NOT EXISTS pending_panel_operations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    op_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    panel_id TEXT,
    op_key TEXT,
    op_type TEXT,
    source TEXT NOT NULL DEFAULT 'local'
  );

  -- Evidence hashes of every panel that completed with a score above zero
  -- (schema v28), written by completePanel in the block apply step. The
  -- duplicate-file rule (a file that verified one person cannot verify
  -- another) is one indexed lookup here instead of a json scan of every panel.
  -- Derived from verification_panels, identically on every node.
  CREATE TABLE IF NOT EXISTS used_evidence_hashes (
    hash TEXT NOT NULL,
    panel_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    PRIMARY KEY (hash, panel_id)
  );

  -- Signed tagging operations (product/space register, supportive/ambient tag
  -- submit) awaiting inclusion in a block this node proposes (schema v20). Same
  -- shape and lifecycle as pending_panel_operations. The products/spaces/tag
  -- rows these carry are read by day-boundary finalization, so they must ride
  -- the chain rather than be written node-locally. See tagging/tagging-operation.ts.
  CREATE TABLE IF NOT EXISTS pending_tagging_operations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    op_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`;

const INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_transactions_from ON transactions("from");
  CREATE INDEX IF NOT EXISTS idx_transactions_to ON transactions("to");
  CREATE INDEX IF NOT EXISTS idx_transactions_block ON transactions(block_number);
  CREATE INDEX IF NOT EXISTS idx_transaction_log_account ON transaction_log(account_id);
  CREATE INDEX IF NOT EXISTS idx_transaction_log_type ON transaction_log(change_type);
  CREATE INDEX IF NOT EXISTS idx_blocks_day ON blocks(day);
  CREATE INDEX IF NOT EXISTS idx_evidence_account ON verification_evidence(account_id);
  CREATE INDEX IF NOT EXISTS idx_panels_account ON verification_panels(account_id);
  CREATE INDEX IF NOT EXISTS idx_panels_status ON verification_panels(status);
  CREATE INDEX IF NOT EXISTS idx_vouches_vouched ON vouches(vouched_id);
  CREATE INDEX IF NOT EXISTS idx_vouches_voucher ON vouches(voucher_id);
  CREATE INDEX IF NOT EXISTS idx_vouches_active ON vouches(is_active);
  CREATE INDEX IF NOT EXISTS idx_miners_active ON miners(is_active);
  CREATE INDEX IF NOT EXISTS idx_miners_tier ON miners(tier);
  CREATE INDEX IF NOT EXISTS idx_miner_assignments ON miner_verification_assignments(miner_id);
  CREATE INDEX IF NOT EXISTS idx_products_manufacturer ON products(manufacturer_id);
  CREATE INDEX IF NOT EXISTS idx_spaces_parent ON spaces(parent_id);
  CREATE INDEX IF NOT EXISTS idx_supportive_tags_account_day ON supportive_tags(account_id, day);
  CREATE INDEX IF NOT EXISTS idx_ambient_tags_account_day ON ambient_tags(account_id, day);
  CREATE INDEX IF NOT EXISTS idx_contacts_owner ON contacts(owner_id);
  CREATE INDEX IF NOT EXISTS idx_contacts_favorite ON contacts(owner_id, is_favorite);
  CREATE INDEX IF NOT EXISTS idx_recurring_from ON recurring_transfers(from_id);
  CREATE INDEX IF NOT EXISTS idx_vouch_requests_to ON vouch_requests(to_id);
  CREATE INDEX IF NOT EXISTS idx_human_tags_recipient ON human_tags(recipient_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_validators_active ON validators(is_active);
  CREATE INDEX IF NOT EXISTS idx_pending_changes_created ON pending_validator_changes(created_at);
  CREATE INDEX IF NOT EXISTS idx_pending_vouch_ops_created ON pending_vouch_operations(created_at);
  CREATE INDEX IF NOT EXISTS idx_pending_miner_ops_created ON pending_miner_operations(created_at);
  CREATE INDEX IF NOT EXISTS idx_pending_panel_ops_created ON pending_panel_operations(created_at);
  CREATE INDEX IF NOT EXISTS idx_pending_tagging_ops_created ON pending_tagging_operations(created_at);
  CREATE INDEX IF NOT EXISTS idx_pending_account_regs_created ON pending_account_registrations(created_at);
`;

export function initializeSchema(db: DatabaseSync): void {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'")
    .all() as Array<{ name: string }>;

  // The version row, if the table exists at all. Read as possibly-undefined:
  // a table that exists does NOT guarantee a row in it.
  const current =
    rows.length === 0
      ? undefined
      : (db.prepare('SELECT version FROM schema_version').get() as
          | { version: number }
          | undefined);

  if (current === undefined) {
    // Either a genuinely fresh database, or a half-initialised one where the
    // tables exist but the version row does not.
    //
    // That second state is reachable: the init below creates every table and
    // only then inserts the version, so a process that dies in between leaves
    // exactly this. It used to crash on `undefined.version` with a TypeError
    // pointing into schema.ts, which tells an operator nothing about what is
    // wrong or how to fix it — and it recurs on every subsequent start, so the
    // node is permanently unbootable until someone deletes the file.
    //
    // Distinguish the two cases before assuming it is safe to stamp the
    // current version. A database carrying real data with no version row is
    // NOT something to guess at: claiming SCHEMA_VERSION would skip every
    // migration and silently leave the schema behind the code.
    if (rows.length > 0 && hasUserData(db)) {
      throw new Error(
        'Database has tables and data but no schema_version row, so its schema ' +
          'version cannot be determined. Migrating blind would skip migrations ' +
          'and corrupt the schema. This usually means the file was edited or ' +
          'restored by hand. Restore a known-good backup, or start from a fresh ' +
          'database if there is nothing worth keeping.',
      );
    }

    // Atomic: a crash partway through leaves no tables at all rather than the
    // half-initialised state described above, so a retry takes the clean path.
    db.exec('BEGIN');
    try {
      db.exec(TABLES);
      db.exec(INDEXES);
      db.exec(V26_INDEXES);
      db.exec(V28_INDEXES);
      db.exec(V31_INDEXES);
      db.exec(V35_INDEXES);
      db.exec(COURT_TABLES);
      db.exec(STANDING_TABLES);
      db.exec(UPGRADE_TABLES);
      db.exec(HUMAN_TABLES);
      db.exec(PEOPLE_TABLES);
      // DELETE first so a retry after a partial init cannot leave two rows.
      db.prepare('DELETE FROM schema_version').run();
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION);
      db.prepare(
        "INSERT OR IGNORE INTO fee_pool (id, total_accumulated, total_distributed, current_balance) VALUES (1, '0', '0', '0')"
      ).run();
      // phase_started_at is consensus state (core/state-root.ts), so never this
      // computer's clock: 0 until genesis stamps the genesis timestamp, then
      // block timestamps from there on.
      db.prepare(
        "INSERT OR IGNORE INTO day_cycle_state (id, current_day, cycle_phase, phase_started_at) VALUES (1, 1, 'idle', 0)"
      ).run();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return;
  }

  if (current.version < SCHEMA_VERSION) {
    // The add chain (schema v39, docs/add-chain-plan.md) starts a new network:
    // its rules hold from the first block, so a database that already carries
    // a chain from before it cannot carry on under this code.
    if (current.version < 39 && hasUserData(db)) {
      throw new Error(
        'This database holds a network from before the add chain (January 2027), such as ae-family-2. That network ' +
          'has ended and this version of the node cannot run it. Start the new network instead (docs/start-a-network.md), ' +
          'or run the older code for this database.',
      );
    }
    runMigrations(db, current.version, SCHEMA_VERSION);
    db.prepare('UPDATE schema_version SET version = ?').run(SCHEMA_VERSION);
  }
  assertHumanTables(db);
}

/**
 * Does this database hold anything an operator would miss?
 *
 * Used only to tell "half-initialised, safe to set up" apart from "real data
 * with a missing version row, do not touch". Checks accounts and blocks
 * because either being non-empty means the node has real history.
 */
function hasUserData(db: DatabaseSync): boolean {
  for (const table of ['accounts', 'blocks']) {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(table);
    if (!exists) continue;
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
    if (row.c > 0) return true;
  }
  return false;
}

function runMigrations(db: DatabaseSync, from: number, _to: number): void {
  if (from < 2) {
    db.exec(TABLES);
    db.exec(INDEXES);
  }
  if (from < 3) {
    // Add contacts, recurring transfers, vouch requests
    db.exec(TABLES); // CREATE IF NOT EXISTS is safe to re-run
    db.exec(INDEXES);
  }
  if (from < 4) {
    // Add blocks.prev_commit_cert_hash for cert-in-block-hash promotion.
    // ALTER TABLE ADD COLUMN is the only safe way to add a column to an
    // existing blocks table; CREATE TABLE IF NOT EXISTS won't run.
    // Existing rows get NULL, which is the correct historical value
    // (those blocks were hashed without a cert hash, and null produces
    // the same hash as the legacy 5-arg form via empty-string concat).
    const cols = db
      .prepare("PRAGMA table_info(blocks)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'prev_commit_cert_hash')) {
      db.exec('ALTER TABLE blocks ADD COLUMN prev_commit_cert_hash TEXT');
    }
  }
  if (from < 5) {
    // Session 49: pending_validator_changes table. CREATE TABLE IF NOT
    // EXISTS in TABLES is idempotent so re-execing TABLES + INDEXES is
    // safe — the new table appears, existing tables are untouched.
    db.exec(TABLES);
    db.exec(INDEXES);
  }
  if (from < 6) {
    // Session 51: blocks.validator_changes column. ALTER TABLE for
    // existing block rows; new rows get NULL when no changes ride
    // the block. NULL stored vs. empty list is intentional — most
    // blocks will not carry any validator changes at all.
    const cols = db
      .prepare("PRAGMA table_info(blocks)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'validator_changes')) {
      db.exec('ALTER TABLE blocks ADD COLUMN validator_changes TEXT');
    }
  }
  if (from < 7) {
    // court_arguments table: append-only log of text submissions by the
    // challenger or defendant on a court case. We CREATE the new table
    // explicitly here rather than re-exec'ing the full TABLES string, which
    // observed-flakily fails to add the trailing new table on some upgrade
    // paths through node:sqlite's multi-statement parser.
    db.exec(`
      CREATE TABLE IF NOT EXISTS court_arguments (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL,
        submitter_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        attachment_hash TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES court_cases(id)
      );
      CREATE INDEX IF NOT EXISTS idx_court_arguments_case ON court_arguments(case_id, created_at);
    `);
  }
  if (from < 8) {
    // transactions.receiver_signature column. The whitepaper requires both
    // parties to dual-sign an in-person tx (sender + receiver). Pre-v8 rows
    // had only the sender's sig, so we ALTER instead of recreate. New rows
    // populate this when isInPerson=true; non-in-person rows leave it NULL.
    const cols = db
      .prepare("PRAGMA table_info(transactions)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'receiver_signature')) {
      db.exec('ALTER TABLE transactions ADD COLUMN receiver_signature TEXT');
    }
  }
  if (from < 9) {
    // accounts.last_activity_at + accounts.inheritance columns. Adds
    // dead-man-switch inheritance support per whitepaper §10. Existing
    // rows get NULL for both, matching the no-inheritance-configured
    // default; the dead-man-switch can't fire on a NULL config.
    const cols = db
      .prepare("PRAGMA table_info(accounts)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'last_activity_at')) {
      db.exec('ALTER TABLE accounts ADD COLUMN last_activity_at INTEGER');
    }
    if (!cols.some((c) => c.name === 'inheritance')) {
      db.exec('ALTER TABLE accounts ADD COLUMN inheritance TEXT');
    }
  }
  if (from < 10) {
    // WP v2: recipientIsHuman tag on transactions + human_tags table.
    const txCols = db
      .prepare("PRAGMA table_info(transactions)")
      .all() as Array<{ name: string }>;
    if (!txCols.some((c) => c.name === 'recipient_is_human')) {
      db.exec('ALTER TABLE transactions ADD COLUMN recipient_is_human INTEGER NOT NULL DEFAULT 0');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS human_tags (
        id TEXT PRIMARY KEY,
        recipient_id TEXT NOT NULL,
        tagger_id TEXT NOT NULL,
        tagger_percent_human INTEGER NOT NULL,
        credit REAL NOT NULL,
        transaction_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (recipient_id) REFERENCES accounts(id),
        FOREIGN KEY (tagger_id) REFERENCES accounts(id),
        FOREIGN KEY (transaction_id) REFERENCES transactions(id)
      );
      CREATE INDEX IF NOT EXISTS idx_human_tags_recipient ON human_tags(recipient_id, created_at);
    `);
  }
  if (from < 11) {
    // WP v2 court escrow: freeze defendant's earned outbound transfers
    // while a challenge is pending. The column defaults to 0 (not escrowed).
    const cols = db
      .prepare("PRAGMA table_info(accounts)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'is_escrowed')) {
      db.exec('ALTER TABLE accounts ADD COLUMN is_escrowed INTEGER NOT NULL DEFAULT 0');
    }
  }
  if (from < 12) {
    // WP §9.3 duplicate-account cases: the counterpart is the earlier
    // (surviving) account the defendant duplicates. NULL for not_human cases.
    const cols = db
      .prepare("PRAGMA table_info(court_cases)")
      .all() as Array<{ name: string }>;
    // Empty when the table never existed here (the v27 court renamed it).
    if (cols.length > 0 && !cols.some((c) => c.name === 'counterpart_id')) {
      db.exec('ALTER TABLE court_cases ADD COLUMN counterpart_id TEXT');
    }
  }
  if (from < 13) {
    // On-chain account registrations. Two parts: a column on blocks holding
    // the accounts that joined in that block, and the proposer's pending
    // queue feeding it.
    //
    // Existing block rows get NULL, which is the correct historical value —
    // those blocks were hashed without a registrations hash, and null
    // produces the same digest as the previous form via empty-string concat,
    // so every already-committed block still verifies unchanged.
    const cols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'account_registrations')) {
      db.exec('ALTER TABLE blocks ADD COLUMN account_registrations TEXT');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_account_registrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL UNIQUE,
        registration_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_account_regs_created
        ON pending_account_registrations(created_at);
    `);
  }
  if (from < 21) {
    db.exec(PANEL_CALL_MESSAGES);
  }
  if (from < 20) {
    // Tagging operations lane (audit #16): a pending queue + a per-block column.
    // Carries product/space registrations and supportive/ambient tag submits, so
    // the rows day-boundary finalization reads stop being node-local. Additive;
    // existing blocks get NULL (they carried no tagging ops).
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'tagging_operations')) {
      db.exec('ALTER TABLE blocks ADD COLUMN tagging_operations TEXT');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_tagging_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        op_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_tagging_ops_created
        ON pending_tagging_operations(created_at);
    `);
  }
  if (from < 19) {
    // Panel operations lane (the last node-local percentHuman writer): a pending
    // queue + a per-block column, plus two columns on verification_panels
    // (target_reviews snapshot + deadline). Additive; existing blocks and panel
    // rows get NULL, which is correct — they predate the chain-ordered flow.
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'panel_operations')) {
      db.exec('ALTER TABLE blocks ADD COLUMN panel_operations TEXT');
    }
    const panelCols = db
      .prepare('PRAGMA table_info(verification_panels)')
      .all() as Array<{ name: string }>;
    if (!panelCols.some((c) => c.name === 'target_reviews')) {
      db.exec('ALTER TABLE verification_panels ADD COLUMN target_reviews INTEGER');
    }
    if (!panelCols.some((c) => c.name === 'deadline')) {
      db.exec('ALTER TABLE verification_panels ADD COLUMN deadline INTEGER');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_panel_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        op_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_panel_ops_created
        ON pending_panel_operations(created_at);
    `);
  }
  if (from < 18) {
    // Miner operations lane (audit #5/#6/#7): a pending queue + a per-block
    // column. Additive; existing blocks get NULL.
    const cols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'miner_operations')) {
      db.exec('ALTER TABLE blocks ADD COLUMN miner_operations TEXT');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_miner_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        op_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_miner_ops_created
        ON pending_miner_operations(created_at);
    `);
  }
  if (from < 17) {
    // Vouch operations lane (audit #4/#16): a pending queue + a per-block
    // column. Additive; existing blocks get NULL (they carried no vouch ops).
    const cols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'vouch_operations')) {
      db.exec('ALTER TABLE blocks ADD COLUMN vouch_operations TEXT');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_vouch_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        voucher_id TEXT NOT NULL,
        op_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_vouch_ops_created
        ON pending_vouch_operations(created_at);
    `);
  }
  if (from < 16) {
    // blocks.state_root. Existing rows get NULL, which is correct: those blocks
    // were committed before the root was recorded, and it cannot be
    // reconstructed after the fact without replaying the whole chain.
    const cols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'state_root')) {
      db.exec('ALTER TABLE blocks ADD COLUMN state_root TEXT');
    }
  }
  if (from < 15) {
    // miners.bootstrap_admitted. Existing rows default to 0, which is the safe
    // reading: they are treated as ordinary miners and the percentHuman floor
    // applies to them normally. A miner genuinely admitted under the exemption
    // before this column existed will be deactivated once and can re-register,
    // which is preferable to blanket-exempting every historical miner.
    const cols = db.prepare('PRAGMA table_info(miners)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'bootstrap_admitted')) {
      db.exec('ALTER TABLE miners ADD COLUMN bootstrap_admitted INTEGER NOT NULL DEFAULT 0');
    }
  }
  if (from < 14) {
    // transactions.applied, for commit-time execution.
    //
    // DEFAULT 1 is the correct historical value: every existing row was
    // applied to balances the moment it was accepted, because receipt-time
    // execution was the only mode. Defaulting to 0 would make the node think
    // the entire chain's history was unapplied and re-apply it on the next
    // block, doubling every balance.
    const cols = db.prepare('PRAGMA table_info(transactions)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'applied')) {
      db.exec('ALTER TABLE transactions ADD COLUMN applied INTEGER NOT NULL DEFAULT 1');
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_transactions_pending ON transactions(applied, "from")',
    );
  }
  // Last on purpose: court_arguments is created by the v7 block above, so on a
  // very old database the columns can only be added after it exists.
  if (from < 22) {
    // court_arguments.attachments + offers: files (name + SHA-256) and "open to
    // a live call / can meet in person" on a case post. Existing rows get NULL.
    const cols = db.prepare('PRAGMA table_info(court_arguments)').all() as Array<{ name: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === 'attachments')) {
      db.exec('ALTER TABLE court_arguments ADD COLUMN attachments TEXT');
    }
    if (cols.length > 0 && !cols.some((c) => c.name === 'offers')) {
      db.exec('ALTER TABLE court_arguments ADD COLUMN offers TEXT');
    }
  }
  if (from < 23) {
    // chain_meta: the bound network id (and validator_liveness, gone again
    // since v35). CREATE IF NOT EXISTS, so re-running TABLES adds it.
    db.exec(TABLES);
  }
  if (from < 24) {
    // request_nonces: signed-request nonces kept on disk across restarts.
    // TABLES (all CREATE IF NOT EXISTS) is re-run too: signed_op_sequence and
    // chain_meta were added to it while the version stayed at 23, so a v23
    // database made in that window lacks them. The heartbeat and
    // smart-contract tables are no longer created; an old database keeps
    // them, empty and unread.
    db.exec(TABLES);
    db.exec(REQUEST_NONCES_TABLE);
  }
  if (from < 25) {
    // The commitment a panel carries on chain: the files' sha256 list and
    // their host URL. Existing panel rows get NULL, which reads as "no files
    // shared". (v25 also made an evidence_files table here; v28 moved the
    // files to their own database and drops it.)
    const panelCols = db.prepare('PRAGMA table_info(verification_panels)').all() as Array<{ name: string }>;
    if (!panelCols.some((c) => c.name === 'evidence_hashes')) {
      db.exec('ALTER TABLE verification_panels ADD COLUMN evidence_hashes TEXT');
    }
    if (!panelCols.some((c) => c.name === 'evidence_host')) {
      db.exec('ALTER TABLE verification_panels ADD COLUMN evidence_host TEXT');
    }
  }
  if (from < 26) {
    // On-chain governance and validator punishment: two block lanes (evidence,
    // param_changes), the block and proposal a param change rode in, the two
    // node-local queues, applied evidence and the validator jail. Idempotent,
    // so it is safe whatever number this migration ends up with.
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'evidence')) db.exec('ALTER TABLE blocks ADD COLUMN evidence TEXT');
    if (!blockCols.some((c) => c.name === 'param_changes')) db.exec('ALTER TABLE blocks ADD COLUMN param_changes TEXT');
    const changeCols = db.prepare('PRAGMA table_info(protocol_param_changes)').all() as Array<{ name: string }>;
    if (!changeCols.some((c) => c.name === 'block_number')) {
      db.exec('ALTER TABLE protocol_param_changes ADD COLUMN block_number INTEGER');
    }
    if (!changeCols.some((c) => c.name === 'proposal_id')) {
      db.exec('ALTER TABLE protocol_param_changes ADD COLUMN proposal_id TEXT');
    }
    db.exec(TABLES);
    db.exec(V26_INDEXES);
  }
  if (from < 27) {
    // Added validator_unbonding, gone again since v35.
    db.exec(TABLES);
  }
  if (from < 28) {
    // Registration and panel lanes hardened, evidence files moved out:
    //   - pending_account_registrations.source (local first, per-peer share);
    //   - pending_panel_operations.panel_id and op_key (cleanup, dedupe);
    //   - used_evidence_hashes, backfilled from panels already complete;
    //   - evidence_files dropped: files live in their own database now, so an
    //     upload can never fill the file that holds consensus state. Drafts
    //     on an old database are lost; applicants upload again.
    const regCols = db.prepare('PRAGMA table_info(pending_account_registrations)').all() as Array<{ name: string }>;
    if (!regCols.some((c) => c.name === 'source')) {
      db.exec("ALTER TABLE pending_account_registrations ADD COLUMN source TEXT NOT NULL DEFAULT 'local'");
    }
    const panelOpCols = db.prepare('PRAGMA table_info(pending_panel_operations)').all() as Array<{ name: string }>;
    if (!panelOpCols.some((c) => c.name === 'panel_id')) {
      db.exec('ALTER TABLE pending_panel_operations ADD COLUMN panel_id TEXT');
    }
    if (!panelOpCols.some((c) => c.name === 'op_key')) {
      db.exec('ALTER TABLE pending_panel_operations ADD COLUMN op_key TEXT');
    }
    db.exec(TABLES);
    db.exec(
      `INSERT OR IGNORE INTO used_evidence_hashes (hash, panel_id, account_id)
       SELECT j.value, p.id, p.account_id
         FROM verification_panels p, json_each(p.evidence_hashes) j
        WHERE p.status = 'complete' AND p.median_score > 0 AND p.evidence_hashes IS NOT NULL`,
    );
    db.exec('DROP TABLE IF EXISTS evidence_files');
    db.exec(V28_INDEXES);
  }
  if (from < 29) {
    // Enforced state root: each block carries its parent's state root, folded
    // into its hash. Old rows keep NULL; a database with blocks from before
    // this rule is refused at boot anyway (CHAIN_RULES_VERSION).
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'parent_state_root')) {
      db.exec('ALTER TABLE blocks ADD COLUMN parent_state_root TEXT');
    }
  }
  if (from < 30) {
    // The court moves on chain (court/court-operation.ts). The node-local
    // court's tables are dropped, not migrated: CHAIN_RULES changed, so a fresh
    // genesis is required anyway. Blocks gain a lane.
    db.exec(`
      DROP TABLE IF EXISTS court_jury; DROP TABLE IF EXISTS court_arguments; DROP TABLE IF EXISTS court_cases;
      DROP TABLE IF EXISTS legacy_court_jury; DROP TABLE IF EXISTS legacy_court_arguments; DROP TABLE IF EXISTS legacy_court_cases;
    `);
    db.exec(TABLES);
    db.exec(INDEXES);
    db.exec(V26_INDEXES);
    db.exec(V28_INDEXES);
    db.exec(COURT_TABLES);
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'court_operations')) {
      db.exec('ALTER TABLE blocks ADD COLUMN court_operations TEXT');
    }
  }
  if (from < 31) {
    // Validator seats and the panel queue's shares:
    //   - validator stake columns, gone again since v35;
    //   - pending_panel_operations.op_type / source: a share of the queue per
    //     op type and per peer, this node's own users first;
    //   - pending_account_registrations.pow_bits / gossiped_at: the periodic
    //     queue re-check.
    // Existing rows: op_type read from the queued JSON, source 'local'.
    const addColumn = (table: string, column: string, ddl: string) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    addColumn('pending_account_registrations', 'pow_bits', 'pow_bits INTEGER');
    addColumn('pending_account_registrations', 'gossiped_at', 'gossiped_at INTEGER');
    addColumn('pending_panel_operations', 'op_type', 'op_type TEXT');
    addColumn('pending_panel_operations', 'source', "source TEXT NOT NULL DEFAULT 'local'");
    db.exec(
      "UPDATE pending_panel_operations SET op_type = json_extract(op_json, '$.type') WHERE op_type IS NULL AND json_valid(op_json)",
    );
    db.exec(V31_INDEXES);
  }
  if (from < 32) {
    // Court fixes (wave 4). The node-local court queue gains its source, a
    // content key, the signing time and the wire size; its rows are only
    // waiting operations, so it is rebuilt empty (senders resend what never
    // landed). New court consensus tables come from COURT_TABLES.
    db.exec('DROP TABLE IF EXISTS pending_court_operations');
    const argCols = db.prepare('PRAGMA table_info(court_arguments)').all() as Array<{ name: string }>;
    if (argCols.length > 0 && !argCols.some((c) => c.name === 'content_hash')) {
      db.exec("ALTER TABLE court_arguments ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''");
      const fill = db.prepare('UPDATE court_arguments SET content_hash = ? WHERE id = ?');
      for (const r of db.prepare('SELECT id, text, attachments, offers FROM court_arguments').all() as Array<{
        id: string;
        text: string;
        attachments: string | null;
        offers: string | null;
      }>) {
        fill.run(courtArgumentContentHash(r.text, r.attachments, r.offers), r.id);
      }
    }
    db.exec(COURT_TABLES);
  }
  if (from < 34) {
    // Court re-fix, from v32 (what main shipped). v33 was only ever on a
    // development branch; a v33 database is brought to the same shape here,
    // but one holding blocks is refused anyway by the chain rules check
    // (core/network-id.ts), so no v33 chain state is carried over. Each post's
    // length is stored (and hashed), so the per-party limit never reads the
    // text; new tables court_validator_removals and court_juror_escrow (from
    // COURT_TABLES) and proposer_rosters; blocks name their proposer, the
    // round it was first proposed in, its VRF proof and (after round 0) its
    // parent's seed; a seat can be short of its stake. A pool's members keep
    // their stakes in their escrow, so v33's court_jury_pool.stake goes. New
    // table court_score_history (from COURT_TABLES).
    const argCols = db.prepare('PRAGMA table_info(court_arguments)').all() as Array<{ name: string }>;
    if (argCols.length > 0 && !argCols.some((c) => c.name === 'text_chars')) {
      db.exec('ALTER TABLE court_arguments ADD COLUMN text_chars INTEGER NOT NULL DEFAULT 0');
      const fill = db.prepare('UPDATE court_arguments SET text_chars = ? WHERE id = ?');
      for (const r of db.prepare('SELECT id, text FROM court_arguments').all() as Array<{ id: string; text: string }>) {
        fill.run(r.text.length, r.id);
      }
    }
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'proposer_id')) db.exec('ALTER TABLE blocks ADD COLUMN proposer_id TEXT');
    if (!blockCols.some((c) => c.name === 'vrf_proof')) db.exec('ALTER TABLE blocks ADD COLUMN vrf_proof TEXT');
    if (!blockCols.some((c) => c.name === 'proposer_round')) db.exec('ALTER TABLE blocks ADD COLUMN proposer_round INTEGER');
    if (!blockCols.some((c) => c.name === 'parent_seed')) db.exec('ALTER TABLE blocks ADD COLUMN parent_seed TEXT');
    const jurorCols = db.prepare('PRAGMA table_info(court_jurors)').all() as Array<{ name: string }>;
    if (jurorCols.length > 0 && !jurorCols.some((c) => c.name === 'stake_short')) {
      db.exec('ALTER TABLE court_jurors ADD COLUMN stake_short INTEGER NOT NULL DEFAULT 0');
    }
    const poolCols = db.prepare('PRAGMA table_info(court_jury_pool)').all() as Array<{ name: string }>;
    if (poolCols.some((c) => c.name === 'stake')) db.exec('ALTER TABLE court_jury_pool DROP COLUMN stake');
    db.exec(COURT_TABLES);
    db.exec('CREATE TABLE IF NOT EXISTS proposer_rosters (height INTEGER PRIMARY KEY, roster TEXT NOT NULL)');
  }
  if (from < 35) {
    // Every miner's computer validates (core/consensus/seats.ts): a seat takes
    // no points, and goes on and off duty with its computer. The stake,
    // unbonding, liveness and court-removal records go. A database that holds
    // blocks is refused anyway by the chain rules check (core/network-id.ts),
    // so no stake is carried over.
    const cols = (table: string) =>
      new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    const seat = cols('validators');
    if (seat.has('bonded_height')) db.exec('ALTER TABLE validators RENAME COLUMN bonded_height TO seated_height');
    for (const c of ['stake', 'double_sign_slashed']) if (seat.has(c)) db.exec(`ALTER TABLE validators DROP COLUMN ${c}`);
    for (const ddl of [
      'seated_height INTEGER NOT NULL DEFAULT 0',
      'last_signed_height INTEGER NOT NULL DEFAULT 0',
      'duty_seq INTEGER NOT NULL DEFAULT 0',
      'ready_height INTEGER',
      'present_since INTEGER',
      'leaving INTEGER NOT NULL DEFAULT 0',
      'off_height INTEGER NOT NULL DEFAULT 0',
    ]) {
      if (!cols('validators').has(ddl.split(' ')[0])) db.exec(`ALTER TABLE validators ADD COLUMN ${ddl}`);
    }
    if (cols('applied_evidence').has('slashed_amount')) db.exec('ALTER TABLE applied_evidence DROP COLUMN slashed_amount');
    if (cols('applied_evidence').has('removed')) db.exec('ALTER TABLE applied_evidence DROP COLUMN removed');
    if (!cols('pending_validator_changes').has('source')) {
      db.exec("ALTER TABLE pending_validator_changes ADD COLUMN source TEXT NOT NULL DEFAULT 'local'");
    }
    db.exec('DELETE FROM pending_validator_changes');
    for (const t of ['validator_unbonding', 'validator_liveness', 'court_validator_removals']) db.exec(`DROP TABLE IF EXISTS ${t}`);
    db.exec(V35_INDEXES);
  }
  if (from < 36) {
    // Standing orders (core/standing-order.ts). Only adds: a running network
    // carries on with its history (core/network-id.ts carriesOn).
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'standing_operations')) db.exec('ALTER TABLE blocks ADD COLUMN standing_operations TEXT');
    db.exec(STANDING_TABLES);
  }
  if (from < 37) {
    // Rule changes on a running chain (core/rules-upgrade.ts). Only adds: a
    // running network carries on with its history (core/network-id.ts carriesOn).
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'rules_upgrade')) db.exec('ALTER TABLE blocks ADD COLUMN rules_upgrade TEXT');
    db.exec(UPGRADE_TABLES);
  }
  if (from < 38) {
    // Proof of human (human/tables.ts). Only adds, and every consensus table
    // counts once used, so a running network keeps its roots and history.
    const blockCols = db.prepare('PRAGMA table_info(blocks)').all() as Array<{ name: string }>;
    if (!blockCols.some((c) => c.name === 'human_operations')) db.exec('ALTER TABLE blocks ADD COLUMN human_operations TEXT');
    db.exec(HUMAN_TABLES);
  }
  if (from < 39) {
    // The add chain (people/tables.ts). Reached only by a database with no
    // chain in it yet (initializeSchema refuses one that has one).
    db.exec(PEOPLE_TABLES);
  }
}
