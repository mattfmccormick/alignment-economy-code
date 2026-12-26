import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { StatusLight } from './StatusLight';
import { strictApi, ApiError } from '../../lib/api';
import type { ChainProgress } from '../../lib/chain';

// The light over the Mining pages. In the miner app it said "Node running" in
// green whenever the page had loaded: also while the network was frozen, and
// also with the node off.

const mockedApi = vi.hoisted(() => ({ getNetworkStatus: vi.fn(), nodeStatus: vi.fn() }));
vi.mock('../../lib/api', async (original) => ({
  ApiError: (await original<typeof import('../../lib/api')>()).ApiError,
  api: mockedApi,
  strictApi: mockedApi,
}));
const mockApi = vi.mocked(strictApi);

const running: ChainProgress = {
  state: 'running', secondsSinceBlock: 4, validatorsPresent: null, validatorsNeeded: 3, validatorsTotal: 4,
};
function serve(chain: ChainProgress | undefined) {
  mockApi.nodeStatus.mockResolvedValue({ success: true, data: {} });
  mockApi.getNetworkStatus.mockResolvedValue({
    success: true,
    data: { participantCount: 5, blockHeight: 1_234_567, currentDay: 3, minerCount: 1, chain } as never,
  });
}
const show = () => render(<StatusLight />);

describe('the status light over the Mining pages', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it('is green while blocks are made, and for an older node that does not say, with the day and the block', async () => {
    serve(running);
    show();
    expect(await screen.findByText('Node running')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
    expect(screen.getByText('1.23M').parentElement?.getAttribute('title')).toBe('Block 1,234,567');
    cleanup();
    serve(undefined);
    show();
    expect(await screen.findByText('Node running')).toBeTruthy();
  });

  it('says the network is paused, and since when', async () => {
    serve({ ...running, state: 'paused', secondsSinceBlock: 380, validatorsPresent: 2 });
    show();
    const label = await screen.findByText(/Network paused/);
    expect(label.textContent).toBe('Network paused, last block 6 minutes ago');
    expect(label.className).toContain('text-gold');
  });

  it('tells a node that is cut off from one whose network stopped', async () => {
    serve({ ...running, state: 'cut-off', secondsSinceBlock: 7300 });
    show();
    expect((await screen.findByText(/Not connected/)).textContent).toContain('last block 2 hours ago');
  });

  it('is red when the node does not answer', async () => {
    mockApi.getNetworkStatus.mockRejectedValue(new ApiError('unreachable', 0, 'NODE_UNREACHABLE'));
    mockApi.nodeStatus.mockRejectedValue(new ApiError('bad gateway', 502, undefined));
    show();
    const label = await screen.findByText('Node offline');
    expect(label.className).toContain('text-red');
  });

  it('does not call the node offline for asking us to slow down', async () => {
    mockApi.getNetworkStatus.mockRejectedValue(new ApiError('too many', 429, 'RATE_LIMITED'));
    mockApi.nodeStatus.mockRejectedValue(new ApiError('too many', 429, 'RATE_LIMITED'));
    show();
    expect(await screen.findByText('Node running')).toBeTruthy();
  });
});
