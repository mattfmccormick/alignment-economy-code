// Independent block validation for incoming gossip + sync.
//
// Followers must NOT trust whatever block bytes a peer sends them. They
// re-derive everything that's derivable and only accept blocks that pass:
//
//   1. Producer authentication (live gossip only)
//      - Transport envelope's senderId AND publicKey must match a current
//        validator. Catch-up sync skips this: a historical block is proven
//        by its commit certificates, not by who relays it.
//   2. Height contiguity
//      - block.number must equal localPrev.number + 1. We don't accept
//        gaps (sync handles missing-history fill); we don't accept rewrites
//        of history (consensus.resolveConflict gates fork choice).
//   3. PrevHash chain
//      - block.previousHash must equal our local latest block's hash.
//   4. Hash integrity
//      - block.hash must equal computeBlockHash(...) over the claimed fields.
//        This catches tampering with any of (number, previousHash, timestamp,
//        merkleRoot, day) after the producer set the hash.
//   5. Merkle integrity
//      - The transport payload carries the txIds the producer claims went
//        into the block. computeMerkleRoot(txIds) must equal block.merkleRoot.
//        This catches "I claim merkleRoot X but the txIds I'm shipping
//        actually hash to Y." It is the difference between "trust the
//        merkleRoot field" and "verify the merkleRoot field."
//   6. Transaction count consistency
//      - block.transactionCount must equal txIds.length.
//
// Note on what this does NOT do:
//
//   - It does NOT replay each transaction. Re-executing transactions to
//     verify the post-block state is the job of full state sync, which is
//     a later session. This validator stops at "is the block structurally
//     and authoritatively well-formed?"
//   - It does NOT enforce a per-block producer signature separate from the
//     transport envelope signature. Finality comes from commit certificates
//     (quorum precommits), checked in step 8 and by catch-up sync.

import { blockContentBytes, MAX_BLOCK_BYTES } from '../core/block-size.js';
import { stateRootFromTableDigests } from '../core/state-root.js';
import { rulesUpgradeShapeProblem } from '../core/rules-upgrade.js';
import { DatabaseSync } from 'node:sqlite';
import type { Block } from '../core/types.js';
import { getLatestBlock, computeBlockHash, computeMerkleRoot, blockStore } from '../core/block.js';
import type { IConsensusEngine } from '../core/consensus/IConsensusEngine.js';
import type { IValidatorSet, ValidatorInfo } from '../core/consensus/IValidatorSet.js';
import { SnapshotValidatorSet } from '../core/consensus/SnapshotValidatorSet.js';
import {
  verifyCommitCertificate,
  computeCertHash,
  certificateShapeProblem,
  type CommitCertificate,
} from '../core/consensus/commit-certificate.js';
import { chainDomainFor } from '../core/consensus/chain-domain.js';
import {
  MAX_ENROLLMENTS_PER_BLOCK,
  MAX_VALIDATOR_CHANGES_PER_BLOCK,
  verifyValidatorChange,
  computeValidatorChangesHash,
  type ValidatorChange,
} from '../core/consensus/validator-change.js';
import { accountStore } from '../core/account.js';
import { deriveAccountId } from '../core/crypto.js';
import {
  computeVouchOperationsHash,
  verifyVouchOperation,
  type VouchOperation,
} from '../verification/vouch-operation.js';
import {
  computeMinerOperationsHash,
  verifyMinerOperation,
  type MinerOperation,
} from '../mining/miner-operation.js';
import {
  blockPanelLaneSizeProblem,
  computePanelOperationsHash,
  panelOperationShapeProblem,
  verifyPanelOperation,
  type PanelOperation,
} from '../verification/panel-operation.js';
import {
  computeTaggingOperationsHash,
  taggingOperationShapeProblem,
  verifyTaggingOperation,
  type TaggingOperation,
} from '../tagging/tagging-operation.js';
import { chainDomain } from '../core/chain-domain.js';
import { blockVrfOf, blockVrfProblem, blockVrfShapeProblem } from '../core/consensus/block-vrf.js';
import {
  computeAccountRegistrationsHash,
  type AccountRegistration,
  accountRegistrationShapeProblem,
  blockAccountRegistrationsProblem,
} from '../core/account-registration.js';
import {
  computeEvidenceListHash,
  evidenceHash,
  evidenceShapeProblem,
  MAX_EVIDENCE_PER_BLOCK,
  type EquivocationEvidence,
} from '../core/consensus/equivocation-evidence.js';
import {
  computeParamChangesHash,
  paramChangeShapeProblem,
  MAX_PARAM_CHANGES_PER_BLOCK,
  type ParamChange,
} from '../core/consensus/param-change.js';
import {
  chainBinding,
  computeCourtOperationsHash,
  courtOpContentKey,
  courtOpWireBytes,
  courtOperationShapeProblem,
  verifyCourtOperation,
  MAX_COURT_LANE_BYTES,
  MAX_COURT_OPS_PER_BLOCK,
  MAX_COURT_POOL_OPS_PER_BLOCK,
  isCourtPoolOperation,
  type CourtOperation,
} from '../court/court-operation.js';
import {
  computeStandingOperationsHash,
  standingOperationShapeProblem,
  verifyStandingOperation,
  MAX_STANDING_OPS_PER_BLOCK,
  type StandingOperation,
} from '../core/standing-order.js';
import {
  computeHumanOperationsHash,
  humanLaneProblem,
  humanSignatureProblem,
  type HumanOperation,
} from '../human/operations.js';
import { humanRulesActive } from '../human/rules.js';

/**
 * Wire shape of a single transaction inside a block payload. bigint fields
 * arrive as strings so JSON can carry them; the replay path parses them
 * back to bigint before applying.
 */
export interface WireTransaction {
  id: string;
  from: string;
  to: string;
  amount: string;
  fee: string;
  netAmount: string;
  pointType: 'active' | 'supportive' | 'ambient' | 'earned';
  isInPerson: boolean;
  recipientIsHuman: boolean;
  /**
   * Receiver's countersignature (hex). Required (non-null) on isInPerson
   * transactions so a follower can re-verify dual consent before applying
   * the tx — without it the protocol rejects in-person attestations as
   * forgeable. Null on regular non-in-person txs.
   */
  receiverSignature: string | null;
  memo: string;
  signature: string;
  timestamp: number;
}

