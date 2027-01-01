import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, cleanup, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AppShell } from './AppShell';
import { MiningLayout } from './MiningLayout';
import { More } from '../../pages/More';
import BecomeMiner from '../../pages/mining/BecomeMiner';
import { api } from '../../lib/api';
import { resetMiningForTest } from '../../lib/mining';
import { clearRegistrationSent } from '../../lib/register';

// One app for everyone. Someone who is not a miner sees no Mining pages, only
// one way in (Become a miner); a miner gets the Mining menu. Tag and Prove
// Human are for a person's account: a business has nothing to prove.

const ME = '0265833aa70788ba34835ffaaa7d5fd4e01e0f82';
vi.mock('../../lib/keys', () => ({
  loadWallet: () => ({ accountId: ME, publicKey: 'pub', privateKey: 'priv', track: 'self-custody' }),
  clearWallet: vi.fn(),
  saveWalletLegacy: vi.fn(),
  hasWallet: () => true,
  isWalletEncrypted: () => false,
  isWalletUnlocked: () => true,
}));
vi.mock('../../lib/websocket', () => ({ wsClient: { connect: vi.fn(), disconnect: vi.fn(), on: () => () => {} } }));
vi.mock('../../lib/register', async (original) => ({
  ...(await original<typeof import('../../lib/register')>()),
  submitMinerRegistration: vi.fn(async () => {
    sessionStorage.setItem('ae_miner_registration_sent_at', String(Date.now()));
    return { ok: true };
  }),
}));

const mockedApi = vi.hoisted(() => ({
  getNetworkStatus: vi.fn(),
  nodeStatus: vi.fn(),
  getAccount: vi.fn(),
  getMinerStatus: vi.fn(),
  getPeopleAccount: vi.fn(),
  getPeopleStatus: vi.fn(),
}));
vi.mock('../../lib/api', async (original) => ({
  ...(await original<typeof import('../../lib/api')>()),
  api: mockedApi,
  strictApi: mockedApi,
}));
const mockApi = vi.mocked(api);

function serve({ type = 'individual', miner = false }: { type?: string; miner?: boolean | 'down' } = {}) {
  mockApi.getNetworkStatus.mockResolvedValue({ success: true, data: { currentDay: 4, blockHeight: 90 } } as never);
  mockApi.nodeStatus.mockResolvedValue({ success: true, data: {} });
  mockApi.getAccount.mockResolvedValue({ success: true, data: { id: ME, type, percentHuman: 100 } } as never);
  mockApi.getPeopleAccount.mockResolvedValue({ success: false, data: null, error: { code: 'NOT_FOUND', message: '' } } as never);
  mockApi.getPeopleStatus.mockResolvedValue({ success: false, data: null, error: { code: 'NOT_FOUND', message: '' } } as never);
  if (miner === 'down') {
    mockApi.getMinerStatus.mockResolvedValue({ success: false, data: {}, error: { code: 'NODE_UNREACHABLE', message: 'no' } } as never);
  } else {
    mockApi.getMinerStatus.mockResolvedValue({
      success: true,
      data: miner
        ? { isMiner: true, miner: { id: 'm1', accountId: ME, tier: 1, isActive: true, registeredAt: 1, deactivatedAt: null } }
        : { isMiner: false, miner: null },
    } as never);
  }
}

function show(at: string) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/" element={<p>wallet home</p>} />
          <Route path="/more" element={<More />} />
          <Route path="/mining/join" element={<BecomeMiner />} />
          <Route element={<MiningLayout />}>
            <Route path="/mining" element={<p>mining dashboard</p>} />
            <Route path="/mining/leads" element={<p>leads page</p>} />
            <Route path="/mining/accounts/:id/report" element={<a href="#/mining/accounts">Back to all accounts</a>} />
          </Route>
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const sidebar = () => within(screen.getByRole('complementary', { name: 'Menu' }));
const tabs = () => within(screen.getByRole('navigation', { name: 'Tabs' }));

beforeEach(() => {
  vi.clearAllMocks();
  resetMiningForTest();
  clearRegistrationSent();
});
afterEach(() => cleanup());

