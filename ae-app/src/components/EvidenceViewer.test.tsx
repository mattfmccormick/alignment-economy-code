import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { EvidenceViewer } from './EvidenceViewer';
import type { EvidenceFetchResult } from '../lib/api';

// The miner sees the applicant's real photos and video, fetched from the node
// holding them. Each file is checked against the fingerprint the applicant
// committed to on chain: a match says so, a mismatch is a warning and is not
// shown, and an unreachable host gets a plain explanation.

vi.mock('../lib/api', () => ({ fetchEvidenceFile: vi.fn() }));

const signer = { accountId: 'miner-me', privateKey: 'priv' };
const HOST = 'https://node.example.org';

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

describe('EvidenceViewer', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:evidence');
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => cleanup());

  it('shows a photo whose bytes match the on-chain fingerprint', async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7, 7]);
    const hash = await sha256Hex(bytes);
    const fetchFile = vi.fn(async (): Promise<EvidenceFetchResult> => ({ ok: true, bytes: bytes.buffer, mimeType: 'image/jpeg' }));
    render(<EvidenceViewer panelId="p1" hashes={[hash]} host={HOST} signer={signer} fetchFile={fetchFile} />);

    expect(await screen.findByText('Matches what the applicant committed to.')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Applicant file 1' }).getAttribute('src')).toBe('blob:evidence');
    expect(fetchFile).toHaveBeenCalledWith(HOST, 'p1', hash, signer);
  });

  it('warns and shows nothing when the bytes do not match', async () => {
    const fetchFile = vi.fn(async (): Promise<EvidenceFetchResult> => ({
      ok: true,
      bytes: new Uint8Array([1, 2, 3]).buffer,
      mimeType: 'image/jpeg',
    }));
    render(<EvidenceViewer panelId="p1" hashes={['a'.repeat(64)]} host={HOST} signer={signer} fetchFile={fetchFile} />);

    expect(await screen.findByText(/does not match what the applicant committed to/)).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('explains plainly when the host cannot be reached', async () => {
    const fetchFile = vi.fn(async (): Promise<EvidenceFetchResult> => ({
      ok: false,
      reason: 'unreachable',
      message: 'Could not reach the computer holding these files.',
    }));
    render(<EvidenceViewer panelId="p1" hashes={['b'.repeat(64)]} host={HOST} signer={signer} fetchFile={fetchFile} />);

    expect(await screen.findByText(/closes on its own at its deadline/)).toBeTruthy();
  });

  it('shows the host refusal for a closed review', async () => {
    const fetchFile = vi.fn(async (): Promise<EvidenceFetchResult> => ({
      ok: false,
      reason: 'closed',
      message: 'This review is closed, so its files are no longer shared.',
    }));
    render(<EvidenceViewer panelId="p1" hashes={['c'.repeat(64)]} host={HOST} signer={signer} fetchFile={fetchFile} />);
    expect(await screen.findByText('This review is closed, so its files are no longer shared.')).toBeTruthy();
  });

  it('names the computer the files come from', async () => {
    const fetchFile = vi.fn(async (): Promise<EvidenceFetchResult> => ({ ok: false, reason: 'missing', message: 'gone' }));
    render(<EvidenceViewer panelId="p1" hashes={['d'.repeat(64)]} host={HOST} signer={signer} fetchFile={fetchFile} />);
    expect(screen.getByText('node.example.org')).toBeTruthy();
  });

  it('refuses an address that is not plain http or https, and fetches nothing', () => {
    const fetchFile = vi.fn();
    render(
      <EvidenceViewer panelId="p1" hashes={['e'.repeat(64)]} host="javascript:alert(1)" signer={signer} fetchFile={fetchFile} />,
    );
    expect(screen.getByText(/not a plain web address/)).toBeTruthy();
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it('says so when the applicant added no files, and fetches nothing', () => {
    const fetchFile = vi.fn();
    render(<EvidenceViewer panelId="p1" hashes={[]} host={null} signer={signer} fetchFile={fetchFile} />);
    expect(screen.getByText(/did not add any photos or video/)).toBeTruthy();
    expect(fetchFile).not.toHaveBeenCalled();
  });
});
