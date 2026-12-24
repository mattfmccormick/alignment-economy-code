// Verification-panel operations that ride a block.
//
// Why this exists
// ---------------
// Panel completion is the last writer of percentHuman that ran node-locally.
// A miner submitted a score to ONE node, that node recomputed the median and
// wrote the applicant's percentHuman, and no other node saw any of it. Two
// nodes could therefore hold different percentHuman for the same account, which
// is the determinism gap behind audit #4: a transaction's spend value is
// `amount * percentHuman / 100`, so if percentHuman forks, the value a spend
// moves forks with it, and a malicious node can hand a follower a block whose
// netAmount was computed against a percentHuman that follower never agreed to.
//
// Vouch withdraw (lower) and, once wired, decay are the other writers; both are
// already chain-driven. This module puts the raise path on the chain too, so
// percentHuman becomes a pure function of the applied blocks — the prerequisite
// for re-deriving spend value locally and rejecting a wire mismatch.
//
// It mirrors exactly what vouch-operation / miner-operation / validator-change
// already do: a signed operation, queued locally, gossiped so any proposer
// includes it, folded into the block hash, and applied deterministically at
// commit on every node.
//
// Evidence (December 2026)
// ------------------------
// Miners used to score a fingerprint and nothing else: there was no file to
// look at. Now panel_create commits to the evidence the applicant uploaded:
// the sha256 of each file and the public API base URL of the node holding them
// (verification/evidence-files.ts, evidence-host.ts). The files stay off chain
// on that node, which serves them only to the applicant and to miners allowed to
// score the panel while it is open. Both fields are signed by the applicant and
// shape-checked in the block lane (panelOperationShapeProblem), so a proposer
// cannot swap a file or park junk on chain.
//
// Lifecycle on chain: pending -> in_progress -> complete (median written), or
// withdrawn (panel_withdraw by the applicant), or expired (no score counts after
// the deadline; expireOverduePanels marks it at the first block past it). The
// host node deletes the files when it applies the block that closes the panel.
//
// Determinism
// -----------
// Three node-local inputs had to go:
//   - the panel id (was uuid(), now derived from the create op's signature)
//   - the review id and every timestamp (was Date.now(), now the block
//     timestamp)
//   - the completion THRESHOLD. Completion used to depend on node-local
//     FIFO assignment rows (which miners a node happened to assign, gated by
//     node-local heartbeat state and a module-level round-robin counter), so
//     the count that triggers "panel done, write the median" differed per node.
//     Now the target is snapshotted at panel creation from chain state
//     (`min(panel_size, active miner count)`, both consensus state once the
//     miner set is chain-ordered) and stored on the panel row, so every node
//     completes the panel at the same score, over the same review set, and
//     writes the same median.
//
// What is NOT here yet (documented, follow-up)
// --------------------------------------------
// If fewer than `target` miners submit before the deadline, the panel expires
// with no score; a short-staffed panel does not yet finish with whoever showed
// up. There is no per-panel miner assignment on chain either: any active miner
// other than the applicant may score an open panel, so "assigned" means exactly
// that. The FIFO conflict-of-interest filter remains a node-local hint; it no
// longer feeds the consensus threshold. (Heartbeat liveness is gone entirely.)

// Rules (December 2026 hardening)
// -------------------------------
// Every rule a panel op must meet is checked in ONE place,
// panelOperationProblem, and run at every door: the API, gossip receipt, the
// proposer's drain and block apply (with the block timestamp, so every node
// skips the same ops). Before, the API alone checked them; a create that came
// in by gossip or straight in a block could open a second panel for the same
// person, a panel for a company, or a panel naming someone else's files.
//   - panel_create: an individual account, no open panel of its own, no
//     withdrawal of its own in the last PANEL_WITHDRAW_COOLDOWN_SEC (block
//     time), at most MAX_PANEL_CREATES_PER_BLOCK per block, an evidence host
//     that is not this computer's own address on a network of more than one
//     validator, and no file already used by another account's COMPLETED
//     panel (score above zero). Open, withdrawn and expired panels do not
//     count, so naming a stranger's file hashes in your own request cannot
//     lock them out.
//   - panel_score: an open panel (by the block timestamp), an active miner
//     who is not the applicant and has not scored it.
//   - panel_withdraw: the applicant's own open panel.
//   - every op: signed no more than a day before the block (5 minutes of
//     clock skew allowed the other way), so a skipped op cannot be replayed.
// Completion checks the files again (two requests naming the same file can be
// open at once): the first to complete wins, the other closes as 'refused'.
//
// The local queue (December 2026, second pass) has a separate share per op
// type, so a flood of cheap requests from unverified accounts can never crowd
// out miners' scores for panels already open: requests, scores and
// withdrawals each have their own cap (MAX_PENDING_PANEL_CREATES / _SCORES /
// _WITHDRAWS). Requests also remember who handed them over: 'local' (this
// node's API) or 'peer:<public key>' (gossip, keyed on the key peer.ts
// authenticated). One peer may hold at most MAX_PENDING_PANEL_CREATES_PER_PEER
// requests, gossiped requests stop being taken once PEER_PANEL_CREATE_QUEUE_LIMIT
// are waiting (the rest is kept for this node's own users), and the proposer
// drains this node's own users first, then one from each peer in turn. Every
// account holds at most MAX_PENDING_PANEL_OPERATIONS_PER_ACCOUNT ops, one
// waiting request, and one waiting score or withdrawal per panel. The queue
// dedupes on the signature. A once-a-minute re-check drops ops that can no
// longer apply and offers the quiet ones to peers again, so requests a
// validator refused while a relay's share was full are taken once room frees
// (maintainPanelOperationQueue).
//
// Which chain: every op is signed behind the chain prefix (network id and
// genesis hash, core/chain-domain.ts), and the panel and review ids derive
// from both, so an op signed for one chain is worthless on another.

