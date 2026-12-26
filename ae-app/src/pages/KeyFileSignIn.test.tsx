import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { KeyFileSignIn } from './KeyFileSignIn';
import { api } from '../lib/api';
import { saveJoinerWallet } from '../lib/keys';

// A validator's computer has its account in a key file, not 12 words. The
// miner app let it sign in with that file; the one app does too.

const ID = 'a'.repeat(40);
vi.mock('../lib/keys', () => ({ hasWallet: vi.fn(() => false), saveJoinerWallet: vi.fn() }));
const mockedApi = vi.hoisted(() => ({ getAccount: vi.fn() }));
vi.mock('../lib/api', async (original) => ({ ...(await original<typeof import('../lib/api')>()), api: mockedApi }));
const mockApi = vi.mocked(api);

const keyFile = (pub: string) =>
  new File([JSON.stringify({ accountId: ID, account: { publicKey: pub, privateKey: 'priv' } })], 'keystore.json', { type: 'application/json' });

function show() {
  render(
    <MemoryRouter initialEntries={['/sign-in/key-file']}>
      <Routes>
        <Route path="/sign-in/key-file" element={<KeyFileSignIn />} />
        <Route path="/" element={<p>wallet home</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('signing in with a key file', () => {
  it('keeps the account when the network has it with the same key, and opens the wallet', async () => {
    mockApi.getAccount.mockResolvedValue({ success: true, data: { id: ID, publicKey: 'pub-1' } } as never);
    show();
    fireEvent.change(screen.getByLabelText('Key file'), { target: { files: [keyFile('pub-1')] } });
    expect(await screen.findByText('wallet home')).toBeTruthy();
    expect(saveJoinerWallet).toHaveBeenCalledWith({ accountId: ID, account: { publicKey: 'pub-1', privateKey: 'priv' } });
  });

  it('refuses a key file that does not match the account on this network, and keeps nothing', async () => {
    mockApi.getAccount.mockResolvedValue({ success: true, data: { id: ID, publicKey: 'someone-else' } } as never);
    show();
    fireEvent.change(screen.getByLabelText('Key file'), { target: { files: [keyFile('pub-1')] } });
    expect(await screen.findByText('This key file does not match that account on this network.')).toBeTruthy();
    expect(saveJoinerWallet).not.toHaveBeenCalled();
  });

  it('refuses a key file for an account this network does not have', async () => {
    mockApi.getAccount.mockResolvedValue({ success: false, data: null, error: { code: 'NOT_FOUND', message: 'no' } } as never);
    show();
    fireEvent.change(screen.getByLabelText('Key file'), { target: { files: [keyFile('pub-1')] } });
    expect(await screen.findByText(`This network has no account ${ID}. Check the key file is for this network.`)).toBeTruthy();
    expect(saveJoinerWallet).not.toHaveBeenCalled();
  });
});
