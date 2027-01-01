import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, within, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import Leads from './Leads';
import { api, type InsightLeads } from '../../lib/api';
import { resetContactsForTest } from '../../lib/contacts';
import { ALICE, BOB, MINER, accountInsights } from '../../lib/insights.fixtures';

// The Leads page: what a lead is (and is not) in plain words, then accounts
// adding people fast, then the pairs and rings, each with every signal it
// tripped and its number.

vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: MINER, privateKey: 'priv', publicKey: 'pub' }),
}));

const mockedApi = vi.hoisted(() => ({ getLeads: vi.fn(), getContacts: vi.fn(), getPeopleLeads: vi.fn() }));
vi.mock('../../lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/api')>();
  return { errorText: real.errorText, ApiError: real.ApiError, api: mockedApi, strictApi: mockedApi };
});

const mockApi = vi.mocked(api);
const CARE = 'd'.repeat(40);

function leads(over: Partial<InsightLeads> = {}): InsightLeads {
  return {
    asOf: accountInsights().asOf,
    pairs: [
      {
        a: ALICE,
        b: BOB,
        signals: [
          { signal: 'directTransfer', value: 1 },
          { signal: 'nearSimultaneous', value: 4, expected: 1 },
        ],
        signalCount: 2,
        seenApart: 1,
      },
    ],
    pairLeadCount: 1,
    rings: [{ collectorId: CARE, feederCount: 6, feederIds: [] }],
    looked: { candidatePairs: 12, popularRecipients: 1, truncated: false },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
  mockApi.getLeads.mockResolvedValue({ success: true, data: leads() });
  mockApi.getPeopleLeads.mockResolvedValue({ success: true, data: { over: 3, leads: [{ accountId: CARE, adds: 5 }] } } as never);
});

afterEach(() => cleanup());

const renderPage = (path = '/leads') => render(<MemoryRouter initialEntries={[path]}><Leads /></MemoryRouter>);

describe('Leads page', () => {
  it('says what a lead is not before listing any', async () => {
    renderPage();
    const limits = screen.getByTestId('lead-limits').textContent!;
    expect(limits).toMatch(/only a reason to look closer/);
    expect(limits).toMatch(/never changes a score or pauses an account/);
    expect(limits).toMatch(/Families share/);
    expect(limits).not.toMatch(/\u2014/);
    await screen.findAllByTestId('pair-lead');
  });

  it('lists each pair in full with every signal as a sentence, seen apart, and a way to flag', async () => {
    renderPage();
    const [pair] = await screen.findAllByTestId('pair-lead');
    expect(within(pair).getByText(ALICE)).toBeTruthy();
    expect(within(pair).getByText(BOB)).toBeTruthy();
    expect(within(pair).getByText('2 signals')).toBeTruthy();
    expect(within(pair).getByText('Money went between them 1 time')).toBeTruthy();
    expect(within(pair).getByText('Sent within a minute of each other 4 times, about 1 expected')).toBeTruthy();
    expect(within(pair).getByText(/But seen apart 1 time/)).toBeTruthy();
    expect(within(pair).getByRole('link', { name: 'Flag the second account' }).getAttribute('href')).toBe(`/flags/new?target=${BOB}`);

    const [ring] = screen.getAllByTestId('ring-lead');
    expect(within(ring).getByText(CARE)).toBeTruthy();
    expect(within(ring).getByText('6 accounts send most of their daily points here.')).toBeTruthy();
    expect(screen.getByText(/Left out 1 popular account/)).toBeTruthy();
  });

  it('opens a report whose Back goes to Leads on the Mining pages', async () => {
    function Report() {
      const back = (useLocation().state as { back?: { to: string; label: string } } | null)?.back;
      return <p>back to {back?.to} ({back?.label})</p>;
    }
    render(
      <MemoryRouter initialEntries={['/mining/leads']}>
        <Routes>
          <Route path="/mining/leads" element={<Leads />} />
          <Route path="/mining/accounts/:id/report" element={<Report />} />
        </Routes>
      </MemoryRouter>,
    );
    const [pair] = await screen.findAllByTestId('pair-lead');
    fireEvent.click(within(pair).getByText(ALICE));
    expect(await screen.findByText('back to /mining/leads?days=90 (Back to leads)')).toBeTruthy();
  });

  it('says plainly when there is nothing to look at, and follows the window picked', async () => {
    mockApi.getLeads.mockResolvedValue({ success: true, data: leads({ pairs: [], pairLeadCount: 0, rings: [] }) });
    renderPage();
    expect(await screen.findByText('No pair of accounts trips the lead rules in the last 90 days.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '180 days' }));
    await waitFor(() => expect(mockApi.getLeads).toHaveBeenLastCalledWith(180));
    expect(await screen.findByText('No account gets most of the daily points of 5 or more others in the last 180 days.')).toBeTruthy();
  });

  it('lists accounts adding people fast, as a reason to look and no more', async () => {
    renderPage();
    const [fast] = await screen.findAllByTestId('fast-adder');
    expect(within(fast).getByText(CARE)).toBeTruthy();
    expect(within(fast).getByText('Added 5 people in the last 30 days.')).toBeTruthy();
    expect(within(fast).getByRole('link', { name: 'See who they added' }).getAttribute('href')).toBe(`/mining/accounts/${CARE}/report?days=90`);
  });

  it('says so when nobody is adding people fast', async () => {
    mockApi.getPeopleLeads.mockResolvedValue({ success: true, data: { over: 3, leads: [] } } as never);
    renderPage();
    expect(await screen.findByText('No account added more than 3 people in the last 30 days.')).toBeTruthy();
  });
});
