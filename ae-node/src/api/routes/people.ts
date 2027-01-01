// The add chain's read API and its operation door (docs/add-chain-plan.md).
//
//   GET  /people/status                 settings, pots, today's counts
//   GET  /people/accounts/:id           who added it, up to the founder; who it added; its standing
//   GET  /people/accounts/:id/invites   invites it made
//   GET  /people/invites/:id            one invite (the joiner checks who adds them)
//   GET  /people/cases                  ?accountId= &status=
//   GET  /people/cases/:id              one case and the accounts it was put to
//   GET  /people/leads                  accounts that added many people lately
//   GET  /people/bounties               ?hunterId= &status=
//   GET  /people/drawings               the latest daily drawings
//   POST /people/operations             { op }: a signed add-chain operation
//
// Amounts are whole storage units (points x 10^8) as decimal strings.

import { Router, type Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { getAccount } from '../../core/account.js';
import { getNumberParam } from '../../config/params.js';
import { cycleStateStore } from '../../core/stores/SqliteCycleStateStore.js';
import { admitHumanOperation } from '../../human/queue.js';
import type { HumanOperation } from '../../human/operations.js';
import { addHistory, addStandingProblem, addsSince, chainUp, directAdds, establishedProblem, getAdd, type AddRow } from '../../people/adds.js';
import { caseSteps, getCase, listCases, owedOf, type CaseRow, type CaseStatus } from '../../people/cases.js';
import { getInvite, invitesOf, type InviteRow } from '../../people/invites.js';
import { dayBlocks, signedOn, ticketsOf } from '../../people/node-bonus.js';
import { listBounties, potBalance, type BountyRow } from '../../people/pots.js';
import { DAY_SEC } from '../../people/time.js';

export interface PeopleHost {
  /** Gossip an operation this node checked and queued. */
  broadcast: (op: HumanOperation) => void;
}

const ID = /^[0-9a-f]{40}$/;
const CASE_STATUSES: readonly CaseStatus[] = ['open', 'real', 'fake', 'withdrawn', 'void'];
const nowSec = () => Math.floor(Date.now() / 1000);
const meta = () => ({ timestamp: nowSec() });

function notFound(res: Response, what: string): void {
  res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `${what} not found` } });
}

function badId(res: Response, what: string): void {
  res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: `${what} must be 40 lowercase hex characters` } });
}

function brief(db: DatabaseSync, row: AddRow) {
  const a = getAccount(db, row.accountId);
  return {
    accountId: row.accountId,
    type: a?.type ?? null,
    createdAt: a?.createdAt ?? null,
    addedBy: row.addedBy,
    addedAt: row.addedAt,
    status: row.status,
    waitingUntil: row.waitingUntil,
    closedAt: row.closedAt,
    closeReason: row.closeReason,
  };
}

function caseJson(c: CaseRow) {
  return { ...c, deposit: c.deposit.toString(), penalty: c.penalty?.toString() ?? null, bounty: c.bounty?.toString() ?? null };
}

function inviteJson(i: InviteRow) {
  return { ...i };
}

function bountyJson(b: BountyRow) {
  return { ...b, amount: b.amount.toString(), paid: b.paid.toString(), released: b.released.toString() };
}

