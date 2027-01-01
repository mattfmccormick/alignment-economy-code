import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { People } from './People';
import { PeopleCase } from './PeopleCase';
import { api } from '../lib/api';
import { mnemonicToKeypair, deriveAccountId } from '../lib/crypto';
import { inviteIdOf, normalizeInviteCode } from '../lib/people';

// The People page (add a person, who you added, how you joined, add someone
// back) and one flag's case page (decide Real or Fake, answer as the adder,
// take a flag back). Each op is signed here and sent; the tests watch what
// goes to the node and what the screen says when the node refuses.

const keys = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const ME = deriveAccountId(keys.publicKey);
const ADDER = 'a'.repeat(40);
const FOUNDER = 'f'.repeat(40);
const ADDED = 'b'.repeat(40);
const TARGET = 'c'.repeat(40);
const FLAGGER = 'd'.repeat(40);

vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: ME, privateKey: keys.privateKey, publicKey: keys.publicKey }),
}));

const mockedApi = vi.hoisted(() => ({
  getPeopleAccount: vi.fn(),
  getPeopleStatus: vi.fn(),
  getInvitesOf: vi.fn(),
  listPeopleCases: vi.fn(),
  getPeopleCase: vi.fn(),
  sendPeopleOperation: vi.fn(),
  getContacts: vi.fn(),
}));
vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()),
  api: mockedApi,
  strictApi: mockedApi,
  getChainDomain: async () => ({ networkId: 'ae-test-people', genesisHash: 'ab'.repeat(32) }),
}));
const mockApi = vi.mocked(api);

const brief = (accountId: string, addedBy: string | null, status: 'ok' | 'waiting' | 'closed' = 'ok', type = 'individual') => ({
  accountId, type, createdAt: 1, addedBy, addedAt: 1_767_225_600, status, waitingUntil: status === 'waiting' ? Math.floor(Date.now() / 1000) + 30 * 86_400 : null, closedAt: null, closeReason: null,
});

function mine(over: Record<string, unknown> = {}) {
  return {
    account: brief(ME, ADDER),
    founder: false,
    waitingReason: null,
    up: [brief(ADDER, FOUNDER), brief(FOUNDER, null)],
    added: [brief(ADDED, ME)],
    history: [],
    owedDailyPoints: '0',
    canAct: null,
    established: null,
    openCases: [],
    today: { day: 1, blocks: 0, signed: 0 },
    tickets: 0,
    ...over,
  };
}

function aCase(over: Record<string, unknown> = {}) {
  return {
    id: '1'.repeat(40), flaggerId: FLAGGER, targetId: TARGET, adderId: ADDER, noteHash: 'e'.repeat(64), deposit: '144000000000', openedAt: 1_767_225_600,
    status: 'open', deciderId: ME, stepDeadline: Math.floor(Date.now() / 1000) + 7 * 86_400, adderAnswer: null, decidedBy: null, decidedAt: null,
    fakeDays: null, penalty: null, bounty: null, selfReport: false, ...over,
  };
}

const SETTINGS = { 'people.invite_days': 7, 'people.established_days': 90, 'flag.deposit_points': 1440 };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } });
  mockApi.getContacts.mockResolvedValue({ success: true, data: { contacts: [] } } as never);
  mockApi.getPeopleAccount.mockResolvedValue({ success: true, data: mine() } as never);
  mockApi.getPeopleStatus.mockResolvedValue({ success: true, data: { settings: SETTINGS } } as never);
  mockApi.getInvitesOf.mockResolvedValue({ success: true, data: { invites: [] } } as never);
  mockApi.listPeopleCases.mockResolvedValue({ success: true, data: { cases: [] } } as never);
  mockApi.sendPeopleOperation.mockResolvedValue({ success: true, data: { status: 'queued' } } as never);
});
afterEach(() => cleanup());

const renderPeople = () => render(<MemoryRouter><People /></MemoryRouter>);

