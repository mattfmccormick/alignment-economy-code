// Default configurable parameter values from the white paper.
// These are starting values, not constants. Changeable by governance.
//
// Every registered protocol param has an entry here (governance.ts holds the
// matching class and bounds). A new genesis file copies the whole map, so the
// values a network runs under are written in its genesis file and covered by
// its genesis hash, never taken silently from whichever build a node runs.

// The old proof-of-human verification policy. Nothing reads it any more (the
// add chain took its place), but it is a setting every genesis file carries, so
// new networks still write it the same way.
interface EvidenceType {
  id: string;
  name: string;
  tier: 'A' | 'B' | 'C';
  scoreValue: number;
  maxPerAccount: number | null;
  maxScorePerWindow?: number;
  windowDays?: number;
  minStakePercent?: number;
  requires?: string;
  description: string;
}

export interface VerificationPolicy {
  version: number;
  evidenceTypes: EvidenceType[];
  tierCaps: { A: number; B: number; C: number | null };
  totalCap: number;
  decay: {
    monthlyRate: number;
    humanTagCredit: number;
    maxOffsetPerWindow: number;
    windowDays: number;
  };
}

/**
 * The verification policy a new network starts with: which evidence counts
 * toward percent-human and how much. Governable as one object
 * (`verification_policy`); governance.ts verificationPolicyProblem says what
 * shape a replacement must have.
 */
export const DEFAULT_VERIFICATION_POLICY: VerificationPolicy = {
  version: 1,
  evidenceTypes: [
    { id: 'gov_id', name: 'Government-Issued ID', tier: 'A', scoreValue: 15, maxPerAccount: 1, description: 'Verified government-issued identification document' },
    { id: 'photo_match', name: 'Photo/Video Matched to ID', tier: 'A', scoreValue: 10, maxPerAccount: 1, description: 'Photo or video verified against submitted ID' },
    { id: 'voice_print', name: 'Voice Print Analysis', tier: 'A', scoreValue: 5, maxPerAccount: 1, description: 'Voice pattern analysis' },
    { id: 'captcha', name: 'CAPTCHA/Behavioral Analysis', tier: 'A', scoreValue: 5, maxPerAccount: 1, description: 'Automated human verification challenge' },
    { id: 'in_person_tx', name: 'In-Person Transaction Confirmation', tier: 'A', scoreValue: 2.5, maxPerAccount: null, maxScorePerWindow: 10, windowDays: 30, description: 'Verified point-of-sale terminal confirms human' },
    { id: 'biometric_primary', name: 'Primary Biometric', tier: 'B', scoreValue: 60, maxPerAccount: 1, description: 'First biometric scan' },
    { id: 'biometric_secondary', name: 'Secondary Biometric', tier: 'B', scoreValue: 15, maxPerAccount: 1, requires: 'biometric_primary', description: 'Second biometric modality' },
    { id: 'biometric_tertiary', name: 'Tertiary Biometric', tier: 'B', scoreValue: 5, maxPerAccount: 1, requires: 'biometric_secondary', description: 'Third biometric modality' },
    { id: 'vouch', name: 'Human Vouch (Stake-Backed)', tier: 'C', scoreValue: 10, maxPerAccount: null, minStakePercent: 5, description: 'Another verified human stakes earned points' },
  ],
  tierCaps: { A: 30, B: 80, C: null },
  totalCap: 100,
  decay: { monthlyRate: 10, humanTagCredit: 2.5, maxOffsetPerWindow: 10, windowDays: 30 },
};

