import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { v4 as uuid } from 'uuid';
import { eventBus } from '../websocket.js';
import { authMiddleware, minerAuthMiddleware } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import * as schemas from '../schemas.js';
import { getPanelReviews, verificationStore } from '../../verification/panel.js';
import { getEvidenceForAccount, submitEvidence } from '../../verification/evidence.js';
import { calculateScore } from '../../verification/scoring.js';
import { getMinerByAccount } from '../../mining/registration.js';
import { getAccount } from '../../core/account.js';
import { chainDomain } from '../../core/chain-domain.js';
import { humanRulesActive } from '../../human/rules.js';
import {
  verifyPanelOperation,
  validatePanelOperationApplicable,
  panelOperationShapeProblem,
  panelQueueProblem,
  enqueuePanelOperation,
  derivePanelId,
  deriveReviewId,
  DUPLICATE_FILE_PROBLEM,
  type PanelOperation,
} from '../../verification/panel-operation.js';
import {
  EVIDENCE_MAX_APPLICATION_BYTES,
  attachDraftsToPanel,
  detachFromPanel,
  evidenceStoreFor,
  findDrafts,
  listEvidenceForPanel,
} from '../../verification/evidence-files.js';
import { resolveEvidenceHost, type EvidenceHostConfig } from '../../verification/evidence-host.js';
import { requestOrigin } from './evidence.js';

