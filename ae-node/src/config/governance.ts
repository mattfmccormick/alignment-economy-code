// WP v2 Appendix A: Parameter governance classifications.
//
// Every tunable param falls into one of four classes:
//   Constitutional — fixed, defines what the AE is, not governable
//   Bounded        — governance sets value inside hardcoded floor/ceiling
//   Algorithmic    — set by formula, no vote
//   Open           — governable, low blast radius
//
// "Open" used to mean "any value at all". That let one approved change break a
// lane for good: a negative verification deadline made every new panel expire
// the moment it was created, and setting the verification policy to {} made
// every vouch throw and skip forever. So every governable param now has a
// range or a shape check, open ones included, and the code that reads a
// number clamps it into range (params.ts getNumberParam), so no stored value
// can make a lane throw.
//
// Two ranges per number:
//   low / high              what a live, on-chain change may set;
//   genesisLow / genesisHigh what a genesis file may start at (defaults to
//                            low / high). Wider on purpose for a few params, so
//                            a tiny test network can start with a panel of 1 or
//                            a short evidence window. Readers clamp to this
//                            wider range: every stored value is inside it.

import { DEFAULT_PARAMS } from './defaults.js';

export type ParamClass = 'constitutional' | 'bounded' | 'algorithmic' | 'open';

export interface ParamSpec {
  class: ParamClass;
  /** Lowest value a live on-chain change may set. */
  low?: number;
  /** Highest value a live on-chain change may set. */
  high?: number;
  /** Lowest value a genesis file may start at; defaults to `low`. */
  genesisLow?: number;
  /** Highest value a genesis file may start at; defaults to `high`. */
  genesisHigh?: number;
  /** The value must be a whole number. */
  integer?: boolean;
  /**
   * 'policy': the whole verification policy object, checked by verificationPolicyProblem.
   * 'accounts': a sorted list of account ids (accountListProblem). Default 'number'.
   */
  kind?: 'number' | 'policy' | 'accounts';
  /**
   * A setting added after networks were already running: the rules version it
   * starts with (core/rules-upgrade.ts). A genesis file need not list it, a
   * network's starting state never holds it (it reads as its default until a
   * change sets it), and no change may set it before the chain switches to
   * those rules. So a running network keeps its genesis file and its history.
   */
  since?: string;
  description: string;
}

/** Settings that start with the proof-of-human rules. Their keys need no row in an older genesis file. */
export const HUMAN_SINCE = '2026-12-23.1';

/** Settings that start with the add chain (docs/add-chain-plan.md). */
export const PEOPLE_SINCE = '2027-01-01.1';

