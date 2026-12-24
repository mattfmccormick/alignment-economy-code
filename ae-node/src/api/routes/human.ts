// Proof of human (rules 2026-12-23.1, docs/proof-of-human-plan.md).
//
//   GET  /human/status                 whether the rules hold yet, since when, and their settings
//   GET  /human/accounts/:id           an account's pause, flags, renew-by date, and as a miner its
//                                      seats, test-case record and lottery tickets
//   GET  /human/flags                  flags, newest first (?status=open|passed|failed|cleared|withdrawn, ?account=)
//   GET  /human/flags/:id              one flag, with its checks, seats and meetings
//   GET  /human/checks/:subject        one check (a review's or a pair check's id): seats, answers, meetings
//   GET  /human/canaries               test cases, sealed and opened
//   POST /human/operations             a signed operation ({ op }); counts once a block carries it
//   GET  /insights/leak                two-key proofs per month (mounted by server.ts)
//
// Public, because the chain is: every flag, seat and meeting is in blocks
// anyone can read. The POST needs no envelope: the operation carries its
// signatures and nothing else in the request counts.

import { Router, type RequestHandler } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../../core/account.js';
import { getNumberParam } from '../../config/params.js';
import { getMinerByAccount } from '../../mining/registration.js';
import { admitHumanOperation, pendingHumanOperations } from '../../human/queue.js';
import type { HumanOperation } from '../../human/operations.js';
import { humanRulesActive, humanRulesSince } from '../../human/rules.js';
import { flagDeposit, getFlag, listFlags, nextCheckAt, nextReviewAt, pausingFlag, type FlagRow, type FlagStatus } from '../../human/flags.js';
import { getDraw, openSeatsFor, seatsOf } from '../../human/seats.js';
import { checkPeople } from '../../human/meetings.js';
import { holdStart, nextFadeAt, renewBy } from '../../human/fade.js';
import { canaryMakers, canaryRecord } from '../../human/canary.js';
import { lotteryTickets } from '../../human/rewards.js';
import { leakReport } from '../../human/same-owner.js';

export interface HumanHost {
  /** Gossip an operation this node checked and queued. */
  broadcast: (op: HumanOperation) => void;
}

const FLAG_STATUSES: readonly FlagStatus[] = ['open', 'passed', 'failed', 'cleared', 'withdrawn'];
const ID = /^[0-9a-f]{40}$/;

function flagJson(db: DatabaseSync, f: FlagRow) {
  return { ...f, deposit: f.deposit.toString(), paidToTarget: f.paidToTarget.toString(), paidToOther: f.paidToOther.toString(), nextCheckAt: nextCheckAt(db, f) };
}

function meetingsOf(db: DatabaseSync, subject: string) {
  return db.prepare('SELECT id, subject, miner_account_id AS minerAccountId, person_id AS personId, met_at AS metAt, height FROM meetings WHERE subject = ? ORDER BY height, id').all(subject);
}

function checkJson(db: DatabaseSync, subject: string) {
  const draw = getDraw(db, subject);
  if (!draw) return null;
  return { draw, people: checkPeople(db, subject), seats: seatsOf(db, subject), meetings: meetingsOf(db, subject) };
}

