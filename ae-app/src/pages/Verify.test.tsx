import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Verify } from './Verify';
import { api } from '../lib/api';
import type { ScoreBreakdownData, VouchData, VouchRequestData } from '../lib/types';

// The Verify page lets a participant ask a friend to vouch for their humanity.
// This flow test guards the request path: the app must POST the recipient's
// account id and the message the user typed (signed as the requester), and it
// must surface a rejected request instead of showing a false "sent".

vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'me', privateKey: 'priv', publicKey: 'pub' }),
}));

vi.mock('../hooks/useAccount', () => ({
  useAccount: () => ({
    account: {
      percentHuman: 0,
      activeBalance: '0',
      // Non-zero so the stake preview and the server-side minimum are
      // exercised: a vouch stakes a percentage of total holdings.
      earnedBalance: '100000000000',
      lockedBalance: '0',
      isEscrowed: false,
    },
    loading: false,
    error: null,
    refresh: () => {},
  }),
}));

vi.mock('../lib/crypto', () => ({
  signPanelCreate: (
    accountId: string,
    timestamp: number,
    _privateKey: string,
    _domain: unknown,
    evidence?: { hashes: string[]; host: string },
  ) => ({
    type: 'panel_create',
    accountId,
    evidenceHashes: evidence ? [...evidence.hashes].sort() : [],
    evidenceHost: evidence?.host ?? '',
    timestamp,
    signature: 'test-op-signature',
  }),
  signPanelWithdraw: (accountId: string, panelId: string) => ({
    type: 'panel_withdraw',
    accountId,
    panelId,
    timestamp: 0,
    signature: 'withdraw-op-signature',
  }),
  signVouchCreate: (voucherId: string, vouchedId: string, stakePercent: number, timestamp: number) => ({
    type: 'vouch_create',
    voucherId,
    vouchedId,
    stakePercent,
    timestamp,
    signature: 'test-op-signature',
  }),
  signVouchWithdraw: (voucherId: string, vouchId: string, timestamp: number, privateKey: string) => ({
    type: 'vouch_withdraw',
    voucherId,
    vouchId,
    timestamp,
    signature: `withdraw-signed-with-${privateKey}`,
  }),
}));
vi.mock('../lib/hash', () => ({ hashFileSHA256: vi.fn() }));
vi.mock('../lib/websocket', () => ({ wsClient: { on: vi.fn(() => () => {}) } }));

vi.mock('../lib/api', () => ({
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'g'.repeat(64) })),
  api: {
    getAccountPanels: vi.fn(),
    getVouches: vi.fn(),
    getVouchRequests: vi.fn(),
    getEvidenceScore: vi.fn(),
    createVouchRequest: vi.fn(),
    createVouch: vi.fn(),
    updateVouchRequest: vi.fn(),
    getMyCallMessages: vi.fn(),
    withdrawVouch: vi.fn(),
    getMyEvidence: vi.fn(),
    getMyEvidenceFile: vi.fn(),
    uploadEvidence: vi.fn(),
    deleteEvidence: vi.fn(),
    submitEvidence: vi.fn(),
    requestPanel: vi.fn(),
    withdrawPanel: vi.fn(),
  },
}));

const mockApi = vi.mocked(api);

const emptyScore: ScoreBreakdownData = {
  totalScore: 0,
  breakdown: { tierA: 0, tierB: 0, tierC: 0 },
  evidenceDetails: [],
  decayApplied: false,
  nextDecayDate: null,
};

function openRequestModalAndFill(toId: string, message: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Request a vouch' }));
  fireEvent.change(screen.getByPlaceholderText('Paste their account ID'), {
    target: { value: toId },
  });
  fireEvent.change(screen.getByPlaceholderText('Hey, can you vouch for me?'), {
    target: { value: message },
  });
}

