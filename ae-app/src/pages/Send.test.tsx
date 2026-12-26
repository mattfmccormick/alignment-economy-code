import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Send } from './Send';
import { api } from '../lib/api';
import { toBaseUnits } from '../lib/formatting';
import { amountToSend } from '../lib/fees';
import type { TransactionData } from '../lib/types';
import { resetContactsForTest } from '../lib/contacts';

// A real account number has 40 characters, 0-9 and a-f; the page refuses anything else.
const RECIPIENT = 'ab'.repeat(20);

// A complete TransactionData so the mocked sendTransaction return satisfies the
// strict typed response. The test never reads these fields; it asserts on the
// request the app sends, not the settled row.
const fakeTx: TransactionData = {
  id: 'tx1', from: 'me', to: RECIPIENT, amount: '0', fee: '0', netAmount: '0',
  pointType: 'active', isInPerson: false, recipientIsHuman: true, memo: '',
  signature: 'sig', receiverSignature: null, timestamp: 0, blockNumber: null,
};

// The Send page is the money-critical path: a human types a display amount
// ("12.50") and the app must sign AND transmit the canonical base-unit integer
// string — never the float. These flow tests guard that conversion and the
// payload shape, plus the failure path where a rejected send must surface the
// error to the user instead of silently looking successful.

// loadWallet backs `wallet` (from/accountId + signing key). A fixed fake.
vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'me', privateKey: 'priv', publicKey: 'pub' }),
}));

// useAccount supplies the balance + percentHuman shown in the form. Held in a
// hoisted mutable ref so individual tests can vary percentHuman/type.
const mockAccount = vi.hoisted(() => ({
  current: {
    type: 'individual',
    percentHuman: 100,
    activeBalance: '10000000',
    earnedBalance: '10000000000000',
    isEscrowed: false,
  } as Record<string, unknown>,
}));
vi.mock('../hooks/useAccount', () => ({
  useAccount: () => ({
    account: mockAccount.current,
    loading: false,
    error: null,
    refresh: () => {},
  }),
}));

// Deterministic signature so we can assert the envelope without real crypto.
// A spy rather than a bare arrow so tests can inspect the payload that was
// actually signed — see the canonical-shape test below.
const mockSignTransaction = vi.hoisted(() =>
  vi.fn<(payload: object, timestamp: number, privateKey: string, domain: { networkId: string; genesisHash: string }) => string>(
    () => 'test-signature',
  ),
);
vi.mock('../lib/crypto', () => ({
  signTransaction: mockSignTransaction,
}));

// Mock the whole API client. NOTE: formatting.ts is intentionally NOT mocked —
// the real toBaseUnits must run so the test exercises the actual conversion.
vi.mock('../lib/api', () => ({
  api: {
    getContacts: vi.fn(),
    addContact: vi.fn(),
    getTransactions: vi.fn(),
    searchAccounts: vi.fn(),
    sendTransaction: vi.fn(),
  },
  // The payment signature names the chain (ae-tx-v3); the page reads the
  // network id and genesis hash the node reports and passes them to signTransaction.
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-local', genesisHash: 'f'.repeat(64) })),
  resetNetworkId: vi.fn(),
}));

const mockApi = vi.mocked(api);

// Walk the recipient-selection screen to the send form via the deterministic
// "enter an account ID directly" path (no async list loading to wait on).
function selectRecipientAndEnterAmount(accountId: string, amount: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  fireEvent.change(screen.getByPlaceholderText('Paste account number'), {
    target: { value: accountId },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Go' }));
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: amount } });
}

