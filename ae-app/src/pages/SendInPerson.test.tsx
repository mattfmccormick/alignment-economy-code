import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { bytesToHex, deriveAccountId, verifyTransaction } from '../lib/crypto';
import { decodeInPersonCode, inPersonSigningPayload } from '../lib/inPerson';
import { api } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import { Send } from './Send';

// The payer's side of an in-person payment: Send, In person, amount, and the
// wallet shows a signed payment code instead of sending anything. Real keys;
// the code on screen is decoded and its signature checked.

function party(seed: number) {
  const kp = ml_dsa65.keygen(new Uint8Array(32).fill(seed));
  const publicKey = bytesToHex(kp.publicKey);
  return { accountId: deriveAccountId(publicKey), publicKey, privateKey: bytesToHex(kp.secretKey) };
}
const payer = party(21);
const receiver = party(22);
const DOMAIN = { networkId: 'ae-test', genesisHash: 'f'.repeat(64) };

const wallet = vi.hoisted(() => ({ current: null as null | { accountId: string; publicKey: string; privateKey: string } }));
vi.mock('../lib/keys', () => ({ loadWallet: () => wallet.current }));

vi.mock('../hooks/useAccount', () => ({
  useAccount: () => ({
    // 2,000.00 daily points.
    account: { type: 'individual', percentHuman: 100, activeBalance: '200000000000', earnedBalance: '0', isEscrowed: false },
    loading: false, error: null, refresh: () => {},
  }),
}));

vi.mock('../lib/api', () => ({
  api: {
    getContacts: vi.fn(),
    getTransactions: vi.fn(),
    searchAccounts: vi.fn(),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
  },
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
  resetNetworkId: vi.fn(),
}));
const mockApi = vi.mocked(api);

function payInPerson(amount: string) {
  render(<MemoryRouter><Send /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  fireEvent.change(screen.getByPlaceholderText('Paste account number'), { target: { value: receiver.accountId } });
  fireEvent.click(screen.getByRole('button', { name: 'Go' }));
  fireEvent.click(screen.getByRole('button', { name: /In person/ }));
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: amount } });
}

describe('Send: pay in person', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetContactsForTest();
    wallet.current = payer;
    mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
    mockApi.getTransactions.mockResolvedValue({ success: true, data: { transactions: [], total: 0, page: 1, limit: 20 } });
    mockApi.searchAccounts.mockResolvedValue({ success: true, data: { accounts: [] } });
    mockApi.getTransaction.mockResolvedValue({ success: false, data: {} as never, error: { code: 'NOT_FOUND', message: 'Transaction not found' } });
  });
  afterEach(() => cleanup());

  it('signs the payment as in person and shows it as a code, sending nothing itself', async () => {
    payInPerson('1234.5');
    fireEvent.click(screen.getByLabelText('This person is human (optional)'));
    fireEvent.click(screen.getByRole('button', { name: 'Make the payment code' }));

    expect(await screen.findByText(/Show this to them/)).toBeTruthy();
    expect(screen.getByText('1,234.50 Daily points')).toBeTruthy();
    expect(await screen.findByAltText(/Payment code, part 1 of/)).toBeTruthy();
    expect(mockApi.sendTransaction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Show the code as text' }));
    const code = (screen.getByLabelText('Payment code') as HTMLTextAreaElement).value;
    const decoded = decodeInPersonCode(code);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    const p = decoded.payment;
    expect(p).toMatchObject({
      ...DOMAIN, from: payer.accountId, to: receiver.accountId, amount: '123450000000', pointType: 'active', recipientIsHuman: true, memo: '',
    });
    expect(inPersonSigningPayload(p).isInPerson).toBe(true);
    expect(verifyTransaction(inPersonSigningPayload(p), p.timestamp, p.signature, payer.publicKey, DOMAIN)).toBe(true);
  });

  it('refuses an amount above the balance before making a code', async () => {
    payInPerson('2500');
    fireEvent.click(screen.getByRole('button', { name: 'Make the payment code' }));
    expect(await screen.findByText(/You have 2,000\.00 Daily points\. Lower the amount\./)).toBeTruthy();
    expect(screen.queryByText(/Show this to/)).toBeNull();
  });

  it('shows the payment arriving once their wallet has confirmed it', async () => {
    mockApi.getTransaction.mockResolvedValue({ success: true, data: { blockNumber: 42 } as never });
    payInPerson('10');
    fireEvent.click(screen.getByRole('button', { name: 'Make the payment code' }));
    expect(await screen.findByText('Paid')).toBeTruthy();
    expect(screen.getByText(/10\.00 Daily points went to them/)).toBeTruthy();
    await waitFor(() => expect(mockApi.getTransaction).toHaveBeenCalled());
  });
});
