export interface EvidenceType {
  id: string;
  name: string;
  tier: 'A' | 'B' | 'C';
  scoreValue: number;
  maxPerAccount: number | null;
  maxScorePerWindow?: number;
  windowDays?: number;
  minStakePercent?: number;
  requires?: string;
  description: string;
}

export interface VerificationPolicy {
  version: number;
  evidenceTypes: EvidenceType[];
  tierCaps: { A: number; B: number; C: number | null };
  totalCap: number;
  decay: {
    monthlyRate: number;
    humanTagCredit: number;
    maxOffsetPerWindow: number;
    windowDays: number;
  };
}

export interface Evidence {
  id: string;
  accountId: string;
  evidenceTypeId: string;
  evidenceHash: string;
  submittedAt: number;
  reviewedBy: string | null;
}

export interface VerificationPanel {
  id: string;
  accountId: string;
  /**
   * pending and in_progress are open. complete has a median. withdrawn: the
   * applicant took the request back. expired: the deadline passed first.
   * refused: the scores came in, but one of its files had already verified
   * another account (a completed review scored above zero), so it closed
   * without changing percentHuman. Its median is kept for the record.
   */
  status: 'pending' | 'in_progress' | 'complete' | 'withdrawn' | 'expired' | 'refused';
  createdAt: number;
  completedAt: number | null;
  medianScore: number | null;
  /** Block-timestamp deadline; no score counts after it. Null on old rows. */
  deadline: number | null;
  /** sha256 of each evidence file the applicant committed to (may be empty). */
  evidenceHashes: string[];
  /** Public API base URL of the node holding those files, or null when none. */
  evidenceHost: string | null;
}

export interface PanelReview {
  id: string;
  panelId: string;
  minerId: string;
  score: number;
  evidenceHashOfReview: string;
  submittedAt: number;
}

export interface Vouch {
  id: string;
  voucherId: string;
  vouchedId: string;
  stakeAmount: bigint;
  stakedPercentage: number;
  isActive: boolean;
  createdAt: number;
  withdrawnAt: number | null;
}

export interface VouchRequest {
  id: string;
  fromId: string;
  toId: string;
  status: 'pending' | 'accepted' | 'declined';
  message: string;
  createdAt: number;
  respondedAt: number | null;
}

/**
 * A note a miner sends an applicant about a live verification call, usually a
 * meeting link the miner set up on their own call tool. The platform only
 * introduces the two people; the call itself happens off platform.
 */
export interface PanelCallMessage {
  id: string;
  panelId: string;
  fromId: string;
  toId: string;
  text: string;
  createdAt: number;
}

export interface ScoreBreakdown {
  totalScore: number;
  breakdown: { tierA: number; tierB: number; tierC: number };
  evidenceDetails: Array<{ typeId: string; value: number }>;
  decayApplied: boolean;
  nextDecayDate: number | null;
}
