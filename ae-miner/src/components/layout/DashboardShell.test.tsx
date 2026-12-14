import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import DashboardShell from './DashboardShell';
import { api, ApiError } from '../../lib/api';
import type { ChainProgress } from '../../lib/chain';

// The light in the header. It said "Node running" in green whenever the page
// had loaded: also while the network was frozen, and also with the node off.

vi.mock('./Sidebar', () => ({ default: () => null }));
vi.mock('../../lib/api', async (original) => ({
  ApiError: (await original<typeof import('../../lib/api')>()).ApiError,
  api: { getNetworkStatus: vi.fn(), nodeStatus: vi.fn() },
}));
const mockApi = vi.mocked(api);

const running: ChainProgress = {
  state: 'running', secondsSinceBlock: 4, validatorsPresent: null, validatorsNeeded: 3, validatorsTotal: 4,
};
function serve(chain: ChainProgress | undefined) {
  mockApi.nodeStatus.mockResolvedValue({ success: true, data: {} });
  mockApi.getNetworkStatus.mockResolvedValue({
    success: true,
    data: { participantCount: 5, blockHeight: 120, currentDay: 3, minerCount: 1, chain },
  });
}
const show = () => render(<MemoryRouter><DashboardShell /></MemoryRouter>);

describe('the status light in the miner header', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it('is green while blocks are made, and for an older node that does not say', async () => {
    serve(running);
    show();
    expect(await screen.findByText('Node running')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    cleanup();
    serve(undefined);
    show();
    expect(await screen.findByText('Node running')).toBeTruthy();
  });

  it('says the network is paused, since when, and who is missing', async () => {
    serve({ ...running, state: 'paused', secondsSinceBlock: 380, validatorsPresent: 2 });
    show();
    const label = await screen.findByText(/Network paused/);
    expect(label.textContent).toBe('Network paused, last block 6 minutes ago');
    expect(label.className).toContain('text-gold');
    expect(screen.getByRole('status').textContent).toContain("takes 3 of the network's 4 validators, and 2 are here");
  });

  it('tells a node that is cut off from one whose network stopped', async () => {
    serve({ ...running, state: 'cut-off', secondsSinceBlock: 7300 });
    show();
    expect((await screen.findByText(/Not connected/)).textContent).toContain('last block 2 hours ago');
    expect(screen.getByRole('status').textContent).toContain('internet connection');
  });

  it('is red when the node does not answer', async () => {
    mockApi.getNetworkStatus.mockRejectedValue(new TypeError('Failed to fetch'));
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