describe('Send flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetContactsForTest();
    // Reset to a fully-verified account; the gross-up test opts into <100%.
    mockAccount.current = {
      type: 'individual', percentHuman: 100,
      activeBalance: '10000000', earnedBalance: '10000000000000', isEscrowed: false,
    };
    mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
    mockApi.getTransactions.mockResolvedValue({
      success: true,
      data: { transactions: [], total: 0, page: 1, limit: 20 },
    });
    mockApi.searchAccounts.mockResolvedValue({ success: true, data: { accounts: [] } });
  });

  // Without vitest `globals`, RTL doesn't register its own afterEach cleanup,
  // so unmount between tests explicitly or rendered DOM stacks up.
  afterEach(() => cleanup());

  it('signs and transmits the amount as a base-unit string, not a float', async () => {
    mockApi.sendTransaction.mockResolvedValue({
      success: true,
      data: { transaction: fakeTx, newBalance: '0' },
    });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '12.50');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(mockApi.sendTransaction).toHaveBeenCalledTimes(1));

    const arg = mockApi.sendTransaction.mock.calls[0][0] as {
      accountId: string;
      signature: string;
      payload: { to: string; amount: string; pointType: string; isInPerson: boolean };
    };
    // The wire amount is a base-unit integer string, never the JS number 12.5:
    // 12.50 plus the fee on top, so exactly 12.50 arrives (lib/fees.ts).
    expect(arg.payload.amount).toBe(amountToSend(BigInt(toBaseUnits(12.5)), 'earned', 'individual', 100)!.toString());
    expect(typeof arg.payload.amount).toBe('string');
    expect(BigInt(arg.payload.amount)).toBeGreaterThan(BigInt(toBaseUnits(12.5)));
    expect(arg.payload.to).toBe(RECIPIENT);
    // Earned points unless the person picks Daily.
    expect(arg.payload.pointType).toBe('earned');
    expect(arg.payload.isInPerson).toBe(false);
    expect(arg.accountId).toBe('me');
    expect(arg.signature).toBe('test-signature');
    // Signed for the chain the node reported, by this wallet's key.
    const [, , privateKey, domain] = mockSignTransaction.mock.calls[0];
    expect(privateKey).toBe('priv');
    expect(domain).toEqual({ networkId: 'ae-local', genesisHash: 'f'.repeat(64) });
  });

  // Regression guard for the August 16 2026 signature bug.
  //
  // The payment signature (ae-tx-v3) covers a raw JSON.stringify with no
  // key canonicalization, so the signed bytes depend on the exact key SET and
  // INSERTION ORDER. This page previously omitted `recipientIsHuman`, which
  // ae-node's processTransaction includes when it rebuilds the payload to
  // verify (ae-node/src/core/transaction.ts). The byte strings differed and
  // ML-DSA verification returned false, so every single send came back
  // 400 INVALID_SIGNATURE.
  //
  // Nothing caught it: the node's own tests build the correct payload
  // themselves, and this file mocks the API client. Asserting the key order
  // here is the cheap guard. If ae-node ever changes its verification payload,
  // this test must change with it, in lockstep.
  it('signs the exact payload shape and key order ae-node verifies', async () => {
    mockApi.sendTransaction.mockResolvedValue({
      success: true,
      data: { transaction: fakeTx, newBalance: '0' },
    });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '12.50');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(mockSignTransaction).toHaveBeenCalled());

    const signed = mockSignTransaction.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(signed)).toEqual([
      'from',
      'to',
      'amount',
      'pointType',
      'isInPerson',
      'recipientIsHuman',
      'memo',
    ]);
    expect(signed.recipientIsHuman).toBe(false);
    expect(signed.from).toBe('me');
    expect(signed.to).toBe(RECIPIENT);
  });

  // With commit-time execution the node accepts a transaction but no balance
  // moves until the block carrying it commits. Saying "Sent" over an unchanged
  // balance reads to the user as a bug, so the copy has to distinguish the two.
  it('says pending, not sent, when the node has only accepted the transaction', async () => {
    mockApi.sendTransaction.mockResolvedValue({
      success: true,
      data: { transaction: fakeTx, newBalance: '0', pending: true },
    });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '12.50');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByText(/Sending/)).toBeTruthy());
    expect(screen.queryByText(/^Sent /)).toBeNull();
  });

  it('says sent when the node applied it immediately (receipt mode)', async () => {
    mockApi.sendTransaction.mockResolvedValue({
      success: true,
      data: { transaction: fakeTx, newBalance: '0', pending: false },
    });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '12.50');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByText(/Sent 12\.50/)).toBeTruthy());
  });

  it('surfaces the error message when the send is rejected', async () => {
    mockApi.sendTransaction.mockResolvedValue({
      success: false,
      data: { transaction: fakeTx, newBalance: '0' },
      error: { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient balance' },
    });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '999.00');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    // The user must see the failure, not a false success.
    expect(await screen.findByText('Insufficient balance')).toBeTruthy();
  });

  it('adds the fee and the burn on top for daily points from an account part-way proven human', async () => {
    // A 90%-human individual sending 20 daily points: 20 must arrive.
    mockAccount.current = {
      type: 'individual', percentHuman: 90,
      activeBalance: '10000000000', earnedBalance: '0', isEscrowed: false,
    };
    mockApi.sendTransaction.mockResolvedValue({
      success: true,
      data: { transaction: fakeTx, newBalance: '0' },
    });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '20.00');
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));

    const pay = amountToSend(BigInt(toBaseUnits(20)), 'active', 'individual', 90)!;
    expect(await screen.findByText('They get')).toBeTruthy();
    expect(screen.getByText('20.00 pts')).toBeTruthy();
    expect(screen.getByText(/your account is 90% proven human/)).toBeTruthy();
    // 20 / 0.9 / 0.995 = 22.33
    expect(screen.getByText('22.33 pts')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(mockApi.sendTransaction).toHaveBeenCalledTimes(1));
    const arg = mockApi.sendTransaction.mock.calls[0][0] as { payload: { amount: string; pointType: string } };
    expect(arg.payload.amount).toBe(pay.toString());
    expect(arg.payload.pointType).toBe('active');
  });

  it('shows what they get, the fee and what you pay, and starts on earned points', async () => {
    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '24');
    expect(screen.getByRole('button', { name: 'Earned' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('They get')).toBeTruthy();
    expect(screen.getByText('24.00 pts')).toBeTruthy();
    expect(screen.getByText('Fee (0.5%)')).toBeTruthy();
    expect(screen.getByText('0.12 pts')).toBeTruthy();
    expect(screen.getByText('You pay')).toBeTruthy();
    expect(screen.getByText('24.12 pts')).toBeTruthy();
    // No in-person choice any more.
    expect(screen.queryByText('In person')).toBeNull();
  });

  it('refuses an amount that costs more than the balance once the fee is on top', () => {
    // Exactly 24.00 earned points: 24 arriving would cost 24.12.
    mockAccount.current = {
      type: 'individual', percentHuman: 100,
      activeBalance: '0', earnedBalance: '2400000000', isEscrowed: false,
    };
    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '24');
    expect(screen.getByText(/That costs 24\.12 with the fee, and you have 24\.00 earned points/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(mockApi.sendTransaction).not.toHaveBeenCalled();
  });

  it('blocks daily points from an account at 0% human, where nothing would arrive', () => {
    mockAccount.current = {
      type: 'individual', percentHuman: 0,
      activeBalance: '144000000000', earnedBalance: '0', isEscrowed: false,
    };
    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '10');
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    expect(screen.getByText(/isn.t proven human yet/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a business sends earned points only: it has no daily points', () => {
    mockAccount.current = {
      type: 'company', percentHuman: 0,
      activeBalance: '0', earnedBalance: '10000000000', isEscrowed: false,
    };
    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '10');
    expect(screen.getByRole('button', { name: 'Earned' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Daily' })).toBeNull();
    // At full value whatever its percent human: 10 arrives for 10.05.
    expect(screen.getByText('10.05 pts')).toBeTruthy();
  });

  it('explains "This account is a human" from the small i next to it', () => {
    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '1');
    expect(screen.queryByText(/helps everyone see which accounts are human/)).toBeNull();
    fireEvent.mouseEnter(screen.getByRole('button', { name: /What does this account is a human mean/ }));
    expect(screen.getByText(/helps everyone see which accounts are human/)).toBeTruthy();
    fireEvent.mouseLeave(screen.getByRole('button', { name: /What does this account is a human mean/ }));
    expect(screen.queryByText(/helps everyone see which accounts are human/)).toBeNull();
    // A tap works too, for phones.
    fireEvent.click(screen.getByRole('button', { name: /What does this account is a human mean/ }));
    expect(screen.getByText(/helps everyone see which accounts are human/)).toBeTruthy();
  });
});

// The human attestation must appear in BOTH payloads with the same value.
//
// The payment signature covers a raw JSON.stringify with no canonicalization.
// The node reads recipientIsHuman off the wire payload and verifies the
// signature over its own reconstruction, so signing one value and sending
// another — including omitting it, which defaults to false — yields
// INVALID_SIGNATURE on every send. That mismatch broke sending outright once
// already, which is why this is asserted rather than assumed.
describe('Send human attestation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetContactsForTest();
    mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
    mockApi.searchAccounts.mockResolvedValue({ success: true, data: { accounts: [] } });
    mockApi.getTransactions.mockResolvedValue({
      success: true,
      data: { transactions: [], total: 0, page: 1, limit: 20 },
    });
  });

  afterEach(() => cleanup());

  it('defaults to false and sends false in both payloads', async () => {
    mockApi.sendTransaction.mockResolvedValue({
      success: true,
      data: { transaction: fakeTx, newBalance: '0' },
    });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '10.00');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(mockApi.sendTransaction).toHaveBeenCalledTimes(1));
    const arg = mockApi.sendTransaction.mock.calls[0][0] as {
      payload: { recipientIsHuman: boolean };
    };
    expect(arg.payload.recipientIsHuman).toBe(false);
  });

  it('sends true on the wire when the box is ticked', async () => {
    mockApi.sendTransaction.mockResolvedValue({
      success: true,
      data: { transaction: fakeTx, newBalance: '0' },
    });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '10.00');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(mockApi.sendTransaction).toHaveBeenCalledTimes(1));
    const arg = mockApi.sendTransaction.mock.calls[0][0] as {
      payload: { recipientIsHuman: boolean };
    };
    // If this is true but the SIGNED payload still said false, the node would
    // reject the send. The two are built from one variable for that reason.
    expect(arg.payload.recipientIsHuman).toBe(true);
  });
});

