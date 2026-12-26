import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import ComputerCard from './ComputerCard';
import { api, ApiError } from '../lib/api';
import { describeComputer, type ComputerStatus } from '../lib/computer';
import { hexToBytes, mnemonicToKeypair } from '../lib/crypto';

// Registering as a miner has to be all it takes for someone's computer to help
// keep the record (white paper: Tier 1 is anyone running a node).

const DOMAIN = { networkId: 'ae-test', genesisHash: 'f'.repeat(64) };
const mockedApi = vi.hoisted(() => ({ getComputer: vi.fn(), getComputerConsent: vi.fn(), getComputerOf: vi.fn(), enrollComputer: vi.fn() }));
vi.mock('../lib/api', async (original) => ({
  ApiError: (await original<typeof import('../lib/api')>()).ApiError,
  api: mockedApi,
  strictApi: mockedApi,
  getChainDomain: () => Promise.resolve(DOMAIN),
}));
const mockApi = vi.mocked(api);

const ME = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const { publicKey, privateKey } = mnemonicToKeypair('legal winner thank year wave sausage worth useful legal winner thank yellow');
const CONSENT = { nodePublicKey: '1'.repeat(64), vrfPublicKey: '2'.repeat(64), timestamp: 1_700_000_000, nodeSignature: '3'.repeat(128), vrfProof: '4'.repeat(160) };

function computer(over: Partial<ComputerStatus> = {}): ComputerStatus {
  return {
    activity: 'not-enrolled',
    reason: null,
    nodePublicKey: CONSENT.nodePublicKey,
    accountId: null,
    onDuty: { voting: 1, standby: 0, needed: 1 },
    thisComputer: true,
    ...over,
  };
}
const serve = (c: ComputerStatus) => mockApi.getComputer.mockResolvedValue({ success: true, data: c });
const show = () => render(<ComputerCard accountId={ME} privateKey={privateKey} />);

beforeEach(() => {
  mockApi.getComputerConsent.mockResolvedValue({ success: true, data: CONSENT });
  mockApi.getComputerOf.mockRejectedValue(new ApiError('no', 404, 'NOT_FOUND'));
  mockApi.enrollComputer.mockResolvedValue({ success: true, data: { status: 'pending' } });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('a miner\'s computer', () => {
  it('is signed up without a click, with the signature the node checks', async () => {
    serve(computer());
    show();
    await screen.findByText('Signing this computer up');
    expect(mockApi.getComputerConsent).toHaveBeenCalledWith(ME);
    const change = mockApi.enrollComputer.mock.calls[0][0] as { type: string; accountId: string; signature: string };
    expect(change).toMatchObject({ type: 'enroll', accountId: ME, ...CONSENT });
    // Letter for letter what ae-node core/consensus/validator-change.ts verifies.
    const text = `ae-chain-op-v1\n${DOMAIN.networkId}\n${DOMAIN.genesisHash}\nseat-enroll|${ME}|${CONSENT.nodePublicKey}|${CONSENT.vrfPublicKey}|${CONSENT.timestamp}`;
    expect(ml_dsa65.verify(hexToBytes(change.signature), new TextEncoder().encode(text), hexToBytes(publicKey))).toBe(true);
    expect(mockApi.enrollComputer).toHaveBeenCalledTimes(1);
  });

  it('asks first when the account has another computer, which this one would replace', async () => {
    serve(computer());
    mockApi.getComputerOf.mockResolvedValue({ success: true, data: { accountId: ME, nodePublicKey: '9'.repeat(64), duty: 'off' } });
    show();
    const button = await screen.findByRole('button', { name: 'Use this computer instead' });
    expect(mockApi.enrollComputer).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(mockApi.enrollComputer).toHaveBeenCalledTimes(1));
  });

  it('shows why when the node refuses, and can try again', async () => {
    serve(computer());
    mockApi.enrollComputer.mockRejectedValue(new ApiError('409', 409, 'CHANGE_NOT_APPLICABLE', { message: 'This account is closed' }));
    show();
    await screen.findByText('This account is closed');
    expect(screen.getByRole('button', { name: 'Put this computer to work' })).toBeTruthy();
  });

  it('sends it again when it got lost on the way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve(computer());
      show();
      await screen.findByText('Signing this computer up');
      expect(mockApi.enrollComputer).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(91_000);
      expect(mockApi.enrollComputer).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a computer over from another account only when asked to', async () => {
    serve(computer({ activity: 'waiting', accountId: OTHER }));
    show();
    const button = await screen.findByRole('button', { name: 'Use it for my account' });
    expect(mockApi.enrollComputer).not.toHaveBeenCalled();
    fireEvent.click(button);
    await screen.findByRole('button', { name: 'Sent, waiting for the next block' });
    expect(mockApi.enrollComputer.mock.calls[0][0]).toMatchObject({ type: 'enroll', accountId: ME });
  });

  it('a computer that keeps the record for the other account hands that over first, and is asked again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve(computer({ activity: 'voting', accountId: OTHER, onDuty: { voting: 3, standby: 0, needed: 2 } }));
      mockApi.getComputerConsent.mockRejectedValueOnce(new ApiError('409', 409, 'SEAT_BUSY', { message: 'handing over' }));
      show();
      fireEvent.click(await screen.findByRole('button', { name: 'Use it for my account' }));
      await screen.findByRole('button', { name: 'Handing over to the others first...' });
      expect(mockApi.enrollComputer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(6_000);
      await screen.findByRole('button', { name: 'Sent, waiting for the next block' });
      expect(mockApi.enrollComputer).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when there is nobody to hand over to', async () => {
    serve(computer({ activity: 'voting', accountId: OTHER }));
    mockApi.getComputerConsent.mockRejectedValue(new ApiError('409', 409, 'NO_CONSENT', { message: 'Another computer has to be on first' }));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Use it for my account' }));
    await screen.findByText('Another computer has to be on first');
  });

  it('leaves a computer alone that works for another account, or that this app does not run on', async () => {
    serve(computer({ activity: 'voting', accountId: OTHER }));
    const { unmount } = show();
    await screen.findByText('This computer works for another account');
    expect(screen.getByText(OTHER)).toBeTruthy();
    unmount();

    serve(computer({ thisComputer: false }));
    const { container } = show();
    await waitFor(() => expect(mockApi.getComputer).toHaveBeenCalledTimes(2));
    expect(container.textContent).toBe('');
    expect(mockApi.enrollComputer).not.toHaveBeenCalled();
  });

  it('says what it does, and what happens when it is switched off', () => {
    const at = (over: Partial<ComputerStatus>) => describeComputer(computer({ accountId: ME, ...over }));
    expect(at({ activity: 'voting' }).text).toMatch(/only one on duty right now, so the network pauses while it is off/);
    expect(at({ activity: 'voting', onDuty: { voting: 1, standby: 1, needed: 1 } }).text).toMatch(/1 other computer stands by, and takes over .* quit this app, or press Ctrl\+C/);
    expect(at({ activity: 'voting', onDuty: { voting: 3, standby: 0, needed: 2 } }).text).toMatch(/3 computers .* Any one of them can be switched off/);
    expect(at({ activity: 'voting', onDuty: { voting: 7, standby: 0, needed: 5 } }).text).toMatch(/Any 2 of them/);
    expect(at({ activity: 'waiting', reason: 'It went off' }).text).toBe('It went off.');
    expect(at({ activity: 'stopped', reason: 'Bad key' }).tone).toBe('bad');
  });
});
