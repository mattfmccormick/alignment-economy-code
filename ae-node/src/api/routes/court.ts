// Court API: thin submitters of signed court operations, plus reads of the
// on-chain court tables.
//
// Nothing here changes a case. Every write is a court operation the person
// signed in their own app (court/court-operation.ts: bytes that name this
// network and its genesis block). The route checks it in full, exactly as a
// block would (court/admission.ts), queues it, and gossips it; it takes effect
// when a block carrying it commits, on every node at once. The response is
// "pending" with the ids the operation will produce.
//
//   POST /court/operations             any court operation
//   POST /court/challenges             court_file
//   POST /court/cases/:id/arguments    court_argue
//   POST /court/cases/:id/withdraw     court_withdraw
//   POST /court/cases/:id/demand-trial court_demand_trial
//   POST /court/cases/:id/appeal       court_appeal
//   POST /court/cases/:id/vote-commit  court_vote_commit
//   POST /court/cases/:id/vote-reveal  court_vote_reveal
//
// Body: the signed request envelope (authMiddleware) with payload.op. The
// operation's accountId must be the signed-in account.
//
// Reads: jurors are public; a juror's vote is shown only once revealed, and
// before that only whether they have voted.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { authMiddleware } from '../middleware/auth.js';
import {
  chainBinding,
  courtOperationShapeProblem,
  deriveArgumentId,
  deriveCaseId,
  type CourtOperation,
  type CourtOperationType,
} from '../../court/court-operation.js';
import { admitCourtOperation } from '../../court/admission.js';
import { getCourtCase, listCourtArguments, heldStakes, type CourtCaseRow } from '../../court/case-apply.js';
import { OPEN_CASE_STATUSES } from '../../court/freeze.js';
import { roundVotes, seatedJurors } from '../../court/votes.js';
import { challengeFloor, stakeFor } from '../../court/stakes.js';
import { getAccount } from '../../core/account.js';

export type CourtOpBroadcaster = (op: CourtOperation) => void;

function publicCase(c: CourtCaseRow): Record<string, unknown> {
  return {
    ...c,
    challengerStake: c.challengerStake.toString(),
    appealStake: c.appealStake.toString(),
  };
}

function caseDetail(db: DatabaseSync, c: CourtCaseRow): Record<string, unknown> {
  const jury: Array<Record<string, unknown>> = [];
  for (const round of [1, 2]) {
    const votes = new Map(roundVotes(db, c.id, round).map((v) => [v.jurorAccountId, v]));
    for (const j of seatedJurors(db, c.id, round)) {
      const v = votes.get(j.jurorAccountId);
      jury.push({
        round,
        seat: j.seat,
        jurorAccountId: j.jurorAccountId,
        minerId: j.minerId,
        stake: j.stake.toString(),
        seatedAt: j.seatedAt,
        committed: Boolean(v),
        revealed: Boolean(v?.vote),
        // The seal is public (it is on chain); it hides the vote, not the juror.
        commitment: v?.commitment ?? null,
        // Sealed until revealed: no node knows it before then.
        vote: v?.vote ?? null,
      });
    }
  }
  const duty = db
    .prepare('SELECT round, juror_account_id, no_show, matched_final, paid FROM court_juror_duty WHERE case_id = ? ORDER BY round, juror_account_id')
    .all(c.id);
  // What the challenger would stake to appeal right now (their stake share of
  // today's savings, never below the minimum), so the button can say it. Null
  // when there is nothing for the challenger to appeal or they cannot cover it.
  let challengerAppealStake: string | null = null;
  if (c.status === 'verdict_pending' && c.round === 1 && c.firstVerdict === 'innocent') {
    const earned = getAccount(db, c.challengerId)?.earnedBalance ?? 0n;
    challengerAppealStake = stakeFor(earned, c.challengerStakePercent, challengeFloor(db))?.toString() ?? null;
  }
  return {
    case: { ...publicCase(c), challengerAppealStake },
    arguments: listCourtArguments(db, c.id),
    jury,
    heldVoucherStakes: heldStakes(db, c.id).map((h) => ({ vouchId: h.vouchId, accountId: h.accountId, amount: h.amount.toString() })),
    jurorResults: duty,
  };
}

