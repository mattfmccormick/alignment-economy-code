// Repository interface for verification storage.
//
// Tables behind this interface:
//   - verification_panels   (proof-of-human review sessions)
//   - panel_reviews         (one row per miner score on a panel)
//   - verification_evidence (submitted evidence, e.g. gov_id hashes)
//   - vouches               (peer stakes attesting to humanity)
//   - vouch_requests        (incoming/outgoing vouch invitations)
//   - panel_call_messages   (a miner's note to an applicant about a live call)
//
// Cross-table operations (locking voucher stake on the accounts table) live
// in business logic and use IAccountStore for those side effects.

import type { Evidence, PanelCallMessage, PanelReview, VerificationPanel, Vouch, VouchRequest } from '../../verification/types.js';

export interface PanelInsert {
  id: string;
  accountId: string;
  createdAt: number;
}

export interface ReviewInsert {
  id: string;
  panelId: string;
  minerId: string;
  score: number;
  evidenceHashOfReview: string;
  submittedAt: number;
}

export interface EvidenceInsert {
  id: string;
  accountId: string;
  evidenceTypeId: string;
  evidenceHash: string;
  submittedAt: number;
}

export interface VouchInsert {
  id: string;
  voucherId: string;
  vouchedId: string;
  stakeAmount: bigint;
  stakedPercentage: number;
  createdAt: number;
}

export interface VouchRequestInsert {
  id: string;
  fromId: string;
  toId: string;
  message: string;
  createdAt: number;
}

export interface IVerificationStore {
  // ── verification_panels ────────────────────────────────────────

  insertPanel(input: PanelInsert): void;

  findPanelById(panelId: string): VerificationPanel | null;

  /** Most recent panel for an account, or null. Used by clients to show "your last verification". */
  findLatestPanelForAccount(accountId: string): VerificationPanel | null;

  /** All panels for an account, newest first. */
  findPanelsByAccount(accountId: string): VerificationPanel[];

  /** Idempotent transition: only flip pending → in_progress if currently pending. */
  setPanelInProgressIfPending(panelId: string): void;

  /**
   * Mark a panel complete with the median miner score. A panel that completes
   * above zero also records its evidence hashes as used (see
   * findPanelAccountsByEvidenceHash).
   */
  completePanel(panelId: string, completedAt: number, medianScore: number): void;

  /**
   * Close a panel that reached its scores but used a file that already
   * verified another account: status 'refused', the median kept for the
   * record, its files NOT recorded as used, percentHuman untouched (the
   * caller does not write it).
   */
  refusePanel(panelId: string, closedAt: number, medianScore: number): void;

  /** Close an open panel the applicant withdrew. No-op when it is not open. */
  withdrawPanel(panelId: string, closedAt: number): void;

  /**
   * Mark every open panel whose deadline is before `nowSec` as expired.
   * `nowSec` is a block timestamp, so every node closes the same panels.
   * Returns the ids it closed, in id order.
   */
  expireOverduePanels(nowSec: number): string[];

  /**
   * Accounts other than `excludeAccountId` whose COMPLETED panel, with a score
   * above zero, committed to this evidence hash. Backs the duplicate-file
   * check: a file that already verified one person cannot verify another.
   * Open, withdrawn, expired and zero-score panels do not count, so nobody can
   * squat a stranger's files by naming their hashes in a request of their own.
   */
  findPanelAccountsByEvidenceHash(evidenceHash: string, excludeAccountId: string): string[];

  // ── panel_reviews ──────────────────────────────────────────────

  insertReview(input: ReviewInsert): void;

  findReviewsByPanel(panelId: string): PanelReview[];

  /** Just the scores, sorted asc. Used to compute the median. */
  findScoresByPanel(panelId: string): number[];

  // ── verification_evidence ──────────────────────────────────────

  insertEvidence(input: EvidenceInsert): void;

  findEvidenceByAccount(accountId: string): Evidence[];

  /**
   * Distinct account ids that have already submitted this exact evidence hash.
   * Backs the nullifier duplicate check: the same credential file (same hash)
   * must not verify more than one account.
   */
  findAccountIdsByEvidenceHash(evidenceHash: string): string[];

  // ── vouches ────────────────────────────────────────────────────

  insertVouch(input: VouchInsert): void;

  findActiveVouchById(vouchId: string): Vouch | null;

  /** Active vouches RECEIVED by an account (vouched_id = ?). */
  findActiveVouchesForAccount(accountId: string): Vouch[];

  /** Active vouches GIVEN by an account (voucher_id = ?). */
  findActiveVouchesGivenBy(accountId: string): Vouch[];

  /** Mark a vouch inactive (withdrawn or burned). */
  markVouchInactive(vouchId: string, withdrawnAt: number): void;

  /** All active vouches across all accounts (for daily rebalance). */
  findAllActiveVouches(): Vouch[];

  /** Update the stakeAmount for an active vouch (used by rebalanceVouchLocks). */
  updateVouchStakeAmount(vouchId: string, newAmount: bigint): void;

  // ── vouch_requests ─────────────────────────────────────────────

  insertVouchRequest(input: VouchRequestInsert): void;

  /** Single vouch request by id, or null if missing. Used by the auth check
   *  on PUT /miners/vouch-requests/:id to confirm the responder is the
   *  request's actual recipient. */
  findVouchRequestById(id: string): VouchRequest | null;

  /** Pending requests where this account is the recipient (someone is asking them to vouch). */
  findPendingIncomingRequests(accountId: string): VouchRequest[];

  /** Pending requests sent by this account (asking others to vouch for me). */
  findPendingOutgoingRequests(accountId: string): VouchRequest[];

  /** Update a request's status (accepted or declined). */
  setVouchRequestStatus(id: string, status: 'accepted' | 'declined', respondedAt: number): void;

  // ── panel_call_messages ────────────────────────────────────────

  insertCallMessage(message: PanelCallMessage): void;

  /** Call messages this account sent or received, newest first. */
  findCallMessagesForAccount(accountId: string): PanelCallMessage[];
}
