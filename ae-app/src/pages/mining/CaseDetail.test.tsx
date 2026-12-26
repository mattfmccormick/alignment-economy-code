import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import CaseDetail from './CaseDetail';
import { api, revealVote, sealVote, type CaseArgument, type CaseHeader, type JurorRow } from '../../lib/api';
import { computeVoteCommitment, deriveVoteSalt } from '../../lib/court-ops';

// The miner's court page: the wallet's case page from the challenger's and the
// juror's seats. A juror seals a vote from the Vote step with both sides in
// view, then reveals it once voting closes; a challenger can withdraw from the
// Respond step; any step can be opened ahead.

const ME = 'miner-me-000000000000000000000000000000000';
const OTHER = 'challenger-0000000000000000000000000000000';
const DEFENDANT = 'defendant-00000000000000000000000000000000';
const KEY = 'ab'.repeat(32);
const BINDING = { networkId: 'ae-local', genesisHash: 'cd'.repeat(32) };

let me = ME;
vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: me, privateKey: 'ab'.repeat(32), publicKey: 'pub' }),
}));
vi.mock('../../lib/hash', () => ({ hashFileSHA256: vi.fn(async () => 'b'.repeat(64)) }));
vi.mock('../../lib/websocket', () => ({ wsClient: { on: vi.fn(() => () => {}) } }));
const mockedApi = vi.hoisted(() => ({
    getCase: vi.fn(),
    withdrawCase: vi.fn(),
    appealCase: vi.fn(),
    submitCaseArgument: vi.fn(),
    getParams: vi.fn(async () => ({ success: false, data: {} as never })),
  }));
vi.mock('../../lib/api', async (importOriginal) => ({
  errorText: (await importOriginal<typeof import('../../lib/api')>()).errorText,
  ApiError: (await importOriginal<typeof import('../../lib/api')>()).ApiError,
  api: mockedApi, strictApi: mockedApi,
  sealVote: vi.fn(),
  revealVote: vi.fn(),
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-local', genesisHash: 'cd'.repeat(32) })),
}));

const mockApi = vi.mocked(api);
const mockSeal = vi.mocked(sealVote);
const mockReveal = vi.mocked(revealVote);
const now = Math.floor(Date.now() / 1000);
const receipt = { status: 'pending' as const, type: 'court_vote_commit', caseId: 'case-1' };

function header(over: Partial<CaseHeader>): CaseHeader {
  return {
    id: 'case-1', type: 'not_human', challengerId: OTHER, defendantId: DEFENDANT, counterpartId: null,
    challengerStake: '500000000000', challengerStakePercent: 5, status: 'voting', round: 1,
    filedAt: now - 3600, filedHeight: 5, arbitrationDeadline: now, trialDemanded: true, jurySeedHeight: 7,
    seatedAt: now - 60, commitDeadline: now + 5 * 86400, revealDeadline: null, firstVerdict: null, firstVerdictAt: null,
    appealDeadline: null, appealedBy: null, appealStake: '0', appealStakePercent: 0, finalVerdict: null,
    outcome: null, outcomeReason: null, closedAt: null, closedHeight: null,
    ...over,
  };
}

const evidence: CaseArgument = {
  id: 'a1', caseId: 'case-1', seq: 1, submitterId: OTHER, role: 'challenger', text: 'Stock photo selfie.',
  attachments: [{ name: 'search.png', hash: 'c'.repeat(64) }], offers: [], createdAt: 1, height: 5,
};

function seat(n: number, id: string, over: Partial<JurorRow> = {}): JurorRow {
  return { round: 1, seat: n, jurorAccountId: id, minerId: `m${n}`, stake: '144000000000', seatedAt: now - 60, committed: false, revealed: false, commitment: null, vote: null, ...over };
}

const jurors: JurorRow[] = [seat(1, ME), seat(2, 'juror-2', { committed: true, commitment: 'e'.repeat(64) }), seat(3, 'juror-3')];