describe('the Mining pages', () => {
  it('are in the menu for a miner, with the miner status in the account box', async () => {
    serve({ miner: true });
    show('/');
    expect(await sidebar().findByRole('link', { name: 'Leads' })).toBeTruthy();
    expect(sidebar().getByRole('link', { name: 'Dashboard' }).getAttribute('href')).toBe('/mining');
    expect(sidebar().getByRole('link', { name: 'Income' })).toBeTruthy();
    expect(sidebar().queryByRole('link', { name: 'Reviews' })).toBeNull();
    expect(sidebar().queryByRole('link', { name: 'Become a miner' })).toBeNull();
    expect(sidebar().getByText('Active miner')).toBeTruthy();
  });

  it('are not in the menu for someone who is not a miner: only Become a miner is', async () => {
    serve({ miner: false });
    show('/');
    expect(await sidebar().findByRole('link', { name: 'Become a miner' })).toBeTruthy();
    expect(sidebar().queryByRole('link', { name: 'Leads' })).toBeNull();
    expect(sidebar().queryByRole('link', { name: 'Dashboard' })).toBeNull();
    expect(sidebar().getByText('Not a miner')).toBeTruthy();
  });

  it('stay out of the menu while the node cannot say, and the page says it could not check', async () => {
    serve({ miner: 'down' });
    show('/mining/leads');
    expect(await screen.findByText('Could not check whether this account is a miner.')).toBeTruthy();
    expect(screen.queryByText('leads page')).toBeNull();
    expect(sidebar().queryByRole('link', { name: 'Leads' })).toBeNull();
    expect(sidebar().queryByRole('link', { name: 'Become a miner' })).toBeNull();
  });

  it('open for a miner', async () => {
    serve({ miner: true });
    show('/mining/leads');
    expect(await screen.findByText('leads page')).toBeTruthy();
    expect(await screen.findByText('Node running')).toBeTruthy();
  });

  it('send someone who is not a miner to Become a miner, which makes them one', async () => {
    serve({ miner: false });
    show('/mining/leads');
    expect(await screen.findByRole('heading', { name: 'Become a miner' })).toBeTruthy();
    expect(screen.queryByText('leads page')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Become a miner' }));
    expect(await screen.findByText('Making you a miner')).toBeTruthy();
    // The block carries it: the Mining pages open by themselves.
    serve({ miner: true });
    await waitFor(() => expect(screen.getByText('mining dashboard')).toBeTruthy(), { timeout: 5000 });
    expect(sidebar().getByRole('link', { name: 'Leads' })).toBeTruthy();
  });

  it('have one entry in More: Become a miner, or Mining once a miner', async () => {
    serve({ miner: false });
    show('/more');
    expect((await screen.findByText('Become a miner', { selector: 'main p' })).closest('a')?.getAttribute('href')).toBe('/mining/join');
    cleanup();
    resetMiningForTest();
    serve({ miner: true });
    show('/more');
    expect((await screen.findByText('Mining', { selector: 'main p' })).closest('a')?.getAttribute('href')).toBe('/mining');
    expect(screen.queryByText('Become a miner', { selector: 'main p' })).toBeNull();
  });
});

describe('Back', () => {
  it('is one link on a report that brings its own, and the bar\'s on any other inner page', async () => {
    serve({ miner: true });
    show(`/mining/accounts/${ME}/report`);
    expect(await screen.findByText('Back to all accounts')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Go back' })).toBeNull();
    cleanup();
    show('/mining/leads');
    expect(await screen.findByText('leads page')).toBeTruthy();
    // Leads is in the sidebar (no Back there on a computer), but a phone needs it.
    expect(screen.getByRole('button', { name: 'Go back' })).toBeTruthy();
  });
});

describe('the account box', () => {
  it('shows the whole account number, and asks before logging out', async () => {
    serve({ miner: true });
    show('/');
    const number = await sidebar().findByTestId('sidebar-account');
    expect(number.textContent).toBe(ME);
    expect(number.className).toContain('whitespace-nowrap');
    fireEvent.click(sidebar().getByRole('button', { name: 'Log out' }));
    expect(sidebar().getByText(/you need your 12 words/)).toBeTruthy();
    expect(sidebar().getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });
});

describe('Tag and People', () => {
  it('are gone for a business account, in the sidebar and the tabs', async () => {
    serve({ type: 'company' });
    show('/');
    await waitFor(() => expect(sidebar().queryByRole('link', { name: 'Tag' })).toBeNull());
    expect(tabs().queryByRole('link', { name: /Tag/ })).toBeNull();
    // A business still sees how it joined.
    expect(sidebar().getByRole('link', { name: 'People' })).toBeTruthy();
    expect(sidebar().queryByRole('link', { name: 'Prove Human' })).toBeNull();
    expect(tabs().getByRole('link', { name: /Send/ })).toBeTruthy();
    // Only a person can mine.
    expect(sidebar().queryByRole('link', { name: 'Become a miner' })).toBeNull();
  });

  it('are there for a person, and while the account loads', async () => {
    let answer: (v: unknown) => void = () => {};
    serve({ type: 'individual' });
    mockApi.getAccount.mockReturnValueOnce(new Promise((r) => { answer = r; }) as never);
    show('/');
    // Not loaded yet: shown, as before.
    expect(sidebar().getByRole('link', { name: 'Tag' })).toBeTruthy();
    expect(tabs().getByRole('link', { name: /People/ })).toBeTruthy();
    answer({ success: true, data: { id: ME, type: 'individual', percentHuman: 100 } });
    await waitFor(() => expect(mockApi.getAccount).toHaveBeenCalled());
    expect(sidebar().getByRole('link', { name: 'Tag' })).toBeTruthy();
    expect(sidebar().getByRole('link', { name: 'People' })).toBeTruthy();
    expect(tabs().getByRole('link', { name: /Tag/ })).toBeTruthy();
    expect(tabs().getByRole('link', { name: /People/ })).toBeTruthy();
  });
});
