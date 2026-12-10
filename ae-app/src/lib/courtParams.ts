// The court's numbers, read from the node's settings (GET /governance/params),
// so what the app says always matches what the chain enforces. Until they
// load, or if the node can't be reached, the network's defaults stand in.

export interface CourtParams {
  /** Days the defendant has to answer before the case goes to a jury. */
  responseDays: number;
  /** Days jurors have to seal a vote. */
  votingDays: number;
  /** Days jurors have to reveal a sealed vote. */
  revealDays: number;
  /** Days the losing side has to appeal. */
  appealDays: number;
  /** Minimum challenge stake, in points (also the withdrawal and dismissal fee). */
  minChallengeStake: number;
  /** Minimum juror stake, in points. */
  minJurorStake: number;
  /** Juror stake, % of savings. */
  jurorStakePercent: number;
  /** Percent-human score needed to sit on a jury. */
  jurorMinPercentHuman: number;
  /** % of a condemned account's savings that goes to the challenger. */
  bountyPercent: number;
  /** % of a losing challenger's stake that goes to the defendant. */
  defendantSharePercent: number;
  /** Days a defendant found human is protected from the same challenger. */
  protectionDays: number;
  /** Days a defendant found human is protected from everyone else. */
  protectionOthersDays: number;
  /** Days before a challenger may refile after a withdrawal or dismissal. */
  refileCooldownDays: number;
  /** Days a juror who never voted sits out of juries. */
  noShowSuspensionDays: number;
}

/** The network's defaults (ae-node src/config/defaults.ts). */
export const DEFAULT_COURT_PARAMS: CourtParams = {
  responseDays: 7,
  votingDays: 7,
  revealDays: 2,
  appealDays: 7,
  minChallengeStake: 1440,
  minJurorStake: 1440,
  jurorStakePercent: 5,
  jurorMinPercentHuman: 90,
  bountyPercent: 20,
  defendantSharePercent: 50,
  protectionDays: 180,
  protectionOthersDays: 30,
  refileCooldownDays: 30,
  noShowSuspensionDays: 30,
};

const KEYS: Record<keyof CourtParams, { key: string; scale?: number }> = {
  responseDays: { key: 'court.arbitration_response_days' },
  votingDays: { key: 'court.court_voting_days' },
  revealDays: { key: 'court.vote_reveal_days' },
  appealDays: { key: 'court.appeal_window_days' },
  minChallengeStake: { key: 'court.min_challenge_stake_points' },
  minJurorStake: { key: 'court.min_juror_stake_points' },
  jurorStakePercent: { key: 'court.juror_stake_percent' },
  jurorMinPercentHuman: { key: 'court.juror_min_percent_human' },
  bountyPercent: { key: 'court.bounty_percent' },
  defendantSharePercent: { key: 'court.forfeited_challenger_def_share', scale: 100 },
  protectionDays: { key: 'court.protection_window_days' },
  protectionOthersDays: { key: 'court.protection_window_others_days' },
  refileCooldownDays: { key: 'court.refile_cooldown_days' },
  noShowSuspensionDays: { key: 'court.no_show_suspension_days' },
};

/** Court numbers from the node's settings list ({key, value} entries); anything missing keeps its default. */
export function courtParamsFrom(list: unknown): CourtParams {
  const values = new Map<string, unknown>();
  if (Array.isArray(list)) {
    for (const e of list) {
      if (e && typeof e === 'object' && typeof (e as { key?: unknown }).key === 'string') {
        values.set((e as { key: string }).key, (e as { value?: unknown }).value);
      }
    }
  }
  const out = { ...DEFAULT_COURT_PARAMS };
  for (const name of Object.keys(KEYS) as Array<keyof CourtParams>) {
    const v = values.get(KEYS[name].key);
    if (typeof v === 'number' && Number.isFinite(v)) out[name] = v * (KEYS[name].scale ?? 1);
  }
  return out;
}

/** "7 days", "1 day", or hours and minutes for the short windows of a test network. */
export function daysText(d: number): string {
  if (d >= 1) {
    const n = Math.round(d * 10) / 10;
    return `${n.toLocaleString('en-US')} ${n === 1 ? 'day' : 'days'}`;
  }
  const hours = d * 24;
  if (hours >= 1) {
    const n = Math.round(hours);
    return `${n} ${n === 1 ? 'hour' : 'hours'}`;
  }
  const mins = Math.max(1, Math.round(hours * 60));
  return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
}

/** "1,440" */
export function pointsText(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** "5%", "12.5%" */
export function percentText(n: number): string {
  return `${Math.round(n * 100) / 100}%`;
}

/** "half", "a quarter", or "40%" of something. */
export function shareText(percent: number): string {
  if (percent === 50) return 'half';
  if (percent === 25) return 'a quarter';
  if (percent === 75) return 'three quarters';
  return percentText(percent);
}
