import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { bytesToHex, deriveAccountId, verifyTransaction } from '../lib/crypto';
import { encodeInPersonCode, inPersonSigningPayload, makeInPersonPayment } from '../lib/inPerson';
import { api } from '../lib/api';
import { resetContactsForTest } from '../lib/contacts';
import { ConfirmInPerson } from './ConfirmInPerson';

// The receiver's screen for an in-person payment: paste the payer's code, see
// who pays how much, confirm, and the wallet countersigns and submits it.
// Real keys and real signatures; only the node is pretend.

function party(seed: number) {
  const kp = ml_dsa65.keygen(new Uint8Array(32).fill(seed));
  const publicKey = bytesToHex(kp.publicKey);
  return { accountId: deriveAccountId(publicKey), publicKey, privateKey: bytesToHex(kp.secretKey) };
}
const payer = party(11);
const receiver = party(12);
const stranger = party(13);
const DOMAIN = { networkId: 'ae-test', genesisHash: 'f'.repeat(64) };

const wallet = vi.hoisted(() => ({ current: null as null | { accountId: string; publicKey: string; privateKey: string } }));
vi.mock('../lib/keys', () => ({ loadWallet: () => wallet.current }));

vi.mock('../lib/api', () => ({
  api: {
    getContacts: vi.fn(),
    getAccount: vi.fn(),
    getTransaction: vi.fn(),
    sendTransaction: vi.fn(),
  },
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
  resetNetworkId: vi.fn(),
}));
const mockApi = vi.mocked(api);

function codeFor(to: string) {
  return encodeInPersonCode(makeInPersonPayment(
    {
      from: payer.accountId, to, amount: '123450000000', pointType: 'active',
      recipientIsHuman: true, memo: 'Bread', timestamp: Math.floor(Date.now() / 1000),
    },
    payer.privateKey,
    DOMAIN,
  ));
}

function pasteAndCheck(code: string) {
  render(<MemoryRouter><ConfirmInPerson /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Or paste the code they sent you'), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: 'Check the code' }));
}

describe('Confirm a payment in person', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetContactsForTest();
    wallet.current = receiver;
    mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } });
    mockApi.getAccount.mockImplementation(async (id: string) => (id === payer.accountId
      ? { success: true, data: { id, publicKey: payer.publicKey, percentHuman: 100, type: 'individual' } as never }
      : { success: false, data: {} as never, error: { code: 'NOT_FOUND', message: 'Account not found' } }));
    mockApi.getTransaction.mockResolvedValue({ success: false, data: {} as never, error: { code: 'NOT_FOUND', message: 'Transaction not found' } });
  });
  afterEach(() => cleanup());

  it('shows who pays how much, then countersigns and submits the whole payment to this node', async () => {
    mockApi.sendTransaction.mockResolvedValue({ success: true, data: { transaction: {} as never, newBalance: '0', pending: true } });
    pasteAndCheck(codeFor(receiver.accountId));

    // Who, in full, how much with commas and two decimals, and which points.
    expect(await screen.findByText(payer.accountId)).toBeTruthy();
    expect(screen.getAllByText('1,234.50').length).toBeGreaterThan(0);
    expect(screen.getByText('Daily points')).toBeTruthy();
    expect(screen.getByText('They marked you as a human.')).toBeTruthy();
    expect(mockApi.sendTransaction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(mockApi.sendTransaction).toHaveBeenCalledTimes(1));
    const body = mockApi.sendTransaction.mock.calls[0][0] as {
      accountId: string; timestamp: number; signature: string;
      payload: { to: string; amount: string; pointType: string; isInPerson: boolean; recipientIsHuman: boolean; memo: string; receiverSignature: string };
    };
    expect(body.accountId).toBe(payer.accountId);
    expect(body.payload).toMatchObject({ to: receiver.accountId, amount: '123450000000', pointType: 'active', isInPerson: true, recipientIsHuman: true, memo: 'Bread' });
    const signed = inPersonSigningPayload({ ...body.payload, from: body.accountId, timestamp: body.timestamp });
    expect(verifyTransaction(signed, body.timestamp, body.signature, payer.publicKey, DOMAIN)).toBe(true);
    expect(verifyTransaction(signed, body.timestamp, body.payload.receiverSignature, receiver.publicKey, DOMAIN)).toBe(true);

    expect(await screen.findByText(/Accepted: 1,234\.50 Daily points from/)).toBeTruthy();
  });

  it('refuses a code for another account and offers nothing to confirm', async () => {
    pasteAndCheck(codeFor(stranger.accountId));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('not yours');
    expect(alert.textContent).toContain(stranger.accountId);
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
    expect(mockApi.sendTransaction).not.toHaveBeenCalled();
  });

  it('says in plain words when the node refuses it', async () => {
    mockApi.sendTransaction.mockResolvedValue({ success: false, data: {} as never, error: { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient active balance' } });
    pasteAndCheck(codeFor(receiver.accountId));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect((await screen.findByRole('alert')).textContent).toContain("doesn't have enough Daily points");
  });
});
