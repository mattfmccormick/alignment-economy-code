import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { BlockDetail } from './BlockDetail';
import { api } from '../lib/api';

vi.mock('../lib/api', () => ({ api: { getBlockContents: vi.fn(), getNetworkStatus: vi.fn() } }));
const mockApi = vi.mocked(api);

const FROM = 'a'.repeat(40);
const TO = 'b'.repeat(40);
const INVITER = '62e702fc0d2b69b98f7a516596f0b128536de495';

function block(operations: Array<{ kind: string; type: string; accountId?: string }>) {
  return {
    number: 24, day: 1, timestamp: 1_798_821_531, hash: 'c'.repeat(64), previousHash: 'd'.repeat(64), stateRoot: 'e'.repeat(64),
    transactionCount: 1,
    transactions: [{ id: 'tx1', from: FROM, to: TO, amount: '100000000', pointType: 'earned' }],
    operations,
  };
}

function show() {
  render(
    <MemoryRouter initialEntries={['/block/24']}>
      <Routes><Route path="/block/:number" element={<BlockDetail />} /></Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.getNetworkStatus.mockResolvedValue({ success: true, data: { blockHeight: 30 } } as never);
});
afterEach(() => cleanup());

describe('a block', () => {
  it('names the add chain\'s operations and shows every account number in full', async () => {
    mockApi.getBlockContents.mockResolvedValue({ success: true, data: block([{ kind: 'human', type: 'invite_create', accountId: INVITER }]) } as never);
    show();
    expect(await screen.findByText('Invite made')).toBeTruthy();
    expect(screen.getByText(INVITER)).toBeTruthy();
    expect(screen.getByText(`${FROM} → ${TO}`)).toBeTruthy();
  });

  it('shows an operation it has no name for under its raw type rather than hiding it', async () => {
    mockApi.getBlockContents.mockResolvedValue({ success: true, data: block([{ kind: 'human', type: 'something_new', accountId: INVITER }]) } as never);
    show();
    expect(await screen.findByText('something_new')).toBeTruthy();
  });
});
