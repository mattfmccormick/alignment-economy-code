// Where an applicant's evidence files live, and the one rule for what a host
// address may look like.
//
// Evidence never rides the chain. The applicant uploads photos or a short video
// to the node their wallet talks to; the on-chain panel_create carries only a
// sha256 fingerprint of each file plus that node's public API base URL, so an
// assigned miner on any other node knows where to ask and can check the bytes
// it gets against the fingerprint the applicant signed.
//
// The URL is signed by the applicant and stored on every node, so it is
// validated strictly (a plain http(s) origin plus an optional path, nothing
// else) in the block lane as well as at the API. A proposer or a custom client
// cannot use it to park junk, scripts or tracking query strings on chain. The
// check is a fixed regular expression rather than `new URL()`, so its answer
// cannot change between Node versions and split validators.

import type { DatabaseSync } from 'node:sqlite';

/** Longest host URL the chain accepts. Generous for a domain plus a proxy path. */
export const MAX_EVIDENCE_HOST_URL_LENGTH = 200;

// scheme://host[:port][/path/segments], lower-case scheme, no trailing slash,
// no userinfo, query or fragment. Host is a DNS name, a dotted IPv4 address
// (which the DNS-name branch also matches) or a bracketed IPv6 literal.
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const HOST_URL_RE = new RegExp(
  `^https?://(?:${LABEL}(?:\\.${LABEL})*|\\[[0-9A-Fa-f:.]{2,45}\\])(?::([0-9]{1,5}))?(?:/[A-Za-z0-9._~-]+)*$`,
);

/**
 * Is this a well-formed evidence host URL? Deterministic: used inside block
 * validation, so every node must give the same answer for the same string.
 */
export function isValidEvidenceHostUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_EVIDENCE_HOST_URL_LENGTH) return false;
  const m = HOST_URL_RE.exec(value);
  if (!m) return false;
  if (m[1] !== undefined) {
    const port = Number(m[1]);
    if (port < 1 || port > 65535) return false;
  }
  // '.' and '..' path segments would let one URL name another path.
  const path = value.replace(/^https?:\/\/[^/]+/, '');
  if (path.split('/').some((seg) => seg === '.' || seg === '..')) return false;
  return true;
}

/**
 * Does this (already valid) host URL name the computer it is opened on:
 * localhost, 127.x.x.x, [::1] or 0.0.0.0? A miner on another computer would be
 * sent to their own machine. Plain string checks on the host part, so every
 * node gives the same answer (block apply uses it).
 */
export function isLoopbackEvidenceHost(value: string): boolean {
  const m = /^https?:\/\/(\[[^\]]*\]|[^/:]+)/.exec(value);
  if (!m) return false;
  const host = m[1].toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(host)) return true;
  if (host === '0.0.0.0') return true;
  return host === '[::1]' || host === '[0:0:0:0:0:0:0:1]';
}

/**
 * Check and tidy the operator's apiPublicUrl (env AE_API_PUBLIC_URL). Returns
 * undefined for "not set", otherwise the URL without a trailing slash. Throws
 * on anything else, so a typo stops the node at startup instead of surfacing
 * as "miners cannot reach your files" weeks later.
 */
export function normalizeApiPublicUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (trimmed === '') return undefined;
  if (/\/api\/v1$/i.test(trimmed)) {
    throw new Error(
      `apiPublicUrl ${JSON.stringify(raw)} ends with /api/v1. Give the address in front of /api/v1, ` +
        'for example "https://node.example.org" or "https://example.org/ae".',
    );
  }
  if (!isValidEvidenceHostUrl(trimmed)) {
    throw new Error(
      `apiPublicUrl ${JSON.stringify(raw)} is not a plain web address. Use http:// or https://, a host name, ` +
        'an optional port and path, and no query string, for example "https://node.example.org".',
    );
  }
  return trimmed;
}

export interface EvidenceHostConfig {
  /** The operator's public API base URL (apiPublicUrl / AE_API_PUBLIC_URL). */
  publicUrl?: string;
  /** This node's own address, used when the chain has one validator. */
  localUrl?: string;
}

export type EvidenceHostResolution =
  | { ok: true; url: string; localOnly: boolean }
  | { ok: false; code: 'EVIDENCE_HOST_NOT_CONFIGURED'; message: string };

/** How many validators are active on this chain (consensus state). */
function activeValidatorCount(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS c FROM validators WHERE is_active = 1').get() as { c: number };
  return row.c;
}

/**
 * The URL this node puts in a panel_create as the evidence host.
 *
 * With apiPublicUrl set, that. Without it, a one-validator (solo) chain uses
 * this node's local address: the wallet, the miner and the node normally share
 * one computer there. On a multi-validator network a local address would point
 * miners on other computers at their own machine, so uploads are refused with
 * a message the operator can act on. `fallbackFromRequest` is the address the
 * request arrived on, used only when no local URL was configured (tests and
 * hand-built apps).
 */
export function resolveEvidenceHost(
  db: DatabaseSync,
  cfg: EvidenceHostConfig,
  fallbackFromRequest?: string,
): EvidenceHostResolution {
  if (cfg.publicUrl) return { ok: true, url: cfg.publicUrl, localOnly: false };
  if (activeValidatorCount(db) > 1) {
    return {
      ok: false,
      code: 'EVIDENCE_HOST_NOT_CONFIGURED',
      message:
        'This node has no public web address set, so miners on other computers could not open your files. ' +
        'The person who runs this node needs to set AE_API_PUBLIC_URL (apiPublicUrl in the node settings).',
    };
  }
  const local = cfg.localUrl ?? fallbackFromRequest;
  if (!local || !isValidEvidenceHostUrl(local)) {
    return {
      ok: false,
      code: 'EVIDENCE_HOST_NOT_CONFIGURED',
      message: 'This node could not work out its own web address. Set AE_API_PUBLIC_URL (apiPublicUrl in the node settings).',
    };
  }
  return { ok: true, url: local, localOnly: true };
}