export function peopleRoutes(db: DatabaseSync, host?: PeopleHost): Router {
  const router = Router();

  router.get('/status', (_req, res, next) => {
    try {
      const day = cycleStateStore(db).getState().currentDay;
      const keys = [
        'people.finder_share', 'people.drawing_share', 'people.penalty_per_day', 'people.self_report_discount', 'people.bounty_points',
        'flag.deposit_points', 'people.established_days', 'people.readd_window_days', 'people.step_days', 'people.node_bonus_points',
        'people.node_bonus_uptime', 'people.ticket_window_days', 'people.invite_days', 'people.fast_adder_count',
      ];
      const settings = Object.fromEntries(keys.map((k) => [k, getNumberParam(db, k)]));
      const waiting = db.prepare("SELECT COUNT(*) AS c FROM bounties WHERE status = 'waiting'").get() as { c: number };
      const counts = db.prepare('SELECT status, COUNT(*) AS c FROM adds GROUP BY status').all() as Array<{ status: string; c: number }>;
      res.json({
        success: true,
        data: {
          day,
          blocksToday: dayBlocks(db, day),
          pots: { finder: potBalance(db, 'finder').toString(), miner: potBalance(db, 'miner').toString() },
          bountiesWaiting: Number(waiting.c),
          accounts: Object.fromEntries(counts.map((r) => [r.status, Number(r.c)])),
          settings,
        },
        meta: meta(),
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/accounts/:id', (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!ID.test(id)) return badId(res, 'account id');
      const add = getAdd(db, id);
      const account = getAccount(db, id);
      if (!add || !account) return notFound(res, 'account');
      const now = nowSec();
      const day = cycleStateStore(db).getState().currentDay;
      const blocks = dayBlocks(db, day);
      const fastWindow = now - 30 * DAY_SEC;
      res.json({
        success: true,
        data: {
          account: brief(db, add),
          founder: add.addedBy === null,
          waitingReason: add.waitingReason,
          // The nearest 50 above, and how many steps it is to the founder in all.
          up: chainUp(db, id, 51).slice(1).map((r) => brief(db, r)),
          depth: add.depth,
          founderId: add.founderId,
          added: directAdds(db, id).map((r) => brief(db, r)),
          history: addHistory(db, id),
          addsLast30Days: addsSince(db, id, fastWindow),
          owedDailyPoints: owedOf(db, id).toString(),
          canAct: addStandingProblem(db, id),
          established: establishedProblem(db, id, now),
          openCases: listCases(db, { accountId: id, status: 'open' }, 50).map(caseJson),
          today: { day, blocks, signed: signedOn(db, day, id) },
          tickets: ticketsOf(db, id, day),
        },
        meta: meta(),
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/accounts/:id/invites', (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!ID.test(id)) return badId(res, 'account id');
      res.json({ success: true, data: { invites: invitesOf(db, id).map(inviteJson) }, meta: meta() });
    } catch (e) {
      next(e);
    }
  });

  router.get('/invites/:id', (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!ID.test(id)) return badId(res, 'invite id');
      const inv = getInvite(db, id);
      if (!inv) return notFound(res, 'invite');
      res.json({ success: true, data: { invite: inviteJson(inv), inviterCanAdd: addStandingProblem(db, inv.inviterId) }, meta: meta() });
    } catch (e) {
      next(e);
    }
  });

  router.get('/cases', (req, res, next) => {
    try {
      const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : undefined;
      if (accountId !== undefined && !ID.test(accountId)) return badId(res, 'accountId');
      const status = typeof req.query.status === 'string' ? (req.query.status as CaseStatus) : undefined;
      if (status !== undefined && !CASE_STATUSES.includes(status)) {
        res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: `status must be one of ${CASE_STATUSES.join(', ')}` } });
        return;
      }
      res.json({ success: true, data: { cases: listCases(db, { accountId, status }).map(caseJson) }, meta: meta() });
    } catch (e) {
      next(e);
    }
  });

  router.get('/cases/:id', (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!ID.test(id)) return badId(res, 'case id');
      const c = getCase(db, id);
      if (!c) return notFound(res, 'case');
      res.json({ success: true, data: { case: caseJson(c), steps: caseSteps(db, id) }, meta: meta() });
    } catch (e) {
      next(e);
    }
  });

  router.get('/leads', (_req, res, next) => {
    try {
      const since = nowSec() - 30 * DAY_SEC;
      const over = getNumberParam(db, 'people.fast_adder_count');
      const rows = db
        .prepare(
          `SELECT added_by AS accountId, COUNT(*) AS adds FROM add_history
            WHERE added_by IS NOT NULL AND kind IN ('join', 'readd') AND at >= ?
            GROUP BY added_by HAVING COUNT(*) > ? ORDER BY COUNT(*) DESC, added_by LIMIT 200`,
        )
        .all(since, over) as Array<{ accountId: string; adds: number }>;
      res.json({ success: true, data: { over, leads: rows.map((r) => ({ accountId: r.accountId, adds: Number(r.adds) })) }, meta: meta() });
    } catch (e) {
      next(e);
    }
  });

  router.get('/bounties', (req, res, next) => {
    try {
      const hunterId = typeof req.query.hunterId === 'string' ? req.query.hunterId : undefined;
      if (hunterId !== undefined && !ID.test(hunterId)) return badId(res, 'hunterId');
      const status = typeof req.query.status === 'string' ? (req.query.status as BountyRow['status']) : undefined;
      res.json({ success: true, data: { bounties: listBounties(db, { hunterId, status }).map(bountyJson) }, meta: meta() });
    } catch (e) {
      next(e);
    }
  });

  router.get('/drawings', (_req, res, next) => {
    try {
      const rows = db.prepare('SELECT * FROM drawings ORDER BY day DESC LIMIT 60').all() as Array<Record<string, unknown>>;
      res.json({
        success: true,
        data: {
          drawings: rows.map((r) => ({
            day: Number(r.day),
            pot: String(r.pot),
            winnerId: r.winner_id === null ? null : String(r.winner_id),
            prize: String(r.prize),
            evenEach: String(r.even_each),
            evenCount: Number(r.even_count),
            tickets: Number(r.tickets),
            at: Number(r.at),
          })),
        },
        meta: meta(),
      });
    } catch (e) {
      next(e);
    }
  });

  router.post('/operations', (req, res, next) => {
    try {
      const op = (req.body as { op?: unknown } | undefined)?.op;
      const result = admitHumanOperation(db, op, nowSec());
      if (!result.ok) {
        res.status(400).json({ success: false, error: { code: 'OPERATION_REFUSED', message: result.error } });
        return;
      }
      if (result.fresh) host?.broadcast(op as HumanOperation);
      res.status(202).json({ success: true, data: { status: 'pending' }, meta: meta() });
    } catch (e) {
      next(e);
    }
  });

  return router;
}