import { DatabaseSync } from 'node:sqlite';
import { sha256, sign, verify } from '../core/crypto.js';
import { getAccount, updatePercentHuman } from '../core/account.js';
import { recordScoreChange } from '../court/jury.js';
import { chainDomain, chainOpSigningBytes, derivedIdSeed, type ChainDomain } from '../core/chain-domain.js';
import { getActiveMiners, getMinerByAccount } from '../mining/registration.js';
import { getNumberParam } from '../config/params.js';
import { verificationStore } from './panel.js';
import { isLoopbackEvidenceHost, isValidEvidenceHostUrl } from './evidence-host.js';
import { EVIDENCE_MAX_FILES, PANEL_OP_MAX_AGE_SEC, PANEL_OP_MAX_FUTURE_SEC } from './evidence-files.js';
import { openCaseAgainst } from '../court/freeze.js';
import { humanRulesActive } from '../human/rules.js';
import { getDraw, liveSeat, openDraw, closeDraw, seatDone, drawSeedKnownBefore } from '../human/seats.js';
import { nextReviewAt, onPanelFinished, pausingFlag, recheckProblem } from '../human/flags.js';

export interface PanelOpCreate {
  type: 'panel_create';
  /** The individual requesting verification of their own account. Signer. */
  accountId: string;
  /**
   * sha256 (64 lower-case hex) of each evidence file, strictly ascending, at
   * most EVIDENCE_MAX_FILES. Empty for a request with no files (a live call
   * only). The files themselves never ride the chain.
   */
  evidenceHashes: string[];
  /**
   * Public API base URL of the node holding the files (in front of /api/v1),
   * or '' when evidenceHashes is empty.
   */
  evidenceHost: string;
  timestamp: number;
  signature: string;
}

export interface PanelOpScore {
  type: 'panel_score';
  /** The scoring miner's account. Signer; must own an active miner. */
  accountId: string;
  /** Derived id of the panel being scored. */
  panelId: string;
  /** 0-100 whole number. */
  score: number;
  timestamp: number;
  signature: string;
}

export interface PanelOpWithdraw {
  type: 'panel_withdraw';
  /** The applicant taking back their own open request. Signer. */
  accountId: string;
  panelId: string;
  timestamp: number;
  signature: string;
}

export type PanelOperation = PanelOpCreate | PanelOpScore | PanelOpWithdraw;

/** panelOperationProblem's answer for a file another account's completed panel already used. */
export const DUPLICATE_FILE_PROBLEM = 'one of these files was already used to verify another account';

/** Panels in these states still accept scores (until their deadline). */
export const OPEN_PANEL_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress']);

/**
 * Most panel_create ops one block may carry. A block with more is invalid
 * (block-validator.ts), and apply skips any past it. Each panel asks every
 * active miner for attention, so new requests are let in at a steady pace.
 */
export const MAX_PANEL_CREATES_PER_BLOCK = 10;
/** Most panel ops of any kind one block may carry (block validation refuses more). */
export const MAX_PANEL_OPERATIONS_PER_BLOCK = 200;
/**
 * Most review requests this node holds waiting for a block. A request needs
 * only an individual account (no verification, no stake), so this share is
 * kept apart from the scores below: filling it slows new requests, never the
 * reviews of panels already open. At 10 per block it drains in 200 blocks.
 */
export const MAX_PENDING_PANEL_CREATES = 2_000;
/**
 * Most miners' scores held waiting. Only an active miner can sign one, and
 * each miner one per open panel, so this share is reserved for real reviews.
 */
export const MAX_PENDING_PANEL_SCORES = 6_000;
/** Most withdrawals held waiting (one per open panel). */
export const MAX_PENDING_PANEL_WITHDRAWS = 2_000;
/** Most panel ops this node holds waiting for a block, all types together. */
export const MAX_PENDING_PANEL_OPERATIONS = MAX_PENDING_PANEL_CREATES + MAX_PENDING_PANEL_SCORES + MAX_PENDING_PANEL_WITHDRAWS;
/** Past this many waiting requests, gossiped requests are refused; the rest is kept for this node's own users. */
export const PEER_PANEL_CREATE_QUEUE_LIMIT = 1_500;
/** Most waiting requests that came from any one peer. */
export const MAX_PENDING_PANEL_CREATES_PER_PEER = 200;
/** Most panel ops one account may hold (a busy miner scores many panels). */
export const MAX_PENDING_PANEL_OPERATIONS_PER_ACCOUNT = 50;
/** The queue re-check sends a waiting panel op to peers again once it has been quiet this long. */
export const PANEL_REGOSSIP_EVERY_SEC = 60;
/** Most panel ops one re-check sends again (this node's own users' first). */
export const PANEL_REGOSSIP_PER_CHECK = 50;
/**
 * After a withdrawal lands, the same account waits this long (block time)
 * before a new request applies. Slows an account that opens and withdraws
 * requests over and over to take block room and miners' attention.
 */
export const PANEL_WITHDRAW_COOLDOWN_SEC = 3600;

/** Who handed this node a panel op: its own API, or a peer by its authenticated public key. */
export type PanelOpSource = 'local' | `peer:${string}`;

// Defensive about types: this also runs on ops straight off the wire (hashing,
// queue cleanup) before or without a shape check, and must never throw there.
function canonicalBytesFor(op: PanelOperation): string {
  switch (op.type) {
    case 'panel_create': {
      const hashes = Array.isArray(op.evidenceHashes) ? op.evidenceHashes.join(',') : '';
      return `panel_create|${op.accountId}|${op.timestamp}|${String(op.evidenceHost ?? '')}|${hashes}`;
    }
    case 'panel_score':
      return `panel_score|${op.accountId}|${op.panelId}|${op.score}|${op.timestamp}`;
    case 'panel_withdraw':
      return `panel_withdraw|${op.accountId}|${op.panelId}|${op.timestamp}`;
    default:
      return `unknown|${JSON.stringify(op)}`;
  }
}

const HASH_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[0-9a-f]{40}$/;

// Exactly the fields each op defines. A signature covers only these, so any
// other field could be added by whoever relays the op (a proposer included)
// and would ride the block unsigned. Refusing them keeps the lane minimal.
const PANEL_OP_KEYS: Record<PanelOperation['type'], readonly string[]> = {
  panel_create: ['type', 'accountId', 'evidenceHashes', 'evidenceHost', 'timestamp', 'signature'],
  panel_score: ['type', 'accountId', 'panelId', 'score', 'timestamp', 'signature'],
  panel_withdraw: ['type', 'accountId', 'panelId', 'timestamp', 'signature'],
};

