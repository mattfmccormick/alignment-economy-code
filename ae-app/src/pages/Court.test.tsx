import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Court } from './Court';
import { api } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import type { CourtCaseData, MyCaseData } from '../lib/types';

// The wallet's court page: the cases you are in, and every case on the
// network (courts are public). These tests pin both lists, the names from
// your contacts over full account numbers, the filters asking the node, and
// that a failed load says so.

const ME = 'a'.repeat(40);
vi.mock('../lib/keys', () => ({ loadWallet: () => ({ accountId: 'a'.repeat(40), privateKey: 'priv', publicKey: 'pub' }) }));
vi.mock('../lib/websocket', () => ({ wsClient: { on: vi.fn(() => () => {}) } }));
vi.mock('../lib/api', () => ({
  api: {
    getMyCases: vi.fn(),
    listCases: vi.fn(),
    getContacts: vi.fn(),
    getParams: vi.fn(async () => ({ success: false, data: {} })),
    withdrawCase: vi.fn(),
    demandTrial: vi.fn(),
  },
}));

const mockApi = vi.mocked(api);

const header = (over: Partial<CourtCaseData>): CourtCaseData => ({
  id: 'c1'.repeat(20), type: 'not_human', challengerId: 'b'.repeat(40), defendantId: 'd'.repeat(40), counterpartId: null,
  challengerStake: '144000000000', challengerStakePercent: 5, status: 'arbitration', round: 1, filedAt: 1_797_800_000, filedHeight: 10,
  arbitrationDeadline: 1_798_400_000, trialDemanded: false, jurySeedHeight: null, seatedAt: null, commitDeadline: null, revealDeadline: null,
  firstVerdict: null, firstVerdictAt: null, appealDeadline: null, appealedBy: null, appealStake: '0', appealStakePercent: 0,
  finalVerdict: null, outcome: null, outcomeReason: null, closedAt: null, closedHeight: null,
  ...over,
});

function caseList(data: CourtCaseData[], counts: { all: number; open: number; closed: number }, total: number) {
  return { success: true, data, meta: { total, page: 1, limit: 25, counts } };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  resetContactsForTest();
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
});
afterEach(() => cleanup());

describe('wallet court page', () => {
  it('shows your cases, and every case on the network under All cases, filtered by the node', async () => {
    const mine: MyCaseData = { ...header({ id: 'e1'.repeat(20), defendantId: ME }), role: 'defendant' };
    const someoneElses = header({});
    const settled = header({ id: 'f1'.repeat(20), status: 'settled', firstVerdict: 'innocent', finalVerdict: 'innocent' });
    const counts = { all: 3, open: 2, closed: 1 };
    mockApi.getMyCases.mockResolvedValue({ success: true, data: [mine] });
    mockApi.listCases.mockImplementation(async (q = {}) => {
      if (q.status === 'closed') return caseList([settled], counts, 1);
      return caseList(q.limit === 1 ? [] : [mine, someoneElses, settled], counts, 3);
    });
    // A saved contact shows by name over the full number.
    mockApi.getContacts.mockResolvedValue({
      success: true,
      data: { contacts: [{ id: 'k1', owner_id: ME, contact_account_id: 'b'.repeat(40), nickname: 'Leo', is_favorite: 0, created_at: 0, public_key: '', percent_human: 100, account_type: 'individual' }] },
    });

    render(<MemoryRouter><Court /></MemoryRouter>);
    expect(await screen.findByText('You are the defendant')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Your cases (1)' })).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'All cases (3)' }));
    const rows = await screen.findAllByTestId('case-row');
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('You are the defendant');
    expect(rows[1].textContent).toContain('Court case');
    expect(rows[1].textContent).toContain('d'.repeat(40));
    await waitFor(() => expect(rows[1].textContent).toContain('Leo'));
    expect(rows[1].textContent).toContain('b'.repeat(40));
    expect(rows[1].getAttribute('href')).toBe(`/court/${'c1'.repeat(20)}`);
    expect(rows[2].textContent).toContain('The jury says: human');

    fireEvent.click(screen.getByRole('button', { name: 'Closed 1' }));
    await waitFor(() => expect(screen.getAllByTestId('case-row')).toHaveLength(1));
    expect(mockApi.listCases).toHaveBeenCalledWith(expect.objectContaining({ status: 'closed' }));
  });

  it('says so when the cases cannot be loaded', async () => {
    mockApi.getMyCases.mockResolvedValue({ success: true, data: [] });
    mockApi.listCases.mockImplementation(async (q = {}) =>
      q.limit === 1 ? caseList([], { all: 0, open: 0, closed: 0 }, 0) : ({ success: false, data: [], error: { code: 'X', message: 'The node is busy' } } as never));
    render(<MemoryRouter><Court /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'All cases (0)' }));
    expect(await screen.findByText('The node is busy')).toBeTruthy();
  });
});