const OPEN_LIST = OPEN_CASE_STATUSES.map((s) => `'${s}'`).join(', ');

/** Which cases GET /court/cases lists. */
const CASE_LIST_STATUSES = ['all', 'open', 'closed'] as const;
type CaseListStatus = (typeof CASE_LIST_STATUSES)[number];
/** Most cases in one answer. Also the default, which is what a plain GET always returned. */
const MAX_CASES_PER_PAGE = 200;

export function courtRoutes(db: DatabaseSync, broadcast?: CourtOpBroadcaster): Router {
  const router = Router();

  const submit =
    (expected: CourtOperationType | null) =>
    (req: Request, res: Response, next: NextFunction): void => {
      try {
        const op = (req.body?.payload?.op ?? req.body?.op) as CourtOperation | undefined;
        const shape = courtOperationShapeProblem(op);
        if (!op || shape) {
          res.status(400).json({ success: false, error: { code: 'INVALID_OP', message: shape ?? 'payload.op is required' } });
          return;
        }
        if (expected && op.type !== expected) {
          res.status(400).json({ success: false, error: { code: 'INVALID_OP', message: `this route takes a ${expected} operation` } });
          return;
        }
        const routeCase = req.params.id as string | undefined;
        if (routeCase && 'caseId' in op && op.caseId !== routeCase) {
          res.status(400).json({ success: false, error: { code: 'INVALID_OP', message: 'op.caseId does not match the case in the address' } });
          return;
        }
        if (op.accountId !== req.accountId) {
          res.status(403).json({ success: false, error: { code: 'ACCOUNT_MISMATCH', message: 'op.accountId does not match the signed-in account' } });
          return;
        }
        const result = admitCourtOperation(db, op);
        if (!result.ok) {
          const status = result.code === 'QUEUE' ? 429 : 400;
          res.status(status).json({ success: false, error: { code: result.code === 'NOT_APPLICABLE' ? 'OP_NOT_APPLICABLE' : result.code, message: result.error } });
          return;
        }
        broadcast?.(op);
        const binding = chainBinding(db);
        res.json({
          success: true,
          data: {
            status: 'pending',
            type: op.type,
            ...(op.type === 'court_file' ? { caseId: deriveCaseId(op, binding) } : { caseId: op.caseId }),
            ...(op.type === 'court_file' || op.type === 'court_argue' ? { argumentId: deriveArgumentId(op, binding) } : {}),
          },
        });
      } catch (e) {
        next(e);
      }
    };

  router.post('/operations', authMiddleware(db), submit(null));
  router.post('/challenges', authMiddleware(db), submit('court_file'));
  router.post('/cases/:id/arguments', authMiddleware(db), submit('court_argue'));
  router.post('/cases/:id/withdraw', authMiddleware(db), submit('court_withdraw'));
  router.post('/cases/:id/demand-trial', authMiddleware(db), submit('court_demand_trial'));
  router.post('/cases/:id/appeal', authMiddleware(db), submit('court_appeal'));
  router.post('/cases/:id/vote-commit', authMiddleware(db), submit('court_vote_commit'));
  router.post('/cases/:id/vote-reveal', authMiddleware(db), submit('court_vote_reveal'));

  // GET /court/cases: every case on the network, a page at a time. Courts
  // are public: anyone can read the cases, the arguments and (once revealed)
  // the votes.
  //   status  all (default: open ones first, then newest) | open | closed (newest first)
  //   page    1 and up (default 1)
  //   limit   1 to 200 (default 200, so a plain GET answers as it always did)
  // data is the list of cases; meta has the total for this status, the page,
  // the limit, and how many cases there are of each status (for filter buttons).
  router.get('/cases', (req, res, next) => {
    try {
      const bad = (message: string) => {
        res.status(400).json({ success: false, error: { code: 'INVALID_QUERY', message } });
      };
      const rawStatus = req.query.status;
      if (rawStatus !== undefined && rawStatus !== '' && (typeof rawStatus !== 'string' || !CASE_LIST_STATUSES.includes(rawStatus as CaseListStatus))) {
        bad(`status must be one of: ${CASE_LIST_STATUSES.join(', ')}`);
        return;
      }
      const status = (typeof rawStatus === 'string' && rawStatus !== '' ? rawStatus : 'all') as CaseListStatus;
      const whole = (name: string, min: number, max: number, fallback: number): number | null => {
        const raw = req.query[name];
        if (raw === undefined || raw === '') return fallback;
        const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(n) || n < min || n > max) {
          bad(`${name} must be a whole number from ${min} to ${max}`);
          return null;
        }
        return n;
      };
      const page = whole('page', 1, 1_000_000, 1);
      if (page === null) return;
      const limit = whole('limit', 1, MAX_CASES_PER_PAGE, MAX_CASES_PER_PAGE);
      if (limit === null) return;

      const where = status === 'open' ? `WHERE status IN (${OPEN_LIST})` : status === 'closed' ? `WHERE status NOT IN (${OPEN_LIST})` : '';
      const order = status === 'all' ? `CASE WHEN status IN (${OPEN_LIST}) THEN 0 ELSE 1 END, filed_height DESC, id` : 'filed_height DESC, id';
      const rows = db
        .prepare(`SELECT id FROM court_cases ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
        .all(limit, (page - 1) * limit) as Array<{ id: string }>;
      const counted = db
        .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN status IN (${OPEN_LIST}) THEN 1 ELSE 0 END), 0) AS open FROM court_cases`)
        .get() as { n: number; open: number };
      const counts = { all: Number(counted.n), open: Number(counted.open), closed: Number(counted.n) - Number(counted.open) };
      res.json({
        success: true,
        data: rows.map((r) => publicCase(getCourtCase(db, r.id)!)),
        meta: { total: counts[status], page, limit, counts },
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/cases/:id', (req, res, next) => {
    try {
      const c = getCourtCase(db, req.params.id);
      if (!c) {
        res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Case not found' } });
        return;
      }
      res.json({ success: true, data: caseDetail(db, c) });
    } catch (e) {
      next(e);
    }
  });

  // GET /court/jury-duty/:accountId: seats this account holds on open cases.
  router.get('/jury-duty/:accountId', (req, res, next) => {
    try {
      const rows = db
        .prepare(
          `SELECT j.case_id, j.round, j.stake, j.seat FROM court_jurors j JOIN court_cases c ON c.id = j.case_id
            WHERE j.juror_account_id = ? AND c.status IN (${OPEN_LIST}) AND c.round = j.round
            ORDER BY c.filed_height, c.id`,
        )
        .all(req.params.accountId) as Array<{ case_id: string; round: number; stake: string; seat: number }>;
      const data = rows.map((r) => {
        const c = getCourtCase(db, r.case_id)!;
        const mine = roundVotes(db, r.case_id, r.round).find((v) => v.jurorAccountId === req.params.accountId);
        return {
          caseId: r.case_id,
          round: r.round,
          seat: r.seat,
          stake: r.stake,
          status: c.status,
          caseType: c.type,
          defendantId: c.defendantId,
          commitDeadline: c.commitDeadline,
          revealDeadline: c.revealDeadline,
          committed: Boolean(mine),
          revealed: Boolean(mine?.vote),
        };
      });
      res.json({ success: true, data });
    } catch (e) {
      next(e);
    }
  });

  // GET /court/my-cases/:accountId: cases this account is a party to.
  router.get('/my-cases/:accountId', (req, res, next) => {
    try {
      const rows = db
        .prepare(
          `SELECT c.id, p.role FROM court_case_parties p JOIN court_cases c ON c.id = p.case_id
            WHERE p.account_id = ? ORDER BY c.filed_height DESC, c.id`,
        )
        .all(req.params.accountId) as Array<{ id: string; role: string }>;
      res.json({ success: true, data: rows.map((r) => ({ role: r.role, ...publicCase(getCourtCase(db, r.id)!) })) });
    } catch (e) {
      next(e);
    }
  });

  return router;
}