describe('Verify vouch-request flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getAccountPanels.mockResolvedValue({ success: true, data: { panels: [] } });
    mockApi.getVouches.mockResolvedValue({ success: true, data: { received: [], given: [] } });
    mockApi.getVouchRequests.mockResolvedValue({
      success: true,
      data: { incoming: [], outgoing: [] },
    });
    mockApi.getEvidenceScore.mockResolvedValue({
      success: true,
      data: { score: emptyScore, vouchCount: 0 },
    });
  });

  afterEach(() => cleanup());

  it('sends the recipient id and typed message as a signed request', async () => {
    mockApi.createVouchRequest.mockResolvedValue({
      success: true,
      data: { id: 'r1', fromId: 'me', toId: 'friend-123', status: 'pending' },
    });

    render(<Verify />);
    openRequestModalAndFill('friend-123', 'please vouch for me');
    fireEvent.click(screen.getByRole('button', { name: 'Send Request' }));

    await waitFor(() => expect(mockApi.createVouchRequest).toHaveBeenCalledTimes(1));

    // api.createVouchRequest signs the request itself (ae-request-v3), so the
    // page hands over the wallet as signer plus the exact payload.
    const [signer, payload] = mockApi.createVouchRequest.mock.calls[0];
    expect(payload).toEqual({ toId: 'friend-123', message: 'please vouch for me' });
    expect(signer.accountId).toBe('me');
    expect(signer.privateKey).toBe('priv');

    expect(await screen.findByText('Vouch request sent!')).toBeTruthy();
  });

  it('surfaces the error when the request is rejected', async () => {
    mockApi.createVouchRequest.mockResolvedValue({
      success: false,
      data: { id: '', fromId: '', toId: '', status: '' },
      error: { code: 'DUPLICATE', message: 'You already requested a vouch from this account' },
    });

    render(<Verify />);
    openRequestModalAndFill('friend-123', 'please vouch for me');
    fireEvent.click(screen.getByRole('button', { name: 'Send Request' }));

    expect(
      await screen.findByText('You already requested a vouch from this account'),
    ).toBeTruthy();
  });
});

// Accepting a vouch request must LOCK A STAKE, not just flip a flag.
//
// The wallet used to fire a single PUT marking the request 'accepted'. No stake
// was locked, no vouch row was created, and the friend who asked got nothing —
// while the request disappeared from both inboxes forever, because the server
// only returns rows with status='pending'. Silent and unrecoverable.
//
// The old code would pass any test that only asserted "the button did
// something", so these assert the ORDER and the payload specifically.
describe('Verify incoming vouch requests', () => {
  const incoming: VouchRequestData = {
    id: 'req-1',
    fromId: 'friend-abc',
    toId: 'me',
    status: 'pending',
    message: 'please vouch for me',
    createdAt: 0,
    respondedAt: null,
  };

  const fakeVouch: VouchData = {
    id: 'v1',
    voucherId: 'me',
    vouchedId: 'friend-abc',
    stakeAmount: '5000000000',
    stakedPercentage: 5,
    isActive: true,
    createdAt: 0,
    withdrawnAt: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getAccountPanels.mockResolvedValue({ success: true, data: { panels: [] } });
    mockApi.getVouches.mockResolvedValue({ success: true, data: { received: [], given: [] } });
    mockApi.getVouchRequests.mockResolvedValue({
      success: true,
      data: { incoming: [incoming], outgoing: [] },
    });
    mockApi.getEvidenceScore.mockResolvedValue({
      success: true,
      data: { score: emptyScore, vouchCount: 0 },
    });
  });

  afterEach(() => cleanup());

  it('locks a stake before marking the request accepted', async () => {
    mockApi.createVouch.mockResolvedValue({ success: true, data: { vouch: fakeVouch } });
    mockApi.updateVouchRequest.mockResolvedValue({ success: true, data: { success: true } });

    render(<Verify />);
    const accept = await screen.findByRole('button', { name: /Accept & stake/ });
    fireEvent.click(accept);

    await waitFor(() => expect(mockApi.createVouch).toHaveBeenCalledTimes(1));

    // The vouch is for the person who ASKED, staking at least the minimum.
    const [signer, vouchPayload] = mockApi.createVouch.mock.calls[0];
    const op = vouchPayload.op as { type: string; vouchedId: string; stakePercent: number };
    expect(op.type).toBe('vouch_create');
    expect(op.vouchedId).toBe('friend-abc');
    expect(op.stakePercent).toBeGreaterThanOrEqual(5);
    expect(signer.accountId).toBe('me');

    // And only then is the request marked handled.
    await waitFor(() => expect(mockApi.updateVouchRequest).toHaveBeenCalledTimes(1));
    expect(mockApi.updateVouchRequest.mock.calls[0][2]).toEqual({ status: 'accepted' });
  });

  it('leaves the request pending when the stake is rejected', async () => {
    mockApi.createVouch.mockResolvedValue({
      success: false,
      data: { vouch: fakeVouch },
      error: { code: 'STAKE_TOO_SMALL', message: 'stakePercent 1% below minimum 5%' },
    });

    render(<Verify />);
    fireEvent.click(await screen.findByRole('button', { name: /Accept & stake/ }));

    await waitFor(() => expect(mockApi.createVouch).toHaveBeenCalledTimes(1));

    // The critical assertion: a failed stake must NOT mark the request handled,
    // or it vanishes from the inbox with nothing staked — the original bug.
    expect(mockApi.updateVouchRequest).not.toHaveBeenCalled();
    expect(await screen.findByText(/below minimum/)).toBeTruthy();
  });

  it('declines without staking anything', async () => {
    mockApi.updateVouchRequest.mockResolvedValue({ success: true, data: { success: true } });

    render(<Verify />);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));

    await waitFor(() => expect(mockApi.updateVouchRequest).toHaveBeenCalledTimes(1));
    expect(mockApi.updateVouchRequest.mock.calls[0][2]).toEqual({ status: 'declined' });
    expect(mockApi.createVouch).not.toHaveBeenCalled();
  });
});

