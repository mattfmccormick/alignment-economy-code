// Default configurable parameter values from the white paper.
// These are starting values, not constants. Changeable by governance.
//
// Every registered protocol param has an entry here (governance.ts holds the
// matching class and bounds). A new genesis file copies the whole map, so the
// values a network runs under are written in its genesis file and covered by
// its genesis hash, never taken silently from whichever build a node runs.

import type { VerificationPolicy } from '../verification/types.js';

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
  // After a withdrawal, the same challenger cannot refile against the same
  // defendant for this many days.
  'court.refile_cooldown_days': 30,
  // How long a case that has moved to court waits for a jury before it is
  // dismissed with every stake returned.
  'court.jury_wait_days': 7,
  'court.bounty_percent': 20,
  'court.burn_percent': 80,
  'court.protection_window_days': 180,
  // Found human: protected for protection_window_days from the challenger who
  // lost, and for this many days from everyone else.
  'court.protection_window_others_days': 30,
  'court.max_appeals': 1,
  'court.appeal_window_days': 7,
  'court.evidence_deadline_days': 7,
  'court.forfeited_challenger_def_share': 0.50,
  'court.duplicate_penalty_multiplier': 2,

  // Governance
  'governance.referendum_quorum': 0.10,
  'governance.referendum_supermajority': 2 / 3,

  // Blockchain
  'blockchain.history_window_years': 7,

  // Consensus punishment.
  // Share of a double-signer's locked stake that is slashed (into the fee
  // pool, so supply is conserved) when evidence of two conflicting votes lands
  // in a block. Signing two different blocks at the same height and round is
  // not something a careful operator does by accident, and anything less than
  // the full stake makes an attack on finality cheaper.
  'consensus.double_sign_slash_percent': 100,
  // Blocks a validator removed for double-signing or for being offline waits
  // before it may register again. 8,640 blocks is one day at the default
  // 10-second block interval, the same length as the offline-removal window:
  // an operator whose machine was gone for a day sits out about a day more.
  // That stops a flapping machine from churning the validator set (every
  // removal and return is a set change each node snapshots) without making a
  // bad week permanent. A double-signer also loses its stake, which is the
  // real deterrent; the jail keeps it out while people look at what happened.
  'consensus.jail_blocks': 8640,
  // Oldest double-sign evidence, in blocks, that a block may carry. 17,280
  // blocks is two days at 10-second blocks (Tendermint's default window).
  // Evidence normally lands in the next block; the window covers a node that
  // was briefly offline, and stops very old evidence from being dug up.
  //
  // The same window is how long a validator's stake stays locked after it
  // leaves the set (deregistered, removed for being offline, or slashed and
  // removed): evidence of a double-sign can still land that long after the
  // offense, so the stake has to still be there to slash. See
  // core/consensus/unbonding.ts.
  'consensus.evidence_max_age_blocks': 17280,
  // A validator seat belongs to a verified human, the same way a jury seat
  // does: an account needs at least this percent-human score to register as a
  // validator. Genesis validators start at 100. Without it, a validator jailed
  // for double-signing could fund a brand-new account (which costs only a
  // little proof of work) and register again with fresh keys the next block.
  // This ties each seat to a verified person; it cannot stop one person from
  // holding several verified accounts beyond what verification itself stops.
  'consensus.validator_min_percent_human': 90,

  // Network
  'network.day_length_seconds': 86400,
  'network.block_interval_seconds': 10,
  'network.max_peers': 20,
};
