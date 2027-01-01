import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import AccountReport from './AccountReport';
import { api, ApiError, type RingInsights } from '../../lib/api';
import { resetContactsForTest } from '../../lib/contacts';
import { ALICE, BOB, MINER, accountInsights } from '../../lib/insights.fixtures';

// The Report page: one account's pattern of life in sentences with numbers,
// every account it names written in full and linked to its own report, the
// window picked by the miner, and the accounts that feed it.

vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: MINER, privateKey: 'priv', publicKey: 'pub' }),
}));

const mockedApi = vi.hoisted(() => ({ getAccountInsights: vi.fn(), getRingInsights: vi.fn(), getContacts: vi.fn(), getPeopleAccount: vi.fn() }));
vi.mock('../../lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/api')>();
  return {
    errorText: real.errorText,
    ApiError: real.ApiError,
    api: mockedApi, strictApi: mockedApi,
  };
});

const mockApi = vi.mocked(api);

function ring(over: Partial<RingInsights> = {}): RingInsights {
  return {
    collector: accountInsights().account,
    asOf: accountInsights().asOf,
    inflow: { count: 0, amount: '0' },
    feeders: [],
    feederCount: 0,
    feederShareOfInflow: null,
    feedersShareReviewer: [],
    feedersCreatedWithinHours: null,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
  mockApi.getAccountInsights.mockImplementation(async (_id, days = 90) => ({
    success: true,
    data: accountInsights({ asOf: { ...accountInsights().asOf, days } }),
  }));
  mockApi.getRingInsights.mockResolvedValue({ success: true, data: ring() });
  mockApi.getPeopleAccount.mockResolvedValue({ success: true, data: lineage() } as never);
});

const FOUNDER = 'f'.repeat(40);
const brief = (accountId: string, addedBy: string | null, status: 'ok' | 'waiting' | 'closed' = 'ok') => ({
  accountId, type: 'individual', createdAt: 1, addedBy, addedAt: 1_767_225_600, status, waitingUntil: null, closedAt: null, closeReason: null,
});
function lineage(over: Record<string, unknown> = {}) {
  return {
    account: brief(ALICE, BOB),
    founder: false,
    waitingReason: null,
    up: [brief(BOB, FOUNDER), brief(FOUNDER, null)],
    added: [brief(MINER, ALICE, 'waiting')],
    history: [{ seq: 1, addedBy: BOB, kind: 'join', at: 1_767_225_600 }],
    owedDailyPoints: '0',
    canAct: null,
    established: null,
    openCases: [],
    today: { day: 1, blocks: 0, signed: 0 },
    tickets: 0,
    ...over,
  };
}

afterEach(() => cleanup());

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/mining/accounts/:id/report" element={<AccountReport />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Account report page', () => {
  it('reads the report as sentences and names accounts in full, each linked to its report', async () => {
    renderAt(`/mining/accounts/${ALICE}/report`);
    const line = await screen.findByText('Sent 97% of their daily points to one account.');
    const item = line.closest('li')!;
    const link = within(item).getByRole('link');
    expect(link.textContent).toBe(BOB);
    expect(link.getAttribute('href')).toBe(`/mining/accounts/${BOB}/report?days=90`);

    expect(screen.getByText(ALICE)).toBeTruthy();
    expect(screen.getByText(/Recurring transfers are left out/)).toBeTruthy();
    expect(screen.queryByText(/% human/)).toBeNull();
    expect(screen.getAllByText('In good standing').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: '← Back to all accounts' }).getAttribute('href')).toBe('/mining/accounts');
    expect(screen.getByRole('link', { name: 'Flag this account' }).getAttribute('href')).toBe(`/flags/new?target=${ALICE}`);
    expect(screen.getByText('No account sends most of its daily points here.')).toBeTruthy();
    expect(mockApi.getAccountInsights).toHaveBeenCalledWith(ALICE, 90);
  });

  it('asks the node again for the window the miner picks', async () => {
    renderAt(`/mining/accounts/${ALICE}/report`);
    await screen.findByText('Sent 97% of their daily points to one account.');
    fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    await waitFor(() => expect(mockApi.getAccountInsights).toHaveBeenLastCalledWith(ALICE, 30));
    await waitFor(() => expect(mockApi.getRingInsights).toHaveBeenLastCalledWith(ALICE, 30));
    expect(await screen.findByText(/of the last 30\./)).toBeTruthy();
  });

  it('lists the feeders of a collecting account', async () => {
    mockApi.getRingInsights.mockResolvedValue({
      success: true,
      data: ring({
        feederCount: 1,
        feederShareOfInflow: 0.9,
        feeders: [{ accountId: BOB, createdAt: 1, ageDays: 3, percentHuman: 0, recipients: 2, reviewers: [], dailySpent: '1', sentToCollector: '140000000000', shareToCollector: 0.97 }],
      }),
    });
    renderAt(`/mining/accounts/${ALICE}/report?days=180`);
    const feeders = await screen.findByRole('list', { name: 'Feeders' });
    expect(within(feeders).getByText(BOB)).toBeTruthy();
    expect(within(feeders).getByText(/Sent 97% of its daily points here \(1,400\.00 points\)\. Opened 3 days ago/)).toBeTruthy();
    expect(mockApi.getRingInsights).toHaveBeenCalledWith(ALICE, 180);
  });

  it("says so when the node has no such account", async () => {
    mockApi.getAccountInsights.mockRejectedValue(
      new ApiError('API GET failed (404)', 404, 'NOT_FOUND', { code: 'NOT_FOUND', message: `Account not found: ${ALICE}` }),
    );
    renderAt(`/mining/accounts/${ALICE}/report`);
    expect(await screen.findByText(`Account not found: ${ALICE}`)).toBeTruthy();
  });

  it('traces how the account joined, up to a founder, and lists who it added', async () => {
    renderAt(`/mining/accounts/${ALICE}/report`);
    const up = (await screen.findByText('How it joined')).closest('section')!;
    expect(within(up).getByText('Added it')).toBeTruthy();
    expect(within(up).getByText(BOB)).toBeTruthy();
    expect(within(up).getByText(/2 steps up · founder/)).toBeTruthy();
    expect(within(up).getByText(FOUNDER)).toBeTruthy();
    const added = screen.getByText('Who it added (1)').closest('section')!;
    expect(within(added).getByText(MINER)).toBeTruthy();
    expect(within(added).getByText('Paused: waiting to be added again')).toBeTruthy();
  });

  it('says a founder was added by nobody', async () => {
    mockApi.getPeopleAccount.mockResolvedValue({ success: true, data: lineage({ founder: true, up: [], added: [] }) } as never);
    renderAt(`/mining/accounts/${ALICE}/report`);
    expect(await screen.findByText(/A founder: this account started the network/)).toBeTruthy();
    expect(screen.getByText('Nobody yet.')).toBeTruthy();
  });
});
