import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { api, type PanelAssignment } from '../../lib/api';
import { resetContactsForTest } from '../../lib/contacts';
import type { HumanAccount, MySeat } from '../../lib/human-ops';
import { TEST_SETTINGS, activeStatus, inactiveStatus, testHumanAccount, testParty } from '../../lib/human-test-fixtures';
import Income from './Income';
import Leads from './Leads';
import Court from './Court';
import Verify from './Reviews';
import { Sidebar } from '../../components/layout/Sidebar';
import { resetMiningForTest } from '../../lib/mining';
import Accounts from './Accounts';

// What changes on the Mining pages when the network switches to the
// proof-of-human rules, and that nothing changes before: the Mining menu, the
// court (old cases only, no filing), Reviews (only reviews this miner is drawn
// for), Income (lottery tickets and the test-case record) and Leads (proven
// second accounts).

const me = testParty(101);
const person = testParty(102);
const stranger = testParty(103);
const now = () => Math.floor(Date.now() / 1000);

vi.mock('../../lib/keys', async () => {
  const { testParty: party } = await import('../../lib/human-test-fixtures');
  const w = party(101);
  return { loadWallet: () => ({ accountId: w.accountId, privateKey: w.privateKey, publicKey: w.publicKey }), clearWallet: vi.fn() };
});
vi.mock('../../lib/websocket', () => ({ wsClient: { on: vi.fn(() => () => {}) } }));
const mockedApi = vi.hoisted(() => ({
    getContacts: vi.fn(),
    getHumanStatus: vi.fn(),
    getHumanAccount: vi.fn(),
    getAccount: vi.fn(),
    getLedger: vi.fn(),
    getLeads: vi.fn(),
    getLeak: vi.fn(),
    getJuryDuty: vi.fn(),
    getMyCases: vi.fn(),
    listCases: vi.fn(),
    getParams: vi.fn(async () => ({ success: false, data: {} as never })),
    getAssignedPanels: vi.fn(),
    getPanel: vi.fn(),
    getMinerStatus: vi.fn(),
    listAccounts: vi.fn(),
  }));
vi.mock('../../lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/api')>();
  return {
    errorText: real.errorText,
    ApiError: real.ApiError,
    getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
    fetchEvidenceFile: vi.fn(),
    api: mockedApi,
    strictApi: mockedApi,
  };
});
const mockApi = vi.mocked(api);

const seat = (subject: string): MySeat => ({
  subject, seat: 0, accountId: me.accountId, minerId: 'm-1', status: 'seated', seatedAt: now() - 60, deadline: now() + 3600, closedAt: null, verdict: null,
  kind: 'review', personId: person.accountId, otherId: null, flagId: null,
});
function minerAccount(over: Partial<NonNullable<HumanAccount['miner']>> = {}): HumanAccount {
  return testHumanAccount(me.accountId, {
    miner: { minerId: 'm-1', tier: 2, seats: [], canaries: { graded: 0, passed: 0, window: 20, rate: null, passing: true }, lotteryTickets: 0, ...over },
  });
}
const assignment = (panelId: string, applicantAccountId: string): PanelAssignment => ({
  panelId, applicantAccountId, panelStatus: 'pending', panelCreatedAt: 0, panelCompletedAt: null, medianScore: null,
  assignedAt: 1_700_000_000, deadline: 0, myReviewSubmitted: false, missed: false,
});

function switched(active: boolean) {
  mockApi.getHumanStatus.mockResolvedValue({ success: true, data: active ? activeStatus() : inactiveStatus() });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  resetMiningForTest();
  sessionStorage.clear();
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
  mockApi.getHumanAccount.mockResolvedValue({ success: true, data: minerAccount() });
  mockApi.getMinerStatus.mockResolvedValue({ success: true, data: { isMiner: true, miner: { id: 'm-1', accountId: me.accountId, tier: 2, isActive: true, registeredAt: 1, deactivatedAt: null } } });
  mockApi.getJuryDuty.mockResolvedValue({ success: true, data: [] });
  mockApi.getMyCases.mockResolvedValue({ success: true, data: [] });
  mockApi.listCases.mockResolvedValue({ success: true, data: [], meta: { total: 0, page: 1, limit: 25, counts: { all: 0, open: 0, closed: 0 } } } as never);
});
afterEach(() => cleanup());