/**
 * Why this op is malformed, or null when its shape is acceptable. Pure and
 * deterministic: runs in block validation (checkOperationListShapes), in
 * verifyPanelOperation (so gossip and the API refuse the same ops) and at apply.
 */
export function panelOperationShapeProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  const op = raw as Record<string, unknown>;
  const type = op.type;
  if (type !== 'panel_create' && type !== 'panel_score' && type !== 'panel_withdraw') return 'unknown panel operation type';
  const allowed = PANEL_OP_KEYS[type];
  for (const key of Object.keys(op)) {
    if (!allowed.includes(key)) return `unexpected field "${key}"`;
  }
  if (typeof op.accountId !== 'string' || op.accountId.length === 0) return 'accountId must be a string';
  if (typeof op.timestamp !== 'number' || !Number.isSafeInteger(op.timestamp)) return 'timestamp must be an integer';
  if (typeof op.signature !== 'string' || op.signature.length === 0) return 'signature must be a string';
  if (type === 'panel_create') {
    const hashes = op.evidenceHashes;
    if (!Array.isArray(hashes)) return 'evidenceHashes must be a list';
    if (hashes.length > EVIDENCE_MAX_FILES) return `at most ${EVIDENCE_MAX_FILES} evidence files`;
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      if (typeof h !== 'string' || !HASH_RE.test(h)) return 'each evidence hash must be 64 lower-case hex characters';
      // Strictly ascending: one canonical order and no duplicates, so the same
      // set of files always signs and hashes the same way.
      if (i > 0 && !(h > (hashes[i - 1] as string))) return 'evidence hashes must be sorted and unique';
    }
    if (typeof op.evidenceHost !== 'string') return 'evidenceHost must be a string';
    if (hashes.length === 0) {
      if (op.evidenceHost !== '') return 'evidenceHost must be empty when no files are shared';
    } else if (!isValidEvidenceHostUrl(op.evidenceHost)) {
      return 'evidenceHost must be a plain http(s) address with no query string';
    }
    return null;
  }
  if (typeof op.panelId !== 'string' || !ID_RE.test(op.panelId)) return 'panelId must be a panel id';
  if (type === 'panel_score') {
    if (typeof op.score !== 'number' || !Number.isInteger(op.score) || op.score < 0 || op.score > 100) {
      return 'score must be a whole number 0-100';
    }
  }
  return null;
}

/**
 * Why a block's panel lane is too big, or null. Pure, so it runs with the
 * other shape checks before anything else is known about the block.
 */
export function blockPanelLaneSizeProblem(ops: unknown[]): string | null {
  if (ops.length > MAX_PANEL_OPERATIONS_PER_BLOCK) {
    return `block carries ${ops.length} panel operations; at most ${MAX_PANEL_OPERATIONS_PER_BLOCK} are allowed`;
  }
  const creates = ops.filter((o) => (o as { type?: unknown } | null)?.type === 'panel_create').length;
  if (creates > MAX_PANEL_CREATES_PER_BLOCK) {
    return `block carries ${creates} verification requests; at most ${MAX_PANEL_CREATES_PER_BLOCK} are allowed`;
  }
  return null;
}

/**
 * Deterministic panel id for a create op: a hash of the chain and the
 * signature, so every node stores the panel under the same id and score ops can
 * address it before any node has "assigned" anything.
 */
export function derivePanelId(op: PanelOpCreate, domain: ChainDomain): string {
  return sha256(derivedIdSeed(domain, 'panel.id.v2', op.signature)).slice(0, 40);
}

/** Deterministic review id for a score op. */
export function deriveReviewId(op: PanelOpScore, domain: ChainDomain): string {
  return sha256(derivedIdSeed(domain, 'panel.review.v2', op.signature)).slice(0, 40);
}

/** The panel an op creates, scores or withdraws. */
export function panelIdOf(op: PanelOperation, domain: ChainDomain): string {
  return op.type === 'panel_create' ? derivePanelId(op, domain) : op.panelId;
}

/** Signing inputs take the chain the op is for: chainDomain(db), or networkId + genesisHash from /status. */
export type SignPanelCreateInput = {
  accountId: string;
  timestamp: number;
  accountPrivateKey: string;
  domain: ChainDomain;
  /** Defaults to none. Sorted here, so callers may pass them in any order. */
  evidenceHashes?: string[];
  /** Required when evidenceHashes is non-empty. */
  evidenceHost?: string;
};
export type SignPanelScoreInput = {
  accountId: string;
  panelId: string;
  score: number;
  timestamp: number;
  accountPrivateKey: string;
  domain: ChainDomain;
};
export type SignPanelWithdrawInput = {
  accountId: string;
  panelId: string;
  timestamp: number;
  accountPrivateKey: string;
  domain: ChainDomain;
};

