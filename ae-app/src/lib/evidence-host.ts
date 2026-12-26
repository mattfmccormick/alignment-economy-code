// Where a review's evidence files come from, and how much this app will take.
//
// The address (evidenceHost) is named on chain by the applicant, so it is
// untrusted input: this app only fetches from a plain http or https address,
// stops reading a file once it is bigger than any real evidence file can be,
// and gives up on one that is too slow.

/** The node refuses evidence files over 5 MB, so a bigger answer is not a real file. */
export const EVIDENCE_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Give up on a file that has not arrived in this long. */
export const EVIDENCE_FETCH_TIMEOUT_MS = 30_000;

/**
 * A panel's evidence host as an address this app will fetch from: plain http
 * or https, no user name or password, no query string or fragment. null for
 * anything else (a javascript: or file: address, say).
 */
export function safeEvidenceHost(host: string | null | undefined): URL | null {
  if (typeof host !== 'string' || host.length === 0 || host.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url;
}

/**
 * Read a response body, stopping (and cancelling the download) once it passes
 * `limit` bytes. null when the file is too big, by its declared length or by
 * what actually arrived.
 */
export async function readBodyWithLimit(res: Response, limit: number): Promise<ArrayBuffer | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try {
      await res.body?.cancel();
    } catch {
      /* already closed */
    }
    return null;
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const whole = await res.arrayBuffer();
    return whole.byteLength > limit ? null : whole;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}