describe('the menu', () => {
  it('puts My checks and Flags in place of Court, with the court kept as Old court cases', async () => {
    switched(true);
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: minerAccount({ seats: [seat('p'.repeat(40)), seat('q'.repeat(40))] }) });
    render(<MemoryRouter><Sidebar personal /></MemoryRouter>);
    const checks = await screen.findByRole('link', { name: /My checks/ });
    expect(checks.getAttribute('href')).toBe('/mining/checks');
    expect(await within(checks).findByText('2')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Flags/ }).getAttribute('href')).toBe('/flags');
    expect(screen.getByRole('link', { name: /Old court cases/ }).getAttribute('href')).toBe('/mining/court');
    expect(screen.queryByRole('link', { name: /^Court$/ })).toBeNull();
    expect(screen.getByText(me.accountId)).toBeTruthy();
  });

  it('is unchanged before the switch', async () => {
    switched(false);
    render(<MemoryRouter><Sidebar personal /></MemoryRouter>);
    await waitFor(() => expect(mockApi.getHumanStatus).toHaveBeenCalled());
    expect((await screen.findByRole('link', { name: /^Court$/ })).getAttribute('href')).toBe('/mining/court');
    expect(screen.queryByRole('link', { name: /My checks/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Flags/ })).toBeNull();
  });
});

describe('the court', () => {
  it('after the switch: Old court cases, no File Challenge tab, and a challenge link goes to the flag form', async () => {
    switched(true);
    render(<MemoryRouter><Court /></MemoryRouter>);
    expect(await screen.findByRole('heading', { name: 'Old court cases' })).toBeTruthy();
    expect(screen.getByText(/The court takes no new cases/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'File Challenge' })).toBeNull();
    cleanup();
    render(
      <MemoryRouter initialEntries={[`/court?challenge=${stranger.accountId}`]}>
        <Routes>
          <Route path="/court" element={<Court />} />
          <Route path="/flags/new" element={<p>flag form</p>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('flag form')).toBeTruthy();
  });

  it('before the switch: Court with the File Challenge tab, as today', async () => {
    switched(false);
    render(<MemoryRouter><Court /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'File Challenge' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Court' })).toBeTruthy();
  });
});

describe('Verify', () => {
  it('after the switch lists only the reviews this miner is drawn for, with full account numbers', async () => {
    switched(true);
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: minerAccount({ seats: [seat('p'.repeat(40))] }) });
    mockApi.getAssignedPanels.mockResolvedValue({
      success: true,
      data: { minerRegistered: true, assignments: [assignment('p'.repeat(40), person.accountId), assignment('q'.repeat(40), stranger.accountId)] },
    });
    render(<MemoryRouter><Verify /></MemoryRouter>);
    expect(await screen.findByText(person.accountId)).toBeTruthy();
    expect(screen.queryByText(stranger.accountId)).toBeNull();
    expect(screen.getByText(/It picks the miners for each review at random/)).toBeTruthy();
    expect(screen.getByText(/^Score by /)).toBeTruthy();
  });

  it('before the switch lists every assignment, as today', async () => {
    switched(false);
    mockApi.getAssignedPanels.mockResolvedValue({
      success: true,
      data: { minerRegistered: true, assignments: [assignment('p'.repeat(40), person.accountId), assignment('q'.repeat(40), stranger.accountId)] },
    });
    render(<MemoryRouter><Verify /></MemoryRouter>);
    expect(await screen.findByText(person.accountId)).toBeTruthy();
    expect(screen.getByText(stranger.accountId)).toBeTruthy();
  });
});

