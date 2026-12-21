import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Contacts } from './Contacts';
import { api } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import type { ContactData } from '../lib/types';

// Contacts work like a phone's: someone gives you their account number and you
// save it under a name you choose. These tests pin saving (number checked, name
// required, the node's reason shown when it refuses), the full number on every
// row, renaming, and removing only after a second tap.

vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'f'.repeat(40), privateKey: 'priv', publicKey: 'pub' }),
}));

vi.mock('../lib/api', () => ({
  api: {
    getContacts: vi.fn(),
    addContact: vi.fn(),
    updateContact: vi.fn(),
    deleteContact: vi.fn(),
    toggleFavorite: vi.fn(),
  },
}));

const mockApi = vi.mocked(api);
const SARAH = 'ab'.repeat(20);
const BOB = 'cd'.repeat(20);

function row(id: string, accountId: string, nickname: string, fav = 0): ContactData {
  return { id, owner_id: 'f'.repeat(40), contact_account_id: accountId, nickname, is_favorite: fav, created_at: 0, public_key: '', percent_human: 100, account_type: 'individual' };
}

let saved: ContactData[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  resetContactsForTest();
  saved = [];
  mockApi.getContacts.mockImplementation(async () => ({ success: true, data: { contacts: saved } }));
});

afterEach(() => cleanup());

function renderPage(path = '/contacts') {
  return render(<MemoryRouter initialEntries={[path]}><Contacts /></MemoryRouter>);
}

describe('Contacts page', () => {
  it('saves a pasted number under a name and lists it with the full number', async () => {
    mockApi.addContact.mockImplementation(async (_signer, payload) => {
      saved = [row('c1', payload.contactAccountId, payload.nickname)];
      return { success: true, data: { id: 'c1', ownerId: 'me', ...payload } };
    });
    renderPage();
    expect(await screen.findByText('No contacts yet')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '+ Add contact' }));
    // Pasted with spaces and in capitals: still the same account.
    fireEvent.change(screen.getByLabelText('Their account number'), { target: { value: `  ${SARAH.toUpperCase()} ` } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sarah' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }));

    await waitFor(() => expect(mockApi.addContact).toHaveBeenCalledTimes(1));
    expect(mockApi.addContact.mock.calls[0][1]).toEqual({ contactAccountId: SARAH, nickname: 'Sarah' });
    const item = await screen.findByTestId('contact');
    expect(within(item).getByText('Sarah')).toBeTruthy();
    expect(within(item).getByText(SARAH)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Saved Sarah');
  });

  it('checks the number and the name before asking the node, and shows the node’s reason when it refuses', async () => {
    renderPage();
    await screen.findByText('No contacts yet');
    fireEvent.click(screen.getByRole('button', { name: '+ Add contact' }));

    fireEvent.change(screen.getByLabelText('Their account number'), { target: { value: SARAH.slice(0, 30) } });
    expect(screen.getByText('An account number is 40 characters. This one has 30.')).toBeTruthy();

    // A name is required: the button stays off without one.
    fireEvent.change(screen.getByLabelText('Their account number'), { target: { value: SARAH } });
    expect((screen.getByRole('button', { name: 'Save contact' }) as HTMLButtonElement).disabled).toBe(true);

    mockApi.addContact.mockResolvedValue({
      success: false,
      data: {} as never,
      error: { code: 'ACCOUNT_NOT_FOUND', message: 'No account with that number on this network. Check it was copied in full.' },
    });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sarah' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }));
    expect(await screen.findByText('No account with that number on this network. Check it was copied in full.')).toBeTruthy();
  });

  it('says the network could not be reached, and lets you try again, when the connection drops', async () => {
    mockApi.addContact.mockRejectedValue(new TypeError('Failed to fetch'));
    renderPage();
    await screen.findByText('No contacts yet');
    fireEvent.click(screen.getByRole('button', { name: '+ Add contact' }));
    fireEvent.change(screen.getByLabelText('Their account number'), { target: { value: SARAH } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sarah' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }));
    expect(await screen.findByText('Could not reach the network. Check your connection and try again.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save contact' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('opens the form with a number filled in from ?add=', async () => {
    renderPage(`/contacts?add=${BOB}`);
    expect(((await screen.findByLabelText('Their account number')) as HTMLInputElement).value).toBe(BOB);
  });

  it('renames a contact, and removes one only after asking', async () => {
    saved = [row('c1', SARAH, 'Sarah'), row('c2', BOB, 'Bob')];
    mockApi.updateContact.mockImplementation(async (id, _signer, payload) => {
      saved = saved.map((c) => (c.id === id ? { ...c, nickname: payload.nickname } : c));
      return { success: true, data: { success: true } };
    });
    mockApi.deleteContact.mockImplementation(async (id) => {
      saved = saved.filter((c) => c.id !== id);
      return { success: true, data: { success: true } };
    });
    renderPage();
    const [first] = await screen.findAllByTestId('contact');

    fireEvent.click(within(first).getByText('Sarah'));
    fireEvent.click(within(first).getByRole('button', { name: 'Rename' }));
    fireEvent.change(within(first).getByLabelText('New name'), { target: { value: 'Mom' } });
    fireEvent.click(within(first).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Mom')).toBeTruthy();
    expect(mockApi.updateContact.mock.calls[0][2]).toEqual({ nickname: 'Mom' });

    const bob = screen.getAllByTestId('contact').find((el) => within(el).queryByText('Bob'))!;
    fireEvent.click(within(bob).getByText('Bob'));
    fireEvent.click(within(bob).getByRole('button', { name: 'Remove' }));
    expect(mockApi.deleteContact).not.toHaveBeenCalled();
    expect(within(bob).getByText('Remove Bob from your contacts?')).toBeTruthy();
    fireEvent.click(within(bob).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByText('Bob')).toBeNull());
    expect(mockApi.deleteContact).toHaveBeenCalledTimes(1);
  });
});
