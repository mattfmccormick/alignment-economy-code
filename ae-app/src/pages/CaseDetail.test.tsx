import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { CaseDetail } from './CaseDetail';
import { api } from '../lib/api';
import { caseProgress } from '../lib/courtSteps';
import type { CaseArgumentData, CourtCaseData } from '../lib/types';

// The defendant's court page: who says what, a tracker of the six steps where
// any step can be opened to see what it looks like, the evidence against them,
// and a response that can carry files and an offer to meet.

vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'defendant-account-0000000000000000000000', privateKey: 'priv', publicKey: 'pub' }),
}));
vi.mock('../lib/hash', () => ({ hashFileSHA256: vi.fn(async () => 'b'.repeat(64)) }));
vi.mock('../lib/websocket', () => ({ wsClient: { on: vi.fn(() => () => {}) } }));
vi.mock('../lib/api', () => ({
  api: {
    getCase: vi.fn(),
    submitCaseArgument: vi.fn(),
    demandTrial: vi.fn(),
    appealCase: vi.fn(),
    getParams: vi.fn(async () => ({ success: false, data: {} as never })),
  },
}));

const mockApi = vi.mocked(api);

const CHALLENGER = 'challenger-account-00000000000000000000000';
const DEFENDANT = 'defendant-account-0000000000000000000000';

const now = Math.floor(Date.now() / 1000);

const baseCase: CourtCaseData = {
  id: 'case-1',
  type: 'not_human',
  challengerId: CHALLENGER,
  defendantId: DEFENDANT,
  counterpartId: null,
  challengerStake: '500000000000',
  challengerStakePercent: 5,
  status: 'arbitration',
  round: 1,
  filedAt: now - 3600,
  filedHeight: 10,
  arbitrationDeadline: now + 6 * 86400,
  trialDemanded: false,
  jurySeedHeight: null,
  seatedAt: null,
  commitDeadline: null,
  revealDeadline: null,
  firstVerdict: null,
  firstVerdictAt: null,
  appealDeadline: null,
  appealedBy: null,
  appealStake: '0',
  appealStakePercent: 0,
  finalVerdict: null,
  outcome: null,
  outcomeReason: null,
  closedAt: null,
  closedHeight: null,
};

const receipt = { status: 'pending' as const, type: 'court_argue', caseId: 'case-1' };

const evidence: CaseArgumentData = {
  id: 'a1',
  caseId: 'case-1',
  seq: 1,
  submitterId: CHALLENGER,
  role: 'challenger',
  text: 'The selfie is a stock photo.',
  attachments: [{ name: 'reverse-image-search.png', hash: 'c'.repeat(64) }],
  offers: [],
  createdAt: 1,
  height: 10,
};

