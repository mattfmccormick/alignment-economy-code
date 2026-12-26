// Evidence files for verification panels: upload (applicant), fetch (panel
// miners), list and delete.
//
// The bytes stay on this node (verification/evidence-files.ts); only their
// sha256 rides the chain, inside the applicant's signed panel_create. Every
// route here is a signed request (ae-request-v3 with a single-use nonce,
// middleware/auth.ts), so the node always knows which account is asking.
//
// Who can read a file:
//   - the applicant who uploaded it, any time until it is deleted;
//   - an active miner, while the panel is open (not complete, withdrawn or
//     past its deadline). The chain has no per-panel miner assignment yet: any
//     active miner other than the applicant may score an open panel, so that is
//     exactly who may look.
// Everyone else gets 403 (or 410 once the panel is closed).
//
// Honest limits, also stated to users in the apps: this is access control on
// one node, not end-to-end encryption. The node operator can read the files,
// and if this node is offline no miner can review the panel, which then closes
// at its deadline. Encrypting each file to the panel's miners is the follow-up.
//
// Who can upload (December 2026): an individual account below 100 percent
// human with no review open, at most 10 drafts and 20 MB at a time, and only
// while the node's evidence database is under its quota (evidenceQuotaMb,
// default 2 GB). The files live in their own database next to the node
// database, never in the consensus database, so a full evidence disk refuses
// uploads with a plain message and never stops this node applying blocks.
// Uploads from one internet address share a cap, and past 80 percent of the
// quota an account that already holds a file cannot add another
// (evidence-files.ts storeEvidenceDraft), so throwaway accounts cannot fill
// the disk for everyone.
//
// The two panel read routes are called from miners' wallets on OTHER nodes, so the
// CORS layer lets any origin call them (server.ts corsMiddleware, open paths).
// That is safe because nothing is returned without a valid signature from an
// account the chain allows to see the panel.

import { Router, type Request, type Response } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../../core/account.js';
import { authMiddleware } from '../middleware/auth.js';
import { accountRateLimit } from '../middleware/rateLimit.js';
import { verificationStore } from '../../verification/panel.js';
import { panelEvidenceAccess, OPEN_PANEL_STATUSES } from '../../verification/panel-operation.js';
import {
  EVIDENCE_MAX_APPLICATION_BYTES,
  EVIDENCE_MAX_FILE_BYTES,
  EVIDENCE_MAX_FILES,
  EVIDENCE_MEDIA_TYPES,
  EvidenceRejected,
  deleteEvidenceDraft,
  evidenceStoreFor,
  listEvidenceForAccount,
  listEvidenceForPanel,
  readEvidenceFile,
  sha256Hex,
  storeEvidenceDraft,
} from '../../verification/evidence-files.js';
import { resolveEvidenceHost, type EvidenceHostConfig } from '../../verification/evidence-host.js';

/** Where the routes under /api/v1/evidence/panels may be called from any origin. */
export const EVIDENCE_OPEN_CORS_PREFIX = '/api/v1/evidence/panels/';

const LIMITS = {
  maxFileBytes: EVIDENCE_MAX_FILE_BYTES,
  maxApplicationBytes: EVIDENCE_MAX_APPLICATION_BYTES,
  maxFiles: EVIDENCE_MAX_FILES,
  mediaTypes: EVIDENCE_MEDIA_TYPES,
};

const HASH_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// Ten minutes. Generous for a panel of files viewed a few times, tight enough
// that one account cannot use the node as a free media server.
const WINDOW_MS = 10 * 60_000;
const UPLOADS_PER_WINDOW = 30;
const READS_PER_WINDOW = 120;

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ success: false, error: { code, message } });
}

/** The address this request came in on, used only when no local URL is configured. */
export function requestOrigin(req: Request): string | undefined {
  const host = req.get('host');
  return host ? `${req.protocol}://${host}` : undefined;
}