export const DEFAULT_PARAMS: Record<string, unknown> = {
  // Verification Evidence Weights
  'verification.tier_a.gov_id': 15,
  'verification.tier_a.photo_match': 10,
  'verification.tier_a.voice_print': 5,
  'verification.tier_a.captcha': 5,
  'verification.tier_a.in_person_tx': 2.5,
  'verification.tier_a.in_person_tx_max_per_window': 10,
  'verification.tier_a.in_person_tx_window_days': 30,
  'verification.tier_a.tier_a_max': 30,

  'verification.tier_b.biometric_1': 60,
  'verification.tier_b.biometric_2': 15,
  'verification.tier_b.biometric_3': 5,
  'verification.tier_b.tier_b_max': 80,

  'verification.tier_c.vouch_value': 10,
  'verification.tier_c.vouch_min_stake_percent': 5,
  'verification.tier_c.tier_c_max': null,

  'verification.total_max': 100,

  // The whole verification policy as one object (see DEFAULT_VERIFICATION_POLICY).
  'verification_policy': DEFAULT_VERIFICATION_POLICY,

  // Accounts. A new account costs a little work and rides a block (see
  // core/account-registration.ts): sha256 of the registration's proof string
  // must start with this many zero bits (20 is about a million hashes, a
  // second or two on a phone), and one block carries at most this many.
  'accounts.registration_pow_bits': 20,
  'accounts.max_registrations_per_block': 25,

  // Score Decay
  'decay.monthly_decay_percent': 10,
  'decay.in_person_offset_per_tx': 2.5,
  'decay.max_offset_per_window': 10,

  // Mining fee split. Per-block fees are sliced two ways:
  //   - 20% to Tier 1 operators (equal split)
  //   - 80% to Tier 2 validators (60/40 lottery/baseline)
  'mining.tier1_fee_share': 0.20,
  'mining.tier2_fee_share': 0.80,
  'mining.tier2_lottery_share': 0.60,
  'mining.tier2_baseline_share': 0.40,
  'mining.tier2_accuracy_threshold': 0.80,
  'mining.tier2_jury_attendance_required': 1.00,
  'mining.min_miners_for_jury': 11,
  // How many miners a network may seat before the percentHuman >= 50 floor
  // starts applying. Raising a score needs a completed verification panel, a
  // panel needs an assigned miner, and a miner needed a score — so with the
  // floor applying from miner #2 onward, a new network could never grow past
  // one miner. Defaults to the panel size, so a network can seat exactly
  // enough reviewers to run its first real panel and the floor takes over
  // from there.
  'mining.bootstrap_miner_count': 3,
  'mining.panel_size': 3,
  'mining.verification_deadline_hours': 72,

  // Court
  'court.arbitration_response_days': 7,
  'court.court_voting_days': 7,
  // After the voting window (sealed commitments), jurors have this many days
  // to reveal their vote.
  'court.vote_reveal_days': 2,
  // The largest jury. The size actually seated steps up with the eligible
  // pool (3, then 7, then 11) so a small network can still hold a trial.
  'court.jury_size': 11,
  'court.juror_stake_percent': 5,
  // A jury seat belongs to a verified human, not a node: one per account,
  // and only at or above this percent-human score.
  'court.juror_min_percent_human': 90,
  // A juror who never votes forfeits the case stake and is not drawn again
  // for this many days.
  'court.no_show_suspension_days': 30,
  // Filing costs at least this many points, whatever percentage is chosen.
  'court.min_challenge_stake_points': 1440,
  // A juror stakes at least this many points, whatever percentage applies.
  'court.min_juror_stake_points': 1440,
  // After a withdrawal or a dismissal, the same challenger cannot refile
  // against the same defendant for this many days.
  'court.refile_cooldown_days': 30,
  // A guilty defendant's savings: this share to the challenger, the rest
  // burned (no separate burn setting, so the two can never disagree).
  'court.bounty_percent': 20,
  'court.protection_window_days': 180,
  // Found human: protected for protection_window_days from the challenger who
  // lost, and for this many days from everyone else.
  'court.protection_window_others_days': 30,
  'court.max_appeals': 1,
  'court.appeal_window_days': 7,
  'court.forfeited_challenger_def_share': 0.50,

  // Governance
  'governance.referendum_quorum': 0.10,
  'governance.referendum_supermajority': 2 / 3,

  // Blockchain
  'blockchain.history_window_years': 7,

  // Consensus punishment.
  // Blocks a computer that signed two different blocks at one height stays off
  // duty. 259,200 blocks is about 30 days at the default 10-second block
  // interval. A seat takes no points, so this is the whole penalty: the person
  // keeps their account and their work as a verifier, and loses their part in
  // keeping the record for a month. Being offline costs nothing at all.
  'consensus.jail_blocks': 259_200,
  // Oldest double-sign evidence, in blocks, that a block may carry. 17,280
  // blocks is two days at 10-second blocks (Tendermint's default window).
  // Evidence normally lands in the next block; the window covers a node that
  // was briefly offline, and stops very old evidence from being dug up.
  'consensus.evidence_max_age_blocks': 17280,
  // A computer on duty belongs to a verified human, the same way a jury seat
  // does: its person needs at least this percent-human score. Genesis accounts
  // start at 100. This is what ties one seat to one person, and what stops
  // someone jailed for double-signing from coming straight back as a brand-new
  // account.
  'consensus.validator_min_percent_human': 90,
  // Most computers that vote at once. Every voter hears every other voter's
  // vote on every block, so the traffic grows with the square of this. Past it,
  // computers wait for a place.
  'consensus.max_active_validators': 100,

  // Network
  'network.day_length_seconds': 86400,
  'network.block_interval_seconds': 10,
  'network.max_peers': 20,

  // Proof of human (rules 2026-12-23.1, docs/proof-of-human-plan.md). Late
  // settings (governance.ts `since`): a running network reads these defaults
  // until a change sets them, and an older genesis file need not list them.
  'mining.lottery_ticket_window_days': 30,
  'mining.lottery_ticket_cap_per_day': 5,
  'mining.finder_fee_share': 0.10,
  'mining.recheck_deadline_hours': 24,
  'mining.tier2_canary_pass_rate': 0.85,
  // Nobody makes test cases until a settings change names who may.
  'canary.makers': [],
  'canary.window': 20,
  'flag.deposit_points': 1440,
  'flag.respond_days': 30,
  'flag.retry_wait_days': 14,
  'flag.pass_mark': 50,
  'flag.pair_check_hours': 72,
  'flag.pair_clear_days': 180,
  'decay.hold_days': 180,
  'leak.bounty_min_days': 90,

  // The add chain (docs/add-chain-plan.md). Matt's starting values of
  // January 1, 2027; every one is a setting so the network can change it.
  // Fees: this share of each block's fees goes to the finder pot, the rest to
  // the miner pot; of the miner pot, this share goes to the day's one drawing
  // winner and the rest is split evenly among the day's node-bonus earners.
  'people.finder_share': 0.20,
  'people.drawing_share': 0.60,
  // Daily points an adder loses per day a fake it added was active (a quarter
  // of the 1,440 a day the fake collected), and the discount when the adder
  // is the one who flagged it.
  'people.penalty_per_day': 360,
  'people.self_report_discount': 0.50,
  // The finder's flat bounty, never more than the adder's penalty.
  'people.bounty_points': 1440,
  // Days old an account must be to decide a case or add back a paused one.
  'people.established_days': 90,
  // Days a paused account has for someone to add it again before it closes.
  'people.readd_window_days': 120,
  // Days each account up the chain has to decide a case.
  'people.step_days': 7,
  // The node bonus: Earned points a day for a computer that signed this share
  // of the day's blocks on time.
  'people.node_bonus_points': 144,
  'people.node_bonus_uptime': 0.99,
  // Days a node-bonus day counts as a drawing ticket.
  'people.ticket_window_days': 30,
  // Days an invite stays good.
  'people.invite_days': 7,
  // More adds than this in 30 days puts an account on the leads list (not a rule).
  'people.fast_adder_count': 3,
};