function renderCase() {
  return render(
    <MemoryRouter initialEntries={['/court/case-1']}>
      <Routes>
        <Route path="/court/:id" element={<CaseDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('caseProgress', () => {
  it('maps every status to a step', () => {
    expect(caseProgress('arbitration')).toEqual({ current: 'respond', endedEarly: null });
    expect(caseProgress('jury_pending').current).toBe('jury');
    expect(caseProgress('voting').current).toBe('vote');
    expect(caseProgress('revealing').current).toBe('vote');
    expect(caseProgress('verdict_pending').current).toBe('verdict');
    expect(caseProgress('settled').current).toBe('final');
    expect(caseProgress('withdrawn')).toEqual({ current: 'respond', endedEarly: 'withdrawn' });
    expect(caseProgress('dismissed')).toEqual({ current: 'jury', endedEarly: 'dismissed' });
  });
});

describe('CaseDetail (defendant)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getCase.mockResolvedValue({
      success: true,
      data: { case: baseCase, jury: [], arguments: [evidence] },
    });
  });
  afterEach(() => cleanup());

  it('shows full account ids and the evidence against you with its files', async () => {
    renderCase();
    expect(await screen.findByText(CHALLENGER)).toBeTruthy();
    expect(screen.getByText(DEFENDANT)).toBeTruthy();
    expect(screen.getByText('Evidence against you')).toBeTruthy();
    expect(screen.getByText(/reverse-image-search\.png/)).toBeTruthy();
    expect(screen.getByText('You are here')).toBeTruthy();
    expect(screen.getByText('Tell your side')).toBeTruthy();
  });

  it('opens a later step as an example when tapped', async () => {
    renderCase();
    fireEvent.click(await screen.findByRole('button', { name: 'Step 4: The jury votes' }));
    expect(screen.getByText('Coming up')).toBeTruthy();
    expect(screen.getByText(/Example\. This is what this step looks like/)).toBeTruthy();
    expect(screen.getByText(/2 of 3 jurors have voted/)).toBeTruthy();
  });

  it('posts a response with a file and an offer to meet', async () => {
    mockApi.submitCaseArgument.mockResolvedValue({ success: true, data: receipt });
    renderCase();
    await screen.findByText('Post your response');

    fireEvent.change(screen.getByPlaceholderText(/Tell your side/), { target: { value: 'That selfie is me.' } });
    const file = new File(['bytes'], 'my-selfie.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } });
    await screen.findByText('Ready');
    fireEvent.click(screen.getByRole('button', { name: 'I can meet in person' }));
    fireEvent.click(screen.getByRole('button', { name: 'Post response' }));

    await waitFor(() => expect(mockApi.submitCaseArgument).toHaveBeenCalledTimes(1));
    // api.submitCaseArgument signs the request itself; the page passes the
    // wallet as signer and the exact payload to sign.
    const [caseId, signer, payload] = mockApi.submitCaseArgument.mock.calls[0];
    expect(caseId).toBe('case-1');
    expect(signer.accountId).toBe('defendant-account-0000000000000000000000');
    expect(payload).toEqual({
      text: 'That selfie is me.',
      attachments: [{ name: 'my-selfie.jpg', hash: 'b'.repeat(64) }],
      offers: ['in_person'],
    });
    // It lands in the next block, so the page says it was sent.
    expect(await screen.findByText(/Sent. It takes effect in the next block/)).toBeTruthy();
  });

  it('asks for a jury now with a signed demand', async () => {
    mockApi.demandTrial.mockResolvedValue({ success: true, data: { ...receipt, type: 'court_demand_trial' } });
    renderCase();
    fireEvent.click(await screen.findByRole('button', { name: 'Ask for a jury now' }));
    await waitFor(() => expect(mockApi.demandTrial).toHaveBeenCalledTimes(1));
    expect(mockApi.demandTrial.mock.calls[0][0]).toBe('case-1');
    expect(await screen.findByText(/Sent. It takes effect in the next block/)).toBeTruthy();
  });

  it('shows sealed and revealed votes, and lets a defendant found not human appeal for free', async () => {
    const jury = [1, 2, 3].map((seat) => ({
      round: 1, seat, jurorAccountId: `juror-${seat}`.padEnd(40, '0'), minerId: `m${seat}`, stake: '144000000000', seatedAt: now,
      committed: true, revealed: true, commitment: 'e'.repeat(64), vote: 'not_human' as const,
    }));
    mockApi.getCase.mockResolvedValue({
      success: true,
      data: {
        case: { ...baseCase, status: 'verdict_pending', firstVerdict: 'guilty', firstVerdictAt: now, appealDeadline: now + 7 * 86400 },
        jury,
        arguments: [evidence],
      },
    });
    mockApi.appealCase.mockResolvedValue({ success: true, data: { ...receipt, type: 'court_appeal' } });
    renderCase();
    expect(await screen.findByText('Not human')).toBeTruthy();
    expect(screen.getByText(/Free for you/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Appeal to a new jury (free)' }));
    await waitFor(() => expect(mockApi.appealCase).toHaveBeenCalledTimes(1));
    const [caseId, , stakePercent] = mockApi.appealCase.mock.calls[0];
    expect(caseId).toBe('case-1');
    expect(stakePercent).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Step 4: The jury votes' }));
    expect(screen.getByText(/3 of 3 jurors have voted. Every vote is revealed./)).toBeTruthy();
    expect(screen.getAllByText('Voted not human')).toHaveLength(3);
  });

  it('says a dismissal is not a verdict, and that a new filing can follow', async () => {
    mockApi.getCase.mockResolvedValue({
      success: true,
      data: { case: { ...baseCase, status: 'dismissed', outcome: 'dismissed', closedAt: now }, jury: [], arguments: [] },
    });
    renderCase();
    expect(await screen.findByText(/This was not a verdict/)).toBeTruthy();
    expect(screen.getByText(/file again after 30 days/)).toBeTruthy();
    expect(screen.queryByText(/Nobody was at fault/)).toBeNull();
  });

  it('shows the error and keeps the draft when the post is rejected', async () => {
    mockApi.submitCaseArgument.mockResolvedValue({
      success: false,
      data: {} as never,
      error: { code: 'CASE_NOT_OPEN', message: 'Case is no longer open for arguments' },
    });
    renderCase();
    await screen.findByText('Post your response');
    fireEvent.change(screen.getByPlaceholderText(/Tell your side/), { target: { value: 'Too late?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post response' }));

    expect(await screen.findByText('Case is no longer open for arguments')).toBeTruthy();
    expect((screen.getByPlaceholderText(/Tell your side/) as HTMLTextAreaElement).value).toBe('Too late?');
  });
});

describe('CaseDetail (someone looking at another person\'s case)', () => {
  const OTHER = 'e'.repeat(40);
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getCase.mockResolvedValue({
      success: true,
      data: { case: { ...baseCase, challengerId: OTHER, defendantId: 'f'.repeat(40) }, jury: [], arguments: [] },
    });
  });
  afterEach(() => cleanup());

  it('describes the case in the third person, not as if it were theirs', async () => {
    renderCase();
    expect(await screen.findByText('How this case works')).toBeTruthy();
    expect(screen.getByText('The defendant answers')).toBeTruthy();
    expect(screen.getByText('The case is here')).toBeTruthy();
    expect(screen.queryByText('Tell your side')).toBeNull();
    expect(screen.queryByText('You are here')).toBeNull();
    expect(screen.queryByText(/If you convince the challenger/)).toBeNull();
    expect(screen.getByText('Only the challenger or defendant can post on this case.')).toBeTruthy();
  });
});

