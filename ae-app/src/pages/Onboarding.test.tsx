import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Onboarding } from './Onboarding';
import { api } from '../lib/api';
import { mnemonicToKeypair, deriveAccountId } from '../lib/crypto';
import { makeValidatorCard, parseValidatorCard } from '../lib/validator-card';
import { loadWallet } from '../lib/keys';

// The founder ceremony used to have the node generate every validator's keys
// and send them all back, private halves included, for the founder to hand
// out. Now this computer's wallet makes the founder's account key, this
// computer's node makes the node and VRF keys and keeps them, and the other
// validators send cards with public keys only. These tests drive the screens
// and watch what goes to the node and to the desktop app.

vi.mock('../lib/api', () => ({
  api: {
    createValidatorKeys: vi.fn(),
    generateGenesis: vi.fn(),
    createAccount: vi.fn(),
    registerAccount: vi.fn(),
    getInvite: vi.fn(),
  },
}));

const FOUNDER_NODE = { nodePublicKey: '1a'.repeat(32), vrfPublicKey: '2b'.repeat(32) };
const bobKeys = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const bobCard = makeValidatorCard({
  name: 'bob',
  accountPublicKey: bobKeys.publicKey,
  nodePublicKey: '3c'.repeat(32),
  vrfPublicKey: '4d'.repeat(32),
}, bobKeys.privateKey);
const SPEC = { version: 2, networkId: 'ae-devnet-test', accounts: [] as unknown[] };

function renderSetup() {
  return render(
    <MemoryRouter initialEntries={['/onboarding?setup=network']}>
      <Onboarding />
    </MemoryRouter>,
  );
}

