// Applying one block received through catch-up sync.
//
// ChainSync (network/sync.ts) has already checked the block's shape, hash,
// parent certificate and its own commit certificate before calling this. What
// it cannot check is state: whether this node, having replayed every block
// before this one, holds the state the block says its parent left behind. That
// check is the first thing here. A block whose parent state root differs from
// this node's own is refused (StateRootMismatchError) and nothing is written.
//
// The apply sequence is the same as the live commit path
// (BftBlockProducer.applyCommittedBlock), in the same order, inside one DB
// transaction, ending with the state root recorded for this height. A node that
// catches up by sync must end every height with the same fingerprint as the
// validators that produced it live; the next block's root check enforces it.

import { DatabaseSync } from 'node:sqlite';
import { payloadToBlock, type IncomingBlockPayload } from '../network/block-validator.js';
import { blockStore } from '../core/block.js';
import { replayTransaction } from '../core/transaction.js';
import { commitBlockSideEffects } from '../mining/rewards.js';
import { runTransaction } from '../db/connection.js';
import { applyChainDayCycle } from '../core/day-cycle.js';
import {
  applyBlockAccountRegistrations,
  applyBlockOperations,
  applyBlockParamChanges,
} from '../core/consensus/apply-operations.js';
import { checkParentStateRoot, recordStateRoot, StateRootMismatchError } from '../core/state-root.js';
import { ensureProposerRoster, recordProposerRoster } from '../core/consensus/proposer-roster.js';
import type { IValidatorSet } from '../core/consensus/IValidatorSet.js';
import type { Block } from '../core/types.js';

/**
 * Apply a synced block. Throws StateRootMismatchError (writing nothing) when
 * the block's parent state root is missing or differs from this node's state,
 * and rethrows any apply failure after rolling the block back.
 *
 * `validatorSet` is the node's live set; when given, its pre-block snapshot is
 * saved for this height so later certificates verify against the right set.
 */
export function applySyncedBlock(
  db: DatabaseSync,
  payload: IncomingBlockPayload,
  validatorSet: IValidatorSet | null,
): Block {
  const mismatch = checkParentStateRoot(db, payload);
  if (mismatch) {
    throw new StateRootMismatchError(
      mismatch,
      `Catch-up sync refused block ${payload.number}: replaying the chain up to block ${payload.number - 1} ` +
        'did not give this node the state the network built on.',
    );
  }

  const block = payloadToBlock(payload);
  const txs = payload.transactions ?? [];
  // Block N ships parentCertificate = cert for block N-1 (already checked
  // against the seal in this block's hash and against our own validator
  // snapshot). Persist it so this node can serve it onward.
  const parentCert = payload.parentCertificate;

  runTransaction(db, () => {
    // As on the live commit path: a chain's first block records its starting roster.
    ensureProposerRoster(db, block.number);
    // Registrations before the transactions, as on the live commit path: a
    // newly registered account can be paid inside the block that creates it.
    applyBlockAccountRegistrations(db, payload.accountRegistrations ?? [], block.timestamp, block.number);
    for (const wireTx of txs) {
      replayTransaction(
        db,
        {
          id: wireTx.id,
          from: wireTx.from,
          to: wireTx.to,
          amount: BigInt(wireTx.amount),
          fee: BigInt(wireTx.fee),
          netAmount: BigInt(wireTx.netAmount),
          pointType: wireTx.pointType,
          isInPerson: wireTx.isInPerson,
          recipientIsHuman: wireTx.recipientIsHuman ?? false,
          memo: wireTx.memo,
          signature: wireTx.signature,
          receiverSignature: wireTx.receiverSignature ?? null,
          timestamp: wireTx.timestamp,
        },
        block.number,
      );
    }
    const store = blockStore(db);
    // Persists every lane (validator changes, operations, the parent state
    // root) so this node can serve the block onward as a sync source.
    store.insert(block, /* isGenesis */ false);
    // This block's own certificate, which sync already checked against our
    // validator set. Keeping it means this node can build the next block
    // (which must seal it) and serve the block onward. The next block's
    // sealed copy replaces it when that block applies.
    if (payload.commitCertificate) {
      store.saveCommitCertificate(block.number, payload.commitCertificate);
    }
    if (parentCert) {
      store.saveCommitCertificate(block.number - 1, parentCert);
    }
    // The peer's parentValidatorSnapshot is deliberately NOT saved: it is the
    // sender's claim about who the validators were. Our own snapshot of the
    // set as it stands now (BEFORE this block's changes) is the one cert(N)
    // was signed by.
    if (validatorSet) {
      store.saveValidatorSnapshot(block.number, validatorSet.listActive());
    }
    // Validator changes, evidence, vouches, miners, panels, tags and court ops, in the
    // fixed protocol order and through the same helper as the live commit
    // path, so a syncing node skips exactly the operations the live nodes
    // skipped.
    applyBlockOperations(
      db,
      {
        validatorChanges: payload.validatorChanges ?? [],
        evidence: payload.evidence ?? [],
        vouchOperations: payload.vouchOperations ?? [],
        minerOperations: payload.minerOperations ?? [],
        panelOperations: payload.panelOperations ?? [],
        taggingOperations: payload.taggingOperations ?? [],
        courtOperations: payload.courtOperations ?? [],
        standingOperations: payload.standingOperations ?? [],
        rulesUpgrade: payload.rulesUpgrade ?? null,
        humanOperations: payload.humanOperations ?? [],
        parentCertificate: parentCert ?? null,
      },
      block.timestamp,
      block.number,
    );
    // Fees, then parameter changes, exactly where the live path applies them.
    commitBlockSideEffects(db, block.number, block.hash, block.timestamp);
    applyBlockParamChanges(db, payload.paramChanges ?? [], block.timestamp, block.number);
    // The day cycle for this block, keyed off block.timestamp, so a node
    // replaying history derives the same mints, expiries and rebases the
    // validators did in real time. Without it a syncing node never minted and
    // the first replayed spend of minted points threw.
    applyChainDayCycle(db, block.timestamp, block.number);
    // Same point in the sequence as the live commit path.
    recordProposerRoster(db, block.number);
    recordStateRoot(db, block.number);
  });

  return block;
}
