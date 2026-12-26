// The court process as six steps, in two phases, so a person pulled into court
// can see where they are and what comes next (a delivery tracker for a case).
//
// Every number (windows, stakes, shares, protection) comes from the node's
// settings (lib/courtParams.ts, loaded by lib/useCourtParams.ts), so the copy
// matches what the chain enforces; COURT_STEPS holds the network defaults. The
// court runs on chain: every step happens in a block, on every node at once.

import { DEFAULT_COURT_PARAMS, daysText, percentText, pointsText, shareText, type CourtParams } from './courtParams';

export type CourtStepId = 'filed' | 'respond' | 'jury' | 'vote' | 'verdict' | 'final';

export interface CourtStep {
  id: CourtStepId;
  /** Short label under the tracker dot. */
  label: string;
  phase: 'Arbitration' | 'Court';
  title: string;
  /** How long the step can take. */
  time: string;
  /** What happens, in plain words, one line each. */
  points: string[];
}

/**
 * Who is reading. The defendant is spoken to ("your points freeze"); anyone
 * else (the challenger, or someone looking through all the cases) reads the
 * same steps about the defendant.
 */
export type CourtReader = 'defendant' | 'onlooker';

/** A miner's seat on a case: the challenger who filed it, a juror, or neither. */
export type CourtSeat = 'challenger' | 'juror' | 'observer';

/** A step as a miner reads it, with what it means for each seat. */
export interface MinerCourtStep extends CourtStep {
  forYou: Record<CourtSeat, string>;
}

/** The six steps, with this network's numbers, worded for this reader. */
export function courtSteps(p: CourtParams = DEFAULT_COURT_PARAMS, reader: CourtReader = 'defendant'): CourtStep[] {
  const steps = defendantSteps(p);
  if (reader === 'defendant') return steps;
  const others = p.protectionOthersDays > 0 ? ` (anyone else for ${daysText(p.protectionOthersDays)})` : '';
  const about: Record<CourtStepId, Partial<CourtStep>> = {
    filed: {
      points: [
        "A miner says this account isn't a real, unique person, and stakes their own points on it.",
        "The defendant's earned points freeze right away. Their daily points still work.",
      ],
    },
    respond: {
      title: 'The defendant answers',
      points: [
        'The defendant reads the claim and answers, with photos, documents or a voice clip, and can offer a live call or to meet in person.',
        `If the challenger is convinced, they can drop the case. The defendant then gets ${pointsText(p.minChallengeStake)} of their points for the trouble.`,
        `After ${daysText(p.responseDays)} it goes to a jury. The defendant can ask for one sooner.`,
        'Everything either side posts is kept on the public chain, up to 5,000 characters a post.',
      ],
    },
    jury: {
      points: [
        steps[2].points[0],
        'Nobody who had a vouch with either side when the case was filed can sit. Everyone can see who the jurors are.',
        steps[2].points[2],
        `If a jury still can't be seated, the case is dismissed: the challenger pays ${pointsText(p.minChallengeStake)} points into the network's fee pool, every other stake goes back, and they can file against the same account again after ${daysText(p.refileCooldownDays)}.`,
      ],
    },
    vote: {
      points: [steps[3].points[0], steps[3].points[1], 'Both sides can keep adding to what they posted until the verdict.'],
    },
    verdict: {
      points: [
        'It takes a majority of the whole jury to find the account not human. A tie, or jurors who never voted, count for the defendant.',
        `Nothing moves yet. The losing side has ${daysText(p.appealDays)} to appeal to a fresh jury of the same size, with nobody from the first. The defendant appeals for free. One appeal per case.`,
      ],
    },
    final: {
      points: [
        `Found human: the freeze lifts, the defendant gets ${shareText(p.defendantSharePercent)} of the challenger's stake, and that challenger can't challenge them again for ${daysText(p.protectionDays)}${others}.`,
        steps[5].points[1],
        steps[5].points[2],
      ],
    },
  };
  return steps.map((s) => ({ ...s, ...about[s.id] }));
}

