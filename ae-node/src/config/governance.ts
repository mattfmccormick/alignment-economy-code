// WP v2 Appendix A: Parameter governance classifications.
//
// Every tunable param falls into one of four classes:
//   Constitutional — fixed, defines what the AE is, not governable
//   Bounded        — governance sets value inside hardcoded floor/ceiling
//   Algorithmic    — set by formula, no vote
//   Open           — freely governable, low blast radius

import { DEFAULT_PARAMS } from './defaults.js';

export type ParamClass = 'constitutional' | 'bounded' | 'algorithmic' | 'open';

export interface ParamSpec {
  class: ParamClass;
  low?: number;
  high?: number;
  description: string;
}

export const PARAM_GOVERNANCE: Record<string, ParamSpec> = {

  // ── Verification Evidence Weights (Open: miner judgment) ──────────

  'verification.tier_a.gov_id':                   { class: 'open', description: 'Gov ID evidence weight' },
  'verification.tier_a.photo_match':              { class: 'open', description: 'Photo match evidence weight' },
  'verification.tier_a.voice_print':              { class: 'open', description: 'Voice print evidence weight' },
  'verification.tier_a.captcha':                  { class: 'open', description: 'Captcha evidence weight' },
  'verification.tier_a.in_person_tx':             { class: 'open', description: 'In-person tx evidence weight' },
  'verification.tier_a.in_person_tx_max_per_window': { class: 'open', description: 'Max in-person tx credits per window' },
  'verification.tier_a.in_person_tx_window_days': { class: 'open', description: 'In-person tx credit window (days)' },
  'verification.tier_a.tier_a_max':               { class: 'open', description: 'Max score from Tier A evidence' },

  'verification.tier_b.biometric_1':              { class: 'open', description: 'Primary biometric evidence weight' },
  'verification.tier_b.biometric_2':              { class: 'open', description: 'Secondary biometric evidence weight' },
  'verification.tier_b.biometric_3':              { class: 'open', description: 'Tertiary biometric evidence weight' },
  'verification.tier_b.tier_b_max':               { class: 'open', description: 'Max score from Tier B evidence' },

  'verification_policy':                           { class: 'open', description: 'Full verification policy object (evidence types, weights, thresholds)' },
  'verification.tier_c.vouch_value':              { class: 'open', description: 'Score value per vouch' },
  'verification.tier_c.vouch_min_stake_percent':  { class: 'open', description: 'Minimum vouch stake percentage' },
  'verification.tier_c.tier_c_max':               { class: 'constitutional', description: 'Max score from vouching (null = unlimited, guaranteeing vouch-only path to 100%)' },

  'verification.total_max':                       { class: 'constitutional', description: 'Maximum percent-human score (100%)' },

  // ── Accounts (Bounded: what spam costs, how big a block gets) ────

  'accounts.registration_pow_bits':        { class: 'bounded', low: 8, high: 28, description: 'Proof-of-work zero bits a new account registration needs' },
  'accounts.max_registrations_per_block':  { class: 'bounded', low: 1, high: 200, description: 'Most account registrations one block may carry' },

  // ── Score Decay (Bounded per WP v2 Appendix A) ───────────────────

  'decay.monthly_decay_percent':   { class: 'bounded', low: 2, high: 25, description: 'Monthly score decay (%)' },
  'decay.in_person_offset_per_tx': { class: 'bounded', low: 1, high: 10, description: 'Human-tag score credit per tx (%)' },
  'decay.max_offset_per_window':   { class: 'open', description: 'Max decay offset per window' },

  // ── Mining Fee Split (Bounded per WP v2 Appendix A) ──────────────

  'mining.tier1_fee_share':           { class: 'bounded', low: 0.10, high: 0.40, description: 'Tier 1 (nodes) fee share' },
  'mining.tier2_fee_share':           { class: 'bounded', low: 0.60, high: 0.90, description: 'Tier 2 (validators) fee share' },
  'mining.tier2_lottery_share':       { class: 'bounded', low: 0.40, high: 0.70, description: 'Tier 2 lottery share of Tier 2 pool' },
  'mining.tier2_baseline_share':      { class: 'bounded', low: 0.30, high: 0.60, description: 'Tier 2 baseline share of Tier 2 pool' },
  'mining.tier2_accuracy_threshold':  { class: 'bounded', low: 0.60, high: 0.95, description: 'Tier 2 accuracy threshold' },
  'mining.tier2_jury_attendance_required': { class: 'constitutional', description: '100% jury attendance required for Tier 2' },
  'mining.min_miners_for_jury':       { class: 'open', description: 'Minimum miners to seat a jury' },
  'mining.bootstrap_miner_count':     { class: 'open', description: 'Miners a new network may seat before the percentHuman floor applies' },
  'mining.panel_size':                { class: 'bounded', low: 3, high: 7, description: 'Verification panel size (odd, median rule)' },
  'mining.verification_deadline_hours': { class: 'open', description: 'Hours to complete assigned verification' },

  // ── Court (Bounded per WP v2 Appendix A) ─────────────────────────

  'court.arbitration_response_days':       { class: 'bounded', low: 3, high: 30, description: 'Arbitration response window (days)' },
  'court.court_voting_days':               { class: 'bounded', low: 3, high: 30, description: 'Court voting window (days)' },
  'court.vote_reveal_days':                { class: 'bounded', low: 1, high: 7, description: 'Days jurors have to reveal a sealed vote after voting closes' },
  'court.min_juror_stake_points':          { class: 'bounded', low: 0, high: 14400, description: 'Minimum juror stake (points), whatever percentage applies' },
  'court.jury_size':                       { class: 'bounded', low: 7, high: 25, description: 'Jury size (odd)' },
  'court.juror_stake_percent':             { class: 'bounded', low: 1, high: 15, description: 'Juror stake (% of earned)' },
  'court.juror_min_percent_human':         { class: 'bounded', low: 50, high: 100, description: 'Minimum percent-human score to sit on a jury' },
  'court.no_show_suspension_days':         { class: 'bounded', low: 0, high: 365, description: 'Days a juror who never voted sits out of jury draws' },
  'court.min_challenge_stake_points':      { class: 'bounded', low: 0, high: 14400, description: 'Minimum challenge stake (points), whatever percentage is chosen' },
  'court.refile_cooldown_days':            { class: 'bounded', low: 0, high: 365, description: 'Days before a challenger who withdrew may refile against the same defendant' },
  'court.jury_wait_days':                  { class: 'bounded', low: 1, high: 30, description: 'Days a case waits for a jury before neutral dismissal' },
  'court.bounty_percent':                  { class: 'bounded', low: 5, high: 35, description: 'Fraud bounty (% of condemned balance)' },
  'court.burn_percent':                    { class: 'bounded', low: 65, high: 95, description: 'Burn (% of condemned balance, 100 - bounty)' },
  'court.protection_window_days':          { class: 'bounded', low: 30, high: 365, description: 'Post-case protection window (days)' },
  'court.max_appeals':                     { class: 'bounded', low: 0, high: 2, description: 'Maximum appeals allowed' },
  'court.appeal_window_days':              { class: 'open', description: 'Appeal filing window (days)' },
  'court.evidence_deadline_days':          { class: 'open', description: 'Evidence submission deadline (days)' },
  'court.forfeited_challenger_def_share':  { class: 'bounded', low: 0.25, high: 0.75, description: 'Defendant share of forfeited challenger stake' },
  'court.duplicate_penalty_multiplier':    { class: 'bounded', low: 1, high: 4, description: 'Duplicate-account penalty multiplier (x overlap days x 1,440)' },

  // ── Governance ────────────────────────────────────────────────────

  'governance.referendum_quorum':          { class: 'bounded', low: 0.05, high: 0.25, description: 'Referendum quorum (% of verified participants)' },
  'governance.referendum_supermajority':   { class: 'constitutional', description: 'Referendum supermajority (2/3 of votes cast)' },

  // ── Consensus punishment (Bounded) ────────────────────────────────

  'consensus.double_sign_slash_percent':   { class: 'bounded', low: 5, high: 100, description: 'Share of locked stake slashed for double-signing (%)' },
  'consensus.jail_blocks':                 { class: 'bounded', low: 360, high: 3_153_600, description: 'Blocks a removed validator waits before it may register again' },
  'consensus.evidence_max_age_blocks':     { class: 'bounded', low: 100, high: 518_400, description: 'Oldest double-sign evidence (in blocks) a block may carry' },

  // ── Blockchain & Infrastructure ───────────────────────────────────

  'blockchain.history_window_years':       { class: 'bounded', low: 3, high: 15, description: 'Rolling history window for pruning (years)' },

  // ── Network (Open: operational tuning) ────────────────────────────

  'network.day_length_seconds':            { class: 'constitutional', description: 'Day length (86,400 seconds, not governable)' },
  'network.block_interval_seconds':        { class: 'open', description: 'Target block interval' },
  'network.max_peers':                     { class: 'open', description: 'Maximum peer connections' },
};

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

  if (spec.class === 'bounded') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(
        `Bounded parameter '${key}' must be a number, got ${typeof value === 'number' ? String(value) : typeof value}`,
      );
    }
    if (spec.low !== undefined && value < spec.low) {
      throw new Error(
        `Parameter '${key}' value ${value} is below the minimum bound ${spec.low}`
      );
    }
    if (spec.high !== undefined && value > spec.high) {
      throw new Error(
        `Parameter '${key}' value ${value} is above the maximum bound ${spec.high}`
      );
    }
  }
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

