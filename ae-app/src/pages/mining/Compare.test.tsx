import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Compare from './Compare';
import { api, type AccountListRow } from '../../lib/api';
import { resetContactsForTest } from '../../lib/contacts';
import { ALICE, BOB, MINER, pairInsights } from '../../lib/insights.fixtures';

// The Compare page: account A comes from the report it was opened on; account B
// is picked from the list or pasted in full (someone not listed can always be
// pasted). Then the pair report reads as sentences with numbers.

vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: MINER, privateKey: 'priv', publicKey: 'pub' }),
}));

const mockedApi = vi.hoisted(() => ({ getPairInsights: vi.fn(), listAccounts: vi.fn(), getContacts: vi.fn() }));
vi.mock('../../lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/api')>();
  return {
    errorText: real.errorText,
    ApiError: real.ApiError,
    api: mockedApi, strictApi: mockedApi,
  };
});

const mockApi = vi.mocked(api);

function row(id: string): AccountListRow {
  return {
    id, type: 'individual', percentHuman: 100, isActive: true, createdAt: 1, earnedBalance: '0', lockedBalance: '0',
    isMiner: false, minerTier: null, hasComputer: false, onTrial: false,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
  mockApi.listAccounts.mockResolvedValue({ success: true, data: { accounts: [row(ALICE), row(BOB)], total: 2, page: 1, limit: 50 } });
  mockApi.getPairInsights.mockResolvedValue({ success: true, data: pairInsights() });
});

afterEach(() => cleanup());

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/mining/compare/:a" element={<Compare />} />
        <Route path="/mining/compare/:a/:b" element={<Compare />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Compare page', () => {
  it('takes a pasted account number only when it is a full one, and not account A', async () => {
    renderAt(`/mining/compare/${ALICE}`);
    const box = screen.getByLabelText('Paste a full account number');
    fireEvent.change(box, { target: { value: 'abc123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(screen.getByText('A full account number has 40 characters, only 0-9 and a-f.')).toBeTruthy();
    fireEvent.change(box, { target: { value: ALICE } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(screen.getByText('That is account A. Pick a different one.')).toBeTruthy();
    expect(mockApi.getPairInsights).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: BOB.toUpperCase() } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByText('Sent within a minute of each other 4 times, about 1 expected.')).toBeTruthy();
    expect(mockApi.getPairInsights).toHaveBeenCalledWith(ALICE, BOB, 90);
  });

  it('lists the other accounts in full to pick from, leaving out account A', async () => {
    renderAt(`/mining/compare/${ALICE}?days=30`);
    const list = await screen.findAllByRole('button', { name: 'Compare with A' });
    expect(list).toHaveLength(1);
    const item = list[0].closest('li')!;
    expect(within(item).getByText(BOB)).toBeTruthy();
    fireEvent.click(list[0]);
    expect(await screen.findByText('Paid 6 of the same accounts (6 of the 6 either one paid, 100%).')).toBeTruthy();
    expect(mockApi.getPairInsights).toHaveBeenCalledWith(ALICE, BOB, 30);
  });

  it('shows both accounts in full, a way back and a way to pick again', async () => {
    renderAt(`/mining/compare/${ALICE}/${BOB}`);
    await screen.findByText('Opened 2 hours apart.');
    expect(screen.getAllByText(ALICE).length).toBeGreaterThan(0);
    expect(screen.getAllByText(BOB).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: '← Back to the report' }).getAttribute('href')).toBe(`/mining/accounts/${ALICE}/report?days=90`);
    expect(screen.getByRole('link', { name: 'Pick a different account B' }).getAttribute('href')).toBe(`/mining/compare/${ALICE}?days=90`);
    expect(screen.getByText('Never seen apart (paying in person at two different places within 10 minutes).')).toBeTruthy();
  });

  it("shows the node's reason when it cannot compare", async () => {
    mockApi.getPairInsights.mockResolvedValue({ success: false, data: null as never, error: { code: 'NOT_FOUND', message: `Account not found: ${BOB}` } });
    renderAt(`/mining/compare/${ALICE}/${BOB}`);
    expect(await screen.findByText(`Account not found: ${BOB}`)).toBeTruthy();
  });
});