// Taking a stake back. POST /miners/vouches/:id/withdraw verifies a signed
// vouch_withdraw operation in payload.op. The wallet used to send only
// {vouchId}, so every withdrawal came back 400 INVALID_OP.
describe('Verify take back a vouch', () => {
  const given: VouchData = {
    id: 'v-given-1',
    voucherId: 'me',
    vouchedId: 'friend-abc',
    stakeAmount: '5000000000',
    stakedPercentage: 5,
    isActive: true,
    createdAt: 0,
    withdrawnAt: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getAccountPanels.mockResolvedValue({ success: true, data: { panels: [] } });
    mockApi.getVouches.mockResolvedValue({ success: true, data: { received: [], given: [given] } });
    mockApi.getVouchRequests.mockResolvedValue({ success: true, data: { incoming: [], outgoing: [] } });
    mockApi.getEvidenceScore.mockResolvedValue({ success: true, data: { score: emptyScore, vouchCount: 0 } });
  });

  afterEach(() => cleanup());

  async function confirmTakeBack() {
    render(<Verify />);
    fireEvent.click(await screen.findByRole('button', { name: 'Take back this stake' }));
    fireEvent.click(screen.getByRole('button', { name: 'Take back stake' }));
  }

  it('sends a vouch_withdraw operation signed with the wallet key', async () => {
    mockApi.withdrawVouch.mockResolvedValue({
      success: true,
      data: {
        status: 'pending',
        withdrawn: 'v-given-1',
        vouchedId: 'friend-abc',
        returnedStake: '5000000000',
        percentHumanReduction: 5,
      },
    });

    await confirmTakeBack();
    await waitFor(() => expect(mockApi.withdrawVouch).toHaveBeenCalledTimes(1));

    const [vouchId, signer, payload] = mockApi.withdrawVouch.mock.calls[0];
    expect(vouchId).toBe('v-given-1');
    expect(signer.accountId).toBe('me');
    const op = payload.op as { type: string; voucherId: string; vouchId: string; timestamp: number; signature: string };
    expect(op.type).toBe('vouch_withdraw');
    expect(op.voucherId).toBe('me');
    expect(op.vouchId).toBe('v-given-1');
    expect(Number.isInteger(op.timestamp)).toBe(true);
    expect(op.signature).toBe('withdraw-signed-with-priv');
    // The vouch list reloads once the withdrawal is queued.
    await waitFor(() => expect(mockApi.getVouches).toHaveBeenCalledTimes(2));
  });

  it('shows the node error and keeps the confirm step open when the withdrawal is refused', async () => {
    mockApi.withdrawVouch.mockResolvedValue({
      success: false,
      data: { status: '', withdrawn: '', vouchedId: '', returnedStake: '0', percentHumanReduction: 0 },
      error: { code: 'INVALID_OP', message: 'payload.op must be a signed vouch_withdraw for this vouch' },
    });

    await confirmTakeBack();

    expect(await screen.findByText('payload.op must be a signed vouch_withdraw for this vouch')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Take back stake' })).toBeTruthy();
  });
});

