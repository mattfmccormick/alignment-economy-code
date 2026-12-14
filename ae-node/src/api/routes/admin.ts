import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { runDayCycle, getCycleState } from '../../core/day-cycle.js';
import { countActiveParticipants } from '../../core/account.js';
import { getLatestBlock } from '../../core/block.js';
import { SqliteValidatorSet } from '../../core/consensus/SqliteValidatorSet.js';
import { eventBus } from '../websocket.js';

// Admin endpoints are gated by a shared secret set at startup. The secret is
// only set when AE_ADMIN_SECRET is provided in the environment, otherwise the
// admin routes are not exposed at all. This keeps the production binary safe
// from accidentally-exposed test endpoints (the previous implementation had
// no auth and would let any client jump the network forward arbitrary days).
const ADMIN_SECRET = process.env.AE_ADMIN_SECRET ?? '';

function checkAdminAuth(req: { headers: Record<string, unknown> }, res: { status: (n: number) => { json: (b: unknown) => void } }): boolean {
  if (!ADMIN_SECRET) {
    res.status(403).json({
      success: false,
      error: { code: 'ADMIN_DISABLED', message: 'Admin endpoints are disabled. Start the node with AE_ADMIN_SECRET set to enable.' },
    });
    return false;
  }
  const provided = (req.headers['x-admin-secret'] || '') as string;
  // Constant-time comparison via length + character-by-character XOR.
  if (provided.length !== ADMIN_SECRET.length) {
    res.status(401).json({ success: false, error: { code: 'ADMIN_AUTH_FAILED', message: 'Invalid admin secret' } });
    return false;
  }
  let diff = 0;
  for (let i = 0; i < ADMIN_SECRET.length; i++) {
    diff |= provided.charCodeAt(i) ^ ADMIN_SECRET.charCodeAt(i);
  }
  if (diff !== 0) {
    res.status(401).json({ success: false, error: { code: 'ADMIN_AUTH_FAILED', message: 'Invalid admin secret' } });
    return false;
  }
  return true;
}

export interface AdminRouteOptions {
  /** The account this computer is enrolled for right now (null or unset: none). */
  localAccountId?: () => string | null;
  /** How many P2P peers this node has right now. Unset: none (a hand-built app). */
  getPeerCount?: () => number;
}

/**
 * Why a hand-run write to consensus tables must not happen here, or null.
 *
 * A day cycle run by hand (or any other write outside a block) changes this
 * node's state and nobody else's. The next block's state fingerprint then
 * differs from what the other nodes hold, and the node stops (fail-stop), or
 * on a one-validator chain an observer replaying the chain later stops. Only a
 * private chain where this node is the one validator and nobody is connected
 * can take it.
 */
function soloOnlyProblem(db: DatabaseSync, opts: AdminRouteOptions): string | null {
  const active = new SqliteValidatorSet(db).listActive();
  const onlyValidator = active.length === 1 && active[0].accountId === (opts.localAccountId?.() ?? null);
  if (!onlyValidator) {
    return (
      'This works only on a private chain where this node is the one and only validator. On this chain the day ' +
      'changes when a block crosses 08:59 UTC, on every node at once; a day run by hand would change this node ' +
      'alone, its state would no longer match the others, and it would stop.'
    );
  }
  const peers = opts.getPeerCount?.() ?? 0;
  if (peers > 0) {
    return (
      `This node is connected to ${peers} other node${peers === 1 ? '' : 's'}. A day run by hand would change ` +
      'this node alone and the others would stop following it. Disconnect them (or let the day change on its own ' +
      'at 08:59 UTC) and try again.'
    );
  }
  return null;
}

export function adminRoutes(db: DatabaseSync, opts: AdminRouteOptions = {}) {
  const router = Router();

  // POST /admin/advance-day - manually trigger a day cycle (testing only).
  // Requires the X-Admin-Secret header to match AE_ADMIN_SECRET. Without the
  // env var set, the endpoint is closed. Even then it runs only on a private
  // one-validator chain with no peers (soloOnlyProblem): the cycle it runs is
  // outside any block, on this computer's clock.
  router.post('/advance-day', (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const problem = soloOnlyProblem(db, opts);
    if (problem) {
      res.status(409).json({ success: false, error: { code: 'SOLO_CHAIN_ONLY', message: problem } });
      return;
    }
    try {
      const before = getCycleState(db);
      const rebaseEvent = runDayCycle(db);
      const after = getCycleState(db);
      const participants = countActiveParticipants(db);
      const latest = getLatestBlock(db);

      // Notify WebSocket clients
      if (rebaseEvent) {
        eventBus.emit('rebase:complete', rebaseEvent);
      }
      eventBus.emit('network:day-change', { day: after.currentDay });

      res.json({
        success: true,
        previousDay: before.currentDay,
        currentDay: after.currentDay,
        participants,
        blockHeight: latest?.number ?? 0,
        rebase: rebaseEvent
          ? {
              multiplier: rebaseEvent.rebaseMultiplier,
              participantCount: rebaseEvent.participantCount,
            }
          : null,
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // GET /admin/state - read-only view of the cycle clock and chain head.
  // Public: same data is observable by any node that follows blocks.
  router.get('/state', (_req, res) => {
    const state = getCycleState(db);
    const participants = countActiveParticipants(db);
    const latest = getLatestBlock(db);
    res.json({
      currentDay: state.currentDay,
      cyclePhase: state.cyclePhase,
      participants,
      blockHeight: latest?.number ?? 0,
    });
  });

  return router;
}
