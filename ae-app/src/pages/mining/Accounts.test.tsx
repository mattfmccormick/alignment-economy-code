import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Accounts from './Accounts';
import { api, type AccountListRow } from '../../lib/api';
import type { ContactData } from '../../lib/types';
import { resetContactsForTest } from '../../lib/contacts';

// The All Accounts page lists every account so miners can spot ones that are
// not real people and flag them. These tests pin what each row shows, that
// sorting and filtering ask the node (which does the work), who gets a Flag
// button, and that a failed load says so instead of showing nothing.

vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'a'.repeat(40), privateKey: 'priv', publicKey: 'pub' }),
}));

const mockedApi = vi.hoisted(() => ({ listAccounts: vi.fn(), getContacts: vi.fn(), addContact: vi.fn(), updateContact: vi.fn() }));
vi.mock('../../lib/api', () => ({
  api: mockedApi, strictApi: mockedApi,
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    error?: Record<string, unknown>;
    constructor(message: string, status: number, code?: string, error?: Record<string, unknown>) {
      super(message);
      this.status = status;
      this.code = code;
      this.error = error;
    }
  },
}));

const mockApi = vi.mocked(api);

function row(over: Partial<AccountListRow>): AccountListRow {
  return {
    id: '0'.repeat(40),
    type: 'individual',
    percentHuman: 100,
    isActive: true,
    createdAt: 1_797_800_000,
    earnedBalance: '100000000000',
    lockedBalance: '0',
    isMiner: false,
    minerTier: null,
    hasComputer: false,
    onTrial: false,
    ...over,
  };
}

const me = row({ id: 'a'.repeat(40), isMiner: true, minerTier: 1, hasComputer: true });
const fake = row({ id: 'b'.repeat(40), percentHuman: 0, isMiner: true, minerTier: 1, earnedBalance: '75461056792' });
const closed = row({ id: 'c'.repeat(40), isActive: false });
const accused = row({ id: 'd'.repeat(40), onTrial: true });

function answer(accounts: AccountListRow[], total = accounts.length) {
  return { success: true, data: { accounts, total, page: 1, limit: 50 } };
}

let saved: ContactData[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  saved = [];
  mockApi.getContacts.mockImplementation(async () => ({ success: true, data: { contacts: saved } }));
  mockApi.listAccounts.mockImplementation(async (query = {}) =>
    // limit 1 is the count for a filter button; the rest is the list itself.
    query.limit === 1 ? answer([], query.filter === 'miners' ? 1 : 4) : answer([me, fake, closed, accused]),
  );
});

afterEach(() => cleanup());

function renderPage() {
  return render(<MemoryRouter><Accounts /></MemoryRouter>);
}

