import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../../lib/api';
import { resetContactsForTest } from '../../lib/contacts';
import { verifyHumanBytes, type HumanOp } from '../../lib/human-ops';
import { TEST_DOMAIN, activeStatus, inactiveStatus, testFlag, testHumanAccount, testParty } from '../../lib/human-test-fixtures';
import { FlagBanner } from './FlagBanner';

// The home screen's notice for a paused account: what is paused, what still
// works, the date to answer by, and the button that asks for a re-check.

const me = testParty(41);
const other = testParty(42);

vi.mock('../../lib/keys', () => ({ loadWallet: () => ({ accountId: me.accountId, publicKey: me.publicKey, privateKey: me.privateKey }) }));
vi.mock('../../lib/api', () => ({
  api: {
    getContacts: vi.fn(async () => ({ success: true, data: { contacts: [] } })),
    getHumanStatus: vi.fn(),
    getHumanAccount: vi.fn(),
    getFlag: vi.fn(),
    sendHumanOperation: vi.fn(),
  },
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
  isSignatureRefused: () => false,
}));
const mockApi = vi.mocked(api);

function serve(flag: ReturnType<typeof testFlag> | null, active = true) {
  mockApi.getHumanStatus.mockResolvedValue({ success: true, data: active ? activeStatus() : inactiveStatus() });
  mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { paused: flag, flags: flag ? [flag] : [] }) });
  if (flag) mockApi.getFlag.mockResolvedValue({ success: true, data: { flag, checks: [] } });
}
const show = () => render(<MemoryRouter><FlagBanner /></MemoryRouter>);

describe('the flag notice on the home screen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetContactsForTest();
  });
  afterEach(() => cleanup());

  it('says daily points are paused, earned points still move, and asks for a re-check signed by this account', async () => {
    const flag = testFlag({ targetId: me.accountId });
    serve(flag);
    mockApi.sendHumanOperation.mockResolvedValue({ success: true, data: { status: 'pending' } });
    show();
    expect(await screen.findByText('Your daily points are paused')).toBeTruthy();
    expect(screen.getByText(/You can still send the earned points you have/)).toBeTruthy();
    expect(screen.getByText(/^Ask by /)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Ask for a re-check' }));
    await waitFor(() => expect(mockApi.sendHumanOperation).toHaveBeenCalledTimes(1));
    const op = mockApi.sendHumanOperation.mock.calls[0][0] as HumanOp;
    expect(op).toMatchObject({ type: 'recheck_request', accountId: me.accountId, flagId: flag.id });
    expect(verifyHumanBytes(op, op.signature, me.publicKey, TEST_DOMAIN)).toBe(true);
    expect(await screen.findByText(/It counts once the next block carries it/)).toBeTruthy();
  });

  it('offers a pair check for a same-person flag and names the other account in full', async () => {
    serve(testFlag({ kind: 'pair', targetId: me.accountId, otherId: other.accountId }));
    show();
    expect(await screen.findByRole('button', { name: 'Ask for a pair check' })).toBeTruthy();
    expect(screen.getByText(other.accountId)).toBeTruthy();
    expect(screen.getByText(/Within 72 hours each of them meets both\s+accounts in person/)).toBeTruthy();
    // The meeting and second-account screens are offered here, where they apply.
    expect(screen.getByRole('link', { name: 'Confirm a meeting' }).getAttribute('href')).toBe('/meeting');
    expect(screen.getByRole('link', { name: 'close the newer one' }).getAttribute('href')).toBe('/close-account');
  });

  it('a re-check (not a pair) offers no second-account closing', async () => {
    serve(testFlag({ kind: 'single', targetId: me.accountId }));
    show();
    expect(await screen.findByRole('button', { name: /Ask for a re-check/ })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'close the newer one' })).toBeNull();
  });

  it('on a same-person flag, the free account is told and gets no button: only the paused one asks', async () => {
    const flag = testFlag({ kind: 'pair', targetId: other.accountId, otherId: me.accountId });
    mockApi.getHumanStatus.mockResolvedValue({ success: true, data: activeStatus() });
    mockApi.getHumanAccount.mockResolvedValue({ success: true, data: testHumanAccount(me.accountId, { paused: null, flags: [flag] }) });
    mockApi.getFlag.mockResolvedValue({ success: true, data: { flag, checks: [] } });
    show();
    expect(await screen.findByText('Your account is named in a same-person flag')).toBeTruthy();
    expect(screen.getByText(/The paused account can ask for a pair check/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask for a pair check' })).toBeNull();
  });

  it('after a failed re-check says when it can ask again, with no button until then', async () => {
    const settledAt = Math.floor(Date.now() / 1000) - 86_400;
    serve(testFlag({ targetId: me.accountId, status: 'failed', settledAt }));
    show();
    expect(await screen.findByText(/You can ask again after/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask for a re-check' })).toBeNull();
  });

  it('shows the reason when the network refuses the request', async () => {
    serve(testFlag({ targetId: me.accountId }));
    mockApi.sendHumanOperation.mockResolvedValue({
      success: false,
      data: { status: '' },
      error: { code: 'HUMAN_OPERATION_REFUSED', message: 'a review of this account is already open' },
    });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Ask for a re-check' }));
    expect(await screen.findByText('A review of this account is already open.')).toBeTruthy();
  });

  it('shows nothing before the switch, or when nothing pauses the account', async () => {
    serve(testFlag({ targetId: me.accountId }), false);
    const { container } = show();
    await waitFor(() => expect(mockApi.getHumanStatus).toHaveBeenCalled());
    expect(container.textContent).toBe('');
    cleanup();
    serve(null);
    const again = show();
    await waitFor(() => expect(mockApi.getHumanAccount).toHaveBeenCalled());
    expect(again.container.textContent).toBe('');
  });
});
