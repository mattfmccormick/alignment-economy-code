import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { courtParamsFrom, daysText, DEFAULT_COURT_PARAMS } from './courtParams';
import { courtSteps, minerCourtSteps } from './courtSteps';
import { useCourtParams } from './useCourtParams';
import { api } from './api';

// The court copy reads its numbers from the node's settings, not from
// constants in the app, so a network that changes them says the right thing.

vi.mock('./api', () => ({ api: { getParams: vi.fn() } }));

const nodeSettings = [
  { key: 'court.arbitration_response_days', value: 10 },
  { key: 'court.min_challenge_stake_points', value: 2000 },
  { key: 'court.forfeited_challenger_def_share', value: 0.4 },
  { key: 'court.bounty_percent', value: 25 },
  { key: 'court.protection_window_days', value: 90 },
  { key: 'court.protection_window_others_days', value: 0 },
  { key: 'unrelated.setting', value: 'x' },
];

describe('court settings in the app', () => {
  afterEach(() => cleanup());

  it('maps the node settings, keeping defaults for anything missing', () => {
    const p = courtParamsFrom(nodeSettings);
    expect(p.responseDays).toBe(10);
    expect(p.minChallengeStake).toBe(2000);
    expect(p.defendantSharePercent).toBe(40);
    expect(p.protectionOthersDays).toBe(0);
    expect(p.votingDays).toBe(DEFAULT_COURT_PARAMS.votingDays);
    expect(courtParamsFrom(null)).toEqual(DEFAULT_COURT_PARAMS);
  });

  it('writes the steps with those numbers', () => {
    const text = JSON.stringify(courtSteps(courtParamsFrom(nodeSettings)));
    expect(text).toContain('Up to 10 days');
    expect(text).toContain('2,000');
    expect(text).toContain('25%');
    expect(text).toContain('90 days');
    expect(text).not.toContain('1,440 of');
    expect(text).not.toContain('180 days');
    expect(text).not.toContain('anyone else for');
    expect(daysText(100 / 86_400)).toBe('2 minutes');
  });

  it('writes the miner seats\' steps (Mining, Court) with those numbers too', () => {
    const text = JSON.stringify(minerCourtSteps(courtParamsFrom(nodeSettings)));
    expect(text).toContain('Up to 10 days');
    expect(text).toContain('2,000');
    expect(text).toContain('25%');
    expect(text).toContain('90 days');
    expect(text).not.toContain('180 days');
    expect(text).not.toContain('anyone else for');
  });

  it('loads them from the node', async () => {
    vi.mocked(api.getParams).mockResolvedValue({ success: true, data: { params: nodeSettings } } as never);
    function Probe() {
      const p = useCourtParams();
      return <p>stake {p.minChallengeStake}</p>;
    }
    render(<Probe />);
    expect(await screen.findByText('stake 2000')).toBeTruthy();
  });
});