export const PARAM_GOVERNANCE: Record<string, ParamSpec> = {

  // ── Verification Evidence Weights (Open: miner judgment) ──────────

  'verification.tier_a.gov_id':                   { class: 'open', low: 0, high: 100, description: 'Gov ID evidence weight' },
  'verification.tier_a.photo_match':              { class: 'open', low: 0, high: 100, description: 'Photo match evidence weight' },
  'verification.tier_a.voice_print':              { class: 'open', low: 0, high: 100, description: 'Voice print evidence weight' },
  'verification.tier_a.captcha':                  { class: 'open', low: 0, high: 100, description: 'Captcha evidence weight' },
  'verification.tier_a.in_person_tx':             { class: 'open', low: 0, high: 100, description: 'In-person tx evidence weight' },
  'verification.tier_a.in_person_tx_max_per_window': { class: 'open', low: 0, high: 100, description: 'Max in-person tx credits per window' },
  'verification.tier_a.in_person_tx_window_days': { class: 'open', low: 1, high: 365, integer: true, description: 'In-person tx credit window (days)' },
  'verification.tier_a.tier_a_max':               { class: 'open', low: 0, high: 100, description: 'Max score from Tier A evidence' },

  'verification.tier_b.biometric_1':              { class: 'open', low: 0, high: 100, description: 'Primary biometric evidence weight' },
  'verification.tier_b.biometric_2':              { class: 'open', low: 0, high: 100, description: 'Secondary biometric evidence weight' },
  'verification.tier_b.biometric_3':              { class: 'open', low: 0, high: 100, description: 'Tertiary biometric evidence weight' },
  'verification.tier_b.tier_b_max':               { class: 'open', low: 0, high: 100, description: 'Max score from Tier B evidence' },

  'verification_policy':                           { class: 'open', kind: 'policy', description: 'Full verification policy object (evidence types, weights, thresholds)' },
  'verification.tier_c.vouch_value':              { class: 'open', low: 0, high: 100, description: 'Score value per vouch' },
  'verification.tier_c.vouch_min_stake_percent':  { class: 'open', low: 1, high: 100, description: 'Minimum vouch stake percentage' },
  'verification.tier_c.tier_c_max':               { class: 'constitutional', description: 'Max score from vouching (null = unlimited, guaranteeing vouch-only path to 100%)' },

  'verification.total_max':                       { class: 'constitutional', description: 'Maximum percent-human score (100%)' },

  // ── Accounts (Bounded: what spam costs, how big a block gets) ────

  'accounts.registration_pow_bits':        { class: 'bounded', low: 8, high: 28, genesisLow: 0, integer: true, description: 'Proof-of-work zero bits a new account registration needs' },
  'accounts.max_registrations_per_block':  { class: 'bounded', low: 1, high: 200, genesisHigh: 1000, integer: true, description: 'Most account registrations one block may carry' },

  // ── Score Decay (Bounded per WP v2 Appendix A) ───────────────────

  'decay.monthly_decay_percent':   { class: 'bounded', low: 2, high: 25, description: 'Monthly score decay (%)' },
  'decay.in_person_offset_per_tx': { class: 'bounded', low: 1, high: 10, description: 'Human-tag score credit per tx (%)' },
  'decay.max_offset_per_window':   { class: 'open', low: 0, high: 100, description: 'Max decay offset per window' },

  // ── Mining Fee Split (Bounded per WP v2 Appendix A) ──────────────

  'mining.tier1_fee_share':           { class: 'bounded', low: 0.10, high: 0.40, description: 'Tier 1 (nodes) fee share' },
  'mining.tier2_fee_share':           { class: 'bounded', low: 0.60, high: 0.90, description: 'Tier 2 (validators) fee share' },
  'mining.tier2_lottery_share':       { class: 'bounded', low: 0.40, high: 0.70, description: 'Tier 2 lottery share of Tier 2 pool' },
  'mining.tier2_baseline_share':      { class: 'bounded', low: 0.30, high: 0.60, description: 'Tier 2 baseline share of Tier 2 pool' },
  'mining.tier2_accuracy_threshold':  { class: 'bounded', low: 0.60, high: 0.95, description: 'Tier 2 accuracy threshold' },
  'mining.tier2_jury_attendance_required': { class: 'constitutional', description: '100% jury attendance required for Tier 2' },
  'mining.min_miners_for_jury':       { class: 'open', low: 1, high: 1000, integer: true, description: 'Minimum miners to seat a jury' },
  'mining.bootstrap_miner_count':     { class: 'open', low: 0, high: 100, integer: true, description: 'Miners a new network may seat before the percentHuman floor applies' },
  'mining.panel_size':                { class: 'bounded', low: 3, high: 7, genesisLow: 1, genesisHigh: 15, integer: true, description: 'Verification panel size (odd, median rule)' },
  'mining.verification_deadline_hours': { class: 'open', low: 1, high: 8760, integer: true, description: 'Hours to complete assigned verification' },

  // ── Court (Bounded per WP v2 Appendix A) ─────────────────────────

  // The court's windows are read in seconds (court/case-apply.ts daysToSec),
  // so a test genesis may start them at a few minutes; a live change keeps
  // them in whole-day ranges.
  'court.arbitration_response_days':       { class: 'bounded', low: 3, high: 30, genesisLow: 0.001, description: 'Arbitration response window (days)' },
  'court.court_voting_days':               { class: 'bounded', low: 3, high: 30, genesisLow: 0.001, description: 'Court voting window: days jurors have to seal a vote' },
  'court.vote_reveal_days':                { class: 'bounded', low: 1, high: 7, genesisLow: 0.001, description: 'Days jurors have to reveal a sealed vote after voting closes' },
  'court.min_juror_stake_points':          { class: 'bounded', low: 0, high: 14400, description: 'Minimum juror stake (points), whatever percentage applies' },
  'court.jury_size':                       { class: 'bounded', low: 7, high: 25, genesisLow: 1, integer: true, description: 'Most jurors a case may seat (odd); the size steps 3, 7, 11 with the eligible pool' },
  'court.juror_stake_percent':             { class: 'bounded', low: 1, high: 15, description: 'Juror stake (% of earned)' },
  'court.juror_min_percent_human':         { class: 'bounded', low: 50, high: 100, description: 'Minimum percent-human score to sit on a jury' },
  'court.no_show_suspension_days':         { class: 'bounded', low: 0, high: 365, integer: true, description: 'Days a juror who never voted sits out of jury draws' },
  'court.min_challenge_stake_points':      { class: 'bounded', low: 0, high: 14400, description: 'Minimum challenge stake (points), whatever percentage is chosen' },
  'court.refile_cooldown_days':            { class: 'bounded', low: 0, high: 365, integer: true, description: 'Days before a challenger whose case was withdrawn or dismissed may refile against the same defendant' },
  'court.bounty_percent':                  { class: 'bounded', low: 5, high: 35, description: 'Fraud bounty (% of condemned balance; the rest is burned)' },
  'court.protection_window_days':          { class: 'bounded', low: 30, high: 365, integer: true, description: 'Days a defendant found human is protected from the same challenger' },
  'court.protection_window_others_days':   { class: 'bounded', low: 0, high: 365, integer: true, description: 'Days a defendant found human is protected from every other challenger' },
  'court.max_appeals':                     { class: 'bounded', low: 0, high: 2, integer: true, description: 'Maximum appeals allowed' },
  'court.appeal_window_days':              { class: 'open', low: 1, high: 90, genesisLow: 0.001, description: 'Appeal filing window (days)' },
  'court.forfeited_challenger_def_share':  { class: 'bounded', low: 0.25, high: 0.75, description: 'Defendant share of forfeited challenger stake' },

  // ── Governance ────────────────────────────────────────────────────

  'governance.referendum_quorum':          { class: 'bounded', low: 0.05, high: 0.25, description: 'Referendum quorum (% of verified participants)' },
  'governance.referendum_supermajority':   { class: 'constitutional', description: 'Referendum supermajority (2/3 of votes cast)' },

  // ── Consensus punishment (Bounded) ────────────────────────────────

  'consensus.jail_blocks':                 { class: 'bounded', low: 8640, high: 3_153_600, genesisLow: 0, integer: true, description: 'Blocks a computer stays off duty after signing two different blocks' },
  'consensus.max_active_validators':       { class: 'bounded', low: 4, high: 500, integer: true, description: 'Most computers that vote on blocks at once' },
  'consensus.evidence_max_age_blocks':     { class: 'bounded', low: 100, high: 518_400, genesisLow: 1, integer: true, description: 'Oldest double-sign evidence (in blocks) a block may carry' },
  'consensus.validator_min_percent_human': { class: 'bounded', low: 50, high: 100, genesisLow: 0, description: 'Minimum percent-human score for a computer on duty' },

  // ── Blockchain & Infrastructure ───────────────────────────────────

  'blockchain.history_window_years':       { class: 'bounded', low: 3, high: 15, integer: true, description: 'Rolling history window for pruning (years)' },

  // ── Network (Open: operational tuning) ────────────────────────────

  'network.day_length_seconds':            { class: 'constitutional', description: 'Day length (86,400 seconds, not governable)' },
  'network.block_interval_seconds':        { class: 'open', low: 1, high: 600, integer: true, description: 'Target block interval' },
  'network.max_peers':                     { class: 'open', low: 1, high: 1000, integer: true, description: 'Maximum peer connections' },

  // ── Proof of human (rules 2026-12-23.1, docs/proof-of-human-plan.md) ──

  'mining.lottery_ticket_window_days':     { class: 'open', low: 7, high: 90, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Days a finished check keeps its lottery ticket' },
  'mining.lottery_ticket_cap_per_day':     { class: 'open', low: 1, high: 20, integer: true, since: HUMAN_SINCE, description: 'Most lottery tickets a miner earns in one day' },
  'mining.finder_fee_share':               { class: 'bounded', low: 0, high: 0.20, since: HUMAN_SINCE, description: 'Share of each block\'s fees for settled flags and two-key proofs' },
  'mining.recheck_deadline_hours':         { class: 'open', low: 12, high: 72, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Hours a drawn reviewer has on a re-check before an alternate takes the seat' },
  'mining.tier2_canary_pass_rate':         { class: 'bounded', low: 0.80, high: 0.90, since: HUMAN_SINCE, description: 'Test-case pass rate a miner needs for Tier 2' },
  'canary.makers':                         { class: 'open', kind: 'accounts', since: HUMAN_SINCE, description: 'Accounts allowed to make test cases (canaries)' },
  'canary.window':                         { class: 'open', low: 10, high: 50, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Graded checks a miner\'s test-case pass rate is measured over' },
  'flag.deposit_points':                   { class: 'bounded', low: 1440, high: 7200, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Points a flagger locks to flag an account' },
  'flag.respond_days':                     { class: 'open', low: 14, high: 30, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Days a flagged account has to pass a re-check' },
  'flag.retry_wait_days':                  { class: 'open', low: 7, high: 30, genesisLow: 0, integer: true, since: HUMAN_SINCE, description: 'Days a flagged account waits after a failed re-check' },
  'flag.pass_mark':                        { class: 'bounded', low: 50, high: 90, since: HUMAN_SINCE, description: 'Percent human a re-check needs to pass' },
  'flag.pair_check_hours':                 { class: 'open', low: 24, high: 168, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Hours a drawn miner has on a pair check to meet both accounts and answer, before an alternate takes the seat' },
  'flag.pair_clear_days':                  { class: 'open', low: 90, high: 365, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Days a pair found to be two people cannot be flagged as one again' },
  'decay.hold_days':                       { class: 'open', low: 180, high: 365, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Days a percent-human score holds before it starts to fade' },
  'leak.bounty_min_days':                  { class: 'open', low: 30, high: 180, genesisLow: 1, integer: true, since: HUMAN_SINCE, description: 'Days a second account must have passed before a two-key proof earns a finder share' },

  // ── The add chain (docs/add-chain-plan.md) ──
  // Day lengths may start at a few seconds in a test genesis; a live change keeps whole days.

  'people.finder_share':                   { class: 'bounded', low: 0, high: 0.50, since: PEOPLE_SINCE, description: 'Share of each block\'s fees for the finder pot (the rest goes to the miner pot)' },
  'people.drawing_share':                  { class: 'bounded', low: 0, high: 1, since: PEOPLE_SINCE, description: 'Share of the miner pot for the daily drawing winner (the rest is split evenly)' },
  'people.penalty_per_day':                { class: 'open', low: 0, high: 1440, integer: true, since: PEOPLE_SINCE, description: 'Daily points an adder loses per day a fake it added was active' },
  'people.self_report_discount':           { class: 'bounded', low: 0, high: 1, since: PEOPLE_SINCE, description: 'Share of the penalty taken off when the adder flagged the fake itself' },
  'people.bounty_points':                  { class: 'open', low: 0, high: 14400, integer: true, since: PEOPLE_SINCE, description: 'Flat bounty for finding a fake, never more than the penalty' },
  'people.established_days':               { class: 'open', low: 1, high: 365, genesisLow: 0, since: PEOPLE_SINCE, description: 'Days old an account must be to decide a case or add back a paused account' },
  'people.readd_window_days':              { class: 'open', low: 30, high: 365, genesisLow: 0.0001, since: PEOPLE_SINCE, description: 'Days a paused account has to be added again before it closes' },
  'people.step_days':                      { class: 'open', low: 1, high: 30, genesisLow: 0.0001, since: PEOPLE_SINCE, description: 'Days each account up the chain has to decide a case' },
  'people.node_bonus_points':              { class: 'open', low: 0, high: 1440, since: PEOPLE_SINCE, description: 'Earned points a day for a computer that kept the record' },
  'people.node_bonus_uptime':              { class: 'bounded', low: 0.5, high: 1, since: PEOPLE_SINCE, description: 'Share of the day\'s blocks a computer must sign on time for the node bonus' },
  'people.ticket_window_days':             { class: 'open', low: 1, high: 90, integer: true, since: PEOPLE_SINCE, description: 'Days a node-bonus day counts as a drawing ticket' },
  'people.invite_days':                    { class: 'open', low: 1, high: 30, genesisLow: 0.0001, since: PEOPLE_SINCE, description: 'Days an invite stays good' },
  'people.fast_adder_count':               { class: 'open', low: 1, high: 100, integer: true, since: PEOPLE_SINCE, description: 'Adds in 30 days that put an account on the leads list' },
};

/** Every registered param key, sorted. */
export function registeredParamKeys(): string[] {
  return Object.keys(PARAM_GOVERNANCE).sort();
}

/** The keys every genesis file must list: all but the late ones (`since`), which older files predate. */
export function genesisRequiredParamKeys(): string[] {
  return registeredParamKeys().filter((k) => PARAM_GOVERNANCE[k].since === undefined);
}

/** The rules version a late setting starts with, or null for one every network has had from genesis. */
export function paramSince(key: string): string | null {
  return PARAM_GOVERNANCE[key]?.since ?? null;
}

/** Most accounts an account-list setting may hold. */
export const MAX_ACCOUNT_LIST = 50;

/** Why `value` is not a list of account ids (40 lower-case hex, strictly ascending, at most MAX_ACCOUNT_LIST), or null. */
export function accountListProblem(value: unknown): string | null {
  if (!Array.isArray(value)) return 'must be a list of account numbers';
  if (value.length > MAX_ACCOUNT_LIST) return `holds ${value.length} accounts; the most is ${MAX_ACCOUNT_LIST}`;
  for (let i = 0; i < value.length; i++) {
    const v = value[i];
    if (typeof v !== 'string' || !/^[0-9a-f]{40}$/.test(v)) return `entry ${i + 1} is not a full account number`;
    if (i > 0 && !(value[i - 1] < v)) return 'account numbers must be sorted and each listed once';
  }
  return null;
}

/** The range readers clamp a number param to (the genesis range, which contains the live range). */
export function paramHardRange(key: string): { low: number; high: number; integer: boolean } | null {
  const spec = PARAM_GOVERNANCE[key];
  if (!spec || (spec.kind ?? 'number') !== 'number' || spec.low === undefined || spec.high === undefined) return null;
  return {
    low: spec.genesisLow ?? spec.low,
    high: spec.genesisHigh ?? spec.high,
    integer: spec.integer === true,
  };
}

function numberProblem(key: string, value: unknown, low: number, high: number, integer: boolean): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return `Parameter '${key}' must be a number, got ${typeof value === 'number' ? String(value) : value === null ? 'null' : typeof value}`;
  }
  if (integer && !Number.isInteger(value)) return `Parameter '${key}' must be a whole number, got ${value}`;
  if (value < low) return `Parameter '${key}' value ${value} is below the minimum bound ${low}`;
  if (value > high) return `Parameter '${key}' value ${value} is above the maximum bound ${high}`;
  return null;
}

export function validateParamChange(key: string, value: unknown): void {
  const spec = PARAM_GOVERNANCE[key];
  if (!spec) {
    throw new Error(`Unknown parameter: ${key}. Only registered protocol parameters may be set.`);
  }

  if (spec.class === 'constitutional') {
    throw new Error(
      `Parameter '${key}' is constitutional and cannot be changed. ${spec.description}`
    );
  }

  if (spec.class === 'algorithmic') {
    throw new Error(
      `Parameter '${key}' is algorithmic (set by formula) and cannot be changed manually.`
    );
  }

  if (spec.kind === 'policy') {
    const problem = verificationPolicyProblem(value);
    if (problem) throw new Error(`Parameter '${key}' is not a valid verification policy: ${problem}`);
    return;
  }
  if (spec.kind === 'accounts') {
    const problem = accountListProblem(value);
    if (problem) throw new Error(`Parameter '${key}' ${problem}`);
    return;
  }

  // Every governable number has a range (a test checks the table); one
  // without would be a mistake in this file, so refuse rather than allow
  // anything.
  if (spec.low === undefined || spec.high === undefined) {
    throw new Error(`Parameter '${key}' has no range defined and cannot be changed`);
  }
  const problem = numberProblem(key, value, spec.low, spec.high, spec.integer === true);
  if (problem) throw new Error(problem);
}

// ── Verification policy shape ──────────────────────────────────────────
//
// The policy is one object, so a range is not enough: it needs a shape. Every
// field the code reads is checked here, so a policy that passes can never make
// scoring, vouching or decay throw. Constitutional parts of it are pinned: the
// total cap is 100 and vouching has no tier cap (the vouch-only path to 100%),
// matching verification.total_max and verification.tier_c.tier_c_max.

const EVIDENCE_TYPE_FIELDS = new Set([
  'id',
  'name',
  'tier',
  'scoreValue',
  'maxPerAccount',
  'maxScorePerWindow',
  'windowDays',
  'minStakePercent',
  'requires',
  'description',
]);
const EVIDENCE_ID_RE = /^[a-z0-9_]{1,40}$/;
const MAX_EVIDENCE_TYPES = 64;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function inRange(v: unknown, low: number, high: number, integer = false): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= low && v <= high && (!integer || Number.isInteger(v));
}

/** Why `value` is not a usable verification policy, or null. */
export function verificationPolicyProblem(value: unknown): string | null {
  if (!isPlainObject(value)) return 'must be an object';
  for (const k of Object.keys(value)) {
    if (!['version', 'evidenceTypes', 'tierCaps', 'totalCap', 'decay'].includes(k)) {
      return `unexpected field ${JSON.stringify(k.slice(0, 40))}`;
    }
  }
  if (!inRange(value.version, 1, 1_000_000, true)) return 'version must be a whole number from 1 to 1,000,000';

  const types = value.evidenceTypes;
  if (!Array.isArray(types) || types.length === 0 || types.length > MAX_EVIDENCE_TYPES) {
    return `evidenceTypes must be a list of 1 to ${MAX_EVIDENCE_TYPES} evidence types`;
  }
  const ids = new Set<string>();
  for (let i = 0; i < types.length; i++) {
    const t = types[i] as unknown;
    const at = `evidenceTypes[${i}]`;
    if (!isPlainObject(t)) return `${at} must be an object`;
    for (const k of Object.keys(t)) {
      if (!EVIDENCE_TYPE_FIELDS.has(k)) return `${at} has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
    }
    if (typeof t.id !== 'string' || !EVIDENCE_ID_RE.test(t.id)) return `${at}.id must be 1-40 characters of a-z, 0-9 and "_"`;
    if (ids.has(t.id)) return `${at}.id "${t.id}" appears twice`;
    ids.add(t.id);
    if (typeof t.name !== 'string' || t.name.length === 0 || t.name.length > 100) return `${at}.name must be 1-100 characters`;
    if (t.tier !== 'A' && t.tier !== 'B' && t.tier !== 'C') return `${at}.tier must be "A", "B" or "C"`;
    if (!inRange(t.scoreValue, 0, 100)) return `${at}.scoreValue must be a number from 0 to 100`;
    if (t.maxPerAccount !== null && !inRange(t.maxPerAccount, 1, 1000, true)) {
      return `${at}.maxPerAccount must be null or a whole number from 1 to 1,000`;
    }
    if (t.maxScorePerWindow !== undefined && !inRange(t.maxScorePerWindow, 0, 100)) {
      return `${at}.maxScorePerWindow must be a number from 0 to 100`;
    }
    if (t.windowDays !== undefined && !inRange(t.windowDays, 1, 3650, true)) {
      return `${at}.windowDays must be a whole number from 1 to 3,650`;
    }
    if (t.minStakePercent !== undefined && !inRange(t.minStakePercent, 1, 100)) {
      return `${at}.minStakePercent must be a number from 1 to 100`;
    }
    if (t.requires !== undefined && (typeof t.requires !== 'string' || !EVIDENCE_ID_RE.test(t.requires))) {
      return `${at}.requires must name another evidence type`;
    }
    if (typeof t.description !== 'string' || t.description.length > 500) return `${at}.description must be text of at most 500 characters`;
  }
  for (let i = 0; i < types.length; i++) {
    const req = (types[i] as Record<string, unknown>).requires;
    const id = (types[i] as Record<string, unknown>).id;
    if (req !== undefined && (req === id || !ids.has(req as string))) {
      return `evidenceTypes[${i}].requires must name another evidence type in this policy`;
    }
  }
  const vouch = (types as Array<Record<string, unknown>>).find((t) => t.id === 'vouch');
  if (!vouch || vouch.tier !== 'C' || vouch.minStakePercent === undefined) {
    return 'the policy must keep a "vouch" evidence type in tier C with a minStakePercent (the vouch-only path to 100%)';
  }

  const caps = value.tierCaps;
  if (!isPlainObject(caps)) return 'tierCaps must be an object with A, B and C';
  for (const k of Object.keys(caps)) {
    if (k !== 'A' && k !== 'B' && k !== 'C') return `tierCaps has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
  }
  if (!inRange(caps.A, 0, 100)) return 'tierCaps.A must be a number from 0 to 100';
  if (!inRange(caps.B, 0, 100)) return 'tierCaps.B must be a number from 0 to 100';
  if (caps.C !== null) return 'tierCaps.C must be null: vouching has no cap (constitutional, see verification.tier_c.tier_c_max)';
  if (value.totalCap !== 100) return 'totalCap must be 100 (constitutional, see verification.total_max)';

  const decay = value.decay;
  if (!isPlainObject(decay)) return 'decay must be an object';
  for (const k of Object.keys(decay)) {
    if (!['monthlyRate', 'humanTagCredit', 'maxOffsetPerWindow', 'windowDays'].includes(k)) {
      return `decay has unexpected field ${JSON.stringify(k.slice(0, 40))}`;
    }
  }
  if (!inRange(decay.monthlyRate, 0, 100)) return 'decay.monthlyRate must be a number from 0 to 100';
  if (!inRange(decay.humanTagCredit, 0, 100)) return 'decay.humanTagCredit must be a number from 0 to 100';
  if (!inRange(decay.maxOffsetPerWindow, 0, 100)) return 'decay.maxOffsetPerWindow must be a number from 0 to 100';
  if (!inRange(decay.windowDays, 1, 3650, true)) return 'decay.windowDays must be a whole number from 1 to 3,650';
  return null;
}

// ── Value shape (genesis and on-chain changes) ─────────────────────────
//
// validateParamChange checks the governance class and bounds. A value written
// from a genesis file or a block also has to be something every node stores
// and reads back identically, and something the code that reads the param can
// use: a string where the code expects a number would not fail until some
// later block tried to use it.

/** Largest canonical JSON a param value may take (the verification policy is the biggest, ~3 KB). */
export const MAX_PARAM_VALUE_BYTES = 16 * 1024;

/**
 * JSON with object keys sorted at every level, so the same value always
 * produces the same string (and so the same signature and hash) however it
 * was built. Throws on anything JSON cannot carry exactly: undefined,
 * functions, bigints, symbols, NaN and the infinities.
 */
export function canonicalParamJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'number':
      if (!Number.isFinite(value)) throw new Error('numbers must be finite');
      return JSON.stringify(value);
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => canonicalParamJson(v)).join(',')}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new Error('only plain objects are allowed');
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalParamJson(obj[k])}`).join(',')}}`;
    }
    default:
      throw new Error(`${typeof value} cannot be stored as a protocol param`);
  }
}

