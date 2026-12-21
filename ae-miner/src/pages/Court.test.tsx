import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Court from './Court';
import { api } from '../lib/api';
import type { JuryAssignment } from '../lib/api';

// Filing a challenge stakes the miner's own Earned points on the claim that an
// account isn't a real human. This flow test guards the request: the app must
// send the defendant id, case type, stake percentage, and (when provided) the
// opening argument, signed as the challenger — and surface a rejected filing
// instead of silently swallowing it.

vi.mock('../lib/keys', () => ({
  loadMinerWallet: () => ({ accountId: 'me', privateKey: 'priv', publicKey: 'pub' }),
}));

vi.mock('../lib/websocket', () => ({ wsClient: { on: vi.fn(() => () => {}) } }));

vi.mock('../lib/api', () => ({
  api: {
    getJuryDuty: vi.fn(),
    getMyCases: vi.fn(),
    fileChallenge: vi.fn(),
    getParams: vi.fn(async () => ({ success: false, data: {} as never })),
  },
}));

const mockApi = vi.mocked(api);

const receipt = { status: 'pending' as const, type: 'court_file', caseId: 'c'.repeat(40) };

async function openFileTabAndFill(defendant: string, argument: string) {
  // Data loads on mount; wait for the tab bar, then switch to File Challenge.
  fireEvent.click(await screen.findByRole('button', { name: 'File Challenge' }));
  fireEvent.change(screen.getByPlaceholderText('Their full account ID'), { target: { value: defendant } });
  fireEvent.change(screen.getByPlaceholderText(/Lay out your evidence/), {
    target: { value: argument },
  });
}

describe('Court file-challenge flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getJuryDuty.mockResolvedValue({ success: true, data: [] });
    mockApi.getMyCases.mockResolvedValue({ success: true, data: [] });
  });

  afterEach(() => cleanup());

  it('files with the defendant, case type, stake percent, and opening argument', async () => {
    mockApi.fileChallenge.mockResolvedValue({ success: true, data: receipt });

    render(<MemoryRouter><Court /></MemoryRouter>);
    await openFileTabAndFill('acc_bad', 'clearly a bot: posts every 3 seconds, 24/7');
    fireEvent.click(screen.getByRole('button', { name: /File challenge with a 5% stake/ }));

    await waitFor(() => expect(mockApi.fileChallenge).toHaveBeenCalledTimes(1));

    // api.fileChallenge signs a court_file operation on this device: the page
    // passes the wallet as signer and the exact fields to sign.
    const [signer, fields] = mockApi.fileChallenge.mock.calls[0];
    expect(signer).toMatchObject({ accountId: 'me', privateKey: 'priv' });
    expect(fields).toEqual({
      defendantId: 'acc_bad',
      caseType: 'not_human',
      counterpartId: '',
      stakePercent: 5,
      text: 'clearly a bot: posts every 3 seconds, 24/7',
      attachments: [],
    });
    expect(await screen.findByText(/Challenge sent\. It is filed in the next block/)).toBeTruthy();
  });

  it('surfaces the error when a filing is rejected', async () => {
    mockApi.fileChallenge.mockResolvedValue({
      success: false,
      data: receipt,
      error: { code: 'OP_NOT_APPLICABLE', message: 'You cannot challenge your own account' },
    });

    render(<MemoryRouter><Court /></MemoryRouter>);
    await openFileTabAndFill('acc_bad', 'suspicious');
    fireEvent.click(screen.getByRole('button', { name: /File challenge with a 5% stake/ }));

    expect(await screen.findByText('You cannot challenge your own account')).toBeTruthy();
  });
});

describe('Court jury duty', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getMyCases.mockResolvedValue({ success: true, data: [] });
  });
  afterEach(() => cleanup());

  const duty = (over: Partial<JuryAssignment>): JuryAssignment => ({
    caseId: 'c'.repeat(40), round: 1, seat: 1, stake: '144000000000', status: 'voting', caseType: 'not_human',
    defendantId: 'acc_bad', commitDeadline: Math.floor(Date.now() / 1000) + 86400, revealDeadline: null, committed: false, revealed: false,
    ...over,
  });

  it('counts a seat that needs a sealed vote, and one that needs a reveal', async () => {
    mockApi.getJuryDuty.mockResolvedValue({
      success: true,
      data: [duty({}), duty({ caseId: 'd'.repeat(40), status: 'revealing', committed: true, revealDeadline: Math.floor(Date.now() / 1000) + 86400 })],
    });
    render(<MemoryRouter><Court /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Jury Duty (2)' })).toBeTruthy();
    expect(screen.getByText(/Your sealed vote is needed/)).toBeTruthy();
    expect(screen.getByText(/Reveal your vote/)).toBeTruthy();
  });

  it('does not count a seat whose vote is sealed while voting is still open', async () => {
    mockApi.getJuryDuty.mockResolvedValue({ success: true, data: [duty({ committed: true })] });
    render(<MemoryRouter><Court /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Jury Duty (0)' })).toBeTruthy();
    expect(screen.getByText(/Your vote is sealed/)).toBeTruthy();
  });

  it('opens File Challenge with the account filled in when sent from All Accounts', async () => {
    const suspect = 'e'.repeat(40);
    render(<MemoryRouter initialEntries={[`/court?challenge=${suspect}`]}><Court /></MemoryRouter>);
    const field = (await screen.findByPlaceholderText('Their full account ID')) as HTMLInputElement;
    expect(field.value).toBe(suspect);
  });
});