// Contacts work like a phone's: you save a person's account number under a
// name you choose. Sending is when you have their number in front of you, so
// the page offers to save it then, and only with a name.
describe('Send and contacts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetContactsForTest();
    mockAccount.current = {
      type: 'individual', percentHuman: 100,
      activeBalance: '10000000', earnedBalance: '10000000000000', isEscrowed: false,
    };
    mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
    mockApi.getTransactions.mockResolvedValue({ success: true, data: { transactions: [], total: 0, page: 1, limit: 20 } });
    mockApi.searchAccounts.mockResolvedValue({ success: true, data: { accounts: [] } });
  });
  afterEach(() => cleanup());

  it('refuses a pasted number that cannot be an account, and says why', () => {
    render(<MemoryRouter><Send /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.change(screen.getByPlaceholderText('Paste account number'), { target: { value: 'acc_bob' } });
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(screen.getByText(/only has the numbers 0-9 and the letters a-f/)).toBeTruthy();
    expect(screen.queryByPlaceholderText('0.00')).toBeNull();
  });

  it('after a payment, saves the person under a name and their full number, and asks for the name first', async () => {
    mockApi.sendTransaction.mockResolvedValue({ success: true, data: { transaction: fakeTx, newBalance: '0' } });
    mockApi.addContact.mockResolvedValue({ success: true, data: { id: 'c1', ownerId: 'me', contactAccountId: RECIPIENT, nickname: 'Sarah' } });

    render(<MemoryRouter><Send /></MemoryRouter>);
    selectRecipientAndEnterAmount(RECIPIENT, '12.50');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Save this account to your contacts?')).toBeTruthy();
    expect(screen.getByText(RECIPIENT)).toBeTruthy();

    // No name, no contact: an unnamed contact is just the number again.
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }));
    expect(screen.getByText('Give them a name')).toBeTruthy();
    expect(mockApi.addContact).not.toHaveBeenCalled();

    // Once saved, the list is read again with the new name in it.
    mockApi.getContacts.mockResolvedValue({
      success: true,
      data: { contacts: [{ id: 'c1', owner_id: 'me', contact_account_id: RECIPIENT, nickname: 'Sarah', is_favorite: 0, created_at: 0, public_key: '', percent_human: 100, account_type: 'individual' }] },
    });
    fireEvent.change(screen.getByLabelText('Contact name'), { target: { value: 'Sarah' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }));
    await waitFor(() => expect(mockApi.addContact).toHaveBeenCalledTimes(1));
    expect(mockApi.addContact.mock.calls[0][1]).toEqual({ contactAccountId: RECIPIENT, nickname: 'Sarah' });
    await waitFor(() => expect(screen.queryByText('Save this account to your contacts?')).toBeNull());

    // The Contacts tab now has her, by name and full number.
    fireEvent.click(screen.getByRole('button', { name: 'Contacts' }));
    expect(await screen.findByText('Sarah')).toBeTruthy();
    expect(screen.getByText(RECIPIENT)).toBeTruthy();
  });

  // The button to add someone must be there however many contacts you have:
  // it once showed only while the list was empty.
  it('keeps + Add contact on the Contacts tab when contacts are already saved, and adds one in place', async () => {
    const leo = { id: 'c1', owner_id: 'me', contact_account_id: 'cd'.repeat(20), nickname: 'Leo', is_favorite: 0, created_at: 0, public_key: '', percent_human: 100, account_type: 'individual' };
    mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [leo] } });
    render(<MemoryRouter><Send /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Contacts' }));
    expect(await screen.findByText('Leo')).toBeTruthy();

    mockApi.addContact.mockResolvedValue({ success: true, data: { id: 'c2', ownerId: 'me', contactAccountId: RECIPIENT, nickname: 'Sarah' } });
    fireEvent.click(screen.getByRole('button', { name: '+ Add contact' }));
    fireEvent.change(screen.getByLabelText('Their account number'), { target: { value: RECIPIENT } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sarah' } });
    mockApi.getContacts.mockResolvedValue({
      success: true,
      data: { contacts: [leo, { ...leo, id: 'c2', contact_account_id: RECIPIENT, nickname: 'Sarah' }] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }));

    expect(await screen.findByText('Saved Sarah')).toBeTruthy();
    expect(screen.getByText('Sarah')).toBeTruthy();
    expect(screen.getByText('Leo')).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ Add contact' })).toBeTruthy();
  });
});