export function verificationRoutes(
  db: DatabaseSync,
  panelOpBroadcaster?: (op: unknown) => void,
  evidenceHost: EvidenceHostConfig = {},
): Router {
  const router = Router();

  /** 503 when this node's panel queue cannot take the op (full, or too many from this account). */
  function refuseIfQueueFull(op: PanelOperation, res: import('express').Response): boolean {
    const full = panelQueueProblem(db, op);
    if (!full) return false;
    res.status(503).json({ success: false, error: { code: 'PANEL_QUEUE_FULL', message: full } });
    return true;
  }

  // ── PARTICIPANT-FACING ────────────────────────────────────────

  // POST /verification/panels - participant requests a verification panel for
  // their own account. The request carries a signed panel_create operation
  // (payload.op); the panel rides the chain and is created deterministically at
  // commit on every node, because panel completion writes percentHuman and that
  // must be consensus state, not a node-local write. Returns the derived panel
  // id so the client can poll for it once the block commits.
  //
  // When the op commits to evidence files, every one must be a draft this
  // account uploaded to THIS node (POST /evidence/uploads), and evidenceHost
  // must be this node's address: the op tells miners on every node where to
  // fetch the files, so it must point at the node that actually has them. The
  // drafts are linked to the derived panel id here, before the block commits.
  router.post('/panels', authMiddleware(db), (req, res, next) => {
    try {
      const accountId = req.accountId!;
      const acct = getAccount(db, accountId);
      if (!acct) {
        res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Account not found' } });
        return;
      }

      const op = (req.body.payload?.op ?? req.body.op) as PanelOperation | undefined;
      if (!op || op.type !== 'panel_create') {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_OP', message: 'payload.op must be a signed panel_create operation' },
        });
        return;
      }
      if (op.accountId !== accountId) {
        res.status(403).json({
          success: false,
          error: { code: 'ACCOUNT_MISMATCH', message: 'op.accountId does not match the authenticated account' },
        });
        return;
      }
      const shape = panelOperationShapeProblem(op);
      if (shape) {
        res.status(400).json({ success: false, error: { code: 'INVALID_OP', message: shape } });
        return;
      }
      if (!verifyPanelOperation(op, acct.publicKey, chainDomain(db))) {
        res.status(401).json({
          success: false,
          error: { code: 'INVALID_OP_SIGNATURE', message: 'panel operation signature does not verify' },
        });
        return;
      }
      // The same rules every node applies at commit (panel-operation.ts
      // panelOperationProblem), the duplicate-file rule included.
      const problem = validatePanelOperationApplicable(db, op);
      if (problem) {
        const code = problem === DUPLICATE_FILE_PROBLEM ? 'DUPLICATE_CREDENTIAL' : 'OP_NOT_APPLICABLE';
        res.status(code === 'DUPLICATE_CREDENTIAL' ? 409 : 400).json({ success: false, error: { code, message: problem } });
        return;
      }
      if (refuseIfQueueFull(op, res)) return;
      const panelId = derivePanelId(op, chainDomain(db));
      const store = evidenceStoreFor(db);
      if (op.evidenceHashes.length > 0) {
        const host = resolveEvidenceHost(db, evidenceHost, requestOrigin(req));
        if (!host.ok) {
          res.status(409).json({ success: false, error: { code: host.code, message: host.message } });
          return;
        }
        if (op.evidenceHost !== host.url) {
          res.status(400).json({
            success: false,
            error: {
              code: 'EVIDENCE_HOST_MISMATCH',
              message: `Your files are kept on this node, so the request must name it as their host: ${host.url}`,
            },
          });
          return;
        }
        const { found, missing } = findDrafts(store, accountId, op.evidenceHashes);
        if (missing.length > 0) {
          res.status(400).json({
            success: false,
            error: {
              code: 'EVIDENCE_NOT_UPLOADED',
              message: 'Some files in this request are not waiting on this node. Upload them again, then retry.',
            },
          });
          return;
        }
        if (found.reduce((sum, f) => sum + f.sizeBytes, 0) > EVIDENCE_MAX_APPLICATION_BYTES) {
          res.status(413).json({
            success: false,
            error: { code: 'EVIDENCE_APPLICATION_TOO_LARGE', message: 'All files together can be at most 20 MB.' },
          });
          return;
        }
      }
      // Link the files, then queue the op. They live in two databases (files
      // never share the consensus database), so if queueing fails the files go
      // back to being drafts rather than sitting attached to nothing.
      if (op.evidenceHashes.length > 0) {
        attachDraftsToPanel(store, accountId, op.evidenceHashes, panelId, Math.floor(Date.now() / 1000), op.timestamp);
      }
      try {
        enqueuePanelOperation(db, op);
      } catch (err) {
        if (op.evidenceHashes.length > 0) detachFromPanel(store, accountId, panelId);
        throw err;
      }
      panelOpBroadcaster?.(op);
      res.json({
        success: true,
        data: { status: 'pending', panelId },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // POST /verification/panels/:id/withdraw - the applicant takes back their own
  // open request. Carries a signed panel_withdraw op (payload.op) that closes
  // the panel on every node at commit, so no score can count after it. The
  // evidence files this node holds for the panel are deleted when that block
  // applies here, not now: until then the panel is still open on chain and
  // miners may still be reviewing it.
  router.post('/panels/:id/withdraw', authMiddleware(db), (req, res, next) => {
    try {
      const accountId = req.accountId!;
      const panelId = req.params.id as string;
      const acct = getAccount(db, accountId);
      if (!acct) {
        res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Account not found' } });
        return;
      }
      const op = (req.body.payload?.op ?? req.body.op) as PanelOperation | undefined;
      if (!op || op.type !== 'panel_withdraw') {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_OP', message: 'payload.op must be a signed panel_withdraw operation' },
        });
        return;
      }
      if (op.accountId !== accountId) {
        res.status(403).json({
          success: false,
          error: { code: 'ACCOUNT_MISMATCH', message: 'op.accountId does not match the authenticated account' },
        });
        return;
      }
      if (op.panelId !== panelId) {
        res.status(400).json({ success: false, error: { code: 'PANEL_MISMATCH', message: 'op.panelId does not match the URL' } });
        return;
      }
      if (!verifyPanelOperation(op, acct.publicKey, chainDomain(db))) {
        res.status(401).json({
          success: false,
          error: { code: 'INVALID_OP_SIGNATURE', message: 'panel operation signature does not verify' },
        });
        return;
      }
      const problem = validatePanelOperationApplicable(db, op);
      if (problem) {
        res.status(400).json({ success: false, error: { code: 'OP_NOT_APPLICABLE', message: problem } });
        return;
      }
      if (refuseIfQueueFull(op, res)) return;
      enqueuePanelOperation(db, op);
      panelOpBroadcaster?.(op);
      res.json({
        success: true,
        // filesToDelete: how many files this node will delete once the
        // withdrawal is on chain.
        data: { status: 'pending', panelId, filesToDelete: listEvidenceForPanel(evidenceStoreFor(db), panelId).length },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // POST /verification/evidence - participant submits a piece of evidence
  // for their own account. Auth-protected. The evidence is stored against
  // the participant's account and any open panel can use it for review.
  // (This already exists at /miners/evidence with no auth — this version
  // adds proper auth and ties to the request signer.)
  router.post('/evidence', authMiddleware(db), validateBody(schemas.submitEvidence), (req, res, next) => {
    try {
      const accountId = req.accountId!;
      const { evidenceTypeId, evidenceHash } = req.body.payload || req.body;
      if (!evidenceTypeId || !evidenceHash) {
        res.status(400).json({ success: false, error: { code: 'INVALID_REQUEST', message: 'evidenceTypeId and evidenceHash required' } });
        return;
      }
      const evidence = submitEvidence(db, accountId, evidenceTypeId, evidenceHash);
      res.json({
        success: true,
        data: { evidence },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // GET /verification/accounts/:id/panels - list all panels for an account.
  // Public: any user can view the verification history of any account, since
  // it's a public ledger. Useful for clients showing "your past verifications"
  // and for challengers looking up someone's record.
  router.get('/accounts/:id/panels', (req, res, next) => {
    try {
      const panels = verificationStore(db).findPanelsByAccount(req.params.id as string);
      res.json({
        success: true,
        data: { panels },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // ── MINER-FACING ──────────────────────────────────────────────

  // GET /verification/miners/:accountId/assignments - panels a miner can act on.
  // Public, same rationale as before. Now that panel completion is chain-ordered,
  // FIFO assignment rows are no longer a consensus step: any active miner may
  // score any OPEN panel (except their own), and completion fires deterministically
  // when enough scores are in. So this returns every open panel not yet scored by
  // this miner (the pending queue) plus the panels this miner already scored (their
  // history). Deterministic FIFO assignment + conflict-of-interest as an enforced
  // on-chain check is a documented follow-up; the panel-op path keeps the same
  // PanelAssignment shape so the miner UI is unchanged.
  router.get('/miners/:accountId/assignments', (req, res, next) => {
    try {
      const accountId = req.params.accountId as string;
      const miner = getMinerByAccount(db, accountId);
      if (!miner) {
        res.json({
          success: true,
          data: { assignments: [], minerRegistered: false },
          meta: { timestamp: Math.floor(Date.now() / 1000) },
        });
        return;
      }
      const minerId = miner.id;
      // Under the proof-of-human rules the chain draws each review's miners:
      // a miner sees the reviews it holds a seat on (deadline: its seat's),
      // and its history. Before them, every open review.
      const rows = (humanRulesActive(db)
        ? db.prepare(
            `SELECT p.id as panel_id, p.account_id, p.status, p.created_at, p.completed_at,
                    p.median_score, s.deadline, s.seated_at, s.status AS seat_status,
                    EXISTS(SELECT 1 FROM panel_reviews r WHERE r.panel_id = p.id AND r.miner_id = ?) AS reviewed
             FROM review_seats s JOIN verification_panels p ON p.id = s.subject
             WHERE s.account_id = ? AND s.status IN ('seated', 'done', 'missed')
             ORDER BY p.created_at DESC`
          ).all(minerId, accountId)
        : db.prepare(
            `SELECT p.id as panel_id, p.account_id, p.status, p.created_at, p.completed_at,
                    p.median_score, p.deadline,
                    EXISTS(SELECT 1 FROM panel_reviews r WHERE r.panel_id = p.id AND r.miner_id = ?) AS reviewed
             FROM verification_panels p
             WHERE p.account_id != ?
               AND (p.status IN ('pending', 'in_progress')
                    OR EXISTS(SELECT 1 FROM panel_reviews r2 WHERE r2.panel_id = p.id AND r2.miner_id = ?))
             ORDER BY p.created_at DESC`
          ).all(minerId, accountId, minerId)) as Array<Record<string, unknown>>;

      res.json({
        success: true,
        data: {
          minerRegistered: true,
          assignments: rows.map((r) => ({
            panelId: r.panel_id,
            applicantAccountId: r.account_id,
            panelStatus: r.status,
            panelCreatedAt: r.created_at,
            panelCompletedAt: r.completed_at,
            medianScore: r.median_score,
            assignedAt: r.seated_at ?? r.created_at,
            deadline: r.deadline,
            myReviewSubmitted: (r.reviewed as number) === 1,
            missed: r.seat_status === 'missed',
          })),
        },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // GET /verification/panels/:id - public panel detail with the applicant's
  // submitted evidence and any reviews already in. Used by both the miner
  // (to review evidence before scoring) and the applicant (to see progress).
  // panel.evidenceHashes / panel.evidenceHost are the on-chain commitment; the
  // files themselves are fetched from that host with a signed request
  // (routes/evidence.ts) and checked against these hashes.
  router.get('/panels/:id', (req, res, next) => {
    try {
      const panel = verificationStore(db).findPanelById(req.params.id as string);
      if (!panel) {
        res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Panel not found' } });
        return;
      }

      const accountId = panel.accountId;
      const evidence = getEvidenceForAccount(db, accountId);
      const reviews = getPanelReviews(db, req.params.id as string);
      const liveScore = calculateScore(db, accountId);
      const assignedMiners = db.prepare(
        'SELECT miner_id, assigned_at, deadline, completed, missed FROM miner_verification_assignments WHERE panel_id = ?'
      ).all(req.params.id) as Array<Record<string, unknown>>;

      res.json({
        success: true,
        data: {
          panel,
          evidence,
          reviews,
          assignedMiners,
          // Live (non-binding) auto-scored breakdown for context. Final score
          // is the median of submitted reviews, set when the panel completes.
          liveScore,
        },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // POST /verification/panels/:id/score - miner submits their %Human score for
  // an open panel. The request carries a signed panel_score operation
  // (payload.op); the score rides the chain and applies deterministically at
  // commit on every node. When the applied scores reach the panel's snapshotted
  // target, completion computes the median and writes percentHuman inside the
  // same commit — identically on every node. So this route verifies + queues +
  // gossips the op and returns pending; the completion WS events fire from the
  // commit path, not here.
  router.post('/panels/:id/score', authMiddleware(db), minerAuthMiddleware(db), (req, res, next) => {
    try {
      const accountId = req.accountId!;
      const panelId = req.params.id as string;
      const acct = getAccount(db, accountId);
      if (!acct) {
        res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Account not found' } });
        return;
      }

      const op = (req.body.payload?.op ?? req.body.op) as PanelOperation | undefined;
      if (!op || op.type !== 'panel_score') {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_OP', message: 'payload.op must be a signed panel_score operation' },
        });
        return;
      }
      if (op.accountId !== accountId) {
        res.status(403).json({
          success: false,
          error: { code: 'ACCOUNT_MISMATCH', message: 'op.accountId does not match the authenticated account' },
        });
        return;
      }
      if (op.panelId !== panelId) {
        res.status(400).json({
          success: false,
          error: { code: 'PANEL_MISMATCH', message: 'op.panelId does not match the URL' },
        });
        return;
      }
      if (!verifyPanelOperation(op, acct.publicKey, chainDomain(db))) {
        res.status(401).json({
          success: false,
          error: { code: 'INVALID_OP_SIGNATURE', message: 'panel operation signature does not verify' },
        });
        return;
      }
      const problem = validatePanelOperationApplicable(db, op);
      if (problem) {
        res.status(400).json({ success: false, error: { code: 'OP_NOT_APPLICABLE', message: problem } });
        return;
      }
      if (refuseIfQueueFull(op, res)) return;
      enqueuePanelOperation(db, op);
      panelOpBroadcaster?.(op);
      res.json({
        success: true,
        data: { status: 'pending', reviewId: deriveReviewId(op, chainDomain(db)) },
        meta: { timestamp: Math.floor(Date.now() / 1000) },
      });
    } catch (e) { next(e); }
  });

  // ── LIVE CALL INTRODUCTION ────────────────────────────────────
  //
  // A live call is one way a miner can judge a person. The platform does not
  // host or schedule it: a miner sets up the call on their own tool and sends
  // the applicant a note with the link. Node-local, like vouch requests; it
  // moves no points or score (the miner still scores through the panel).

  // POST /verification/panels/:id/call-messages - a miner sends the applicant
  // of an open panel a note, usually a meeting link.
  router.post(
    '/panels/:id/call-messages',
    authMiddleware(db),
    minerAuthMiddleware(db),
    validateBody(schemas.sendCallMessage),
    (req, res, next) => {
      try {
        const fromId = req.accountId!;
        const panel = verificationStore(db).findPanelById(req.params.id as string);
        if (!panel) {
          res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Panel not found' } });
          return;
        }
        if (panel.status === 'complete') {
          res.status(400).json({
            success: false,
            error: { code: 'PANEL_COMPLETE', message: 'This review is finished, so there is no call to set up' },
          });
          return;
        }
        if (panel.accountId === fromId) {
          res.status(403).json({
            success: false,
            error: { code: 'OWN_PANEL', message: 'You cannot message your own review' },
          });
          return;
        }
        const message = {
          id: uuid(),
          panelId: panel.id,
          fromId,
          toId: panel.accountId,
          text: (req.body.payload.text as string).trim(),
          createdAt: Math.floor(Date.now() / 1000),
        };
        verificationStore(db).insertCallMessage(message);
        eventBus.emit('verification:call-message', { accountId: panel.accountId, panelId: panel.id });
        res.json({ success: true, data: { message }, meta: { timestamp: message.createdAt } });
      } catch (e) { next(e); }
    },
  );

  // POST /verification/call-messages/mine - call messages the signed-in account
  // sent or received. A POST because reading needs the signed envelope: a
  // meeting link should reach only the two people on the call.
  router.post('/call-messages/mine', authMiddleware(db), (req, res, next) => {
    try {
      const messages = verificationStore(db).findCallMessagesForAccount(req.accountId!);
      res.json({ success: true, data: { messages }, meta: { timestamp: Math.floor(Date.now() / 1000) } });
    } catch (e) { next(e); }
  });

  return router;
}
