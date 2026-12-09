// Repository interface for mining storage.
//
// Tables behind this interface:
//   - miners                         (one row per active miner identity)
//   - miner_heartbeats               (append-only liveness pings)
//   - miner_verification_assignments (FIFO queue rows for verification panels)
//   - miner_jury_service             (audit trail for jury attendance + accuracy)
//   - miner_tier_changes             (audit trail for tier promotions/demotions)
//
// Cross-table operations (account balance changes, transaction logs, etc.)
// stay in mining business logic and use IAccountStore + recordLog as before.

import type { Miner } from '../../mining/types.js';

export interface MinerInsert {
  id: string;
  accountId: string;
  tier: 1 | 2;
  registeredAt: number;
  /**
   * True when this miner was admitted under the bootstrap exemption — below the
   * 50% percentHuman floor, because the network had too few miners to run a
   * verification panel yet. Recorded so the tier evaluator can tell a
   * deliberate exemption apart from a miner who once cleared the floor and has
   * since fallen below it. Those deserve opposite treatment.
   */
  bootstrapAdmitted?: boolean;
}

export interface AssignmentInsert {
  id: string;
  minerId: string;
  panelId: string;
  assignedAt: number;
  deadline: number;
}

export interface TierChangeInsert {
  id: string;
  minerId: string;
  fromTier: 1 | 2;
  toTier: 1 | 2;
  reason: string;
  timestamp: number;
}

export interface JuryServiceInsert {
  id: string;
  minerId: string;
  caseId: string;
  calledAt: number;
  voted: boolean;
  voteMatchedVerdict: boolean | null;
}

export interface IMiningStore {
  // ── miners ─────────────────────────────────────────────────────

  /** Total miners with is_active=1. Used for the bootstrap exemption. */
  countActiveMiners(): number;

  /** Look up a miner by id. */
  findMinerById(minerId: string): Miner | null;

  /** Look up the active miner record for a given account. */
  findMinerByAccountId(accountId: string): Miner | null;

  /** Active miners, optionally filtered by tier. */
  findActiveMiners(tier?: 1 | 2): Miner[];

  /**
   * The miner row for an account whether active or not. account_id is UNIQUE,
   * so there is at most one; a deactivated miner keeps its row for history.
   */
  findAnyMinerByAccountId(accountId: string): Miner | null;

  /** Persist a new miner. */
  insertMiner(input: MinerInsert): void;

  /**
   * Bring a deactivated miner back as an active tier-1 miner, keeping its id
   * (accuracy history and past assignments refer to it).
   */
  reactivateMiner(minerId: string, registeredAt: number, bootstrapAdmitted: boolean): void;

  /** Mark a miner inactive at the given timestamp. */
  deactivateMiner(minerId: string, deactivatedAt: number): void;

  /**
   * End a miner's bootstrap grace period. Called the first time they reach the
   * percentHuman floor under their own steam, so an exemption granted to get
   * the network started does not shield them forever.
   */
  clearBootstrapAdmitted(minerId: string): void;

  /** Update a miner's tier (promotion or demotion). */
  setMinerTier(minerId: string, newTier: 1 | 2): void;

  /** Append an audit row to miner_tier_changes. */
  recordTierChange(input: TierChangeInsert): void;

  // ── miner_heartbeats ───────────────────────────────────────────

  /** Append a heartbeat. */
  insertHeartbeat(minerId: string, blockHeight: number, timestamp: number): void;

  /** Count of heartbeats from this miner at or after the given timestamp. */
  countHeartbeatsSince(minerId: string, sinceTimestamp: number): number;

  /** The most recent heartbeat timestamp for a miner, or null if never seen. */
  lastHeartbeatAt(minerId: string): number | null;

  /** Delete heartbeats older than the cutoff. Used by the daily cleanup. */
  deleteHeartbeatsBefore(cutoffTimestamp: number): void;

  // ── miner_verification_assignments ─────────────────────────────

  /** Persist a new FIFO assignment for a miner on a panel. */
  insertAssignment(input: AssignmentInsert): void;

  /** Miner ids already assigned to this panel (for de-dup during selection). */
  findAssignmentMinerIds(panelId: string): string[];

  /**
   * Miner ids on this panel who have not missed their deadline — everyone who
   * has scored or still could.
   *
   * Deliberately distinct from findAssignmentMinerIds, which includes missed
   * assignments so selection does not hand a panel back to a miner who already
   * ignored it. This one drives the completion threshold: a miner who blew
   * their deadline has to stop counting toward the required score total, or the
   * panel can never complete and the applicant stays stranded.
   */
  findLiveAssignmentMinerIds(panelId: string): string[];

  /** Mark an assignment as completed (the miner submitted a score). */
  markAssignmentComplete(minerId: string, panelId: string): void;

  /** Mark an assignment as missed (deadline passed without a score). */
  markAssignmentMissed(minerId: string, panelId: string): void;

  /** Count of all assignments ever given to this miner. */
  countMinerAssignments(minerId: string): number;

  /** Count of completed (scored) assignments for this miner. */
  countMinerAssignmentsCompleted(minerId: string): number;

  /**
   * Completed assignments a court has NOT since contradicted.
   *
   * `applyAccuracyImpact` writes a verification back with `missed = 1` when the
   * court finds the account was not human after all, so this is the count that
   * survived scrutiny. Without it, verification accuracy was hardcoded to 100%
   * and no miner could ever be demoted for being wrong.
   */
  countMinerAssignmentsCorrect(minerId: string): number;

  // ── miner_jury_service ─────────────────────────────────────────

  /** Append a jury-service audit row. */
  recordJuryService(input: JuryServiceInsert): void;

  /** Total times this miner has been called for jury duty. */
  countJuryServices(minerId: string): number;

  /** Times the miner actually voted (attendance). */
  countJuryServicesVoted(minerId: string): number;

  /** Times the miner voted AND their vote matched the final verdict. */
  countJuryServicesCorrect(minerId: string): number;
}