// A miner sets up a live call on their own tool and sends the link. The wallet
// only shows it: the link must be tappable, and a non-http "link" must not be.
describe('Verify live-call messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getAccountPanels.mockResolvedValue({ success: true, data: { panels: [] } });
    mockApi.getVouches.mockResolvedValue({ success: true, data: { received: [], given: [] } });
    mockApi.getVouchRequests.mockResolvedValue({ success: true, data: { incoming: [], outgoing: [] } });
    mockApi.getEvidenceScore.mockResolvedValue({ success: true, data: { score: emptyScore, vouchCount: 0 } });
  });

  afterEach(() => cleanup());

  it('shows a miner message sent to me with its link tappable', async () => {
    mockApi.getMyCallMessages.mockResolvedValue({
      success: true,
      data: {
        messages: [
          { id: 'm1', panelId: 'p1', fromId: 'miner', toId: 'me', text: 'Free at 3pm? https://meet.example.com/abc', createdAt: 1 },
          { id: 'm2', panelId: 'p2', fromId: 'me', toId: 'someone-else', text: 'a note I sent as a miner', createdAt: 1 },
        ],
      },
    });
    render(<Verify />);

    const link = await screen.findByRole('link', { name: 'https://meet.example.com/abc' });
    expect(link.getAttribute('href')).toBe('https://meet.example.com/abc');
    expect(screen.getByText('Message from a miner')).toBeTruthy();
    expect(screen.queryByText('a note I sent as a miner')).toBeNull();
  });

  it('does not turn a javascript: link into a link', async () => {
    mockApi.getMyCallMessages.mockResolvedValue({
      success: true,
      data: { messages: [{ id: 'm1', panelId: 'p1', fromId: 'miner', toId: 'me', text: 'javascript:alert(1)', createdAt: 1 }] },
    });
    render(<Verify />);

    await screen.findByText('javascript:alert(1)');
    expect(screen.queryByRole('link')).toBeNull();
  });
});