function defendantSteps(p: CourtParams): CourtStep[] {
  const others = p.protectionOthersDays > 0 ? ` (anyone else for ${daysText(p.protectionOthersDays)})` : '';
  return [
    {
      id: 'filed',
      label: 'Filed',
      phase: 'Arbitration',
      title: 'Challenge filed',
      time: 'Day 0',
      points: [
        "A miner says this account isn't a real, unique person, and stakes their own points on it.",
        'Your earned points freeze right away. Daily points still work.',
      ],
    },
    {
      id: 'respond',
      label: 'Respond',
      phase: 'Arbitration',
      title: 'Tell your side',
      time: `Up to ${daysText(p.responseDays)}`,
      points: [
        'Read what they say, then answer. Add photos, documents or a voice clip, and offer a live call or to meet in person.',
        `If you convince the challenger, they can drop the case. You get ${pointsText(p.minChallengeStake)} of their points for the trouble.`,
        `After ${daysText(p.responseDays)} it goes to a jury. You can ask for one sooner.`,
        'Everything either side posts is kept on the public chain, up to 5,000 characters a post.',
      ],
    },
    {
      id: 'jury',
      label: 'Jury',
      phase: 'Court',
      title: 'A jury is picked',
      time: 'A few seconds',
      points: [
        `3 to 11 miners are drawn at random from a block that did not exist yet when the jury was called, more as the network grows. Each is at least ${percentText(p.jurorMinPercentHuman)} human, took part in the last 30 days (kept a computer on duty, reviewed someone or voted on a jury) and gets one seat.`,
        'Nobody who had a vouch with you, or with the challenger, when the case was filed can sit. Everyone can see who the jurors are.',
        `Each juror stakes ${percentText(p.jurorStakePercent)} of their own savings (at least ${pointsText(p.minJurorStake)} points) to sit.`,
        `If a jury still can't be seated, the case is dismissed: the challenger pays ${pointsText(p.minChallengeStake)} points into the network's fee pool, every other stake goes back, and they can file against you again after ${daysText(p.refileCooldownDays)}.`,
      ],
    },
    {
      id: 'vote',
      label: 'Vote',
      phase: 'Court',
      title: 'The jury votes',
      time: `Up to ${daysText(p.votingDays)}, then ${daysText(p.revealDays)} to reveal`,
      points: [
        'Jurors read both sides, then lock in a sealed vote: human or not human. Nobody can see a sealed vote.',
        'Then each juror reveals their vote. A juror who never votes or never reveals loses their stake.',
        'You can keep adding to your side until the verdict.',
      ],
    },
    {
      id: 'verdict',
      label: 'Verdict',
      phase: 'Court',
      title: 'Verdict and appeal',
      time: `${daysText(p.appealDays)} to appeal`,
      points: [
        'It takes a majority of the whole jury to find you not human. A tie, or jurors who never voted, count for you.',
        `Nothing moves yet. The losing side has ${daysText(p.appealDays)} to appeal to a fresh jury of the same size, with nobody from the first. You appeal for free. One appeal per case.`,
      ],
    },
    {
      id: 'final',
      label: 'Final',
      phase: 'Court',
      title: 'Case settled',
      time: 'After the appeal window',
      points: [
        `Found human: your freeze lifts, you get ${shareText(p.defendantSharePercent)} of the challenger's stake, and that challenger can't challenge you again for ${daysText(p.protectionDays)}${others}.`,
        `Found not human: the account closes. ${percentText(p.bountyPercent)} of its savings go to the challenger and the rest is burned.`,
        "Jurors who voted with the final verdict get their stake back plus a share of the others'.",
      ],
    },
  ];
}

/**
 * The six steps seen from a miner's seats (Mining, Court): the challenger who
 * filed the case and the juror who decides it, with what each step means for
 * each seat. Same six steps as courtSteps, with this network's numbers.
 */
