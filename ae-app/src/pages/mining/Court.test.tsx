import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Court from './Court';
import { api, ApiError } from '../../lib/api';
import type { CaseHeader, JuryAssignment } from '../../lib/api';

// Filing a challenge stakes the miner's own Earned points on the claim that an
// account isn't a real human. This flow test guards the request: the app must
// send the defendant id, case type, stake percentage, and (when provided) the
// opening argument, signed as the challenger — and surface a rejected filing
// instead of silently swallowing it.

vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'me', privateKey: 'priv', publicKey: 'pub' }),
}));

vi.mock('../../lib/websocket', () => ({ wsClient: { on: vi.fn(() => () => {}) } }));

const mockedApi = vi.hoisted(() => ({
    getJuryDuty: vi.fn(),
    getMyCases: vi.fn(),
    listCases: vi.fn(),
    fileChallenge: vi.fn(),
    getParams: vi.fn(async () => ({ success: false, data: {} as never })),
  }));
vi.mock('../../lib/api', async (importOriginal) => ({
  errorText: (await importOriginal<typeof import('../../lib/api')>()).errorText,
  ApiError: (await importOriginal<typeof import('../../lib/api')>()).ApiError,
  api: mockedApi, strictApi: mockedApi,
}));

const mockApi = vi.mocked(api);

/** The All Cases answer: these cases, and counts as a node would send them. */
function caseList(data: CaseHeader[], counts = { all: data.length, open: data.length, closed: 0 }, total = data.length) {
  return { success: true, data, meta: { total, page: 1, limit: 25, counts } };
}

// The page remembers the last tab for the session; every test starts fresh.
beforeEach(() => {
  sessionStorage.clear();
  mockApi.listCases.mockResolvedValue(caseList([]));
});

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

  it("shows the node's own sentence when it refuses the filing, not the raw request text", async () => {
    const said = 'fewer than 3 miners could sit on a jury for this case right now, so it cannot be filed';
    mockApi.fileChallenge.mockRejectedValue(
      new ApiError(`API POST /court/challenges failed (400): {"success":false}`, 400, 'OP_NOT_APPLICABLE', { code: 'OP_NOT_APPLICABLE', message: said }),
    );
    render(<MemoryRouter><Court /></MemoryRouter>);
    await openFileTabAndFill('acc_bad', 'suspicious');
    fireEvent.click(screen.getByRole('button', { name: /File challenge with a 5% stake/ }));
    expect(await screen.findByText(said)).toBeTruthy();
    expect(screen.queryByText(/API POST/)).toBeNull();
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
    render(<MemoryRouter initialEntries={[`/mining/court?challenge=${suspect}`]}><Court /></MemoryRouter>);
    const field = (await screen.findByPlaceholderText('Their full account ID')) as HTMLInputElement;
    expect(field.value).toBe(suspect);
  });
});

describe('Court: All Cases', () => {
  const header = (over: Partial<CaseHeader>): CaseHeader => ({
    id: 'a'.repeat(40), type: 'not_human', challengerId: 'b'.repeat(40), defendantId: 'c'.repeat(40), counterpartId: null,
    challengerStake: '144000000000', challengerStakePercent: 5, status: 'arbitration', round: 1, filedAt: 1_797_800_000, filedHeight: 10,
    arbitrationDeadline: 1_798_400_000, trialDemanded: false, jurySeedHeight: null, seatedAt: null, commitDeadline: null, revealDeadline: null,
    firstVerdict: null, firstVerdictAt: null, appealDeadline: null, appealedBy: null, appealStake: '0', appealStakePercent: 0,
    finalVerdict: null, outcome: null, outcomeReason: null, closedAt: null, closedHeight: null,
    ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getJuryDuty.mockResolvedValue({ success: true, data: [] });
    mockApi.getMyCases.mockResolvedValue({ success: true, data: [] });
  });
  afterEach(() => cleanup());

  it("lists everyone's cases with both sides in full, filters by asking the node, pages, and remembers the tab", async () => {
    const open = header({});
    const closed = header({ id: 'd'.repeat(40), challengerId: 'me', defendantId: 'e'.repeat(40), status: 'settled', firstVerdict: 'guilty', finalVerdict: 'guilty' });
    const counts = { all: 3, open: 1, closed: 2 };
    mockApi.listCases.mockImplementation(async (q = {}) => {
      if (q.limit === 1) return caseList([open], counts, 3);
      if (q.status === 'closed') return caseList([closed], counts, 2);
      if (q.page === 2) return caseList([header({ id: 'f'.repeat(40), status: 'withdrawn' })], counts, 3);
      return caseList([open, closed], counts, 3);
    });
    render(<MemoryRouter><Court /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'All Cases (3)' }));
    const rows = await screen.findAllByTestId('case-row');
    expect(rows).toHaveLength(2);
    // Someone else's case: both full account numbers, and a link to it.
    expect(rows[0].textContent).toContain('b'.repeat(40));
    expect(rows[0].textContent).toContain('c'.repeat(40));
    expect(rows[0].getAttribute('href')).toBe(`/mining/court/${'a'.repeat(40)}`);
    expect(rows[0].textContent).toContain('Court case');
    // One this miner filed says so, with the verdict.
    expect(rows[1].textContent).toContain('You filed this');
    expect(rows[1].textContent).toContain('The jury says: not human');

    // Counts on the filters; picking one asks the node for those cases.
    expect(screen.getByRole('button', { name: 'Closed 2' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Closed 2' }));
    await waitFor(() => expect(screen.getAllByTestId('case-row')).toHaveLength(1));
    expect(mockApi.listCases).toHaveBeenCalledWith(expect.objectContaining({ status: 'closed' }));

    // Back to All: one more case is left to show.
    fireEvent.click(screen.getByRole('button', { name: 'All 3' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show more (1 left)' }));
    await waitFor(() => expect(screen.getAllByTestId('case-row')).toHaveLength(3));
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();

    // Coming back to the court page (as from a case) opens All Cases again.
    cleanup();
    render(<MemoryRouter><Court /></MemoryRouter>);
    expect(await screen.findAllByTestId('case-row')).toHaveLength(2);
  });

  it('says so when the cases cannot be loaded', async () => {
    mockApi.listCases.mockImplementation(async (q = {}) =>
      q.limit === 1 ? caseList([]) : { success: false, data: [], error: { code: 'X', message: 'The node is busy' } } as never);
    render(<MemoryRouter><Court /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'All Cases (0)' }));
    expect(await screen.findByText('The node is busy')).toBeTruthy();
  });
});
