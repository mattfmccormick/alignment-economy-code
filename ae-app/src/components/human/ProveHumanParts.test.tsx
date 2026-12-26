import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DrawnReviewers } from './ProveHumanParts';
import { api } from '../../lib/api';
import { testCheck } from '../../lib/human-test-fixtures';
import type { CheckSeat } from '../../lib/human-ops';

// "Confirm a meeting" is not in the More list: it shows on Prove Human while a
// drawn miner still has to review you, which is when a meeting can happen.

const ME = 'ab'.repeat(20);
const MINER = 'cd'.repeat(20);

vi.mock('../../lib/keys', () => ({ loadWallet: () => ({ accountId: ME, privateKey: 'priv', publicKey: 'pub' }) }));
vi.mock('../../lib/contacts', () => ({
  useContacts: () => ({ contacts: [], loaded: true, nameOf: () => undefined }),
  addContact: vi.fn(),
  nameProblem: () => null,
  NAME_MAX: 40,
}));
vi.mock('../../lib/api', () => ({ api: { getCheck: vi.fn() } }));
const mockApi = vi.mocked(api);

const seat = (status: CheckSeat['status']): CheckSeat => ({
  subject: 'p1', seat: 0, accountId: MINER, minerId: 'm-1', status,
  seatedAt: Math.floor(Date.now() / 1000) - 60, deadline: Math.floor(Date.now() / 1000) + 3600, closedAt: null, verdict: null,
});

describe('the miners drawn to review you', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it('offers Confirm a meeting while a miner still has to review you', async () => {
    mockApi.getCheck.mockResolvedValue({ success: true, data: testCheck('p1', 'review', ME, { seats: [seat('seated')] }) } as never);
    render(<MemoryRouter><DrawnReviewers panelId="p1" /></MemoryRouter>);
    expect((await screen.findByRole('link', { name: 'Confirm a meeting' })).getAttribute('href')).toBe('/meeting');
  });

  it('does not once every drawn miner has scored', async () => {
    mockApi.getCheck.mockResolvedValue({ success: true, data: testCheck('p1', 'review', ME, { seats: [seat('done')] }) } as never);
    render(<MemoryRouter><DrawnReviewers panelId="p1" /></MemoryRouter>);
    expect(await screen.findByText('Scored you')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Confirm a meeting' })).toBeNull();
  });
});