// The verification policy has no entry in DEFAULT_PARAMS (its default lives in
// verification/policy.ts), so its expected type is spelled out here.
const EXPECTED_TYPE_OVERRIDES: Record<string, 'object'> = { verification_policy: 'object' };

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
  const expected = EXPECTED_TYPE_OVERRIDES[key] ?? (def === undefined || def === null ? null : typeof def);
  if (expected === null) return null;
  if (expected === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value) !== Array.isArray(def ?? {})) {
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
 * Same as an on-chain change except the bounds: a bounded param must be a
 * number but may sit outside its governance range. The bounds limit what a
 * live network can vote itself into; a brand-new test network may need to
 * start outside them (a panel of 1 on a one-person network), and every
 * operator sees the value in the genesis file they agree to run.
 */
export function genesisParamProblem(key: string, value: unknown): string | null {
  const spec = PARAM_GOVERNANCE[key];
  if (!spec) return `'${key}' is not a registered protocol parameter`;
  if (spec.class === 'constitutional') return `'${key}' is constitutional and cannot be set`;
  if (spec.class === 'algorithmic') return `'${key}' is algorithmic (set by formula) and cannot be set`;
  if (spec.class === 'bounded' && (typeof value !== 'number' || !Number.isFinite(value))) {
    return `'${key}' is bounded and must be a finite number`;
  }
  return paramValueProblem(key, value);
}
