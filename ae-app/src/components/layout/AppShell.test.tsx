import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { AppShell } from './AppShell';
import { pendingPaymentText, setChain } from '../../lib/chain';
import type { ChainProgress } from '../../lib/types';

// The banner over every wallet screen when no blocks are being made. A frozen
// network used to look exactly like a working one: the node answers, and a
// payment is accepted.

vi.mock('../../lib/websocket', () => ({ wsClient: { connect: vi.fn(), disconnect: vi.fn(), on: () => () => {} } }));
vi.mock('../../lib/keys', () => ({ loadWallet: () => null }));

const chain = (over: Partial<ChainProgress>): ChainProgress => ({
  state: 'running', secondsSinceBlock: 5, validatorsPresent: null, validatorsNeeded: 3, validatorsTotal: 4, ...over,
});
/** The node's answer, through the real api module. */
function serve(c: ChainProgress | undefined) {
  vi.stubGlobal('fetch', vi.fn(async () =>
    new Response(JSON.stringify({ success: true, data: { blockHeight: 9, chain: c } }), { status: 200 })));
}
const show = () => render(<MemoryRouter><AppShell /></MemoryRouter>);

describe('a payment that is not in a block yet', () => {
  it('is said to settle later only when it can', () => {
    const say = (state: ChainProgress['state']) => pendingPaymentText(chain({ state }), '5.00 daily points to 1a2b');
    expect(say('running')).toContain('next block');
    expect(say('paused')).toContain('settles when it is back');
    expect(say('cut-off')).toContain('settles when it is back');
    expect(say('halted')).toContain('may not go through');
    expect(say('halted')).not.toContain('settles');
    expect(pendingPaymentText(null, 'x')).toContain('next block');
  });
});

describe('the paused network banner', () => {
  beforeEach(() => setChain(null));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('says the network is paused, since when, and what happens to payments', async () => {
    serve(chain({ state: 'paused', secondsSinceBlock: 400 }));
    show();
    const banner = await screen.findByRole('status');
    expect(banner.textContent).toContain('The network is paused');
    expect(banner.textContent).toContain('No new block for 6 minutes');
    expect(banner.textContent).toContain('settle when it is back');
    expect(banner.textContent).toContain('more than an hour is usually cancelled');
  });

  it('is gone when blocks are made again', async () => {
    serve(chain({ state: 'paused', secondsSinceBlock: 400 }));
    show();
    await screen.findByRole('status');
    setChain(chain({}));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('is not there on a running network, nor with an older node that does not say', async () => {
    for (const c of [chain({}), undefined]) {
      serve(c);
      show();
      await waitFor(() => expect(fetch).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByRole('status')).toBeNull();
      cleanup();
    }
  });
});

describe('moving between pages', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('opens a page at its top, and leaves Back to the browser', async () => {
    serve(chain({}));
    const scrollTo = vi.fn();
    vi.stubGlobal('scrollTo', scrollTo);
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/" element={<Link to="/balance">open the balance</Link>} />
            <Route path="/balance" element={<p>every day</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('open the balance'));
    expect(await screen.findByText('every day')).toBeTruthy();
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(await screen.findByText('open the balance')).toBeTruthy();
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