function fillFounderForm() {
  fireEvent.click(screen.getByText('Start a new network'));
  fireEvent.change(screen.getByPlaceholderText('ae-devnet-matt'), { target: { value: 'ae-devnet-test' } });
  fireEvent.change(screen.getByPlaceholderText('alice'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByPlaceholderText('Paste a validator card here'), {
    target: { value: JSON.stringify(bobCard) },
  });
  fireEvent.click(screen.getByText('Add card'));
}

describe('Onboarding: founder ceremony keeps every private key at home', () => {
  type SaveConfig = NonNullable<Window['aeNetwork']>['saveConfig'];
  let saveConfig: ReturnType<typeof vi.fn<SaveConfig>>;

  beforeEach(() => {
    localStorage.clear();
    vi.mocked(api.createValidatorKeys).mockReset().mockResolvedValue({ success: true, data: FOUNDER_NODE });
    vi.mocked(api.generateGenesis).mockReset().mockImplementation(async (body) => ({
      success: true,
      data: {
        spec: {
          ...SPEC,
          accounts: body.validators.map((v) => ({
            publicKey: v.accountPublicKey,
            validator: { nodePublicKey: v.nodePublicKey, vrfPublicKey: v.vrfPublicKey },
          })),
        },
        specHash: 'f0'.repeat(32),
      },
    }));
    saveConfig = vi.fn<SaveConfig>(async () => ({ ok: true, mode: 'bft' }));
    window.aeNetwork = { isElectron: true, saveConfig, relaunch: vi.fn(async () => {}) };
    Object.assign(navigator, { clipboard: { writeText: vi.fn() } });
  });

  afterEach(() => {
    cleanup();
    delete window.aeNetwork;
  });

  it('sends only public keys, backs up the new 12 words, then points the app at its own key file', async () => {
    renderSetup();
    fillFounderForm();
    expect(screen.getByText('bob')).toBeTruthy();
    fireEvent.click(screen.getByText('Generate genesis'));

    await screen.findByText('Network ready');
    expect(api.createValidatorKeys).toHaveBeenCalledTimes(1);
    const body = vi.mocked(api.generateGenesis).mock.calls[0][0];
    expect(JSON.stringify(body)).not.toMatch(/private|secret|mnemonic/i);
    expect(body.networkId).toBe('ae-devnet-test');
    expect(body.validators.map((v) => v.name)).toEqual(['alice', 'bob']);
    const founderPublicKey = body.validators[0].accountPublicKey;
    expect(founderPublicKey).toMatch(/^[0-9a-f]{3904}$/);
    expect(body.validators[0]).toMatchObject(FOUNDER_NODE);
    expect(body.validators[1]).toEqual({
      name: 'bob',
      accountPublicKey: bobKeys.publicKey,
      nodePublicKey: bobCard.nodePublicKey,
      vrfPublicKey: bobCard.vrfPublicKey,
    });
    // Nothing is saved before the phrase is backed up.
    expect(saveConfig).not.toHaveBeenCalled();
    expect(loadWallet()).toBeNull();

    fireEvent.click(screen.getByText('Continue to your recovery phrase'));
    fireEvent.click(screen.getByText("I'm ready, show me the words"));
    const words = Array.from(document.querySelectorAll('.grid span.font-mono')).map((el) => el.textContent ?? '');
    expect(words).toHaveLength(12);
    fireEvent.click(screen.getByText("I've Written Them Down"));
    for (const input of screen.getAllByPlaceholderText(/Word at position/)) {
      const n = Number((input as HTMLInputElement).placeholder.replace(/\D/g, ''));
      fireEvent.change(input, { target: { value: words[n - 1] } });
    }
    fireEvent.click(screen.getByText('Confirm'));

    await screen.findByText('Network saved');
    const accountId = deriveAccountId(founderPublicKey);
    expect(loadWallet()).toMatchObject({ accountId, publicKey: founderPublicKey, mnemonic: words.join(' ') });
    expect(saveConfig).toHaveBeenCalledTimes(1);
    const opts = saveConfig.mock.calls[0][0];
    expect(opts).toMatchObject({ mode: 'bft', accountId, nodePublicKey: FOUNDER_NODE.nodePublicKey });
    expect(opts.keystore).toBeUndefined();
    expect(JSON.stringify(opts)).not.toMatch(/private|secret|mnemonic/i);
  });

  it('refuses a pasted keystore instead of a card, and shows why', async () => {
    renderSetup();
    fireEvent.click(screen.getByText('Start a new network'));
    fireEvent.change(screen.getByPlaceholderText('Paste a validator card here'), {
      target: {
        value: JSON.stringify({ accountId: bobCard.accountId, account: { publicKey: bobKeys.publicKey, privateKey: bobKeys.privateKey } }),
      },
    });
    fireEvent.click(screen.getByText('Add card'));
    expect(screen.getByText(/This file holds private keys, so it is not a validator card/)).toBeTruthy();
    expect(screen.queryByText('bob')).toBeNull();
  });

  it('stays on the form with the node\'s reason when the node cannot make keys', async () => {
    vi.mocked(api.createValidatorKeys).mockResolvedValue({
      success: false,
      error: { code: 'NO_KEY_FOLDER', message: 'This node has no data folder to keep validator keys in.' },
    } as never);
    renderSetup();
    fillFounderForm();
    fireEvent.click(screen.getByText('Generate genesis'));
    await screen.findByText(/no data folder to keep validator keys in/);
    expect(api.generateGenesis).not.toHaveBeenCalled();
    expect(screen.getByText('Generate genesis')).toBeTruthy();
  });

  it('a founding validator makes a card, then joins once the spec lists this computer', async () => {
    // An existing wallet is reused: no new 12 words, nothing overwritten.
    localStorage.setItem(
      'ae_wallet',
      JSON.stringify({ version: 2, accountId: bobCard.accountId, publicKey: bobKeys.publicKey, mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow' }),
    );
    vi.mocked(api.createValidatorKeys).mockResolvedValue({
      success: true,
      data: { nodePublicKey: bobCard.nodePublicKey, vrfPublicKey: bobCard.vrfPublicKey },
    });
    renderSetup();
    fireEvent.click(screen.getByText('Join an existing network'));
    fireEvent.change(screen.getByPlaceholderText(/Your validator name/), { target: { value: 'bob' } });
    fireEvent.click(screen.getByText('Make my validator card'));
    await screen.findByText('Your validator card');
    fireEvent.click(screen.getByText('Copy card'));
    const copied = JSON.parse(vi.mocked(navigator.clipboard.writeText).mock.calls[0][0]);
    // ML-DSA signatures are randomized, so compare everything but the
    // signature, and check that the copied card's own signature verifies.
    const { signature: copiedSig, ...copiedFields } = copied;
    const { signature: expectedSig, ...expectedFields } = bobCard;
    expect(copiedFields).toEqual(expectedFields);
    expect(copiedSig).toMatch(/^[0-9a-f]{6618}$/);
    expect(expectedSig).toMatch(/^[0-9a-f]{6618}$/);
    expect(parseValidatorCard(JSON.stringify(copied)).accountId).toBe(bobCard.accountId);

    fireEvent.click(screen.getByText("I've sent it"));
    // A spec that does not list this computer is refused.
    const other = { ...SPEC, accounts: [{ publicKey: bobKeys.publicKey, validator: { nodePublicKey: '5e'.repeat(32), vrfPublicKey: bobCard.vrfPublicKey } }] };
    const otherFile = new File([JSON.stringify(other)], 'genesis.json', { type: 'application/json' });
    const [specInput] = Array.from(document.querySelectorAll('input[type="file"]'));
    fireEvent.change(specInput, { target: { files: [otherFile] } });
    await screen.findByText(/This network does not list you/);
    expect((screen.getByText('Join network') as HTMLButtonElement).disabled).toBe(true);

    const listed = { ...SPEC, accounts: [{ publicKey: bobKeys.publicKey, validator: { nodePublicKey: bobCard.nodePublicKey, vrfPublicKey: bobCard.vrfPublicKey } }] };
    fireEvent.change(specInput, { target: { files: [new File([JSON.stringify(listed)], 'genesis.json')] } });
    await screen.findByText('This network lists you as a validator.');
    fireEvent.click(screen.getByText('Join network'));
    await screen.findByText('Network saved');
    expect(saveConfig).toHaveBeenCalledWith({
      mode: 'bft',
      spec: listed,
      accountId: bobCard.accountId,
      nodePublicKey: bobCard.nodePublicKey,
    });
  });
});

// A good invite: open, not run out, and its maker can add people.
const CODE = '7K3M9QXR2HTV8WNB4CDF';
const INVITER = '9'.repeat(40);
function inviteAnswer(status: 'open' | 'used' = 'open') {
  return {
    success: true,
    data: {
      invite: { id: 'i', inviteKey: 'k', inviterId: INVITER, createdAt: 1, expiresAt: 4_000_000_000, status, usedBy: null, usedAt: null },
      inviterCanAdd: null,
    },
  } as never;
}

/** Pick who the account is for, then type a good invite code and create it. */
async function createAs(who: 'Me, a person' | 'A business or group') {
  fireEvent.click(await screen.findByText(who));
  fireEvent.change(await screen.findByLabelText('Invite code'), { target: { value: CODE } });
  await screen.findByText(/Good code/);
  fireEvent.click(screen.getByRole('button', { name: 'Create Account' }));
}

describe('Onboarding: a new account waits for the network', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(api.registerAccount).mockReset();
    vi.mocked(api.getInvite).mockReset().mockResolvedValue(inviteAnswer());
  });

  afterEach(() => {
    cleanup();
  });

  it('shows progress while the account is set up, then moves on to the recovery phrase', async () => {
    let finish!: (r: Awaited<ReturnType<typeof api.registerAccount>>) => void;
    vi.mocked(api.registerAccount).mockImplementation((args) => {
      args.onStage?.({ stage: 'working', percent: 50 });
      return new Promise((resolve) => { finish = resolve; });
    });
    renderSetup();
    fireEvent.click(screen.getByText('Solo'));
    await createAs('Me, a person');

    await screen.findByText(/Setting up your account \(50% done\)/);
    const args = vi.mocked(api.registerAccount).mock.calls[0][0];
    expect(args.publicKey).toMatch(/^[0-9a-f]{3904}$/);
    expect(args.type).toBe('individual');
    expect(args.inviteCode).toBe(CODE);
    finish({ success: true, accountId: deriveAccountId(args.publicKey), account: {} as never });

    await screen.findByText('Before you see your phrase');
    expect(loadWallet()).toBeNull(); // saved only after the phrase is backed up
  });

  it('explains a slow network, and trying again keeps the same keys', async () => {
    vi.mocked(api.registerAccount).mockResolvedValue({
      success: false,
      accountId: 'x',
      code: 'REGISTRATION_TIMEOUT',
      message: 'The Alignment Economy network has not added your account yet.',
    });
    renderSetup();
    fireEvent.click(screen.getByText('Solo'));
    await createAs('Me, a person');
    await screen.findByText('The Alignment Economy network has not added your account yet.');

    fireEvent.click(screen.getByRole('button', { name: 'Create Account' }));
    await vi.waitFor(() => expect(api.registerAccount).toHaveBeenCalledTimes(2));
    const [first, second] = vi.mocked(api.registerAccount).mock.calls.map((c) => c[0]);
    expect(second.publicKey).toBe(first.publicKey);
    expect(second.privateKey).toBe(first.privateKey);
  });

  it('opens a business or group account, which gets no daily points', async () => {
    vi.mocked(api.registerAccount).mockImplementation(async (args) => ({ success: true, accountId: deriveAccountId(args.publicKey), account: {} as never }));
    renderSetup();
    fireEvent.click(screen.getByText('Solo'));
    expect(await screen.findByText('Who is this account for?')).toBeTruthy();
    expect(screen.getByText(/gets no daily points/)).toBeTruthy();
    await createAs('A business or group');
    await screen.findByText('Before you see your phrase');
    expect(vi.mocked(api.registerAccount).mock.calls[0][0].type).toBe('company');
  });

  it('after a failed try as a person, choosing a business makes new keys', async () => {
    vi.mocked(api.registerAccount).mockResolvedValue({
      success: false,
      accountId: 'x',
      code: 'REGISTRATION_TIMEOUT',
      message: 'The Alignment Economy network has not added your account yet.',
    });
    renderSetup();
    fireEvent.click(screen.getByText('Solo'));
    await createAs('Me, a person');
    await screen.findByText('The Alignment Economy network has not added your account yet.');
    fireEvent.click(screen.getByText('← Back'));
    fireEvent.click(await screen.findByText('A business or group'));
    fireEvent.click(await screen.findByRole('button', { name: 'Create Account' }));
    await vi.waitFor(() => expect(api.registerAccount).toHaveBeenCalledTimes(2));
    const [first, second] = vi.mocked(api.registerAccount).mock.calls.map((c) => c[0]);
    expect(second.type).toBe('company');
    expect(second.publicKey).not.toBe(first.publicKey);
  });
});