export function humanRoutes(db: DatabaseSync, host?: HumanHost): Router {
  const router = Router();
  const meta = () => ({ timestamp: Math.floor(Date.now() / 1000) });
  const notFound = (res: Parameters<RequestHandler>[1], what: string) =>
    res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `${what} not found` } });

  router.get('/status', (_req, res, next) => {
    try {
      res.json({
        success: true,
        data: {
          active: humanRulesActive(db),
          since: humanRulesSince(db),
          settings: {
            flagDeposit: flagDeposit(db).toString(),
            respondDays: getNumberParam(db, 'flag.respond_days'),
            retryWaitDays: getNumberParam(db, 'flag.retry_wait_days'),
            passMark: getNumberParam(db, 'flag.pass_mark'),
            pairCheckHours: getNumberParam(db, 'flag.pair_check_hours'),
            pairClearDays: getNumberParam(db, 'flag.pair_clear_days'),
            reviewSeatHours: getNumberParam(db, 'mining.verification_deadline_hours'),
            recheckSeatHours: getNumberParam(db, 'mining.recheck_deadline_hours'),
            holdDays: getNumberParam(db, 'decay.hold_days'),
            fadePointsPerMonth: getNumberParam(db, 'decay.monthly_decay_percent'),
            finderFeeShare: getNumberParam(db, 'mining.finder_fee_share'),
            ticketWindowDays: getNumberParam(db, 'mining.lottery_ticket_window_days'),
            ticketCapPerDay: getNumberParam(db, 'mining.lottery_ticket_cap_per_day'),
            canaryMakers: canaryMakers(db),
            canaryWindow: getNumberParam(db, 'canary.window'),
            tier2CanaryPassRate: getNumberParam(db, 'mining.tier2_canary_pass_rate'),
            leakBountyMinDays: getNumberParam(db, 'leak.bounty_min_days'),
          },
        },
        meta: meta(),
      });
    } catch (e) { next(e); }
  });

  router.get('/accounts/:id', (req, res, next) => {
    try {
      const id = req.params.id as string;
      const account = ID.test(id) ? getAccount(db, id) : null;
      if (!account) return void notFound(res, 'Account');
      const now = Math.floor(Date.now() / 1000);
      const miner = getMinerByAccount(db, id);
      const pause = pausingFlag(db, id);
      res.json({
        success: true,
        data: {
          accountId: id,
          paused: pause ? flagJson(db, pause) : null,
          flags: listFlags(db, { accountId: id }, 100).map((f) => flagJson(db, f)),
          holdStart: holdStart(db, id),
          renewBy: renewBy(db, id),
          nextFadeAt: nextFadeAt(db, id),
          nextReviewAt: nextReviewAt(db, id),
          miner: miner
            ? {
                minerId: miner.id,
                tier: miner.tier,
                seats: openSeatsFor(db, id, now),
                canaries: canaryRecord(db, id),
                lotteryTickets: lotteryTickets(db, id, now, Number.MAX_SAFE_INTEGER),
              }
            : null,
          pending: pendingHumanOperations(db).filter((op) => op.accountId === id).map((op) => ({ type: op.type, timestamp: op.timestamp })),
        },
        meta: meta(),
      });
    } catch (e) { next(e); }
  });

  router.get('/flags', (req, res, next) => {
    try {
      const status = typeof req.query.status === 'string' && (FLAG_STATUSES as readonly string[]).includes(req.query.status) ? (req.query.status as FlagStatus) : undefined;
      const accountId = typeof req.query.account === 'string' && ID.test(req.query.account) ? req.query.account : undefined;
      res.json({ success: true, data: { flags: listFlags(db, { status, accountId }, 500).map((f) => flagJson(db, f)) }, meta: meta() });
    } catch (e) { next(e); }
  });

  router.get('/flags/:id', (req, res, next) => {
    try {
      const f = ID.test(req.params.id as string) ? getFlag(db, req.params.id as string) : null;
      if (!f) return void notFound(res, 'Flag');
      const subjects = (db.prepare('SELECT subject FROM review_draws WHERE flag_id = ? ORDER BY seed_height, subject').all(f.id) as Array<{ subject: string }>).map((r) => r.subject);
      res.json({ success: true, data: { flag: flagJson(db, f), checks: subjects.map((s) => checkJson(db, s)) }, meta: meta() });
    } catch (e) { next(e); }
  });

  router.get('/checks/:subject', (req, res, next) => {
    try {
      const subject = req.params.subject as string;
      const check = ID.test(subject) ? checkJson(db, subject) : null;
      if (!check) return void notFound(res, 'Check');
      res.json({ success: true, data: check, meta: meta() });
    } catch (e) { next(e); }
  });

  router.get('/canaries', (_req, res, next) => {
    try {
      const rows = db
        .prepare(
          `SELECT c.id, c.maker_id AS makerId, c.committed_at AS committedAt, c.status, c.kind, c.subject_id AS subjectId, c.other_id AS otherId,
                  c.revealed_at AS revealedAt, (SELECT COUNT(*) FROM canary_grades g WHERE g.canary_id = c.id) AS graded,
                  (SELECT COUNT(*) FROM canary_grades g WHERE g.canary_id = c.id AND g.passed = 1) AS passed
             FROM canaries c ORDER BY c.committed_height DESC, c.id LIMIT 500`,
        )
        .all();
      res.json({ success: true, data: { canaries: rows }, meta: meta() });
    } catch (e) { next(e); }
  });

  router.post('/operations', (req, res, next) => {
    try {
      const op = (req.body as { op?: unknown } | undefined)?.op;
      const result = admitHumanOperation(db, op, Math.floor(Date.now() / 1000));
      if (!result.ok) {
        res.status(400).json({ success: false, error: { code: 'HUMAN_OPERATION_REFUSED', message: result.error } });
        return;
      }
      if (result.fresh) host?.broadcast(op as HumanOperation);
      res.status(202).json({ success: true, data: { status: 'pending' }, meta: meta() });
    } catch (e) { next(e); }
  });

  return router;
}

/** GET /insights/leak: two-key proofs per month, by kind of evidence and by reviewer. */
export function leakRoute(db: DatabaseSync): RequestHandler {
  return (_req, res, next) => {
    try {
      res.json({ success: true, data: leakReport(db), meta: { timestamp: Math.floor(Date.now() / 1000) } });
    } catch (e) { next(e); }
  };
}
