import { useEffect, useState } from 'react';
import { fetchEvidenceFile, type EvidenceFetchResult, type Signer } from '../lib/api';
import { safeEvidenceHost } from '../lib/evidence-host';

/**
 * The applicant's photos and video, fetched from the node holding them and
 * checked against the fingerprints (sha256) the applicant committed to on
 * chain. A file that does not match is not shown: the miner is told plainly
 * not to rely on it.
 *
 * What this is not: end-to-end encrypted. The node holding the files can read
 * them, and if it is offline nothing here can load; the panel then closes at
 * its deadline. Encrypting each file to the panel's miners is the follow-up.
 */

type FileState =
  | { status: 'loading' }
  | { status: 'ok'; url: string; kind: 'image' | 'video' }
  | { status: 'mismatch' }
  | { status: 'failed'; reason: string; message: string };

const SHOWABLE: Record<string, 'image' | 'video'> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'video/mp4': 'video',
  'video/webm': 'video',
};

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function EvidenceViewer({
  panelId,
  hashes,
  host,
  signer,
  fetchFile = fetchEvidenceFile,
}: {
  panelId: string;
  hashes: string[];
  host: string | null;
  signer: Signer | null;
  /** Injected in tests; the real one signs and fetches from `host`. */
  fetchFile?: (host: string, panelId: string, hash: string, signer: Signer) => Promise<EvidenceFetchResult>;
}) {
  const [files, setFiles] = useState<Record<string, FileState>>({});
  const key = `${panelId}|${host ?? ''}|${hashes.join(',')}`;

  const hostUrl = safeEvidenceHost(host);

  useEffect(() => {
    if (!host || !hostUrl || !signer || hashes.length === 0) return;
    let active = true;
    const urls: string[] = [];
    // A file with no entry yet shows as loading; each fills in as it lands.
    // The parent keys this component by panel, so state never carries over.
    for (const hash of hashes) {
      void (async () => {
        let next: FileState;
        const res = await fetchFile(host, panelId, hash, signer);
        if (!res.ok) {
          next = { status: 'failed', reason: res.reason, message: res.message };
        } else if ((await sha256Hex(res.bytes)) !== hash) {
          next = { status: 'mismatch' };
        } else {
          const mime = res.mimeType.split(';')[0].trim().toLowerCase();
          const kind = SHOWABLE[mime];
          if (!kind) {
            next = { status: 'failed', reason: 'error', message: 'This file is not a photo or video this app can show.' };
          } else {
            const url = URL.createObjectURL(new Blob([res.bytes], { type: mime }));
            urls.push(url);
            next = { status: 'ok', url, kind };
          }
        }
        if (active) setFiles((prev) => ({ ...prev, [hash]: next }));
      })();
    }
    return () => {
      active = false;
      for (const u of urls) URL.revokeObjectURL(u);
    };
    // key captures panelId, host and hashes; signer and fetchFile are stable per panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (hashes.length === 0) {
    return (
      <p className="text-sm text-muted italic">
        The applicant did not add any photos or video. Judge from the call, the vouches and the evidence below.
      </p>
    );
  }

  if (!hostUrl) {
    return (
      <div className="p-3 bg-red/10 border border-red/30 rounded-lg text-sm text-white">
        The applicant named an address for their files that is not a plain web address
        {host ? <span className="font-mono break-all"> ({host})</span> : null}, so this app will not open it. Judge from
        the call and the vouches, or leave this request for another miner.
      </div>
    );
  }

  const states = hashes.map((h) => files[h] ?? ({ status: 'loading' } as FileState));
  const unreachable = states.some((s) => s.status === 'failed' && s.reason === 'unreachable');

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        Files come from <span className="font-mono text-white break-all">{hostUrl.host}</span>, the computer the
        applicant named. Each is checked against its fingerprint before it is shown.
      </p>
      {unreachable && (
        <div className="p-3 bg-gold/10 border border-gold/30 rounded-lg text-sm text-white">
          Could not reach the computer holding these files{host ? ` (${host})` : ''}. You cannot review them until it is
          back online. If it stays offline, this request closes on its own at its deadline.
        </div>
      )}
      <ul className="space-y-3">
        {hashes.map((hash, i) => {
          const st = states[i];
          return (
            <li key={hash} className="border border-border rounded-lg p-3 space-y-2">
              {st.status === 'loading' && <p className="text-sm text-muted">Loading file {i + 1}…</p>}
              {st.status === 'ok' && (
                <>
                  {st.kind === 'image' ? (
                    <img src={st.url} alt={`Applicant file ${i + 1}`} className="max-h-80 rounded-md mx-auto" />
                  ) : (
                    <video src={st.url} controls className="max-h-80 w-full rounded-md" aria-label={`Applicant video ${i + 1}`} />
                  )}
                  <p className="text-xs text-green">Matches what the applicant committed to.</p>
                </>
              )}
              {st.status === 'mismatch' && (
                <p className="text-sm text-red">
                  Warning: this file does not match what the applicant committed to. It may have been swapped. Do not
                  rely on it.
                </p>
              )}
              {st.status === 'failed' && st.reason !== 'unreachable' && <p className="text-sm text-muted">{st.message}</p>}
              <p className="font-mono text-[11px] text-muted/70 break-all" title={hash}>
                Fingerprint {hash.slice(0, 16)}…
              </p>
            </li>
          );
        })}
      </ul>
      <p className="text-[11px] text-muted/70 leading-relaxed">
        These files are kept on the applicant&apos;s node, not on the public record. Only miners reviewing this request
        can open them, and only while it is open. Do not save or share them.
      </p>
    </div>
  );
}
