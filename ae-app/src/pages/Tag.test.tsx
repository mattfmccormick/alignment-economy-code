import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Tag } from './Tag';
import { api } from '../lib/api';

// Adding a product to tag asks two things: what it is, and the maker's account
// number. The chain still stores a category, so the wallet sends a fixed one.

const MAKER = 'cd'.repeat(20);

vi.mock('../lib/keys', () => ({
  loadWallet: () => ({ accountId: 'ab'.repeat(20), privateKey: 'priv', publicKey: 'pub' }),
}));

const signed = vi.hoisted(() => vi.fn((...args: unknown[]) => ({ type: 'product_register', signature: 'sig', args })));
vi.mock('../lib/crypto', () => ({
  signTagProductRegister: signed,
  signTagSpaceRegister: vi.fn(),
  signTagSupportiveSubmit: vi.fn(),
  signTagAmbientSubmit: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  api: {
    getTodayDay: vi.fn(),
    getProducts: vi.fn(),
    getSupportiveTags: vi.fn(),
    registerProduct: vi.fn(),
  },
  getChainDomain: vi.fn(async () => ({ networkId: 'ae-test', genesisHash: 'f'.repeat(64) })),
}));
const mockApi = vi.mocked(api);

describe('adding a product to tag', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getTodayDay.mockResolvedValue({ success: true, data: { day: 13 } } as never);
    mockApi.getProducts.mockResolvedValue({ success: true, data: { products: [] } } as never);
    mockApi.getSupportiveTags.mockResolvedValue({ success: true, data: { tags: [] } } as never);
    mockApi.registerProduct.mockResolvedValue({ success: true, data: {} } as never);
  });
  afterEach(() => cleanup());

  it('asks only what it is and who made it, and registers it', async () => {
    render(<MemoryRouter><Tag /></MemoryRouter>);
    fireEvent.click(await screen.findByText('+ New product'));
    // No list of categories to pick from.
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.change(screen.getByLabelText('What is it?'), { target: { value: 'Standing desk' } });
    fireEvent.change(screen.getByLabelText(/Who made it/), { target: { value: MAKER } });
    fireEvent.click(screen.getByRole('button', { name: 'Register product' }));
    await waitFor(() => expect(mockApi.registerProduct).toHaveBeenCalledTimes(1));
    const [, name, category, maker] = signed.mock.calls[0];
    expect(name).toBe('Standing desk');
    expect(category).toBe('product');
    expect(maker).toBe(MAKER);
  });

  it("won't register without a real account number for the maker", async () => {
    render(<MemoryRouter><Tag /></MemoryRouter>);
    fireEvent.click(await screen.findByText('+ New product'));
    fireEvent.change(screen.getByLabelText('What is it?'), { target: { value: 'Chair' } });
    fireEvent.change(screen.getByLabelText(/Who made it/), { target: { value: 'acme' } });
    expect(screen.getByText(/An account ID is 40 characters/)).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Register product' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(mockApi.registerProduct).not.toHaveBeenCalled();
  });
});