export interface IncomingBlockPayload {
  /** Serialized block. Same shape as core Block; bigint fields arrive as strings. */
  number: number;
  day: number;
  timestamp: number;
  previousHash: string;
  hash: string;
  merkleRoot: string;
  transactionCount: number;
  rebaseEvent: unknown;
  /**
   * The transaction IDs the producer claims are committed by this block.
   * Used to re-derive merkleRoot. Optional only for back-compat with legacy
   * tests that broadcast bare blocks; production gossip MUST include them.
   */
  txIds?: string[];
  /**
   * Full transaction data needed for follower replay. When present, every
   * id in `txIds` must have exactly one matching entry here, and vice versa.
   * Optional during back-compat / pure-header tests; production gossip and
   * sync replies MUST include this.
   */
  transactions?: WireTransaction[];
  /**
   * State root as of the END of the PARENT block (its day cycle included),
   * i.e. before this block applies. See core/state-root.ts. Folded into the
   * block hash. The parent's state rather than this block's, because every
   * receiver already holds it: no prediction of post-apply effects needed.
   *
   * Enforced where state is at hand: the vote gate votes NIL, the commit path
   * stops the node, and catch-up sync refuses the block when it is missing or
   * differs from this node's own root. The checks here (shape and hash only)
   * accept a block without one, so hand-built fixtures still pass them.
   */
  parentStateRoot?: string | null;
  /**
   * The per-table digests behind parentStateRoot (core/state-root.ts
   * computeStateTableDigests). NOT in the block hash: a receiver uses them only
   * to name the first table that differs from its own state. Not persisted, so
   * sync replies lack them. When present they must hash to parentStateRoot
   * exactly (checkBlockContentIntegrity refuses the block otherwise), so a
   * copy cannot be padded through them.
   */
  parentStateTables?: Record<string, string>;
  /**
   * Accounts joining the ledger in this block, the only way an account comes
   * to exist. Folded into the block hash via computeAccountRegistrationsHash
   * (signatures included), so dropping, adding or altering an entry breaks
   * hash verification on every receiver. Each entry must carry valid proof of
   * work and its own key's signature, and a block may carry at most
   * `accounts.max_registrations_per_block`; checkBlockOperationSignatures
   * refuses the block otherwise.
   *
   * Absent on most blocks; absent hashes as empty.
   */
  accountRegistrations?: AccountRegistration[];
  /**
   * BFT commit certificate proving this block's PARENT (block N-1) was
   * committed by 2/3+ of the validator set. Required for blocks N >= 2;
   * omitted for block 1 (whose parent is genesis). validateIncomingBlock cross-checks:
   *   - cert.height === block.number - 1
   *   - cert.blockHash === block.previousHash
   *   - verifyCommitCertificate succeeds against the supplied validator set
   */
  parentCertificate?: CommitCertificate;
  /**
   * Catch-up sync only: the commit certificate for THIS block, so the receiver
   * can confirm the validators finalized it before applying it. Without it the
   * newest block in a sync reply has nothing vouching for it (its proof only
   * arrives with the next block), and a dishonest peer could hand over a block
   * that was never committed. Not part of the block hash; checked against the
   * receiver's own validator set.
   */
  commitCertificate?: CommitCertificate;
  /**
   * The sender's copy of the validator set at block N-1 (when the
   * parentCertificate was signed). Informational only and never trusted:
   * validateIncomingBlock verifies the parentCertificate against the
   * receiver's OWN snapshot for that height, because a sender-supplied set
   * would let a dishonest peer certify a chain with keys it invented. Sync
   * replies still carry it; candidate blocks do not, and gossip strips it
   * (core/block-size.ts withoutUnreadBlockFields).
   */
  parentValidatorSnapshot?: ValidatorInfo[];
  /**
   * Hash of the parent block's commit certificate (computeCertHash).
   * Folded into this block's canonical hash. Required for BFT blocks
   * N >= 2 with a parentCertificate; null/omitted for block 1 and genesis. validateIncomingBlock cross-checks
   * computeCertHash(parentCertificate) against this field, so a tampered
   * cert can't ride alongside a valid block.
   */
  prevCommitCertHash?: string | null;
  /**
   * Validator-set changes carried by this block (Session 48). Each
   * change is signed by the affected account's ML-DSA key. Validation
   * verifies signatures + that each named account exists locally;
   * application happens in BftBlockProducer.onCommit after transaction
   * replay, deterministically using `now = block.timestamp`.
   *
   * Empty array OR omitted means the block carries no changes — same
   * effect either way.
   */
  validatorChanges?: ValidatorChange[];
  vouchOperations?: VouchOperation[];
  minerOperations?: MinerOperation[];
  panelOperations?: PanelOperation[];
  taggingOperations?: TaggingOperation[];
  /**
   * Double-sign evidence (schema v25). Shape is checked here (a malformed
   * entry rejects the block); whether it verifies against the validator's
   * key at the evidence height is checked at apply, where a failure skips.
   */
  evidence?: EquivocationEvidence[];
  /**
   * Approved protocol parameter changes (schema v25). Shape checked here;
   * approvals and bounds checked at apply, where a failure skips.
   */
  paramChanges?: ParamChange[];
  /**
   * Signed court operations (schema v27). Shape and signatures checked here
   * (a bad one rejects the block); whether each fits chain state is checked at
   * apply, where a misfit skips.
   */
  courtOperations?: CourtOperation[];
  /** Standing orders set, changed or stopped (core/standing-order.ts). */
  standingOperations?: StandingOperation[];
  /** The rules this block switches the chain to (core/rules-upgrade.ts). Absent on almost every block. */
  rulesUpgrade?: string | null;
  /**
   * Proof-of-human operations (human/operations.ts). Shape and every signature
   * checked here (a bad one refuses the block), and refused before the chain
   * switched to the proof-of-human rules; whether each fits chain state is
   * checked at apply, where a misfit skips.
   */
  humanOperations?: HumanOperation[];
  /**
   * The proposer and its ECVRF proof (schema v34, core/consensus/block-vrf.ts).
   * Shape and hash checked here; whether the proof verifies against the
   * proposer's registered key needs local state and is checked by the vote
   * gate and catch-up sync (blockVrfProblem).
   */
  proposerId?: string | null;
  proposerRound?: number | null;
  vrfProof?: string | null;
  parentSeed?: string | null;
}

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Default timestamp drift window. Blocks whose timestamp is more than
 * this many seconds away from the validator's local clock are rejected.
 *
 * Why this exists (Session 44): Session 40 promoted the day cycle to a
 * deterministic chain event keyed off block.timestamp. A malicious or
 * clock-broken proposer could otherwise stamp a block with timestamp =
 * year 2099, and the cycle loop would advance every honest validator's
 * cycle state thousands of days forward in a single onCommit. The
 * 1000-iteration safety bound (also Session 40) caps the damage but
 * doesn't prevent it. Rejecting out-of-window blocks at validation
 * time closes the surface.
 *
 * 300s = 5 minutes. Generous enough that ordinary clock skew between
 * laptops doesn't cause false rejections, tight enough that a
 * compromised proposer can't shift the chain meaningfully.
 */
export const DEFAULT_MAX_TIMESTAMP_DRIFT_SEC = 300;