export function minerCourtSteps(p: CourtParams = DEFAULT_COURT_PARAMS): MinerCourtStep[] {
  const others = p.protectionOthersDays > 0 ? ` (from anyone else for ${daysText(p.protectionOthersDays)})` : '';
  const jurorStake = `${percentText(p.jurorStakePercent)} of your savings (at least ${pointsText(p.minJurorStake)} points)`;
  return [
    {
      id: 'filed',
      label: 'Filed',
      phase: 'Arbitration',
      title: 'Challenge filed',
      time: 'Day 0',
      points: [
        `A miner says an account isn't a real, unique person, and stakes at least ${pointsText(p.minChallengeStake)} of their own points on it.`,
        "The defendant's earned points freeze right away. Their daily points still work.",
      ],
      forYou: {
        challenger: 'Your stake is locked. You get it back if the jury agrees with you.',
        juror: 'Jurors are not involved yet.',
        observer: 'Anyone can read the case. Only the two sides can post.',
      },
    },
    {
      id: 'respond',
      label: 'Respond',
      phase: 'Arbitration',
      title: 'The defendant answers',
      time: `Up to ${daysText(p.responseDays)}`,
      points: [
        'The defendant tells their side: text, photos, documents, a voice clip, and an offer to do a live call or meet in person.',
        'Both sides can keep posting until the verdict.',
        `After ${daysText(p.responseDays)} it goes to a jury. The defendant can ask for one sooner.`,
      ],
      forYou: {
        challenger: `If their answer convinces you, withdraw. ${pointsText(p.minChallengeStake)} of your stake goes to them, the rest comes back, and you can't refile against them for ${daysText(p.refileCooldownDays)}.`,
        juror: "Jurors aren't drawn until this step ends.",
        observer: "Jurors aren't drawn until this step ends.",
      },
    },
    {
      id: 'jury',
      label: 'Jury',
      phase: 'Court',
      title: 'A jury is picked',
      time: 'A few seconds',
      points: [
        `3 to 11 miners are drawn at random from a block that did not exist yet when the jury was called, more as the network grows. Each is at least ${percentText(p.jurorMinPercentHuman)} human, took part in the last 30 days (kept a computer on duty, reviewed someone or voted on a jury) and gets one seat.`,
        'Neither side can sit, nor anyone who had vouched for either side when the case was filed, nor anyone who reviewed the defendant for the score being challenged.',
        `Each juror stakes ${percentText(p.jurorStakePercent)} of their own savings (at least ${pointsText(p.minJurorStake)} points) to sit.`,
        `A case can only be filed when at least 3 miners could sit. If a jury still can't be seated, it is dismissed: the challenger pays ${pointsText(p.minChallengeStake)} points into the network's fee pool, every other stake goes back, and the challenger can refile after ${daysText(p.refileCooldownDays)}.`,
      ],
      forYou: {
        challenger: "You can't pick the jury. The list is public once it's seated.",
        juror: `You were drawn. ${jurorStake} is staked on this case until it's final.`,
        observer: `If you're a miner, ${percentText(p.jurorMinPercentHuman)}+ human and took part in the last 30 days, you could be drawn for a case like this.`,
      },
    },
    {
      id: 'vote',
      label: 'Vote',
      phase: 'Court',
      title: 'The jury votes',
      time: `Up to ${daysText(p.votingDays)}, then ${daysText(p.revealDays)} to reveal`,
      points: [
        'Jurors read both sides, then lock in a sealed vote: human or not human. Nobody can read a sealed vote, not even the nodes.',
        'Once voting closes, each juror reveals their vote, and the network checks it matches the seal.',
      ],
      forYou: {
        challenger: 'You can keep adding evidence until the verdict.',
        juror: `Read both sides, seal your vote, then come back to reveal it. Skip either step and you lose your stake and sit out of juries for ${daysText(p.noShowSuspensionDays)}.`,
        observer: 'Each vote stays sealed until that juror reveals it.',
      },
    },
    {
      id: 'verdict',
      label: 'Verdict',
      phase: 'Court',
      title: 'Verdict and appeal',
      time: `${daysText(p.appealDays)} to appeal`,
      points: [
        'Not human takes a majority of the whole jury. A tie, or jurors who never voted, count for the defendant.',
        `Nothing moves yet. The side that lost has ${daysText(p.appealDays)} to appeal to a fresh jury of the same size, with nobody from the first. A challenger stakes again; a defendant appeals free. One appeal per case.`,
      ],
      forYou: {
        challenger: 'If the jury says human, you can appeal from this step by staking again.',
        juror: 'Your stake stays locked until the case is final, appeal included.',
        observer: 'Nothing moves until the appeal window closes.',
      },
    },
    {
      id: 'final',
      label: 'Final',
      phase: 'Court',
      title: 'Case settled',
      time: 'After the appeal window',
      points: [
        `Not human: the account closes. ${percentText(p.bountyPercent)} of its savings go to the challenger and the rest is burned.`,
        `Human: the freeze lifts. The challenger loses their stake (${shareText(p.defendantSharePercent)} to the defendant, the rest burned), and the defendant is protected from that challenger for ${daysText(p.protectionDays)}${others}.`,
      ],
      forYou: {
        challenger: `Win: your stake back plus ${percentText(p.bountyPercent)} of their savings. Lose: you lose your stake.`,
        juror:
          "Vote with the final verdict: your stake back plus a share of the stakes of jurors who didn't. Vote against it or skip: you lose your stake.",
        observer: "Jurors who voted with the final verdict get their stake back plus a share of the others'.",
      },
    },
  ];
}