describe('Onboarding: the invite code', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(api.registerAccount).mockReset();
    vi.mocked(api.getInvite).mockReset();
  });
  afterEach(() => cleanup());

  it('is filled in from the link, and shows who is adding you', async () => {
    vi.mocked(api.getInvite).mockResolvedValue(inviteAnswer());
    render(
      <MemoryRouter initialEntries={['/onboarding?setup=network&invite=7k3m-9qxr-2htv-8wnb-4cdf']}>
        <Onboarding />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('Solo'));
    fireEvent.click(await screen.findByText('Me, a person'));
    expect((screen.getByLabelText('Invite code') as HTMLInputElement).value).toBe('7K3M9-QXR2H-TV8WN-B4CDF');
    expect(await screen.findByText(INVITER)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Create Account' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('will not create an account with a used or unknown code', async () => {
    vi.mocked(api.getInvite).mockResolvedValueOnce(inviteAnswer('used'));
    renderSetup();
    fireEvent.click(screen.getByText('Solo'));
    fireEvent.click(await screen.findByText('Me, a person'));
    const create = screen.getByRole('button', { name: 'Create Account' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true); // no code yet
    fireEvent.change(screen.getByLabelText('Invite code'), { target: { value: CODE } });
    await screen.findByText(/already used/);
    expect(create.disabled).toBe(true);

    vi.mocked(api.getInvite).mockResolvedValueOnce({ success: false, data: null, error: { code: 'NOT_FOUND', message: 'no' } } as never);
    fireEvent.change(screen.getByLabelText('Invite code'), { target: { value: 'ABCDEFGHJK0123456789' } });
    await screen.findByText(/No invite on the network has this code/);
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(api.registerAccount).not.toHaveBeenCalled();
  });
});
