import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import { activeStatus, inactiveStatus, testCheck, testHumanAccount, testParty } from '../lib/human-test-fixtures';
import { More } from './More';
import { Court } from './Court';
import { Verify } from './Verify';

// What changes in the wallet when the network switches to the proof-of-human
// rules, and that nothing changes before: the More menu (Flags in place of
// Court), the court page (old cases only), and Prove Human on the Verify page.

const me = testParty(71);
const miner = testParty(72);

vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: me.accountId, privateKey: me.privateKey, publicKey: me.publicKey }),
  clearWallet: vi.fn(),
  saveWalletLegacy: vi.fn(),
}));
vi.mock('../lib/websocket', () => ({ wsClient: { on: vi.fn(() => () => {}) } }));
vi.mock('../hooks/useAccount', () => ({
  useAccount: () => ({
    account: { percentHuman: 80, activeBalance: '0', earnedBalance: '100000000000', lockedBalance: '0', isEscrowed: false },
    loading: false, error: null, refresh: () => {},
  }),
}));
vi.mock('../lib/api', () => ({
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
  isSignatureRefused: () => false,
  api: {
    getHumanStatus: vi.fn(),
    getHumanAccount: vi.fn(),
    getCheck: vi.fn(),
    getMinerStatus: vi.fn(async () => ({ success: true, data: { isMiner: false } })),
    getContacts: vi.fn(async () => ({ success: true, data: { contacts: [] } })),
    getMyCases: vi.fn(async () => ({ success: true, data: [] })),
    listCases: vi.fn(async () => ({ success: true, data: [], meta: { total: 0, page: 1, limit: 25, counts: { all: 0, open: 0, closed: 0 } } })),
    getParams: vi.fn(async () => ({ success: false, data: {} })),
    getAccountPanels: vi.fn(),
    getVouches: vi.fn(async () => ({ success: true, data: { received: [], given: [] } })),
    getVouchRequests: vi.fn(async () => ({ success: true, data: { incoming: [], outgoing: [] } })),
    getEvidenceScore: vi.fn(async () => ({ success: true, data: { score: { totalScore: 0, breakdown: { tierA: 0, tierB: 0, tierC: 0 }, evidenceDetails: [], decayApplied: false, nextDecayDate: null }, vouchCount: 0 } })),
    getMyCallMessages: vi.fn(async () => ({ success: true, data: { messages: [] } })),
    getMyEvidence: vi.fn(async () => ({ success: false, data: {} })),
    requestPanel: vi.fn(),
  },
}));
const mockApi = vi.mocked(api);

const at = (ui: React.ReactNode) => render(<MemoryRouter>{ui}</MemoryRouter>);
const now = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  sessionStorage.clear();
  mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId) });
  mockApi.getAccountPanels.mockResolvedValue({ success: true, data: { panels: [] } });
});
afterEach(() => cleanup());

describe('the More menu', () => {
  it('lists Flags and Old court cases after the switch, but not the meeting and second-account screens', async () => {
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
    at(<More />);
    expect(await screen.findByText('Flags')).toBeTruthy();
    expect(screen.getByText('Old court cases')).toBeTruthy();
    // Those two show only where they are needed: a review or check with
    // miners to meet, and a same-person flag.
    expect(screen.queryByText('Confirm a meeting')).toBeNull();
    expect(screen.queryByText('Close a second account')).toBeNull();
    expect(screen.queryByText('Court Cases')).toBeNull();
  });

  it('keeps Court Cases and no Flags before the switch', async () => {
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: inactiveStatus() });
    at(<More />);
    await waitFor(() => expect(mockApi.getHumanStatus).toHaveBeenCalled());
    expect(screen.getByText('Court Cases')).toBeTruthy();
    expect(screen.queryByText('Flags')).toBeNull();
  });
});

describe('the court page', () => {
  it('is Old court cases after the switch, and points to flags for anything new', async () => {
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
    at(<Court />);
    expect(await screen.findByRole('heading', { name: 'Old court cases' })).toBeTruthy();
    expect(screen.getByText(/The court takes no new cases since/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'flag it' }).getAttribute('href')).toBe('/flags/new');
  });

  it('stays Court before the switch', async () => {
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: inactiveStatus() });
    at(<Court />);
    await waitFor(() => expect(mockApi.getHumanStatus).toHaveBeenCalled());
    expect(screen.queryByText('Old court cases')).toBeNull();
    expect(screen.queryByText(/takes no new cases/)).toBeNull();
  });
});

describe('Prove Human on the Verify page', () => {
  it('asks with the Prove Human button, says the network picks reviewers, and lists them in full once drawn', async () => {
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
    mockApi.getAccountPanels.mockResolvedValue({
      success: true,
      data: { panels: [{ id: 'p-open', accountId: me.accountId, status: 'pending', createdAt: now() - 600, completedAt: null, medianScore: null }] },
    });
    mockApi.getCheck.mockResolvedValue({
      success: true,
      data: testCheck('p-open', 'review', me.accountId, {
        seats: [{ subject: 'p-open', seat: 0, accountId: miner.accountId, minerId: 'm-1', status: 'seated', seatedAt: now() - 60, deadline: now() + 3600, closedAt: null, verdict: null }],
      }),
    });
    at(<Verify />);
    expect(await screen.findByText('Ask for a Prove Human review')).toBeTruthy();
    expect(screen.getByText(/The network picks the miners who review you, about 3 minutes after you ask/)).toBeTruthy();
    expect(await screen.findByText(miner.accountId)).toBeTruthy();
    expect(screen.getByText('How long your score holds')).toBeTruthy();
    expect(screen.getByText('Holds until')).toBeTruthy();
    expect(screen.queryByText('Decay Status')).toBeNull();
  });

  it('makes a new review wait 7 days after the last one finished, as the node says', async () => {
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { nextReviewAt: now() + 5 * 86_400 }) });
    mockApi.getAccountPanels.mockResolvedValue({
      success: true,
      data: { panels: [{ id: 'p-done', accountId: me.accountId, status: 'complete', createdAt: now() - 3 * 86_400, completedAt: now() - 2 * 86_400, medianScore: 80 }] },
    });
    at(<Verify />);
    expect(await screen.findByText(/A new review waits 7 days after the last one ended/)).toBeTruthy();
    const ask = screen.getByRole('button', { name: 'Prove Human' }) as HTMLButtonElement;
    expect(ask.disabled).toBe(true);
    fireEvent.click(ask);
    expect(mockApi.requestPanel).not.toHaveBeenCalled();
  });

  it('lets a review be asked for when the node says there is no wait', async () => {
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { nextReviewAt: now() - 60 }) });
    at(<Verify />);
    const ask = (await screen.findByRole('button', { name: 'Prove Human' })) as HTMLButtonElement;
    expect(ask.disabled).toBe(false);
    expect(screen.queryByText(/A new review waits 7 days/)).toBeNull();
  });

  it('keeps Request a call and the old decay card before the switch', async () => {
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: inactiveStatus() });
    at(<Verify />);
    await waitFor(() => expect(mockApi.getHumanStatus).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Request a call' })).toBeTruthy();
    expect(screen.getByText('Decay Status')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Prove Human' })).toBeNull();
  });
});
