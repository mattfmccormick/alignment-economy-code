import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { getLatestBlock } from '../../core/block.js';
import { countActiveParticipants } from '../../core/account.js';
import { getCycleState } from '../../core/day-cycle.js';
import { getConnectedClients } from '../websocket.js';
import { CHAIN_RULES_VERSION, getNetworkId } from '../../core/network-id.js';
import {
  maxRegistrationsPerBlock,
  registrationPowBits,
  requiredRegistrationPowBits,
} from '../../core/account-registration.js';
import { getGenesisHash } from '../../core/chain-domain.js';
import { getSeat } from '../../core/consensus/seats.js';
import { chainProgress, type ChainActivity } from '../chain-progress.js';
import { chainRulesUpgrade, type UpgradeReadiness } from '../../core/rules-upgrade.js';

export interface NodeIdentitySummary {
  /** The account this computer is enrolled for right now, or null when it is for none. */
  accountId: () => string | null;
  /** Always 'bft' (the single-authority mode was removed in December 2026). */
  consensusMode: string;
  /** Target seconds between blocks, so peers can be checked for agreement. */
  blockIntervalMs: number;
  /**
   * Whether this validator can propose (core/consensus/BftBlockProducer.ts
   * proposingStatus): null before consensus starts and while the computer is
   * not voting.
   */
  proposing?: () => { canPropose: boolean; problem: string | null; stopped: boolean } | null;
  /** What the running node knows about its chain's progress (api/chain-progress.ts). */
  chainActivity?: () => ChainActivity;
  /** Whether the next block this node proposes would switch the chain to its rules (core/rules-upgrade.ts). */
  rules?: () => UpgradeReadiness;
}

function proposingFields(identity: NodeIdentitySummary | undefined): {
  canPropose: boolean | null;
  cannotProposeReason: string | null;
  consensusStoppedNoProposer: boolean | null;
} {
  const s = identity?.proposing?.() ?? null;
  return {
    canPropose: s ? s.canPropose : null,
    cannotProposeReason: s ? s.problem : null,
    consensusStoppedNoProposer: s ? s.stopped : null,
  };
}