export function signPanelCreate(input: SignPanelCreateInput): PanelOpCreate {
  const evidenceHashes = [...(input.evidenceHashes ?? [])].sort();
  const unsigned: Omit<PanelOpCreate, 'signature'> = {
    type: 'panel_create',
    accountId: input.accountId,
    evidenceHashes,
    evidenceHost: evidenceHashes.length > 0 ? (input.evidenceHost ?? '') : '',
    timestamp: input.timestamp,
  };
  const bytes = chainOpSigningBytes(input.domain, canonicalBytesFor(unsigned as PanelOperation));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

export function signPanelScore(input: SignPanelScoreInput): PanelOpScore {
  const unsigned: Omit<PanelOpScore, 'signature'> = {
    type: 'panel_score',
    accountId: input.accountId,
    panelId: input.panelId,
    score: input.score,
    timestamp: input.timestamp,
  };
  const bytes = chainOpSigningBytes(input.domain, canonicalBytesFor(unsigned as PanelOperation));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

export function signPanelWithdraw(input: SignPanelWithdrawInput): PanelOpWithdraw {
  const unsigned: Omit<PanelOpWithdraw, 'signature'> = {
    type: 'panel_withdraw',
    accountId: input.accountId,
    panelId: input.panelId,
    timestamp: input.timestamp,
  };
  const bytes = chainOpSigningBytes(input.domain, canonicalBytesFor(unsigned as PanelOperation));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

export function verifyPanelOperation(op: PanelOperation, accountPublicKey: string, domain: ChainDomain): boolean {
  try {
    if (panelOperationShapeProblem(op) !== null) return false;
    return verify(chainOpSigningBytes(domain, canonicalBytesFor(op)), op.signature, accountPublicKey);
  } catch {
    return false;
  }
}

/** Order-independent hash of the operation set, folded into the block hash. */
export function computePanelOperationsHash(ops: PanelOperation[]): string {
  // Signatures included: apply derives panel/review ids from them.
  if (ops.length === 0) return sha256('no-panel-operations');
  // In shipped (= apply) order; see validator-change.ts computeValidatorChangesHash.
  return sha256(ops.map((o) => `${canonicalBytesFor(o)}#${o.signature}`).join('|'));
}

/**
 * The completion threshold for a panel, snapshotted at creation from chain
 * state so it is identical on every node.
 *
 * `min(panel_size, active miner count)` — a full panel where enough miners
 * exist, or "everyone available" on a network too small to fill one. Guarded so
 * a network with zero miners at creation asks for a full panel (it simply waits
 * until miners exist) rather than a target of zero, which would "complete" a
 * panel with no scores and write a NaN median.
 */
function completionTarget(db: DatabaseSync): number {
  const panelSize = getNumberParam(db, 'mining.panel_size');
  const activeCount = getActiveMiners(db).length;
  const effective = activeCount === 0 ? panelSize : Math.min(panelSize, activeCount);
  return Math.max(1, effective);
}

/** Open and not past its deadline at `nowSec`. */
function isPanelOpenAt(panel: { status: string; deadline: number | null }, nowSec: number): boolean {
  if (!OPEN_PANEL_STATUSES.has(panel.status)) return false;
  return panel.deadline === null || nowSec <= panel.deadline;
}

/** How many validators are active (consensus state, so the same on every node). */
function activeValidatorCount(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS c FROM validators WHERE is_active = 1').get() as { c: number };
  return Number(row.c);
}

/**
 * Why `op` cannot apply against this chain state at `atSec`, or null. The ONE
 * rule set for the panel lane: the API, gossip receipt and the proposer's drain
 * call it with their clock (admission only), and block apply calls it with the
 * block timestamp (consensus), so every node skips exactly the same ops. Reads
 * only chain state. Assumes the shape already passed.
 *
 * Does not cover the per-block create cap (applyBlockOperations counts that)
 * or anything about this node's queue (panelQueueProblem).
 */
export function panelOperationProblem(db: DatabaseSync, op: PanelOperation, atSec: number, height?: number): string | null {
  // The lane rules first, so a refusal names the most useful reason; then the
  // signing time. Either way the op skips on every node.
  return panelLaneRuleProblem(db, op, atSec, height) ?? panelOpTimeProblem(op, atSec);
}

/**
 * A signed panel op is good for a day (and up to 5 minutes early, for clock
 * skew). Ops are public once a block carries them, and one that was skipped
 * (say, a second request while a review was open) must not be replayable
 * months later to open a review its signer never asked for then, which would
 * also replace their verified score. It also gives a request that never
 * reached the chain a moment after which it never can, so its files can go.
 */
export function panelOpTimeProblem(op: PanelOperation, atSec: number): string | null {
  if (atSec - op.timestamp > PANEL_OP_MAX_AGE_SEC) return 'this operation was signed more than a day ago';
  if (op.timestamp - atSec > PANEL_OP_MAX_FUTURE_SEC) {
    return "this operation is signed with a time in the future; check this device's clock";
  }
  return null;
}

/** `height`: the block the op would land in (default: the one after the newest block, for intake). */
function panelLaneRuleProblem(db: DatabaseSync, op: PanelOperation, atSec: number, height?: number): string | null {
  const verif = verificationStore(db);
  if (op.type === 'panel_create') {
    const acct = getAccount(db, op.accountId);
    if (!acct) return `account not found: ${op.accountId}`;
    if (acct.type !== 'individual') return 'only individual accounts can be verified';
    // Not while a court case against the account is open: the case judges the
    // score as it stood at filing, and the reviewers of the panel that set it
    // were recorded then (court/jury.ts panelConflicts).
    const caseId = openCaseAgainst(db, op.accountId);
    if (caseId !== null) {
      return `account ${op.accountId} is frozen by court case ${caseId}: it cannot ask for a new review panel until the case closes`;
    }
    const panels = verif.findPanelsByAccount(op.accountId);
    const open = panels.find((p) => isPanelOpenAt(p, atSec));
    if (open) return 'you already have a review open; withdraw it first to start a new one';
    // completed_at of a withdrawn panel is the block timestamp that closed it.
    const lastWithdrawn = panels.reduce(
      (latest, p) => (p.status === 'withdrawn' && p.completedAt !== null ? Math.max(latest, p.completedAt) : latest),
      Number.NEGATIVE_INFINITY,
    );
    if (atSec < lastWithdrawn + PANEL_WITHDRAW_COOLDOWN_SEC) {
      const minutes = Math.max(1, Math.ceil((lastWithdrawn + PANEL_WITHDRAW_COOLDOWN_SEC - atSec) / 60));
      return `you withdrew a review recently; you can start a new one in about ${minutes} minute${minutes === 1 ? '' : 's'}`;
    }
    // Proof of human (human/): a flagged account's review is its re-check, and
    // a new review waits a week after the last one ended, scored, run out or
    // taken back (neither may re-roll the reviewers; the maker of the block
    // before the seed's last knows that block's part of the seed), unless
    // nobody could be drawn for it.
    if (humanRulesActive(db)) {
      const flag = pausingFlag(db, op.accountId);
      if (flag) {
        if (flag.kind === 'pair') return 'this account is flagged as the same person as another; ask for a pair check instead';
        const problem = recheckProblem(db, flag, op.accountId, atSec);
        if (problem) return problem;
      } else {
        const next = nextReviewAt(db, op.accountId);
        if (next !== null && atSec < next) {
          const daysLeft = Math.max(1, Math.ceil((next - atSec) / 86_400));
          return `your last review ended recently; you can ask for a new one in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
        }
      }
    }
    if (op.evidenceHashes.length > 0) {
      // A loopback address sends every miner on another computer to their own
      // machine. Fine on a one-validator chain (wallet, miner and node share a
      // computer); refused once the chain has more than one validator.
      if (isLoopbackEvidenceHost(op.evidenceHost) && activeValidatorCount(db) > 1) {
        return 'the files are held at a local-only address, which miners on other computers cannot reach';
      }
      for (const h of op.evidenceHashes) {
        if (verif.findPanelAccountsByEvidenceHash(h, op.accountId).length > 0) {
          return DUPLICATE_FILE_PROBLEM;
        }
      }
    }
    return null;
  }
  const panel = verif.findPanelById(op.panelId);
  if (!panel) return `panel not found: ${op.panelId}`;
  if (op.type === 'panel_withdraw') {
    if (panel.accountId !== op.accountId) return 'only the applicant can withdraw this review';
    if (!OPEN_PANEL_STATUSES.has(panel.status)) return 'this review is already closed';
    // Once the chain has drawn its reviewers, taking it back would let an
    // applicant throw away a draw it did not like. Nor once the seed is known,
    // drawn yet or not (the draw happens at the start of a block, before its
    // operations), nor in the block that may complete it (seed_height or
    // later): whoever makes that block knows its own VRF output, so the seed,
    // before choosing what the block carries.
    const draw = getDraw(db, op.panelId);
    const at = height ?? (db.prepare('SELECT MAX(number) AS n FROM blocks').get() as { n: number | null }).n! + 1;
    if (draw && (draw.status !== 'drawing' || at >= draw.seedHeight || drawSeedKnownBefore(db, draw, at))) {
      return 'the reviewers are drawn; this review can no longer be taken back';
    }
    return null;
  }
  // panel_score. A finished, withdrawn or expired panel takes no more scores,
  // and nothing counts after the deadline (judged by this block's timestamp,
  // so every node draws the line at the same block).
  if (panel.status === 'complete') return 'panel already complete';
  if (!isPanelOpenAt(panel, atSec)) return 'this review is closed';
  // Nobody scores their own panel.
  if (panel.accountId === op.accountId) return 'cannot score your own verification panel';
  // Nor a panel whose applicant a court case has frozen: completing mid-case
  // would rewrite the score the case judges (as it stood at filing), the same
  // reason a frozen account cannot open one. The applicant may withdraw it;
  // otherwise it expires at its deadline.
  const frozenBy = openCaseAgainst(db, panel.accountId);
  if (frozenBy !== null) return `the applicant is frozen by court case ${frozenBy}: this review takes no scores until the case closes`;
  const miner = getMinerByAccount(db, op.accountId);
  if (!miner) return 'signer is not an active miner';
  // A review the chain draws reviewers for takes scores from its seated reviewers only.
  // Signed by the seat's deadline, landing within its grace (human/seats.ts SEAT_GRACE_SEC).
  if (getDraw(db, op.panelId) && !liveSeat(db, op.panelId, op.accountId, atSec, op.timestamp)) {
    return 'only a reviewer the chain drew, while their seat is open, can score this review';
  }
  // One score per miner per panel: a miner cannot inflate the review count
  // (and drag the median) with a second op.
  const already = db
    .prepare('SELECT 1 FROM panel_reviews WHERE panel_id = ? AND miner_id = ? LIMIT 1')
    .get(op.panelId, miner.id);
  if (already) return 'miner already scored this panel';
  return null;
}

/**
 * Apply one panel operation deterministically at commit. Idempotent: a
 * re-delivered create (same panel id already present) or a re-delivered score
 * (same review id already present, or this miner already reviewed this panel) is
 * a no-op, so a replayed block reaches identical state. An op that breaks a rule
 * (panelOperationProblem, judged at the block timestamp) is skipped the same
 * way on every node.
 *
 * Uses the block timestamp for every write. When a score brings the panel to
 * its snapshotted target, the median is computed and the applicant's
 * percentHuman is written here — the same code path on every node.
 *
 * Returns the id of the panel this op closed (completed or withdrawn), or null,
 * so the caller can delete that panel's evidence files on this node.
 */
export function applyPanelOperation(
  db: DatabaseSync,
  op: PanelOperation,
  blockTimestampSec: number,
  height: number,
): string | null {
  // Block validation already refused a malformed op; this keeps apply safe if
  // a caller skips that (tests, a future path) and is a pure function of the op.
  if (panelOperationShapeProblem(op) !== null) return null;
  const verif = verificationStore(db);
  const domain = chainDomain(db);

  if (op.type === 'panel_create') {
    const id = derivePanelId(op, domain);
    if (verif.findPanelById(id)) return null; // already applied
    if (panelOperationProblem(db, op, blockTimestampSec) !== null) return null;
    const target = completionTarget(db);
    const deadlineHours = getNumberParam(db, 'mining.verification_deadline_hours');
    // Under the proof-of-human rules the drawn seats keep time (human/seats.ts), not the panel.
    const drawn = humanRulesActive(db);
    const deadline = drawn ? null : blockTimestampSec + deadlineHours * 3600;
    db.prepare(
      `INSERT INTO verification_panels
         (id, account_id, status, created_at, completed_at, median_score, target_reviews, deadline,
          evidence_hashes, evidence_host)
       VALUES (?, ?, 'pending', ?, NULL, NULL, ?, ?, ?, ?)`,
    ).run(
      id,
      op.accountId,
      blockTimestampSec,
      target,
      deadline,
      op.evidenceHashes.length > 0 ? JSON.stringify(op.evidenceHashes) : null,
      op.evidenceHashes.length > 0 ? op.evidenceHost : null,
    );
    if (drawn) {
      const flag = pausingFlag(db, op.accountId);
      openDraw(
        db,
        {
          subject: id,
          kind: flag ? 'recheck' : 'review',
          accountId: op.accountId,
          flagId: flag?.id ?? null,
          seatHours: Math.round(getNumberParam(db, flag ? 'mining.recheck_deadline_hours' : 'mining.verification_deadline_hours')),
        },
        height,
        blockTimestampSec,
      );
    }
    return null;
  }

  if (op.type === 'panel_withdraw') {
    if (panelOperationProblem(db, op, blockTimestampSec, height) !== null) return null;
    verif.withdrawPanel(op.panelId, blockTimestampSec);
    if (getDraw(db, op.panelId)) closeDraw(db, op.panelId, blockTimestampSec);
    return op.panelId;
  }

  // panel_score
  const reviewId = deriveReviewId(op, domain);
  if (db.prepare('SELECT 1 FROM panel_reviews WHERE id = ? LIMIT 1').get(reviewId)) return null; // re-delivery
  if (panelOperationProblem(db, op, blockTimestampSec) !== null) return null;
  const panel = verif.findPanelById(op.panelId)!;
  const miner = getMinerByAccount(db, op.accountId)!;

  verif.insertReview({
    id: reviewId,
    panelId: op.panelId,
    minerId: miner.id,
    score: op.score,
    evidenceHashOfReview: sha256(derivedIdSeed(domain, 'panel.review.v2', op.signature)),
    submittedAt: blockTimestampSec,
  });
  verif.setPanelInProgressIfPending(op.panelId);
  seatDone(db, op.panelId, op.accountId, blockTimestampSec, height);

  // Complete when the snapshotted target is met. target_reviews is a fixed,
  // chain-derived number stored at creation, so this fires at the same score
  // on every node, over the same review set.
  const targetRow = db
    .prepare('SELECT target_reviews FROM verification_panels WHERE id = ?')
    .get(op.panelId) as { target_reviews: number | null } | undefined;
  const target = targetRow?.target_reviews ?? 3;
  const scores = verif.findScoresByPanel(op.panelId);
  if (scores.length >= target) {
    const sorted = [...scores].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = Math.round(
      sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid],
    );
    // One file verifies one person. The create-time check cannot catch two
    // requests naming the same file that are open at once (on two host nodes,
    // say): neither file is "used" until a panel completes. So check again
    // here, from chain state only: the first to complete wins, and a later
    // one closes as 'refused' without raising percentHuman.
    if (median > 0 && usesFileThatVerifiedAnother(verif, panel.accountId, panel.evidenceHashes)) {
      verif.refusePanel(op.panelId, blockTimestampSec, median);
      onPanelFinished(db, op.panelId, null, blockTimestampSec, height);
      return op.panelId;
    }
    verif.completePanel(op.panelId, blockTimestampSec, median);
    const before = getAccount(db, panel.accountId)?.percentHuman ?? 0;
    updatePercentHuman(db, panel.accountId, median);
    // Open cases count the score as it stood at their filing (court/jury.ts).
    recordScoreChange(db, panel.accountId, before, height);
    // A re-check settles its flag (human/flags.ts).
    onPanelFinished(db, op.panelId, median, blockTimestampSec, height);
    return op.panelId;
  }
  return null;
}

/** Does any of these files belong to another account's completed review with a score above zero? */
function usesFileThatVerifiedAnother(
  verif: ReturnType<typeof verificationStore>,
  accountId: string,
  evidenceHashes: readonly string[] | null | undefined,
): boolean {
  for (const h of evidenceHashes ?? []) {
    if (verif.findPanelAccountsByEvidenceHash(h, accountId).length > 0) return true;
  }
  return false;
}

/**
 * Close every open panel whose deadline passed before this block. Runs once per
 * block after the panel lane, keyed on the block timestamp, so every node (and a
 * node replaying the block later) closes the same panels. Reads open panels
 * only. Returns the ids it closed.
 */
export function expireOverduePanels(db: DatabaseSync, blockTimestampSec: number): string[] {
  return verificationStore(db).expireOverduePanels(blockTimestampSec);
}

/**
 * Can this node apply the op? Used by the API before queueing so a proposer
 * never ships an operation no honest node can apply. Returns an error string or
 * null. `nowSec` is this node's clock: admission only, never consensus. The
 * rules are panelOperationProblem's, the same ones block apply enforces.
 */
export function validatePanelOperationApplicable(
  db: DatabaseSync,
  op: PanelOperation,
  nowSec: number = Math.floor(Date.now() / 1000),
): string | null {
  const shape = panelOperationShapeProblem(op);
  if (shape) return shape;
  if (!getAccount(db, op.accountId)) return `account not found: ${op.accountId}`;
  return panelOperationProblem(db, op, nowSec);
}

/**
 * Who may open a panel's evidence files on the host node: the applicant, or an
 * active miner (any active miner other than the applicant may score an open
 * panel on chain, so that is the set) while the panel is open. `nowSec` is the
 * host's clock; this is access control, not consensus.
 */
export function panelEvidenceAccess(
  db: DatabaseSync,
  panelId: string,
  accountId: string,
  nowSec: number,
): { ok: true; role: 'applicant' | 'miner' } | { ok: false; status: number; code: string; message: string } {
  const panel = verificationStore(db).findPanelById(panelId);
  if (!panel) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'No such review on this chain.' };
  if (panel.accountId === accountId) return { ok: true, role: 'applicant' };
  if (!isPanelOpenAt(panel, nowSec)) {
    return {
      ok: false,
      status: 410,
      code: 'PANEL_CLOSED',
      message: 'This review is closed, so its files are no longer shared.',
    };
  }
  if (!getMinerByAccount(db, accountId)) {
    return {
      ok: false,
      status: 403,
      code: 'NOT_ASSIGNED',
      message: 'Only miners reviewing this request can open its files.',
    };
  }
  // A review the chain draws reviewers for shows its files to its seated reviewers only.
  if (getDraw(db, panelId) && !liveSeat(db, panelId, accountId, nowSec)) {
    return {
      ok: false,
      status: 403,
      code: 'NOT_ASSIGNED',
      message: 'Only the miners the network picked to review this request can open its files.',
    };
  }
  return { ok: true, role: 'miner' };
}

// ─── Persisted queue (mirror of pending_miner_operations) ──────────────────

function opKey(op: PanelOperation): string {
  return sha256(`panel.op.key\n${String(op.signature)}`);
}

const PENDING_CAP_BY_TYPE: Record<PanelOperation['type'], number> = {
  panel_create: MAX_PENDING_PANEL_CREATES,
  panel_score: MAX_PENDING_PANEL_SCORES,
  panel_withdraw: MAX_PENDING_PANEL_WITHDRAWS,
};

const QUEUE_FULL_MESSAGE: Record<PanelOperation['type'], string> = {
  panel_create: 'this node has too many review requests waiting for a block; try again in a few minutes',
  panel_score: 'this node has too many review scores waiting for a block; try again in a few minutes',
  panel_withdraw: 'this node has too many withdrawals waiting for a block; try again in a few minutes',
};

function countQueued(db: DatabaseSync, where: string, ...params: Array<string | number>): number {
  const row = db.prepare(`SELECT COUNT(*) AS c FROM pending_panel_operations WHERE ${where}`).get(...params) as {
    c: number;
  };
  return Number(row.c);
}

/**
 * Why this node's queue will not take `op` from `source`, or null.
 *
 *   - each op type has its own cap, so requests (which anyone with an
 *     individual account can sign) never take the room kept for miners'
 *     scores and applicants' withdrawals;
 *   - a gossiped request counts against its peer's share, and is refused
 *     once PEER_PANEL_CREATE_QUEUE_LIMIT requests wait (the rest is for this
 *     node's own users). The share is keyed on the neighbour that handed it
 *     over (the key its connection authenticated), not on the signer or the
 *     node it started at: a share per signer is the one-request-per-account
 *     rule below, which anyone with many accounts gets round, and the node a
 *     request started at is not in the op, so any relay could claim any. The
 *     neighbour is the only thing a flood cannot spread itself across. An
 *     honest relay's requests past its share are offered again by the queue
 *     re-check (maintainPanelOperationQueue) and taken as room frees;
 *   - an account holds at most MAX_PENDING_PANEL_OPERATIONS_PER_ACCOUNT ops,
 *     one waiting request (a second could never apply while the first is
 *     open), and one waiting score or withdrawal per panel.
 *
 * The same op again (same signature) is not a problem: enqueuePanelOperation
 * ignores it.
 */
export function panelQueueProblem(db: DatabaseSync, op: PanelOperation, source: PanelOpSource = 'local'): string | null {
  if (db.prepare('SELECT 1 FROM pending_panel_operations WHERE op_key = ?').get(opKey(op))) return null;
  const sameType = countQueued(db, 'op_type = ?', op.type);
  if (sameType >= PENDING_CAP_BY_TYPE[op.type]) return QUEUE_FULL_MESSAGE[op.type];
  if (op.type === 'panel_create' && source !== 'local') {
    if (sameType >= PEER_PANEL_CREATE_QUEUE_LIMIT) {
      return "review requests are nearly full here; keeping the rest for this node's own users";
    }
    if (countQueued(db, "op_type = 'panel_create' AND source = ?", source) >= MAX_PENDING_PANEL_CREATES_PER_PEER) {
      return `this peer already has ${MAX_PENDING_PANEL_CREATES_PER_PEER} review requests waiting here`;
    }
  }
  if (countQueued(db, 'account_id = ?', op.accountId) >= MAX_PENDING_PANEL_OPERATIONS_PER_ACCOUNT) {
    return 'this account has too many review operations waiting for a block';
  }
  if (op.type === 'panel_create') {
    if (countQueued(db, "account_id = ? AND op_type = 'panel_create'", op.accountId) > 0) {
      return 'a review request from this account is already waiting for a block';
    }
  } else if (countQueued(db, 'account_id = ? AND op_type = ? AND panel_id = ?', op.accountId, op.type, op.panelId) > 0) {
    return op.type === 'panel_score'
      ? 'a score from this miner for this review is already waiting for a block'
      : 'a withdrawal of this review is already waiting for a block';
  }
  return null;
}

/**
 * Everything gossip receipt checks before a peer's op may enter this node's
 * queue (the signature is checked separately, after these cheaper reads): the
 * shape, the lane rules at this node's clock, and the queue bounds for
 * `source` (the peer that sent it).
 */
export function panelAdmissionProblem(
  db: DatabaseSync,
  op: PanelOperation,
  nowSec: number = Math.floor(Date.now() / 1000),
  source: PanelOpSource = 'local',
): string | null {
  return validatePanelOperationApplicable(db, op, nowSec) ?? panelQueueProblem(db, op, source);
}

/**
 * Queue an op for the next block this node proposes, remembering who handed
 * it over. Callers check it first (signature, panelAdmissionProblem). The
 * same op again is ignored: returns the new row id, or 0 when it was already
 * queued.
 */
export function enqueuePanelOperation(db: DatabaseSync, op: PanelOperation, source: PanelOpSource = 'local'): number {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO pending_panel_operations (account_id, op_json, created_at, panel_id, op_key, op_type, source)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      op.accountId,
      JSON.stringify(op),
      Math.floor(Date.now() / 1000),
      panelIdOf(op, chainDomain(db)),
      opKey(op),
      op.type,
      source,
    );
  return Number(result.changes) > 0 ? Number(result.lastInsertRowid) : 0;
}

/**
 * When this node last sent each waiting op to its peers, by op key, per
 * database. In memory only: after a restart an op counts as last sent when it
 * was queued (it was sent then), so the oldest go out again first.
 */
const panelGossipedAt = new WeakMap<DatabaseSync, Map<string, number>>();

/**
 * The once-a-minute re-check of this node's panel queue (the runner's timer,
 * beside the registration queue's):
 *
 *   1. every waiting op is checked again against the lane rules at `nowSec`
 *      (validatePanelOperationApplicable, the rules block apply uses), and
 *      the ones that can no longer apply go: signed more than a day ago, the
 *      review closed, the applicant opened another one, the miner already
 *      scored;
 *   2. up to `resendLimit` survivors quiet for PANEL_REGOSSIP_EVERY_SEC are
 *      returned to send to peers again, this node's own users' first, then the
 *      longest quiet.
 *
 * Why 2: a validator takes at most MAX_PENDING_PANEL_CREATES_PER_PEER
 * requests from any one neighbour, so a busy honest relay's requests past
 * that were refused there, and (a refusal is not remembered as seen) nothing
 * ever offered them again. Now the relay, and the node the request started
 * at, offer them again once a minute, and the validator takes them as its
 * queue drains into blocks. The share stays keyed on the neighbour: it is the
 * only bound that ties a flood to one connection (panelQueueProblem says why
 * not the signer or the node a request started at).
 *
 * This node's queue only; never chain state.
 */
export function maintainPanelOperationQueue(
  db: DatabaseSync,
  nowSec: number = Math.floor(Date.now() / 1000),
  resendLimit: number = PANEL_REGOSSIP_PER_CHECK,
): { dropped: number; resend: PanelOperation[] } {
  let sent = panelGossipedAt.get(db);
  if (!sent) {
    sent = new Map();
    panelGossipedAt.set(db, sent);
  }
  const drop = db.prepare('DELETE FROM pending_panel_operations WHERE id = ?');
  const page = db.prepare(
    'SELECT id, op_json, op_key, created_at, source FROM pending_panel_operations WHERE id > ? ORDER BY id ASC LIMIT 500',
  );
  const live = new Set<string>();
  const quiet: Array<{ key: string; local: boolean; since: number; id: number; op: PanelOperation }> = [];
  let dropped = 0;
  let afterId = 0;
  for (;;) {
    const rows = page.all(afterId) as Array<{
      id: number;
      op_json: string;
      op_key: string | null;
      created_at: number;
      source: string;
    }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      afterId = row.id;
      let op: PanelOperation | null;
      try {
        op = JSON.parse(row.op_json) as PanelOperation;
      } catch {
        op = null;
      }
      if (!op || typeof op !== 'object' || validatePanelOperationApplicable(db, op, nowSec) !== null) {
        drop.run(row.id);
        dropped++;
        continue;
      }
      const key = row.op_key ?? `row:${row.id}`;
      live.add(key);
      const since = sent.get(key) ?? Number(row.created_at);
      if (since <= nowSec - PANEL_REGOSSIP_EVERY_SEC) {
        quiet.push({ key, local: row.source === 'local', since, id: row.id, op });
      }
    }
  }
  for (const key of sent.keys()) if (!live.has(key)) sent.delete(key);
  quiet.sort((a, b) => Number(b.local) - Number(a.local) || a.since - b.since || a.id - b.id);
  const resend = quiet.slice(0, Math.max(0, resendLimit));
  for (const q of resend) sent.set(q.key, nowSec);
  return { dropped, resend: resend.map((q) => q.op) };
}

/**
 * Panel ops for the next block this node proposes.
 *
 * Re-checks every entry it reads against the lane rules at `nowSec` (the
 * block's timestamp, so the proposer judges ops exactly as the validators
 * will) and deletes the ones that can no longer apply (the applicant opened
 * another review, the panel closed, the miner already scored, a malformed
 * row), so one dead op never makes this node's blocks skip work forever.
 *
 * Takes at most `limit` ops: first up to MAX_PANEL_CREATES_PER_BLOCK requests,
 * this node's own users' first (oldest first), then one from each peer in turn
 * (each peer's oldest, then each peer's second, and so on), at most one per
 * account; then miners' scores and withdrawals, oldest first, one per miner
 * and panel. Requests are capped at 10 a block, so scores always have room.
 * The rest wait for the next block. Scores and withdrawals go first in the
 * block, then the requests.
 */
export function drainPanelOperations(
  db: DatabaseSync,
  limit = MAX_PANEL_OPERATIONS_PER_BLOCK,
  nowSec: number = Math.floor(Date.now() / 1000),
): PanelOperation[] {
  const cap = Math.min(limit, MAX_PANEL_OPERATIONS_PER_BLOCK);
  const drop = db.prepare('DELETE FROM pending_panel_operations WHERE id = ?');
  const read = db.prepare('SELECT op_json FROM pending_panel_operations WHERE id = ?');
  const usable = (id: number, json: string | undefined): PanelOperation | null => {
    let op: PanelOperation | null = null;
    try {
      op = json === undefined ? null : (JSON.parse(json) as PanelOperation);
    } catch {
      op = null;
    }
    if (
      !op ||
      panelOperationShapeProblem(op) !== null ||
      !getAccount(db, op.accountId) ||
      panelOperationProblem(db, op, nowSec) !== null
    ) {
      drop.run(id);
      return null;
    }
    return op;
  };

  // Requests: local first, then round robin over peers. Ids only, so a long
  // queue costs a list of integers; each row is read when its turn comes.
  const creates: PanelOperation[] = [];
  const createsBy = new Set<string>();
  const createCap = Math.min(cap, MAX_PANEL_CREATES_PER_BLOCK);
  if (createCap > 0) {
    const ids = (
      db
        .prepare(
          `SELECT id FROM (
             SELECT id, CASE WHEN source = 'local' THEN 0 ELSE 1 END AS grp,
                    ROW_NUMBER() OVER (PARTITION BY source ORDER BY id) AS rk
               FROM pending_panel_operations WHERE op_type = 'panel_create'
           ) ORDER BY grp ASC, rk ASC, id ASC`,
        )
        .all() as Array<{ id: number }>
    ).map((r) => r.id);
    for (const id of ids) {
      if (creates.length >= createCap) break;
      const op = usable(id, (read.get(id) as { op_json: string } | undefined)?.op_json);
      if (!op) continue;
      if (op.type !== 'panel_create' || createsBy.has(op.accountId)) continue;
      createsBy.add(op.accountId);
      creates.push(op);
    }
  }

  // Scores and withdrawals (and any row whose type was never recorded),
  // oldest first.
  const others: PanelOperation[] = [];
  const seen = new Set<string>();
  const page = db.prepare(
    `SELECT id, op_json FROM pending_panel_operations
      WHERE id > ? AND (op_type IS NULL OR op_type != 'panel_create') ORDER BY id ASC LIMIT ?`,
  );
  let afterId = 0;
  while (others.length + creates.length < cap) {
    const rows = page.all(afterId, 200) as Array<{ id: number; op_json: string }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      if (others.length + creates.length >= cap) break;
      afterId = row.id;
      const op = usable(row.id, row.op_json);
      if (!op) continue;
      if (op.type === 'panel_create') {
        // Every request is queued with its type; one without is from a
        // hand-edited queue and goes.
        drop.run(row.id);
        continue;
      }
      const key = `${op.type}|${op.accountId}|${op.panelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      others.push(op);
    }
  }
  return [...others, ...creates];
}

export function removeAppliedPanelOperations(db: DatabaseSync, applied: PanelOperation[]): number {
  if (applied.length === 0) return 0;
  let removed = 0;
  const del = db.prepare('DELETE FROM pending_panel_operations WHERE op_key = ?');
  for (const op of applied) {
    if (typeof op?.signature !== 'string') continue;
    removed += Number(del.run(opKey(op)).changes ?? 0);
  }
  return removed;
}

export function pendingPanelOperationCount(db: DatabaseSync): number {
  const r = db.prepare('SELECT COUNT(*) AS c FROM pending_panel_operations').get() as { c: number };
  return r.c;
}