/** The steps with the network's default numbers (labels and order never change). */
export const COURT_STEPS: CourtStep[] = courtSteps();

export function stepIndex(id: CourtStepId): number {
  return COURT_STEPS.findIndex((s) => s.id === id);
}

export interface CaseProgress {
  /** The step the case is on now (or was on when it ended early). */
  current: CourtStepId;
  /** Set when the case closed before a final verdict. */
  endedEarly: 'withdrawn' | 'dismissed' | null;
}

/** Where a case is, from its status. */
export function caseProgress(status: string): CaseProgress {
  switch (status) {
    case 'arbitration':
      return { current: 'respond', endedEarly: null };
    case 'withdrawn':
      return { current: 'respond', endedEarly: 'withdrawn' };
    case 'jury_pending':
      return { current: 'jury', endedEarly: null };
    case 'dismissed':
      return { current: 'jury', endedEarly: 'dismissed' };
    case 'voting':
    case 'revealing':
      return { current: 'vote', endedEarly: null };
    case 'verdict_pending':
      return { current: 'verdict', endedEarly: null };
    default:
      // settled
      return { current: 'final', endedEarly: null };
  }
}

/** Statuses during which a case is open and the defendant's savings are frozen. */
export const OPEN_CASE_STATUSES: ReadonlySet<string> = new Set(['arbitration', 'jury_pending', 'voting', 'revealing', 'verdict_pending']);

/** The verdict that stands now: the appeal jury's once there is one, else the first jury's. */
export function caseVerdict(c: { firstVerdict: 'guilty' | 'innocent' | null; finalVerdict: 'guilty' | 'innocent' | null }): 'guilty' | 'innocent' | null {
  return c.finalVerdict ?? c.firstVerdict;
}

/** "Step 2 of 6: Respond", or how the case closed early. */
export function whereLabel(status: string): string {
  const p = caseProgress(status);
  if (p.endedEarly === 'withdrawn') return 'Closed: challenger withdrew';
  if (p.endedEarly === 'dismissed') return 'Closed: dismissed';
  const i = stepIndex(p.current);
  return `Step ${i + 1} of 6: ${COURT_STEPS[i].label}`;
}

/** What the challenger claims, in plain words. */
export function claimText(caseType: string): string {
  return caseType === 'duplicate_account'
    ? 'says this is a second account of a person who already has one.'
    : "says no real, unique person is behind this account.";
}

/** "(5%)", or "(the 1,440 minimum)" when the chosen percentage came in under the filing floor. */
export function stakeNote(stake: string, percent: number | null | undefined, minStakePoints: number = DEFAULT_COURT_PARAMS.minChallengeStake): string {
  try {
    // Points to base units (8 decimals).
    if (BigInt(stake) === BigInt(Math.round(minStakePoints * 100)) * 1_000_000n) return `(the ${pointsText(minStakePoints)} minimum)`;
  } catch {
    // not an integer string; fall through to the percentage
  }
  return percent != null ? `(${percent}%)` : '';
}