function renderCase() {
  return render(
    <MemoryRouter initialEntries={['/mining/court/case-1']}>
      <Routes>
        <Route path="/mining/court/:id" element={<CaseDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('CaseDetail (miner)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    me = ME;
  });
  afterEach(() => cleanup());

  it('lets a juror seal a vote from the Vote step, with the evidence in view', async () => {
    mockApi.getCase.mockResolvedValue({ success: true, data: { case: header({}), jury: jurors, arguments: [evidence] } });
    mockSeal.mockResolvedValue({ success: true, data: receipt });
    renderCase();

    expect(await screen.findByText("You're on the jury")).toBeTruthy();
    expect(screen.getByText('Your vote')).toBeTruthy();
    expect(screen.getByText(/search\.png/)).toBeTruthy();
    expect(screen.getByText(OTHER)).toBeTruthy();
    expect(screen.getByText('Voted (sealed)')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Not human' }));
    await waitFor(() => expect(mockSeal).toHaveBeenCalledTimes(1));
    const [signer, caseId, round, vote] = mockSeal.mock.calls[0];
    expect(signer.accountId).toBe(ME);
    expect([caseId, round, vote]).toEqual(['case-1', 1, 'not_human']);
    expect(await screen.findByText(/Sent\. It takes effect in the next block/)).toBeTruthy();
  });

  it('shows the error when a sealed vote is refused', async () => {
    mockApi.getCase.mockResolvedValue({ success: true, data: { case: header({}), jury: jurors, arguments: [] } });
    mockSeal.mockResolvedValue({ success: false, data: receipt, error: { code: 'OP_NOT_APPLICABLE', message: 'voting is closed for this case' } });
    renderCase();
    fireEvent.click(await screen.findByRole('button', { name: 'Human' }));
    expect(await screen.findByText('voting is closed for this case')).toBeTruthy();
  });

  it('reveals the vote it sealed, found by matching the public seal', async () => {
    const salt = deriveVoteSalt(KEY, BINDING, 'case-1', 1);
    const commitment = computeVoteCommitment(BINDING, 'case-1', 1, ME, 'not_human', salt);
    mockApi.getCase.mockResolvedValue({
      success: true,
      data: {
        case: header({ status: 'revealing', revealDeadline: now + 2 * 86400 }),
        jury: [seat(1, ME, { committed: true, commitment }), jurors[1], seat(3, 'juror-3', { committed: true, revealed: true, commitment: 'f'.repeat(64), vote: 'human' })],
        arguments: [],
      },
    });
    mockReveal.mockResolvedValue({ success: true, data: { ...receipt, type: 'court_vote_reveal' } });
    renderCase();
    fireEvent.click(await screen.findByRole('button', { name: 'Reveal my vote' }));
    await waitFor(() => expect(mockReveal).toHaveBeenCalledTimes(1));
    expect(mockReveal.mock.calls[0].slice(1)).toEqual(['case-1', 1, 'not_human']);
    expect(screen.getByText('Voted human')).toBeTruthy();
  });

  it('lets the challenger withdraw during arbitration and preview later steps', async () => {
    me = OTHER;
    mockApi.getCase.mockResolvedValue({
      success: true,
      data: { case: header({ status: 'arbitration', challengerStake: '144000000000', commitDeadline: null, seatedAt: null }), jury: [], arguments: [evidence] },
    });
    mockApi.withdrawCase.mockResolvedValue({ success: true, data: { ...receipt, type: 'court_withdraw' } });
    renderCase();

    expect(await screen.findByText('You filed this')).toBeTruthy();
    expect(screen.getByText(/the 1,440 minimum/)).toBeTruthy();
    expect(screen.getByText('Your evidence')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Step 6: Case settled' }));
    expect(screen.getByText(/You lose your 1,440\.00 points/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Step 2: The defendant answers' }));
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw the case' }));
    await waitFor(() => expect(mockApi.withdrawCase).toHaveBeenCalledTimes(1));
  });

  it('lets a losing challenger appeal by staking the same share again, showing the points it costs', async () => {
    me = OTHER;
    mockApi.getCase.mockResolvedValue({
      success: true,
      data: {
        case: header({ status: 'verdict_pending', firstVerdict: 'innocent', firstVerdictAt: now, appealDeadline: now + 7 * 86400, challengerAppealStake: '250000000000' }),
        jury: [],
        arguments: [],
      },
    });
    mockApi.appealCase.mockResolvedValue({ success: true, data: { ...receipt, type: 'court_appeal' } });
    renderCase();
    expect(await screen.findByText(/You stake 2,500\.00 points \(5% of your savings, at least 1,440\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Appeal to a new jury (stake 2,500.00 points)' }));
    await waitFor(() => expect(mockApi.appealCase).toHaveBeenCalledTimes(1));
    expect(mockApi.appealCase.mock.calls[0][2]).toBe(5);
  });
});