/**
 * Pure check: is `blockTimestampSec` within `maxDriftSec` of `nowSec`?
 *
 * Returns `{valid: true}` when the absolute difference is within the
 * window, otherwise `{valid: false, error: '<message>'}` with a
 * specific reason (too far in the past or future). Used by
 * validateIncomingBlock and BftBlockProducer's live-gossip path.
 */
export function validateBlockTimestamp(
  blockTimestampSec: number,
  nowSec: number,
  maxDriftSec: number = DEFAULT_MAX_TIMESTAMP_DRIFT_SEC,
): ValidationResult {
  if (typeof blockTimestampSec !== 'number' || !Number.isFinite(blockTimestampSec)) {
    return { valid: false, error: 'block timestamp must be a finite number' };
  }
  const drift = blockTimestampSec - nowSec;
  if (drift > maxDriftSec) {
    return {
      valid: false,
      error: `block timestamp ${blockTimestampSec} is ${drift}s in the future, exceeds drift window ${maxDriftSec}s`,
    };
  }
  if (drift < -maxDriftSec) {
    return {
      valid: false,
      error: `block timestamp ${blockTimestampSec} is ${-drift}s in the past, exceeds drift window ${maxDriftSec}s`,
    };
  }
  return { valid: true };
}

/**
 * Validate a block received over the wire. Returns {valid, error} so callers
 * can log + ban without throwing through the network handler.
 */
export function validateIncomingBlock(
  db: DatabaseSync,
  consensus: IConsensusEngine,
  payload: IncomingBlockPayload,
  senderId: string,
  senderPublicKey: string,
  opts: {
    allowMissingTxIds?: boolean;
    allowMissingTransactions?: boolean;
    /**
     * Validator set used to verify payload.parentCertificate. Every block
     * N >= 2 MUST carry a valid parentCertificate or it's rejected.
     */
    bftValidatorSet: IValidatorSet;
    /**
     * Skip step 1 (is the SENDER a current validator). Catch-up sync sets
     * this: the sender is whichever peer answered, and the local validator
     * set is the set as of the old height being replayed, so a current
     * validator who joined later would be wrongly refused. The block is
     * proven by its certificates instead.
     */
    skipProducerCheck?: boolean;
    /** Forwarded to verifyCommitCertificate. */
    skipCertTimestampWindow?: boolean;
    /**
     * Override the drift window. Default is DEFAULT_MAX_TIMESTAMP_DRIFT_SEC
     * (300s / 5 min). Tests pin this; production callers leave it default.
     */
    maxTimestampDriftSec?: number;
    /**
     * Skip the block-timestamp drift check. Required for catch-up sync,
     * since historical blocks legitimately have old timestamps. Live
     * gossip MUST leave this false to enforce the bound.
     */
    skipBlockTimestampWindow?: boolean;
    /** Override "now" for deterministic tests. */
    nowSec?: number;
    /** Skip MAX_BLOCK_BYTES (catch-up sync; see checkBlockContentIntegrity). */
    skipSizeLimit?: boolean;
  },
): ValidationResult {
  // 1. Producer authentication
  if (!opts.skipProducerCheck && !consensus.validateBlockProducer(senderId, senderPublicKey)) {
    return {
      valid: false,
      error: `Block producer ${senderId} (${senderPublicKey.slice(0, 16)}…) is not an accepted block producer`,
    };
  }

  // 2. Height contiguity
  const prev = getLatestBlock(db);
  if (!prev) {
    return { valid: false, error: 'No local genesis block — cannot validate against empty chain' };
  }
  if (typeof payload.number !== 'number') {
    return { valid: false, error: 'Block number missing or not a number' };
  }
  if (payload.number !== prev.number + 1) {
    return {
      valid: false,
      error: `Height gap: expected ${prev.number + 1}, got ${payload.number}`,
    };
  }

  // 3. PrevHash chain
  if (payload.previousHash !== prev.hash) {
    return {
      valid: false,
      error: `Previous hash mismatch: local=${prev.hash.slice(0, 12)}, payload=${(payload.previousHash ?? '').slice(0, 12)}`,
    };
  }

  // 3b. Timestamp drift (Session 44). Reject blocks whose timestamp is
  //     more than `maxTimestampDriftSec` (default 300s) away from the
  //     local clock. Closes the year-2099 attack surface opened by the
  //     chain-driven day cycle (Session 40): a malicious proposer could
  //     otherwise stamp a block far in the future and force the cycle
  //     loop to advance honest validators' state by thousands of days
  //     in a single onCommit. Catch-up sync MUST pass
  //     skipBlockTimestampWindow because historical blocks legitimately
  //     have old timestamps.
  if (!opts.skipBlockTimestampWindow) {
    if (typeof payload.timestamp !== 'number') {
      return { valid: false, error: 'Block timestamp missing or not a number' };
    }
    const tsCheck = validateBlockTimestamp(
      payload.timestamp,
      opts.nowSec ?? Math.floor(Date.now() / 1000),
      opts.maxTimestampDriftSec ?? DEFAULT_MAX_TIMESTAMP_DRIFT_SEC,
    );
    if (!tsCheck.valid) {
      return tsCheck;
    }
  }

  // 4-7. The block's contents must be the ones its hash commits to.
  const integrity = checkBlockContentIntegrity(payload, {
    allowMissingTxIds: opts.allowMissingTxIds,
    allowMissingTransactions: opts.allowMissingTransactions,
    skipSizeLimit: opts.skipSizeLimit,
  });
  if (!integrity.valid) return integrity;

  // 8. BFT commit-certificate verification (Session 22).
  //    Skipped for block 1, whose parent is genesis (which doesn't have a
  //    BFT cert because it predates the validator set). Required for every
  //    later block.
  {
    if (payload.number === 1) {
      // Block 1 chains to genesis; no parent cert required. If a cert is
      // present we silently ignore it.
    } else if (payload.parentCertificate === undefined) {
      return {
        valid: false,
        error: `Block ${payload.number} missing parentCertificate (BFT consensus requires proof that block ${payload.number - 1} was committed)`,
      };
    } else {
      const cert = payload.parentCertificate;
      // Shape first: everything below compares and hashes its fields.
      const shape = certificateShapeProblem(cert);
      if (shape) {
        return { valid: false, error: `parentCertificate is malformed: ${shape}` };
      }
      if (cert.height !== payload.number - 1) {
        return {
          valid: false,
          error: `parentCertificate.height ${cert.height} != block.number - 1 (${payload.number - 1})`,
        };
      }
      if (cert.blockHash !== payload.previousHash) {
        return {
          valid: false,
          error: `parentCertificate.blockHash does not match block.previousHash`,
        };
      }
      // Cert-in-block-hash promotion: the cert hash committed in the
      // block header must match the actual parentCertificate. This is
      // the cryptographic seal — once verified, a tampered cert can't
      // ride alongside a valid block, because the block hash already
      // committed to the unmodified cert at production time.
      const actualCertHash = computeCertHash(cert);
      const claimedCertHash = payload.prevCommitCertHash ?? null;
      if (claimedCertHash === null) {
        return {
          valid: false,
          error: `Block ${payload.number} has parentCertificate but no prevCommitCertHash committed in the header`,
        };
      }
      if (claimedCertHash !== actualCertHash) {
        return {
          valid: false,
          error: `prevCommitCertHash mismatch: header committed ${claimedCertHash.slice(0, 12)}…, parentCertificate hashes to ${actualCertHash.slice(0, 12)}…`,
        };
      }
      // Verify against OUR OWN record of who the validators were at the
      // parent's height, never against a list the sender supplies.
      //
      // This used to prefer payload.parentValidatorSnapshot, the sender's
      // claim about who the validators were. A peer answering a sync request
      // could invent a validator set of keys it controls, sign a certificate
      // with them, and the receiver checked those signatures against the
      // invented set and accepted a chain nobody had committed. Our own
      // snapshot is built while applying earlier blocks, which this node
      // already verified, so it cannot be steered by the sender.
      //
      // The live set is the fallback only when no snapshot was ever recorded
      // (a chain that predates snapshots); at the parent's height it is the
      // same set unless a validator change applied since.
      const localSnapshot = blockStore(db).findValidatorSnapshot(payload.number - 1);
      const certVerifierSet =
        localSnapshot && localSnapshot.length > 0
          ? new SnapshotValidatorSet(localSnapshot)
          : opts.bftValidatorSet;
      const certResult = verifyCommitCertificate(cert, certVerifierSet, {
        skipTimestampWindow: opts.skipCertTimestampWindow,
        chainDomain: chainDomainFor(db),
      });
      if (!certResult.valid) {
        return {
          valid: false,
          error: `parentCertificate verification failed: ${certResult.error}`,
        };
      }
    }
  }

  // 9. Every operation's signature, checked against its signer's key.
  const opSigs = checkBlockOperationSignatures(db, payload);
  if (!opSigs.valid) return opSigs;

  // 10. The proposer's VRF proof over the parent's seed, against the key the
  //     proposer registered (core/consensus/block-vrf.ts). Without it a block
  //     leaves no seed, so the chain refuses it.
  const vrfProblem = blockVrfProblem(db, payload, { validatorSet: opts.bftValidatorSet });
  if (vrfProblem) return { valid: false, error: vrfProblem };

  return { valid: true };
}