function sendFile(res: Response, mimeType: string, data: Uint8Array): void {
  // no-store: a shared cache must never keep someone's ID photo. nosniff and a
  // locked-down CSP: the bytes are shown as media, never run as a page.
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Disposition', 'inline');
  res.status(200).end(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
}

export function evidenceRoutes(db: DatabaseSync, hostCfg: EvidenceHostConfig = {}): Router {
  const router = Router();
  const uploadLimit = accountRateLimit('evidence-upload', UPLOADS_PER_WINDOW, WINDOW_MS);
  const readLimit = accountRateLimit('evidence-read', READS_PER_WINDOW, WINDOW_MS);
  // Looked up per request: the runner hands the node its evidence database
  // file after the routes are built in some setups.
  const store = () => evidenceStoreFor(db);

  function hostFor(req: Request) {
    return resolveEvidenceHost(db, hostCfg, requestOrigin(req));
  }

  function openPanelOf(accountId: string): string | null {
    const now = nowSec();
    const open = verificationStore(db)
      .findPanelsByAccount(accountId)
      .find((p) => OPEN_PANEL_STATUSES.has(p.status) && (p.deadline === null || now <= p.deadline));
    return open?.id ?? null;
  }

  // POST /evidence/uploads — the applicant adds one photo or short video to
  // their next review request. payload: { mimeType, data } with data as
  // base64. The bytes are checked (type by magic number, size) and kept here
  // as a draft until POST /verification/panels commits to them.
  router.post('/uploads', authMiddleware(db), uploadLimit, (req, res, next) => {
    try {
      const accountId = req.accountId!;
      const acct = getAccount(db, accountId);
      if (!acct) return fail(res, 404, 'NOT_FOUND', 'Account not found');
      if (acct.type !== 'individual') {
        return fail(res, 400, 'NOT_AN_INDIVIDUAL', 'Only personal accounts can be verified as human.');
      }
      if (acct.percentHuman >= 100) {
        return fail(res, 409, 'ALREADY_VERIFIED', 'Your account is already fully verified, so there is nothing to share.');
      }
      if (openPanelOf(accountId)) {
        return fail(
          res,
          409,
          'PANEL_ALREADY_OPEN',
          'You already have a review open. Its files are fixed. To add more, withdraw it and start a new one.',
        );
      }
      const host = hostFor(req);
      if (!host.ok) return fail(res, 409, host.code, host.message);

      const { mimeType, data } = (req.body.payload ?? {}) as { mimeType?: unknown; data?: unknown };
      if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
        return fail(res, 400, 'EVIDENCE_BAD_ENCODING', 'payload.data must be the file as base64.');
      }
      // Cheap size check before decoding anything.
      if (Math.floor((data.length * 3) / 4) - 2 > EVIDENCE_MAX_FILE_BYTES) {
        return fail(res, 413, 'EVIDENCE_TOO_LARGE', 'Each file can be at most 5 MB.');
      }
      const bytes = new Uint8Array(Buffer.from(data, 'base64'));

      // One file proves one person: refuse bytes another account's COMPLETED
      // review already used (exact copies only; a forged document hashes
      // differently, which is what the miners are for).
      const hash = sha256Hex(bytes);
      if (verificationStore(db).findPanelAccountsByEvidenceHash(hash, accountId).length > 0) {
        return fail(res, 409, 'DUPLICATE_CREDENTIAL', 'This exact file was already used to verify another account.');
      }

      // req.ip honours the node's trustProxy setting, so behind a reverse
      // proxy it is the uploader's address, not the proxy's.
      const file = storeEvidenceDraft(store(), { accountId, declaredType: mimeType, bytes, nowSec: nowSec(), sourceIp: req.ip });
      res.json({
        success: true,
        data: { file, host: host.url, limits: LIMITS },
        meta: { timestamp: nowSec() },
      });
    } catch (e) {
      if (e instanceof EvidenceRejected) return fail(res, e.httpStatus, e.code, e.message);
      next(e);
    }
  });

  // GET /evidence/uploads/mine — the signed-in account's files on this node,
  // plus where they would be served from and the limits, so the wallet can
  // show what it is about to share and sign the right host into the request.
  router.get('/uploads/mine', authMiddleware(db), (req, res, next) => {
    try {
      const host = hostFor(req);
      res.json({
        success: true,
        data: {
          files: listEvidenceForAccount(store(), req.accountId!),
          host: host.ok
            ? { ready: true, url: host.url, localOnly: host.localOnly }
            : { ready: false, url: null, code: host.code, message: host.message },
          limits: LIMITS,
        },
        meta: { timestamp: nowSec() },
      });
    } catch (e) { next(e); }
  });

  // GET /evidence/uploads/mine/:hash — the owner's own file, for a preview.
  router.get('/uploads/mine/:hash', authMiddleware(db), readLimit, (req, res, next) => {
    try {
      const hash = String(req.params.hash);
      if (!HASH_RE.test(hash)) return fail(res, 400, 'BAD_HASH', 'Not a file fingerprint.');
      const found = readEvidenceFile(store(), { accountId: req.accountId!, hash });
      if (!found) return fail(res, 404, 'NOT_FOUND', 'No such file on this node.');
      sendFile(res, found.meta.mimeType, found.data);
    } catch (e) { next(e); }
  });

  // DELETE /evidence/uploads/:hash — remove a file that is not yet part of a
  // review. Files in a review go when the block that closes it (withdrawn,
  // complete or expired) applies on this node.
  router.delete('/uploads/:hash', authMiddleware(db), (req, res, next) => {
    try {
      const hash = String(req.params.hash);
      if (!HASH_RE.test(hash)) return fail(res, 400, 'BAD_HASH', 'Not a file fingerprint.');
      if (!deleteEvidenceDraft(store(), req.accountId!, hash)) {
        return fail(
          res,
          409,
          'NOT_A_DRAFT',
          'That file is not waiting to be shared. Files in a review are deleted once the review closes or your withdrawal is recorded.',
        );
      }
      res.json({ success: true, data: { deleted: hash }, meta: { timestamp: nowSec() } });
    } catch (e) { next(e); }
  });

  // GET /evidence/panels/:panelId — which of the panel's committed files this
  // node holds, for the applicant or a miner allowed to review it.
  router.get('/panels/:panelId', authMiddleware(db), readLimit, (req, res, next) => {
    try {
      const panelId = String(req.params.panelId);
      const access = panelEvidenceAccess(db, panelId, req.accountId!, nowSec());
      if (!access.ok) return fail(res, access.status, access.code, access.message);
      const panel = verificationStore(db).findPanelById(panelId)!;
      const committed = new Set(panel.evidenceHashes);
      const files = listEvidenceForPanel(store(), panelId)
        .filter((f) => committed.has(f.hash))
        .map((f) => ({ hash: f.hash, mimeType: f.mimeType, sizeBytes: f.sizeBytes }));
      res.json({
        success: true,
        data: { panelId, committedHashes: panel.evidenceHashes, files },
        meta: { timestamp: nowSec() },
      });
    } catch (e) { next(e); }
  });

  // GET /evidence/panels/:panelId/files/:hash — the bytes of one committed
  // file. The miner's wallet checks their sha256 against the on-chain commitment.
  router.get('/panels/:panelId/files/:hash', authMiddleware(db), readLimit, (req, res, next) => {
    try {
      const panelId = String(req.params.panelId);
      const hash = String(req.params.hash);
      if (!HASH_RE.test(hash)) return fail(res, 400, 'BAD_HASH', 'Not a file fingerprint.');
      const access = panelEvidenceAccess(db, panelId, req.accountId!, nowSec());
      if (!access.ok) return fail(res, access.status, access.code, access.message);
      const panel = verificationStore(db).findPanelById(panelId)!;
      if (!panel.evidenceHashes.includes(hash)) {
        return fail(res, 404, 'NOT_COMMITTED', 'The applicant did not commit to that file in this review.');
      }
      const found = readEvidenceFile(store(), { panelId, hash });
      if (!found) {
        return fail(
          res,
          404,
          'EVIDENCE_NOT_HOSTED_HERE',
          'This node does not have that file. It may have been deleted, or it is held by another node.',
        );
      }
      sendFile(res, found.meta.mimeType, found.data);
    } catch (e) { next(e); }
  });

  return router;
}