describe('All Accounts page', () => {
  it('shows every account in full, with its roles and a Flag button only where one can be sent', async () => {
    renderPage();
    const rows = await screen.findAllByTestId('account-row');
    expect(rows).toHaveLength(4);
    const [mine, theirs, gone, other] = rows;

    // Full IDs, not shortened.
    expect(within(theirs).getByText('b'.repeat(40))).toBeTruthy();
    expect(within(theirs).queryByText('0%')).toBeNull(); // no % Human on the add chain
    expect(within(theirs).getByText('754.61')).toBeTruthy();
    expect(within(theirs).getByText('Miner')).toBeTruthy();
    expect(within(mine).getByText('You')).toBeTruthy();
    expect(within(mine).getByText('Computer keeps the record')).toBeTruthy();
    expect(within(gone).getByText('Closed')).toBeTruthy();

    // Flag opens the flag form with the account filled in. Not for yourself or
    // a closed account.
    const flag = within(theirs).getByRole('link', { name: 'Flag this account' });
    expect(flag.getAttribute('href')).toBe(`/flags/new?target=${'b'.repeat(40)}`);
    expect(within(other).getByRole('link', { name: 'Flag this account' })).toBeTruthy();
    for (const r of [mine, gone]) expect(within(r).queryByRole('link', { name: 'Flag this account' })).toBeNull();
    expect(screen.queryByText(/court/i)).toBeNull();

    // Every row, yours included, opens the account's report.
    for (const r of rows) {
      const id = within(r).getAllByText(/^[0-9a-f]{40}$/)[0].textContent;
      expect(within(r).getByRole('link', { name: 'Report' }).getAttribute('href')).toBe(`/mining/accounts/${id}/report`);
    }

    // Each filter button carries its count.
    expect(await screen.findByRole('button', { name: /Miners\s*1/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Not verified/ })).toBeNull();
    expect(screen.getByText('Showing 4 of 4 accounts')).toBeTruthy();
  });

  it('asks the node to sort and filter, and flips the order when the same sort is picked again', async () => {
    renderPage();
    await screen.findAllByTestId('account-row');
    const lastList = () => mockApi.listAccounts.mock.calls.map((c) => c[0] ?? {}).filter((q) => q.limit !== 1).at(-1);

    expect(lastList()).toMatchObject({ sort: 'joined', order: 'desc', filter: 'all', page: 1 });

    fireEvent.click(screen.getByRole('button', { name: /Earned/ }));
    await waitFor(() => expect(lastList()).toMatchObject({ sort: 'earned', order: 'desc' }));

    fireEvent.click(screen.getByRole('button', { name: /Earned/ }));
    await waitFor(() => expect(lastList()).toMatchObject({ sort: 'earned', order: 'asc' }));

    fireEvent.click(screen.getByRole('button', { name: /Miners/ }));
    await waitFor(() => expect(lastList()).toMatchObject({ filter: 'miners', sort: 'earned' }));
  });

  it('pages with Show more, adding the next page under the first', async () => {
    mockApi.listAccounts.mockImplementation(async (query = {}) =>
      query.limit === 1 ? answer([], 4) : query.page === 2 ? { ...answer([closed, accused], 4), data: { ...answer([closed, accused], 4).data, page: 2 } } : answer([me, fake], 4),
    );
    renderPage();
    expect(await screen.findAllByTestId('account-row')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Show more (2 left)' }));
    await waitFor(() => expect(screen.getAllByTestId('account-row')).toHaveLength(4));
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
  });

  it('says plainly when the node cannot be reached', async () => {
    mockApi.listAccounts.mockRejectedValue(new Error('Node offline'));
    renderPage();
    expect(await screen.findByText('Could not load the accounts: Node offline')).toBeTruthy();
    expect(screen.queryAllByTestId('account-row')).toHaveLength(0);
  });

  it('refuses a search that cannot be an account ID instead of sending it', async () => {
    renderPage();
    await screen.findAllByTestId('account-row');
    fireEvent.change(screen.getByLabelText('Find by name or account number'), { target: { value: 'not an id' } });
    expect(screen.getByText(/only has the numbers 0-9 and the letters a-f/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 400));
    expect(mockApi.listAccounts.mock.calls.every((c) => !c[0]?.q)).toBe(true);
  });

  // Names are your contacts, the same list the wallet keeps: naming an
  // account here is how a miner labels the ones they know, and finds them again.
  it('names an account in place, shows the name over the full number, and finds it by name', async () => {
    mockApi.addContact.mockImplementation(async (_signer, payload) => {
      saved = [{ id: 'k1', contact_account_id: payload.contactAccountId, nickname: payload.nickname, is_favorite: 0 } as ContactData];
      return { success: true, data: { id: 'k1', ownerId: 'a'.repeat(40), ...payload } };
    });
    renderPage();
    const theirs = (await screen.findAllByTestId('account-row'))[1];
    // Your own account has nothing to name.
    expect(within((await screen.findAllByTestId('account-row'))[0]).queryByRole('button', { name: 'Name it' })).toBeNull();

    fireEvent.click(within(theirs).getByRole('button', { name: 'Name it' }));
    fireEvent.change(within(theirs).getByLabelText('Name for this account'), { target: { value: 'Test account 1' } });
    fireEvent.click(within(theirs).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(within(screen.getAllByTestId('account-row')[1]).getByText('Test account 1')).toBeTruthy());
    expect(mockApi.addContact.mock.calls[0][1]).toEqual({ contactAccountId: 'b'.repeat(40), nickname: 'Test account 1' });
    expect(within(screen.getAllByTestId('account-row')[1]).getByText('b'.repeat(40))).toBeTruthy();
    expect(within(screen.getAllByTestId('account-row')[1]).getByRole('button', { name: 'Rename' })).toBeTruthy();

    // Typing the name offers the contact; picking it searches its number.
    fireEvent.change(screen.getByLabelText('Find by name or account number'), { target: { value: 'test acc' } });
    fireEvent.click(within(screen.getByLabelText('Your contacts')).getByRole('button', { name: 'Test account 1' }));
    await waitFor(() => expect(mockApi.listAccounts.mock.calls.some((c) => c[0]?.q === 'b'.repeat(40))).toBe(true));
  });

  it('says why a name was not saved', async () => {
    // The contacts calls answer like the wallet's (a refusal is success: false).
    mockApi.addContact.mockResolvedValue({ success: false, data: {} as never, error: { code: 'CONTACT_EXISTS', message: 'Already in your contacts as Sam' } });
    renderPage();
    const theirs = (await screen.findAllByTestId('account-row'))[1];
    fireEvent.click(within(theirs).getByRole('button', { name: 'Name it' }));
    fireEvent.click(within(theirs).getByRole('button', { name: 'Save' }));
    expect(await within(theirs).findByText('Give them a name')).toBeTruthy();
    expect(mockApi.addContact).not.toHaveBeenCalled();
    fireEvent.change(within(theirs).getByLabelText('Name for this account'), { target: { value: 'Sam' } });
    fireEvent.click(within(theirs).getByRole('button', { name: 'Save' }));
    expect(await within(theirs).findByText('Already in your contacts as Sam')).toBeTruthy();
  });
});