describe('People page', () => {
  it('makes an invite code, puts only its key on the network, and shows the code to give', async () => {
    renderPeople();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a person' }));
    const shown = await screen.findByText(/^[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    const op = mockApi.sendPeopleOperation.mock.calls[0][0] as { type: string; accountId: string; inviteKey: string; signature: string };
    expect(op.type).toBe('invite_create');
    expect(op.accountId).toBe(ME);
    expect(op.inviteKey).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(op)).not.toContain(normalizeInviteCode(shown.textContent!)); // the code stays here
    // The code is kept on this device, under its invite id, to show again.
    const saved = JSON.parse(localStorage.getItem('ae.people.inviteCodes')!);
    expect(saved[inviteIdOf(op.inviteKey)]).toBe(normalizeInviteCode(shown.textContent!));
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringMatching(/#\/onboarding\?invite=[0-9A-Z]{20}$/)));
  });

  it("shows the node's reason when it refuses the invite, and no code", async () => {
    mockApi.sendPeopleOperation.mockResolvedValue({ success: false, data: null, error: { code: 'OPERATION_REFUSED', message: 'a paused account cannot add people' } } as never);
    renderPeople();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a person' }));
    expect(await screen.findByText('A paused account cannot add people.')).toBeTruthy();
    expect(screen.queryByText('Their invite code:')).toBeNull();
    expect(localStorage.getItem('ae.people.inviteCodes')).toBeNull();
  });

  it('lists the people you added and your chain up to a founder, in full', async () => {
    renderPeople();
    expect(await screen.findByText(ADDED)).toBeTruthy();
    const joined = screen.getByText('How you joined').closest('section')!;
    expect(within(joined).getByText('Added you')).toBeTruthy();
    expect(within(joined).getByText(ADDER)).toBeTruthy();
    expect(within(joined).getByText(FOUNDER)).toBeTruthy();
  });

  it('tells a paused account why, how long it has, and keeps it from adding', async () => {
    mockApi.getPeopleAccount.mockResolvedValue({
      success: true,
      data: mine({ account: brief(ME, ADDER, 'waiting'), waitingReason: 'the account that added you was closed', canAct: 'a paused account cannot add people' }),
    } as never);
    renderPeople();
    expect(await screen.findByText('Your account is paused')).toBeTruthy();
    expect(screen.getByText(/the account that added you was closed/)).toBeTruthy();
    expect(screen.getByText(/Time left: 30 days/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Add a person' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps a business from adding people, and says so', async () => {
    mockApi.getPeopleAccount.mockResolvedValue({ success: true, data: mine({ account: brief(ME, ADDER, 'ok', 'company') }) } as never);
    renderPeople();
    expect(await screen.findByText(/A business or group account gets and sends points, but it cannot add people/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add a person' })).toBeNull();
  });

  it('adds back a paused account by its number, once this account is established', async () => {
    renderPeople();
    fireEvent.change(await screen.findByLabelText('Their account number'), { target: { value: TARGET } });
    fireEvent.click(screen.getByRole('button', { name: 'Add them back' }));
    await screen.findByText(/You are responsible for this account from now on/);
    expect(mockApi.sendPeopleOperation.mock.calls[0][0]).toMatchObject({ type: 'readd', accountId: ME, targetId: TARGET });
  });

  it('will not add back before this account is established', async () => {
    mockApi.getPeopleAccount.mockResolvedValue({ success: true, data: mine({ established: 'your account must be 90 days old' }) } as never);
    renderPeople();
    fireEvent.change(await screen.findByLabelText('Their account number'), { target: { value: TARGET } });
    expect((screen.getByRole('button', { name: 'Add them back' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('your account must be 90 days old.')).toBeTruthy();
  });
});

function renderCase() {
  return render(
    <MemoryRouter initialEntries={[`/people/cases/${'1'.repeat(40)}`]}>
      <Routes>
        <Route path="/people/cases/:id" element={<PeopleCase />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('A flag case', () => {
  it('lets the decider say Fake, after showing what that does', async () => {
    mockApi.getPeopleCase.mockResolvedValue({ success: true, data: { case: aCase(), steps: [] } } as never);
    renderCase();
    expect(await screen.findByText(/You decide/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fake account' }));
    expect(screen.getByText(/The account closes and its points are burned/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await screen.findByText(/Sent\. It counts once the next block carries it/);
    expect(mockApi.sendPeopleOperation.mock.calls[0][0]).toMatchObject({ type: 'case_answer', accountId: ME, caseId: '1'.repeat(40), answer: 'fake' });
  });

  it('asks the adder but says plainly they do not decide', async () => {
    mockApi.getPeopleCase.mockResolvedValue({ success: true, data: { case: aCase({ adderId: ME, deciderId: FOUNDER }), steps: [] } } as never);
    renderCase();
    expect(await screen.findByText(/You added this account\. Tell the person deciding what you know\. You do not decide\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Real person' }));
    expect(screen.getByText('Your answer is shown to whoever decides.')).toBeTruthy();
  });

  it('lets the flagger take the flag back, and shows a refusal in plain words', async () => {
    mockApi.getPeopleCase.mockResolvedValue({ success: true, data: { case: aCase({ flaggerId: ME, deciderId: FOUNDER }), steps: [] } } as never);
    mockApi.sendPeopleOperation.mockResolvedValue({ success: false, data: null, error: { code: 'OPERATION_REFUSED', message: 'the case is already decided' } } as never);
    renderCase();
    fireEvent.click(await screen.findByRole('button', { name: 'Take the flag back' }));
    expect(screen.getByText(/deposit goes to the flagged account, for the trouble/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('The case is already decided.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Real person' })).toBeNull();
  });

  it('shows the result of a case found fake, with nothing to do', async () => {
    mockApi.getPeopleCase.mockResolvedValue({
      success: true,
      data: { case: aCase({ status: 'fake', deciderId: null, fakeDays: 3, penalty: '108000000000', bounty: '108000000000' }), steps: [] },
    } as never);
    renderCase();
    expect(await screen.findByText(/Found fake after 3 days/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Fake account' })).toBeNull();
  });
});