// Verification photos and video are real files now, kept on the person's own
// node. The screen must upload what they choose, refuse what the node would
// refuse, say who can see the files, and send a review request that commits to
// exactly the uploaded files and names the node holding them.
describe('Verify evidence photos and video', () => {
  const HOST = 'https://node.example.org';
  const LIMITS = {
    maxFileBytes: 5 * 1024 * 1024,
    maxApplicationBytes: 20 * 1024 * 1024,
    maxFiles: 10,
    mediaTypes: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'],
  };
  const draft = { hash: 'a'.repeat(64), mimeType: 'image/jpeg', sizeBytes: 2048, panelId: null, createdAt: 1 };

  function evidenceResponse(files: unknown[], host: Record<string, unknown> = { ready: true, url: HOST, localOnly: false }) {
    return { success: true, data: { files, host, limits: LIMITS } } as never;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    URL.createObjectURL = vi.fn(() => 'blob:preview');
    URL.revokeObjectURL = vi.fn();
    mockApi.getAccountPanels.mockResolvedValue({ success: true, data: { panels: [] } });
    mockApi.getVouches.mockResolvedValue({ success: true, data: { received: [], given: [] } });
    mockApi.getVouchRequests.mockResolvedValue({ success: true, data: { incoming: [], outgoing: [] } });
    mockApi.getEvidenceScore.mockResolvedValue({ success: true, data: { score: emptyScore, vouchCount: 0 } });
    mockApi.getMyCallMessages.mockResolvedValue({ success: true, data: { messages: [] } });
    mockApi.getMyEvidenceFile.mockResolvedValue(null);
    mockApi.submitEvidence.mockResolvedValue({ success: true, data: { evidence: {}, score: emptyScore } } as never);
  });

  afterEach(() => cleanup());

  it('uploads a chosen photo, then sends a review that commits to its fingerprint and host', async () => {
    mockApi.getMyEvidence
      .mockResolvedValueOnce(evidenceResponse([]))
      .mockResolvedValueOnce(evidenceResponse([]))
      .mockResolvedValue(evidenceResponse([draft]));
    mockApi.uploadEvidence.mockResolvedValue({ success: true, data: { file: draft, host: HOST } } as never);
    mockApi.requestPanel.mockResolvedValue({ success: true, data: { status: 'pending', panelId: 'p-new' } });

    render(<Verify />);
    fireEvent.click(screen.getByRole('button', { name: 'Add photos or video' }));
    // The screen says who can see the files before anything is chosen.
    expect(await screen.findByText(/Who can see them:/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();

    const photo = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], 'id.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByTestId('evidence-file-input'), { target: { files: [photo] } });

    await waitFor(() => expect(mockApi.uploadEvidence).toHaveBeenCalledTimes(1));
    const [signer, payload] = mockApi.uploadEvidence.mock.calls[0];
    expect(signer.accountId).toBe('me');
    expect(payload.mimeType).toBe('image/jpeg');
    expect(payload.data).toBe(btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3)));
    expect(await screen.findByText('Ready to send')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Send to miners for review' }));
    await waitFor(() => expect(mockApi.requestPanel).toHaveBeenCalledTimes(1));
    const op = (mockApi.requestPanel.mock.calls[0][1] as { op: { evidenceHashes: string[]; evidenceHost: string } }).op;
    expect(op.evidenceHashes).toEqual([draft.hash]);
    expect(op.evidenceHost).toBe(HOST);
  });

  it('refuses a file type the node would refuse, without uploading it', async () => {
    mockApi.getMyEvidence.mockResolvedValue(evidenceResponse([]));
    render(<Verify />);
    fireEvent.click(screen.getByRole('button', { name: 'Add photos or video' }));
    await screen.findByText(/Who can see them:/);

    const gif = new File([new Uint8Array([0x47, 0x49, 0x46])], 'cat.gif', { type: 'image/gif' });
    fireEvent.change(screen.getByTestId('evidence-file-input'), { target: { files: [gif] } });

    expect(await screen.findByText(/not a type we accept/)).toBeTruthy();
    expect(mockApi.uploadEvidence).not.toHaveBeenCalled();
  });

  it('shows the node refusal when it cannot share files yet', async () => {
    mockApi.getMyEvidence.mockResolvedValue(
      evidenceResponse([], {
        ready: false,
        url: null,
        code: 'EVIDENCE_HOST_NOT_CONFIGURED',
        message: 'This node has no public web address set.',
      }),
    );
    render(<Verify />);
    fireEvent.click(screen.getByRole('button', { name: 'Add photos or video' }));
    expect(await screen.findByText('This node has no public web address set.')).toBeTruthy();
  });

  it('withdraws an open review after a confirm step', async () => {
    mockApi.getMyEvidence.mockResolvedValue(evidenceResponse([{ ...draft, panelId: 'p-open' }]));
    mockApi.getAccountPanels.mockResolvedValue({
      success: true,
      data: {
        panels: [{
          id: 'p-open', accountId: 'me', status: 'pending', createdAt: 1, completedAt: null, medianScore: null,
          deadline: 2_000_000_000, evidenceHashes: [draft.hash], evidenceHost: HOST,
        }],
      },
    });
    mockApi.withdrawPanel.mockResolvedValue({ success: true, data: { status: 'pending', panelId: 'p-open', filesToDelete: 1 } });

    render(<Verify />);
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw my review' }));
    expect(screen.getByText(/Your photos and video are deleted once the network records it/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, withdraw' }));

    await waitFor(() => expect(mockApi.withdrawPanel).toHaveBeenCalledTimes(1));
    const [panelId, , body] = mockApi.withdrawPanel.mock.calls[0];
    expect(panelId).toBe('p-open');
    expect((body as { op: { type: string } }).op.type).toBe('panel_withdraw');
  });

  it('shows the error and keeps the review when the withdrawal is refused', async () => {
    mockApi.getMyEvidence.mockResolvedValue(evidenceResponse([]));
    mockApi.getAccountPanels.mockResolvedValue({
      success: true,
      data: { panels: [{ id: 'p-open', accountId: 'me', status: 'in_progress', createdAt: 1, completedAt: null, medianScore: null }] },
    });
    mockApi.withdrawPanel.mockResolvedValue({
      success: false,
      data: {} as never,
      error: { code: 'OP_NOT_APPLICABLE', message: 'this review is already closed' },
    });

    render(<Verify />);
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw my review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, withdraw' }));
    expect(await screen.findByText('this review is already closed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Yes, withdraw' })).toBeTruthy();
  });
});