describe('Income', () => {
  beforeEach(() => {
    mockApi.getAccount.mockResolvedValue({ success: true, data: { id: me.accountId, earnedBalance: '0', lockedBalance: '0', activeBalance: '0', supportiveBalance: '0', ambientBalance: '0', percentHuman: 90 } as never });
    mockApi.getLedger.mockResolvedValue({ success: true, data: { entries: [], total: 0, page: 1, limit: 100 } } as never);
  });

  it('shows lottery tickets and the test-case record against the Tier 2 bar', async () => {
    switched(true);
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: { ...activeStatus(), settings: { ...TEST_SETTINGS, canaryMakers: ['x'.repeat(40)] } } });
    mockApi.getHumanAccount.mockResolvedValue({
      success: true,
      data: minerAccount({ lotteryTickets: 12, canaries: { graded: 20, passed: 15, window: 20, rate: 0.75, passing: false } }),
    });
    render(<MemoryRouter><Income /></MemoryRouter>);
    expect(await screen.findByText('12')).toBeTruthy();
    expect(screen.getByText(/15 of 20 right/)).toBeTruthy();
    expect(screen.getByText("Below Tier 2's bar of 85%")).toBeTruthy();
    expect(screen.getByText('Daily Balance')).toBeTruthy();
  });

  it('says every miner meets the bar while nobody makes test cases, and shows neither card before the switch', async () => {
    switched(true);
    render(<MemoryRouter><Income /></MemoryRouter>);
    expect(await screen.findByText(/Nobody is making test cases yet/)).toBeTruthy();
    expect(screen.getByText("Meets Tier 2's bar")).toBeTruthy();
    cleanup();
    switched(false);
    render(<MemoryRouter><Income /></MemoryRouter>);
    await screen.findByText('How Miners Earn Points');
    expect(screen.queryByText('Lottery tickets')).toBeNull();
  });
});

describe('Leads', () => {
  beforeEach(() => {
    mockApi.getLeads.mockResolvedValue({
      success: true,
      data: {
        asOf: now(), pairLeadCount: 1, rings: [],
        pairs: [{ a: person.accountId, b: stranger.accountId, signals: [{ signal: 'directTransfer', value: 1 }], signalCount: 1, seenApart: 0 }],
        looked: { candidatePairs: 1, popularRecipients: 0, truncated: false },
      },
    } as never);
  });

  it('after the switch: proven second accounts by month, and a pair lead can be flagged as one person', async () => {
    switched(true);
    mockApi.getLeak.mockResolvedValue({
      success: true,
      data: { total: 2, months: [{ month: '2026-11', proofs: 2, byEvidence: { files: 1, vouch: 1 }, byReviewer: { [me.accountId]: 1 }, medianAgeDays: 120 }] },
    } as never);
    render(<MemoryRouter><Leads /></MemoryRouter>);
    expect(await screen.findByText('Proven second accounts (2)')).toBeTruthy();
    expect(await screen.findByText(/What they had used: photos or video \(1\), vouches \(1\)\. Typical age when closed: 120 days\./)).toBeTruthy();
    expect(screen.getByText('November 2026')).toBeTruthy();
    const flag = screen.getByRole('link', { name: 'Flag as one person' });
    expect(flag.getAttribute('href')).toBe(`/flags/new?target=${person.accountId}&other=${stranger.accountId}`);
  });

  it('says when the proven second accounts cannot be loaded, and shows none of it before the switch', async () => {
    switched(true);
    mockApi.getLeak.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<MemoryRouter><Leads /></MemoryRouter>);
    expect(await screen.findByText(/Could not reach the node/)).toBeTruthy();
    cleanup();
    switched(false);
    render(<MemoryRouter><Leads /></MemoryRouter>);
    await waitFor(() => expect(mockApi.getLeads).toHaveBeenCalled());
    expect(screen.queryByText(/Proven second accounts/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Flag as one person' })).toBeNull();
  });
});

describe('All Accounts', () => {
  const listed = (id: string) => ({
    id, type: 'individual', percentHuman: 0, isActive: true, createdAt: 1, earnedBalance: '0', lockedBalance: '0',
    isMiner: false, minerTier: null, hasComputer: false, onTrial: false,
  });
  beforeEach(() => {
    mockApi.listAccounts.mockImplementation(async (query = {}) => ({
      success: true,
      data: { accounts: query.limit === 1 ? [] : [listed(stranger.accountId)], total: 1, page: 1, limit: 50 },
    }) as never);
  });

  it('after the switch offers Flag this account, opening the flag form for it', async () => {
    switched(true);
    render(<MemoryRouter><Accounts /></MemoryRouter>);
    const link = await screen.findByRole('link', { name: 'Flag this account' });
    expect(link.getAttribute('href')).toBe(`/flags/new?target=${stranger.accountId}`);
    expect(screen.queryByRole('link', { name: 'Challenge in court' })).toBeNull();
  });

  it('before the switch keeps Challenge in court', async () => {
    switched(false);
    render(<MemoryRouter><Accounts /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Challenge in court' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Flag this account' })).toBeNull();
  });
});