export function healthRoutes(
  db: DatabaseSync,
  identity?: NodeIdentitySummary,
  getPeerCount?: () => number,
  /**
   * Checks an X-AE-Desktop-Token header against this launch's token. The
   * desktop app polls /health with its token at startup; a node left over
   * from an earlier launch answers 'mismatch', so the app never mistakes it
   * for the node it just started. Says only match or mismatch, never the token.
   */
  checkDesktopToken?: (presented: string | string[] | undefined) => boolean,
) {
  const router = Router();

  // Basic health check (for load balancers, Docker HEALTHCHECK)
  router.get('/health', (req, res) => {
    try {
      // Quick DB check
      db.prepare('SELECT 1').get();
      const presented = req.headers['x-ae-desktop-token'];
      const desktopToken =
        presented === undefined ? undefined : checkDesktopToken?.(presented) ? 'match' : 'mismatch';
      res.json({ status: 'ok', timestamp: Math.floor(Date.now() / 1000), ...(desktopToken ? { desktopToken } : {}) });
    } catch {
      res.status(503).json({ status: 'unhealthy', timestamp: Math.floor(Date.now() / 1000) });
    }
  });

  // Detailed status (for monitoring dashboards)
  router.get('/status', (_req, res) => {
    try {
      const latest = getLatestBlock(db);
      const cycleState = getCycleState(db);
      const participants = countActiveParticipants(db);
      const wsClients = getConnectedClients();
      const uptime = process.uptime();
      const mem = process.memoryUsage();
      const accountId = identity?.accountId() ?? null;

      res.json({
        status: 'ok',
        // Which network this node belongs to. Every signed request and
        // WebSocket subscribe folds this id into the signed bytes, so clients
        // read it here before signing. Public by design: it is a label that
        // keeps signatures from crossing networks, not a secret.
        networkId: getNetworkId(db),
        // This chain's genesis block hash. Every operation and account
        // registration is signed over the network id AND this hash
        // (core/chain-domain.ts), so a signature made for one chain is
        // worthless on another that shares its name. Public, like the id.
        genesisHash: getGenesisHash(db),
        // What a new account registration needs right now: the proof-of-work
        // difficulty (leading zero bits; the base, plus more in a busy hour)
        // and how many registrations fit in one block. Wallets read this
        // before computing the proof.
        accountRegistration: {
          powBits: requiredRegistrationPowBits(db),
          basePowBits: registrationPowBits(db),
          maxPerBlock: maxRegistrationsPerBlock(db),
        },
        node: {
          version: '0.1.0',
          uptime: Math.floor(uptime),
          pid: process.pid,
          accountId,
          consensusMode: identity?.consensusMode ?? null,
          blockIntervalMs: identity?.blockIntervalMs ?? null,
          // Is this computer voting on blocks right now? (GET /node/seat says more.)
          isActiveValidator: accountId !== null && getSeat(db, accountId)?.voting === true,
          // Whether this validator can prove, and so propose, blocks: false when
          // its key file has no VRF key matching its seat. It still votes, but
          // every round that draws it fails after the others wait out a
          // propose timeout, so an operator should fix it (the reason says how).
          // stopped: it found itself the only active validator without a key and
          // stopped consensus. All null where the check does not apply.
          ...proposingFields(identity),
        },
        // Which rules this node runs, which the chain has switched to, and
        // whether the switch is waiting for computers that still need the
        // update (core/rules-upgrade.ts): state done, open, waiting or blocked.
        rules: {
          software: CHAIN_RULES_VERSION,
          chain: chainRulesUpgrade(db),
          upgrade: identity?.rules?.() ?? null,
        },
        chain: {
          blockHeight: latest?.number ?? 0,
          latestBlockHash: latest?.hash ?? null,
          latestBlockTime: latest?.timestamp ?? null,
          // Whether blocks are being made, and if not, why (chain-progress.ts).
          ...chainProgress(latest, identity?.chainActivity?.() ?? null, identity?.blockIntervalMs),
        },
        cycle: {
          currentDay: cycleState.currentDay,
          phase: cycleState.cyclePhase,
        },
        network: {
          participants,
          wsClients,
          peers: getPeerCount ? getPeerCount() : null,
        },
        memory: {
          heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
          heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
          rssMb: Math.round(mem.rss / 1024 / 1024),
        },
        timestamp: Math.floor(Date.now() / 1000),
      });
    } catch (err) {
      res.status(500).json({ status: 'error', error: String(err) });
    }
  });

  // Prometheus-style metrics (text/plain)
  router.get('/metrics', (_req, res) => {
    try {
      const proposing = identity?.proposing?.() ?? null;
      const latest = getLatestBlock(db);
      const cycleState = getCycleState(db);
      const participants = countActiveParticipants(db);
      const wsClients = getConnectedClients();
      const mem = process.memoryUsage();
      const progress = chainProgress(latest, identity?.chainActivity?.() ?? null, identity?.blockIntervalMs);

      const lines = [
        '# HELP ae_block_height Current block height',
        '# TYPE ae_block_height gauge',
        `ae_block_height ${latest?.number ?? 0}`,
        '# HELP ae_seconds_since_block Seconds since the last block, -1 before the first',
        '# TYPE ae_seconds_since_block gauge',
        `ae_seconds_since_block ${progress.secondsSinceBlock ?? -1}`,
        '# HELP ae_chain_paused 1 when no block has been made for a while or this node stopped following, 0 when not',
        '# TYPE ae_chain_paused gauge',
        `ae_chain_paused ${['paused', 'cut-off', 'halted'].includes(progress.state) ? 1 : 0}`,
        '# HELP ae_current_day Current day in the cycle',
        '# TYPE ae_current_day gauge',
        `ae_current_day ${cycleState.currentDay}`,
        '# HELP ae_participants_total Total active participants',
        '# TYPE ae_participants_total gauge',
        `ae_participants_total ${participants}`,
        '# HELP ae_ws_clients Connected WebSocket clients',
        '# TYPE ae_ws_clients gauge',
        `ae_ws_clients ${wsClients}`,
        '# HELP ae_p2p_peers Connected P2P peers',
        '# TYPE ae_p2p_peers gauge',
        `ae_p2p_peers ${getPeerCount ? getPeerCount() : 0}`,
        '# HELP ae_uptime_seconds Node uptime in seconds',
        '# TYPE ae_uptime_seconds gauge',
        `ae_uptime_seconds ${Math.floor(process.uptime())}`,
        '# HELP ae_memory_heap_bytes Heap memory used',
        '# TYPE ae_memory_heap_bytes gauge',
        `ae_memory_heap_bytes ${mem.heapUsed}`,
        ...(proposing
          ? [
              '# HELP ae_can_propose 1 when this validator can prove the blocks it proposes, 0 when not',
              '# TYPE ae_can_propose gauge',
              `ae_can_propose ${proposing.canPropose ? 1 : 0}`,
            ]
          : []),
        '',
      ];

      res.setHeader('Content-Type', 'text/plain; version=0.0.4');
      res.send(lines.join('\n'));
    } catch {
      res.status(500).send('# error collecting metrics\n');
    }
  });

  return router;
}