/**
 * Why `value` cannot be stored under `key`, or null. Does not check the
 * governance class or bounds (see validateParamChange / genesisParamProblem).
 *
 * The type must match the default's type, so a value the reading code cannot
 * use is refused when it is proposed rather than when a later block reads it.
 */
export function paramValueProblem(key: string, value: unknown): string | null {
  let json: string;
  try {
    json = canonicalParamJson(value);
  } catch (err) {
    return `value for '${key}' is not plain JSON: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (json.length > MAX_PARAM_VALUE_BYTES) {
    return `value for '${key}' is ${json.length} bytes of JSON; the limit is ${MAX_PARAM_VALUE_BYTES}`;
  }
  const def = DEFAULT_PARAMS[key];
  const expected = def === undefined || def === null ? null : typeof def;
  if (expected === null) return null;
  if (expected === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value) !== Array.isArray(def)) {
      return `value for '${key}' must be ${Array.isArray(def) ? 'an array' : 'an object'}`;
    }
    return null;
  }
  if (typeof value !== expected) return `value for '${key}' must be a ${expected}, got ${value === null ? 'null' : typeof value}`;
  return null;
}

/**
 * Why `key` cannot be set to `value` in a genesis file, or null.
 *
 * A genesis file lists EVERY registered param (genesis-config.ts), so:
 *   - a constitutional or algorithmic param must carry exactly this build's
 *     value. It is in the file so the genesis hash pins it: two builds that
 *     disagree on it can never share a genesis.
 *   - a governable number must sit inside its genesis range (genesisLow /
 *     genesisHigh, wider than the live-change range for a few params: a
 *     brand-new test network may need a panel of 1, and every operator sees
 *     the value in the file they agree to run).
 *   - the verification policy must pass its shape check.
 */
export function genesisParamProblem(key: string, value: unknown): string | null {
  const spec = PARAM_GOVERNANCE[key];
  if (!spec) return `'${key}' is not a registered protocol parameter`;
  if (spec.class === 'constitutional' || spec.class === 'algorithmic') {
    let same = false;
    try {
      same = canonicalParamJson(value) === canonicalParamJson(DEFAULT_PARAMS[key] ?? null);
    } catch {
      same = false;
    }
    if (!same) {
      return (
        `'${key}' is ${spec.class} and cannot be set; it must be ${canonicalParamJson(DEFAULT_PARAMS[key] ?? null)} ` +
        '(the value this version of the node runs)'
      );
    }
    return null;
  }
  if (spec.kind === 'policy') {
    const problem = verificationPolicyProblem(value);
    if (problem) return `'${key}' is not a valid verification policy: ${problem}`;
    return paramValueProblem(key, value);
  }
  if (spec.kind === 'accounts') {
    const problem = accountListProblem(value);
    if (problem) return `'${key}' ${problem}`;
    return paramValueProblem(key, value);
  }
  const range = paramHardRange(key);
  if (!range) return `'${key}' has no range defined`;
  const problem = numberProblem(key, value, range.low, range.high, range.integer);
  if (problem) return problem;
  return paramValueProblem(key, value);
}