/**
 * Verify every signed operation a block carries against its signer's public
 * key. Runs in catch-up sync (validateIncomingBlock) and in the live vote gate
 * (BftBlockProducer.validateStashedBlock), so a proposer cannot slip a forged
 * operation past the validators that vote on it.
 *
 * A signer may be an account this same block registers (sign up, then
 * immediately request a panel or register a product). Those keys come from the
 * block's own accountRegistrations; before this, such a block committed live
 * and then failed "not found locally" on every syncing node, which banned the
 * honest peer and stopped there.
 *
 * Preconditions (already a validator, enough balance, and so on) are not
 * checked here; the apply step skips an operation that cannot apply.
 */
export function checkBlockOperationSignatures(
  db: DatabaseSync,
  payload: IncomingBlockPayload,
): ValidationResult {
  // Whatever a malformed op does to the verifiers, it is a bad block, never a
  // crash of the validator checking it.
  try {
    const shape = checkOperationListShapes(payload);
    if (!shape.valid) return shape;
    // Account registrations: at most the per-block cap, no account twice, and
    // each one's proof of work (at the difficulty in force for this block's
    // timestamp) and own-key signature. Any failure makes the whole block
    // invalid (core/account-registration.ts).
    const registrations = blockAccountRegistrationsProblem(db, payload.accountRegistrations, payload.timestamp);
    if (registrations) return { valid: false, error: registrations };
    return checkBlockOperationSignaturesInner(db, payload);
  } catch (err) {
    return {
      valid: false,
      error: `operation signatures could not be checked: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function checkBlockOperationSignaturesInner(
  db: DatabaseSync,
  payload: IncomingBlockPayload,
): ValidationResult {
  const aStore = accountStore(db);
  const registeredHere = new Map<string, string>();
  for (const reg of payload.accountRegistrations ?? []) {
    if (reg && typeof reg.accountId === 'string' && typeof reg.publicKey === 'string') {
      // Only a registration whose id really is derived from its key (the
      // apply step rejects any other), and first-wins like apply.
      if (!registeredHere.has(reg.accountId) && deriveAccountId(reg.publicKey) === reg.accountId) {
        registeredHere.set(reg.accountId, reg.publicKey);
      }
    }
  }
  const signerKey = (accountId: string): string | null =>
    aStore.findById(accountId)?.publicKey ?? registeredHere.get(accountId) ?? null;
  // Every lane below is signed for one chain (network id + genesis hash).
  const domain = chainDomain(db);

  // 9. Validator changes (core/consensus/validator-change.ts): every signature
  //    on each, so the apply step can trust them. Whether one can apply is for
  //    the apply step, which skips it if not. The count is capped because each
  //    costs signature checks on every node.
  if (payload.validatorChanges !== undefined && payload.validatorChanges !== null) {
    if (!Array.isArray(payload.validatorChanges)) {
      return { valid: false, error: 'validatorChanges must be an array' };
    }
    const enrollments = payload.validatorChanges.filter((c) => c?.type === 'enroll').length;
    if (enrollments > MAX_ENROLLMENTS_PER_BLOCK) {
      return { valid: false, error: `block carries ${enrollments} enrollments, more than ${MAX_ENROLLMENTS_PER_BLOCK}` };
    }
    if (payload.validatorChanges.length > MAX_VALIDATOR_CHANGES_PER_BLOCK) {
      return {
        valid: false,
        error: `block carries ${payload.validatorChanges.length} validator changes, more than ${MAX_VALIDATOR_CHANGES_PER_BLOCK}`,
      };
    }
    for (let i = 0; i < payload.validatorChanges.length; i++) {
      const change = payload.validatorChanges[i];
      if (typeof change?.accountId !== 'string') {
        return { valid: false, error: `validatorChanges[${i}] missing accountId` };
      }
      const account = signerKey(change.accountId);
      if (!account) {
        return {
          valid: false,
          error: `validatorChanges[${i}].accountId ${change.accountId} is not a known account (not registered on this chain or in this block)`,
        };
      }
      if (!verifyValidatorChange(change, account, domain)) {
        return {
          valid: false,
          error: `validatorChanges[${i}] is malformed or a signature on it does not verify (${change.accountId})`,
        };
      }
    }
  }

  // Vouch operations: each must carry a signature that verifies against the
  // voucher's account public key. Structural/precondition checks (self-vouch,
  // missing vouch, etc.) are the apply step's concern - it throws and the block
  // fails to apply locally, which the dry run catches.
  if (payload.vouchOperations && payload.vouchOperations.length > 0) {
    if (!Array.isArray(payload.vouchOperations)) {
      return { valid: false, error: 'vouchOperations must be an array' };
    }
    for (let i = 0; i < payload.vouchOperations.length; i++) {
      const op = payload.vouchOperations[i];
      if (typeof op?.voucherId !== 'string') {
        return { valid: false, error: `vouchOperations[${i}] missing voucherId` };
      }
      const account = signerKey(op.voucherId);
      if (!account) {
        return {
          valid: false,
          error: `vouchOperations[${i}].voucherId ${op.voucherId} is not a known account (not registered on this chain or in this block)`,
        };
      }
      if (!verifyVouchOperation(op, account, domain)) {
        return {
          valid: false,
          error: `vouchOperations[${i}] signature does not verify against ${op.voucherId}`,
        };
      }
    }
  }

  if (payload.minerOperations && payload.minerOperations.length > 0) {
    if (!Array.isArray(payload.minerOperations)) {
      return { valid: false, error: 'minerOperations must be an array' };
    }
    for (let i = 0; i < payload.minerOperations.length; i++) {
      const op = payload.minerOperations[i];
      if (typeof op?.accountId !== 'string') {
        return { valid: false, error: `minerOperations[${i}] missing accountId` };
      }
      const account = signerKey(op.accountId);
      if (!account) {
        return {
          valid: false,
          error: `minerOperations[${i}].accountId ${op.accountId} is not a known account (not registered on this chain or in this block)`,
        };
      }
      if (!verifyMinerOperation(op, account, domain)) {
        return {
          valid: false,
          error: `minerOperations[${i}] signature does not verify against ${op.accountId}`,
        };
      }
    }
  }

  if (payload.panelOperations && payload.panelOperations.length > 0) {
    if (!Array.isArray(payload.panelOperations)) {
      return { valid: false, error: 'panelOperations must be an array' };
    }
    for (let i = 0; i < payload.panelOperations.length; i++) {
      const op = payload.panelOperations[i];
      // Both op types are signed by op.accountId (applicant for create, the
      // scoring miner's account for score), so the same key resolves the signer.
      if (typeof op?.accountId !== 'string') {
        return { valid: false, error: `panelOperations[${i}] missing accountId` };
      }
      const account = signerKey(op.accountId);
      if (!account) {
        return {
          valid: false,
          error: `panelOperations[${i}].accountId ${op.accountId} is not a known account (not registered on this chain or in this block)`,
        };
      }
      if (!verifyPanelOperation(op, account, domain)) {
        return {
          valid: false,
          error: `panelOperations[${i}] signature does not verify against ${op.accountId}`,
        };
      }
    }
  }

  if (payload.taggingOperations && payload.taggingOperations.length > 0) {
    if (!Array.isArray(payload.taggingOperations)) {
      return { valid: false, error: 'taggingOperations must be an array' };
    }
    for (let i = 0; i < payload.taggingOperations.length; i++) {
      const op = payload.taggingOperations[i];
      // All four tagging op types are signed by op.accountId (the registrant /
      // tagger), so one key resolves the signer.
      if (typeof op?.accountId !== 'string') {
        return { valid: false, error: `taggingOperations[${i}] missing accountId` };
      }
      const account = signerKey(op.accountId);
      if (!account) {
        return {
          valid: false,
          error: `taggingOperations[${i}].accountId ${op.accountId} is not a known account (not registered on this chain or in this block)`,
        };
      }
      if (!verifyTaggingOperation(op, account, domain)) {
        return {
          valid: false,
          error: `taggingOperations[${i}] signature does not verify against ${op.accountId}`,
        };
      }
    }
  }

  // Court operations: signed by op.accountId over bytes that name this
  // network and this genesis block (court/court-operation.ts).
  if (payload.courtOperations && payload.courtOperations.length > 0) {
    const binding = chainBinding(db);
    for (let i = 0; i < payload.courtOperations.length; i++) {
      const op = payload.courtOperations[i];
      const account = typeof op?.accountId === 'string' ? signerKey(op.accountId) : null;
      if (!account) {
        return { valid: false, error: `courtOperations[${i}] is not signed by a known account` };
      }
      if (!verifyCourtOperation(op, account, binding)) {
        return { valid: false, error: `courtOperations[${i}] signature does not verify against ${op.accountId}` };
      }
    }
  }

  for (const [i, op] of (payload.standingOperations ?? []).entries()) {
    const account = signerKey(op.accountId);
    if (!account) return { valid: false, error: `standingOperations[${i}] is not signed by a known account` };
    if (!verifyStandingOperation(op, account, domain)) {
      return { valid: false, error: `standingOperations[${i}] signature does not verify against ${op.accountId}` };
    }
  }

  const human = payload.humanOperations ?? [];
  if (human.length > 0) {
    // A computer on older rules refuses these outright, so none ride before the switch.
    if (!humanRulesActive(db)) return { valid: false, error: 'humanOperations before the chain switched to the proof-of-human rules' };
    for (const [i, op] of human.entries()) {
      const problem = humanSignatureProblem(op, domain, signerKey);
      if (problem) return { valid: false, error: `humanOperations[${i}] ${problem}` };
    }
  }

  return { valid: true };
}

/**
 * Convert a validated IncomingBlockPayload into a core Block ready to insert.
 * Drops the txIds field (it's not part of the persisted block) and parses the
 * rebaseEvent if present.
 */
export function payloadToBlock(payload: IncomingBlockPayload): Block {
  return {
    number: payload.number,
    day: payload.day,
    timestamp: payload.timestamp,
    previousHash: payload.previousHash,
    hash: payload.hash,
    merkleRoot: payload.merkleRoot,
    transactionCount: payload.transactionCount,
    rebaseEvent: payload.rebaseEvent as Block['rebaseEvent'],
    prevCommitCertHash: payload.prevCommitCertHash ?? null,
    // Session 51: persist validatorChanges so sync replies can ship
    // them. Empty array (no changes this block) is normalized to null
    // for storage efficiency and parity with other "absent" fields.
    validatorChanges:
      payload.validatorChanges && payload.validatorChanges.length > 0
        ? payload.validatorChanges
        : null,
    // Same normalisation for on-chain account registrations, and for the same
    // reason: a node catching up months later has to replay them to arrive at
    // the correct current account set, so they must survive into storage.
    accountRegistrations:
      payload.accountRegistrations && payload.accountRegistrations.length > 0
        ? payload.accountRegistrations
        : null,
    vouchOperations:
      payload.vouchOperations && payload.vouchOperations.length > 0
        ? payload.vouchOperations
        : null,
    minerOperations:
      payload.minerOperations && payload.minerOperations.length > 0
        ? payload.minerOperations
        : null,
    panelOperations:
      payload.panelOperations && payload.panelOperations.length > 0
        ? payload.panelOperations
        : null,
    taggingOperations:
      payload.taggingOperations && payload.taggingOperations.length > 0
        ? payload.taggingOperations
        : null,
    evidence: payload.evidence && payload.evidence.length > 0 ? payload.evidence : null,
    paramChanges: payload.paramChanges && payload.paramChanges.length > 0 ? payload.paramChanges : null,
    parentStateRoot: typeof payload.parentStateRoot === 'string' ? payload.parentStateRoot : null,
    courtOperations: payload.courtOperations && payload.courtOperations.length > 0 ? payload.courtOperations : null,
    proposerId: typeof payload.proposerId === 'string' ? payload.proposerId : null,
    proposerRound: typeof payload.proposerRound === 'number' ? payload.proposerRound : null,
    vrfProof: typeof payload.vrfProof === 'string' ? payload.vrfProof : null,
    parentSeed: typeof payload.parentSeed === 'string' ? payload.parentSeed : null,
    standingOperations: payload.standingOperations && payload.standingOperations.length > 0 ? payload.standingOperations : null,
    humanOperations: payload.humanOperations && payload.humanOperations.length > 0 ? payload.humanOperations : null,
    rulesUpgrade: typeof payload.rulesUpgrade === 'string' ? payload.rulesUpgrade : null,
  };
}

/**
 * Check that a block's contents are exactly what its hash commits to: the
 * hash re-derives from the header fields and every operation list, the merkle
 * root re-derives from the transaction ids, and the shipped transactions are
 * exactly those ids, once each.
 *
 * The hash is what validators sign. If the contents are not pinned to it, a
 * proposer can send different transactions or operations to different
 * validators under the same hash, every one of them votes for "the same"
 * block, and each then applies something different at commit. So this runs on
 * every path that takes a block from a peer: live consensus (before a block is
 * stashed and again before voting for it), gossip and catch-up sync.
 *
 * No local state is read, so it can run before anything else is known about
 * the sender.
 */
export function checkBlockContentIntegrity(
  payload: IncomingBlockPayload,
  opts: {
    allowMissingTxIds?: boolean;
    allowMissingTransactions?: boolean;
    /**
     * Skip MAX_BLOCK_BYTES. Catch-up sync sets this: a block it replays is
     * proven final by its commit certificate, and refusing a final block
     * would leave the node stuck below it for good. The limit binds where it
     * matters, before anyone votes (the producer's admission and vote gate).
     */
    skipSizeLimit?: boolean;
  } = {},
): ValidationResult {
  // Size before anything else, so an oversized copy costs one measurement.
  // A block over the limit could not reach every node in one message
  // (core/block-size.ts), so no validator may vote for one.
  if (!opts.skipSizeLimit) {
    const bytes = blockContentBytes(payload);
    if (bytes > MAX_BLOCK_BYTES) {
      return { valid: false, error: `block is ${bytes} bytes, more than the limit of ${MAX_BLOCK_BYTES}` };
    }
  }
  // Shape first. Every lane must be a list of objects with a string
  // signature (registrations: fully formed). Before this, a lane shipped as
  // {} or 5 hashed as "empty", skipped the signature checks, and then threw
  // while being applied on every node, outside any per-operation protection:
  // one malicious proposer could stop the chain.
  const shape = checkOperationListShapes(payload);
  if (!shape.valid) return shape;
  // The per-table digests ride outside the hash and outside MAX_BLOCK_BYTES.
  // Unchecked, they could hold anything (a padded copy of a real block had a
  // different content digest, and the first copy a node saw won). Now they
  // must be exactly the digests behind the parentStateRoot the hash commits
  // to, so there is one valid value, or be left out.
  const tables = (payload as unknown as Record<string, unknown>).parentStateTables;
  if (tables !== undefined && stateRootFromTableDigests(tables) !== (payload.parentStateRoot ?? null)) {
    return { valid: false, error: 'parentStateTables are not the per-table digests behind parentStateRoot' };
  }
  try {
    return checkBlockContentIntegrityInner(payload, opts);
  } catch (err) {
    return {
      valid: false,
      error: `block contents could not be checked: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const OPERATION_LANES = [
  'validatorChanges',
  'vouchOperations',
  'minerOperations',
  'panelOperations',
  'taggingOperations',
  'courtOperations',
  'standingOperations',
  'humanOperations',
] as const;

/**
 * Block-level court rules, on the payload alone (so every node agrees): at
 * most MAX_COURT_OPS_PER_BLOCK operations, each signature once, and the
 * same-block freeze rule. Payments apply before court operations in a block,
 * so without this a defendant who saw a filing in gossip could race an earned
 * payment into the very block that files against it. The freeze holds from
 * the filing block on (court/freeze.ts).
 */
function courtLaneProblem(payload: IncomingBlockPayload): string | null {
  const ops = payload.courtOperations;
  if (!Array.isArray(ops) || ops.length === 0) return null;
  if (ops.length > MAX_COURT_OPS_PER_BLOCK) {
    return `courtOperations carries ${ops.length} entries, more than ${MAX_COURT_OPS_PER_BLOCK}`;
  }
  const keys = new Set<string>();
  const defendants = new Set<string>();
  let bytes = 0;
  let poolOps = 0;
  for (const op of ops) {
    if (isCourtPoolOperation(op) && ++poolOps > MAX_COURT_POOL_OPS_PER_BLOCK) {
      return `courtOperations carries more than ${MAX_COURT_POOL_OPS_PER_BLOCK} filings, trial demands and appeals`;
    }
    // One operation once, however its signature is written (court-operation.ts courtOpContentKey).
    const key = courtOpContentKey(op);
    if (keys.has(key)) return 'courtOperations repeats an operation';
    keys.add(key);
    bytes += courtOpWireBytes(op);
    if (op.type === 'court_file') defendants.add(op.defendantId);
  }
  if (bytes > MAX_COURT_LANE_BYTES) return `courtOperations carries ${bytes} bytes, more than ${MAX_COURT_LANE_BYTES}`;
  for (const tx of payload.transactions ?? []) {
    if (tx && tx.pointType === 'earned' && defendants.has(tx.from)) {
      return `block files a court case against ${tx.from} and also carries an earned payment from it`;
    }
  }
  return null;
}

function checkOperationListShapes(payload: IncomingBlockPayload): ValidationResult {
  const p = payload as unknown as Record<string, unknown>;
  // A marker names rules this node knows, or the block is not one it can follow.
  const rules = rulesUpgradeShapeProblem(p.rulesUpgrade);
  if (rules) return { valid: false, error: rules };
  for (const lane of OPERATION_LANES) {
    const list = p[lane];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) return { valid: false, error: `${lane} must be an array` };
    // The panel lane is bounded: so many ops in all, and so many new
    // verification requests (panel-operation.ts MAX_PANEL_CREATES_PER_BLOCK).
    if (lane === 'panelOperations') {
      const size = blockPanelLaneSizeProblem(list);
      if (size) return { valid: false, error: size };
    }
    if (lane === 'standingOperations' && list.length > MAX_STANDING_OPS_PER_BLOCK) {
      return { valid: false, error: `${lane} carries ${list.length} entries, more than ${MAX_STANDING_OPS_PER_BLOCK}` };
    }
    // Shapes, the size cap and repeats, all at once (human/operations.ts).
    if (lane === 'humanOperations') {
      const problem = humanLaneProblem(list);
      if (problem) return { valid: false, error: problem };
      continue;
    }
    for (let i = 0; i < list.length; i++) {
      const op = list[i] as Record<string, unknown> | null;
      if (op === null || typeof op !== 'object' || Array.isArray(op) || typeof op.signature !== 'string') {
        return { valid: false, error: `${lane}[${i}] is not a signed operation` };
      }
      // Panel and tagging ops are checked field by field: only the fields the
      // op signs may ride (no unsigned extras), and a panel's evidence host must
      // be a plain web address, so a proposer cannot park junk on chain.
      const problem =
        lane === 'panelOperations'
          ? panelOperationShapeProblem(op)
          : lane === 'taggingOperations'
            ? taggingOperationShapeProblem(op)
            : lane === 'courtOperations'
              ? courtOperationShapeProblem(op)
              : lane === 'standingOperations'
                ? standingOperationShapeProblem(op)
                : null;
      if (problem) return { valid: false, error: `${lane}[${i}]: ${problem}` };
    }
  }
  const court = courtLaneProblem(payload);
  if (court) return { valid: false, error: court };
  const regs = p.accountRegistrations;
  if (regs !== undefined && regs !== null) {
    if (!Array.isArray(regs)) return { valid: false, error: 'accountRegistrations must be an array' };
    for (let i = 0; i < regs.length; i++) {
      const problem = accountRegistrationShapeProblem(regs[i]);
      if (problem) return { valid: false, error: `accountRegistrations[${i}]: ${problem}` };
    }
  }
  const evidence = p.evidence;
  if (evidence !== undefined && evidence !== null) {
    if (!Array.isArray(evidence)) return { valid: false, error: 'evidence must be an array' };
    if (evidence.length > MAX_EVIDENCE_PER_BLOCK) {
      return { valid: false, error: `evidence carries ${evidence.length} entries, more than ${MAX_EVIDENCE_PER_BLOCK}` };
    }
    const seen = new Set<string>();
    for (let i = 0; i < evidence.length; i++) {
      const problem = evidenceShapeProblem(evidence[i]);
      if (problem) return { valid: false, error: `evidence[${i}]: ${problem}` };
      const h = evidenceHash(evidence[i] as EquivocationEvidence);
      if (seen.has(h)) return { valid: false, error: `evidence[${i}] repeats an offense already in this block` };
      seen.add(h);
    }
  }
  const paramChanges = p.paramChanges;
  if (paramChanges !== undefined && paramChanges !== null) {
    if (!Array.isArray(paramChanges)) return { valid: false, error: 'paramChanges must be an array' };
    if (paramChanges.length > MAX_PARAM_CHANGES_PER_BLOCK) {
      return {
        valid: false,
        error: `paramChanges carries ${paramChanges.length} entries, more than ${MAX_PARAM_CHANGES_PER_BLOCK}`,
      };
    }
    const seen = new Set<string>();
    for (let i = 0; i < paramChanges.length; i++) {
      const problem = paramChangeShapeProblem(paramChanges[i]);
      if (problem) return { valid: false, error: `paramChanges[${i}]: ${problem}` };
      const id = (paramChanges[i] as ParamChange).proposalId;
      if (seen.has(id)) return { valid: false, error: `paramChanges[${i}] repeats proposal ${id} in this block` };
      seen.add(id);
    }
  }
  return { valid: true };
}

/**
 * The hash a block payload's contents commit to: the header fields, the hash
 * of every operation lane, the parent state root, and the proposer with its
 * VRF proof (core/block.ts computeBlockHash). Shapes are the caller's job
 * (checkBlockContentIntegrity checks them first).
 */
export function computeBlockPayloadHash(payload: IncomingBlockPayload): string {
  const claimedCertHash = payload.prevCommitCertHash ?? null;
  const validatorChangesHash =
    payload.validatorChanges && payload.validatorChanges.length > 0
      ? computeValidatorChangesHash(payload.validatorChanges)
      : null;
  const accountRegistrationsHash =
    payload.accountRegistrations && payload.accountRegistrations.length > 0
      ? computeAccountRegistrationsHash(payload.accountRegistrations)
      : null;
  // Same re-derivation for vouch operations: a producer that swaps, drops or
  // reorders them breaks the hash and the block is rejected.
  const vouchOperationsHash =
    payload.vouchOperations && payload.vouchOperations.length > 0
      ? computeVouchOperationsHash(payload.vouchOperations)
      : null;
  const minerOperationsHash =
    payload.minerOperations && payload.minerOperations.length > 0
      ? computeMinerOperationsHash(payload.minerOperations)
      : null;
  const panelOperationsHash =
    payload.panelOperations && payload.panelOperations.length > 0
      ? computePanelOperationsHash(payload.panelOperations)
      : null;
  const taggingOperationsHash =
    payload.taggingOperations && payload.taggingOperations.length > 0
      ? computeTaggingOperationsHash(payload.taggingOperations)
      : null;
  const evidenceListHash =
    payload.evidence && payload.evidence.length > 0 ? computeEvidenceListHash(payload.evidence) : null;
  const paramChangesHash =
    payload.paramChanges && payload.paramChanges.length > 0 ? computeParamChangesHash(payload.paramChanges) : null;
  const parentStateRoot = payload.parentStateRoot ?? null;
  const courtOperationsHash =
    payload.courtOperations && payload.courtOperations.length > 0 ? computeCourtOperationsHash(payload.courtOperations) : null;
  const vrf = blockVrfOf(payload);
  const standingOperationsHash =
    payload.standingOperations && payload.standingOperations.length > 0
      ? computeStandingOperationsHash(payload.standingOperations)
      : null;
  const humanOperationsHash =
    payload.humanOperations && payload.humanOperations.length > 0 ? computeHumanOperationsHash(payload.humanOperations) : null;
  return computeBlockHash(
    payload.number,
    payload.previousHash,
    payload.timestamp,
    payload.merkleRoot,
    payload.day,
    claimedCertHash,
    validatorChangesHash,
    accountRegistrationsHash,
    vouchOperationsHash,
    minerOperationsHash,
    panelOperationsHash,
    taggingOperationsHash,
    evidenceListHash,
    paramChangesHash,
    parentStateRoot,
    courtOperationsHash,
    vrf,
    standingOperationsHash,
    typeof payload.rulesUpgrade === 'string' ? payload.rulesUpgrade : null,
    humanOperationsHash,
  );
}

function checkBlockContentIntegrityInner(
  payload: IncomingBlockPayload,
  opts: { allowMissingTxIds?: boolean; allowMissingTransactions?: boolean },
): ValidationResult {
  // 4. Hash integrity. prevCommitCertHash (Session 39, cert-in-block-hash
  // promotion) folds the parent commit cert into the block hash. For
  // for block 1 and genesis the field is treated as null
  // when missing — empty-string concatenation produces the same hash as
  // the legacy form. Cert/hash cross-check happens in step 8 below.
  //
  // validatorChangesHash (Session 52) folds THIS block's validator
  // changes into the hash. We re-derive it from payload.validatorChanges
  // so the producer can't lie about which changes were committed —
  // any swap, drop, or reorder breaks the hash and rejects the block.
  //
  // accountRegistrationsHash does the same for the accounts joining in this
  // block. Re-derived from the payload for the same reason: without it a
  // producer could drop a registration from the list it ships while keeping
  // the hash, and receivers would commit a block whose transactions later
  // reference an account they were never told about.
  //
  // The parent state root is a hash input, so it must be exactly a root's
  // shape: 64 lowercase hex characters (or absent). Whether it is the RIGHT
  // root needs local state and is checked by the vote gate, the commit path
  // and catch-up sync (core/state-root.ts checkParentStateRoot).
  const parentStateRoot = payload.parentStateRoot ?? null;
  if (parentStateRoot !== null && (typeof parentStateRoot !== 'string' || !/^[0-9a-f]{64}$/.test(parentStateRoot))) {
    return { valid: false, error: 'parentStateRoot is not a 64-character lowercase hex digest' };
  }
  // Proposer and VRF proof: exactly their shapes (or both absent), since they
  // are hash input.
  const vrfShape = blockVrfShapeProblem(payload);
  if (vrfShape) return { valid: false, error: vrfShape };
  const expectedHash = computeBlockPayloadHash(payload);
  if (payload.hash !== expectedHash) {
    return {
      valid: false,
      error: `Block hash mismatch: expected ${expectedHash.slice(0, 12)}, got ${(payload.hash ?? '').slice(0, 12)}`,
    };
  }

  // 5 & 6. Merkle integrity + transaction count consistency
  if (payload.txIds === undefined) {
    if (!opts.allowMissingTxIds) {
      return { valid: false, error: 'Block payload missing txIds (cannot verify merkleRoot)' };
    }
    // back-compat path: trust merkleRoot since we can't re-derive
  } else {
    if (!Array.isArray(payload.txIds)) {
      return { valid: false, error: 'Block payload txIds is not an array' };
    }
    if (payload.txIds.length !== payload.transactionCount) {
      return {
        valid: false,
        error: `Transaction count mismatch: txIds.length=${payload.txIds.length}, transactionCount=${payload.transactionCount}`,
      };
    }
    const expectedMerkle = computeMerkleRoot(payload.txIds);
    if (expectedMerkle !== payload.merkleRoot) {
      return {
        valid: false,
        error: `Merkle root mismatch: expected ${expectedMerkle.slice(0, 12)}, got ${payload.merkleRoot.slice(0, 12)}`,
      };
    }
  }

  // 7. Transaction-data consistency. When the payload ships full transactions
  //    for replay, every id in txIds must have exactly one matching entry.
  //    A producer claiming "block contains tx X" but shipping different tx
  //    bodies is rejected.
  if (payload.transactions === undefined) {
    if (!opts.allowMissingTransactions && payload.transactionCount > 0) {
      return {
        valid: false,
        error: 'Block payload missing transactions (cannot replay state)',
      };
    }
  } else {
    if (!Array.isArray(payload.transactions)) {
      return { valid: false, error: 'Block payload transactions is not an array' };
    }
    if (payload.transactions.length !== payload.transactionCount) {
      return {
        valid: false,
        error: `transactions.length=${payload.transactions.length} != transactionCount=${payload.transactionCount}`,
      };
    }
    if (payload.txIds !== undefined) {
      const txIdSet = new Set(payload.txIds);
      const dataIdSet = new Set<string>();
      for (const t of payload.transactions) {
        if (typeof t?.id !== 'string') {
          return { valid: false, error: 'transaction entry missing id' };
        }
        if (dataIdSet.has(t.id)) {
          return { valid: false, error: `duplicate transaction id ${t.id} in payload` };
        }
        dataIdSet.add(t.id);
        if (!txIdSet.has(t.id)) {
          return {
            valid: false,
            error: `transaction id ${t.id} not in txIds list`,
          };
        }
      }
      for (const id of txIdSet) {
        if (!dataIdSet.has(id)) {
          return { valid: false, error: `txId ${id} has no transaction data` };
        }
      }
    }
  }

  return { valid: true };
}

/**
 * The parent commit certificate a block ships must be the one sealed into its
 * hash (prevCommitCertHash). A block that seals no certificate must ship none.
 * Liveness tracking reads who signed from this certificate, so every node has
 * to be reading the same one.
 */
export function checkParentCertificateSeal(payload: IncomingBlockPayload): ValidationResult {
  const sealed = payload.prevCommitCertHash ?? null;
  const cert = payload.parentCertificate;
  if (cert === undefined || cert === null) {
    return sealed === null
      ? { valid: true }
      : { valid: false, error: `Block ${payload.number} seals a parent certificate but does not ship it` };
  }
  if (sealed === null) {
    return { valid: false, error: `Block ${payload.number} ships a parent certificate it does not seal` };
  }
  const shape = certificateShapeProblem(cert);
  if (shape) {
    return { valid: false, error: `Block ${payload.number} ships a malformed parent certificate: ${shape}` };
  }
  const actual = computeCertHash(cert);
  if (actual !== sealed) {
    return {
      valid: false,
      error: `prevCommitCertHash mismatch: header committed ${sealed.slice(0, 12)}…, parentCertificate hashes to ${actual.slice(0, 12)}…`,
    };
  }
  if (cert.height !== payload.number - 1 || cert.blockHash !== payload.previousHash) {
    return { valid: false, error: `Block ${payload.number} parent certificate is for a different block` };
  }
  return { valid: true };
}
