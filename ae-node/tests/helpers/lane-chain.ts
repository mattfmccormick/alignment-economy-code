// Test helper: several nodes on one genesis, committing the same blocks
// through the same apply sequence the live commit path and catch-up sync use.
//
//   const net = makeNetwork({ validators: 4 });
//   const a = openNode(net), b = openNode(net);
//   commitOnAll([a, b], { paramChanges: [bundle] });
//
// Each block is first checked with checkBlockContentIntegrity (so the new
// lanes really are folded into the hash and shape-checked), then applied on
// every node in the order BftBlockProducer.onCommit uses: insert, snapshot
// the validator set, operation lanes, fee distribution, parameter changes,
// and (when asked) the day cycle.
//
// A parent certificate given in the lanes feeds the settling of the seats only
// (core/consensus/seats.ts); it is not folded into the hash here.

import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from '../../src/db/schema.js';
import { runTransaction } from '../../src/db/connection.js';
import { buildGenesisSet, type BuildGenesisSetResult } from '../../src/node/genesis-init.js';
import { applyGenesisSpec, genesisBlockHash, type GenesisSpec } from '../../src/node/genesis-config.js';
import { bindNetworkId } from '../../src/core/network-id.js';
import { blockStore, computeBlockHash, computeMerkleRoot, getLatestBlock } from '../../src/core/block.js';
import { SqliteValidatorSet } from '../../src/core/consensus/SqliteValidatorSet.js';
import {
  applyBlockOperations,
  applyBlockParamChanges,
} from '../../src/core/consensus/apply-operations.js';
import { commitBlockSideEffects } from '../../src/mining/rewards.js';
import { applyChainDayCycle } from '../../src/core/day-cycle.js';
import { computeVouchOperationsHash, type VouchOperation } from '../../src/verification/vouch-operation.js';
import { computeMinerOperationsHash, type MinerOperation } from '../../src/mining/miner-operation.js';
import { computePanelOperationsHash, type PanelOperation } from '../../src/verification/panel-operation.js';
import { computeTaggingOperationsHash, type TaggingOperation } from '../../src/tagging/tagging-operation.js';
import { computeStandingOperationsHash, type StandingOperation } from '../../src/core/standing-order.js';
import type { CommitCertificate } from '../../src/core/consensus/commit-certificate.js';
import {
  checkBlockContentIntegrity,
  payloadToBlock,
  type IncomingBlockPayload,
} from '../../src/network/block-validator.js';
import { computeEvidenceListHash, type EquivocationEvidence } from '../../src/core/consensus/equivocation-evidence.js';
import { computeParamChangesHash, type ParamChange } from '../../src/core/consensus/param-change.js';
import type { ValidatorChange } from '../../src/core/consensus/validator-change.js';
import { computeValidatorChangesHash } from '../../src/core/consensus/validator-change.js';
import { signVote, type Vote } from '../../src/core/consensus/votes.js';
import type { ValidatorKeystore } from '../../src/node/genesis-init.js';
import { proveTestBlock, rememberVrfKey } from './block-vrf.js';
import { blockVrfProblem } from '../../src/core/consensus/block-vrf.js';

/** A fixed genesis time, so every node (and every run) gets the same genesis. */
export const GENESIS_TS = 1_790_000_000;

export interface MakeNetworkOptions {
  validators?: number;
  networkId?: string;
  protocolParams?: Record<string, unknown>;
}

export function makeNetwork(opts: MakeNetworkOptions = {}): BuildGenesisSetResult {
  const count = opts.validators ?? 4;
  const set = buildGenesisSet({
    networkId: opts.networkId ?? 'ae-test-lanes',
    validatorCount: count,
    names: Array.from({ length: count }, (_, i) => `validator-${i + 1}`),
    initialEarnedDisplay: 5000,
    genesisTimestamp: GENESIS_TS,
    protocolParams: opts.protocolParams,
  });
  // Votes sign over the chain they belong to (network id and genesis hash).
  // Stamp it on each keystore so doubleVote signs for this network, copies
  // made with {...ks} included.
  const domain = networkDomain(set);
  for (const ks of set.keystores) (ks as KeystoreOnNetwork).chainDomain = domain;
  // Blocks name their proposer and carry its VRF proof (helpers/block-vrf.ts).
  for (const ks of set.keystores) rememberVrfKey(ks.accountId, ks.vrf.secretKey);
  return set;
}

/** The chain domain every node opened from this network checks consensus signatures against. */
export function networkDomain(set: BuildGenesisSetResult): string {
  return `${set.spec.networkId}/${genesisBlockHash(set.spec)}`;
}

type KeystoreOnNetwork = ValidatorKeystore & { chainDomain?: string };

/** A fresh node database started from `spec`, as the runner would start it. */
export function openNode(specOrSet: GenesisSpec | BuildGenesisSetResult): DatabaseSync {
  const spec = 'spec' in specOrSet ? specOrSet.spec : specOrSet;
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  applyGenesisSpec(db, spec);
  bindNetworkId(db, spec.networkId);
  return db;
}

export interface Lanes {
  validatorChanges?: ValidatorChange[];
  evidence?: EquivocationEvidence[];
  paramChanges?: ParamChange[];
  vouchOperations?: VouchOperation[];
  minerOperations?: MinerOperation[];
  panelOperations?: PanelOperation[];
  taggingOperations?: TaggingOperation[];
  standingOperations?: StandingOperation[];
  /** Who signed the parent: fed to settleSeats only (not hashed). */
  parentCertificate?: CommitCertificate;
  /** Block timestamp; defaults to the parent's plus 10 seconds. */
  timestamp?: number;
}

/** Build the next block's payload on top of `db`'s head, proven by its round-0 proposer, hash included. */
export function buildPayload(db: DatabaseSync, lanes: Lanes = {}): IncomingBlockPayload {
  const prev = getLatestBlock(db)!;
  const number = prev.number + 1;
  const timestamp = lanes.timestamp ?? prev.timestamp + 10;
  const merkleRoot = computeMerkleRoot([]);
  const day = prev.day;
  const vc = lanes.validatorChanges ?? [];
  const ev = lanes.evidence ?? [];
  const pc = lanes.paramChanges ?? [];
  const vo = lanes.vouchOperations ?? [];
  const mo = lanes.minerOperations ?? [];
  const po = lanes.panelOperations ?? [];
  const to = lanes.taggingOperations ?? [];
  const so = lanes.standingOperations ?? [];
  const hash = computeBlockHash(
    number,
    prev.hash,
    timestamp,
    merkleRoot,
    day,
    null,
    vc.length > 0 ? computeValidatorChangesHash(vc) : null,
    null,
    vo.length > 0 ? computeVouchOperationsHash(vo) : null,
    mo.length > 0 ? computeMinerOperationsHash(mo) : null,
    po.length > 0 ? computePanelOperationsHash(po) : null,
    to.length > 0 ? computeTaggingOperationsHash(to) : null,
    ev.length > 0 ? computeEvidenceListHash(ev) : null,
    pc.length > 0 ? computeParamChangesHash(pc) : null,
    null,
    null,
    null,
    so.length > 0 ? computeStandingOperationsHash(so) : null,
  );
  return proveTestBlock(db, {
    number,
    day,
    timestamp,
    previousHash: prev.hash,
    hash,
    merkleRoot,
    transactionCount: 0,
    rebaseEvent: null,
    txIds: [],
    transactions: [],
    ...(vc.length > 0 ? { validatorChanges: vc } : {}),
    ...(ev.length > 0 ? { evidence: ev } : {}),
    ...(pc.length > 0 ? { paramChanges: pc } : {}),
    ...(vo.length > 0 ? { vouchOperations: vo } : {}),
    ...(mo.length > 0 ? { minerOperations: mo } : {}),
    ...(po.length > 0 ? { panelOperations: po } : {}),
    ...(to.length > 0 ? { taggingOperations: to } : {}),
    ...(so.length > 0 ? { standingOperations: so } : {}),
    ...(lanes.parentCertificate ? { parentCertificateForTest: lanes.parentCertificate } : {}),
  } as IncomingBlockPayload);
}

export interface ApplyOptions {
  /** Throw after everything applied, inside the transaction (rollback test). */
  failAfter?: boolean;
  /** Run the chain day cycle after the param changes, as the commit path does. */
  dayCycle?: boolean;
}

/** Apply a payload exactly as the commit path does. Throws if its contents do not match its hash. */
export function applyPayload(db: DatabaseSync, payload: IncomingBlockPayload, opts: ApplyOptions = {}): void {
  const integrity = checkBlockContentIntegrity(payload);
  if (!integrity.valid) throw new Error(`block refused: ${integrity.error}`);
  const vrf = blockVrfProblem(db, payload);
  if (vrf) throw new Error(`block refused: ${vrf}`);
  const block = payloadToBlock(payload);
  const cert = (payload as { parentCertificateForTest?: CommitCertificate }).parentCertificateForTest ?? null;
  runTransaction(db, () => {
    const store = blockStore(db);
    store.insert(block, false);
    store.saveValidatorSnapshot(block.number, new SqliteValidatorSet(db).listActive());
    applyBlockOperations(
      db,
      {
        validatorChanges: payload.validatorChanges ?? [],
        evidence: payload.evidence ?? [],
        vouchOperations: payload.vouchOperations ?? [],
        minerOperations: payload.minerOperations ?? [],
        panelOperations: payload.panelOperations ?? [],
        taggingOperations: payload.taggingOperations ?? [],
        standingOperations: payload.standingOperations ?? [],
        parentCertificate: cert,
      },
      block.timestamp,
      block.number,
    );
    commitBlockSideEffects(db, block.number, block.hash, block.timestamp);
    applyBlockParamChanges(db, payload.paramChanges ?? [], block.timestamp, block.number);
    if (opts.dayCycle) applyChainDayCycle(db, block.timestamp, block.number);
    if (opts.failAfter) throw new Error('simulated failure after the block applied');
  });
}

/** Build one block on the first node and apply it on every node. Returns the payload. */
export function commitOnAll(dbs: DatabaseSync[], lanes: Lanes = {}, opts: ApplyOptions = {}): IncomingBlockPayload {
  const payload = buildPayload(dbs[0], lanes);
  for (const db of dbs) applyPayload(db, payload, opts);
  return payload;
}

/** Two conflicting prevotes signed with a validator's node key. */
export function doubleVote(
  ks: ValidatorKeystore,
  height: number,
  round = 0,
  kind: Vote['kind'] = 'prevote',
): EquivocationEvidence {
  const base = {
    kind,
    height,
    round,
    validatorAccountId: ks.accountId,
    validatorPublicKey: ks.publicKey,
    validatorSecretKey: ks.secretKey,
    now: GENESIS_TS + height * 10,
    chainDomain: (ks as KeystoreOnNetwork).chainDomain,
  };
  return {
    first: signVote({ ...base, blockHash: 'aa'.repeat(32) }),
    second: signVote({ ...base, blockHash: 'bb'.repeat(32) }),
  };
}

/** Everything nodes must agree on after a block, for cross-node comparison. */
export function consensusState(db: DatabaseSync): unknown {
  return {
    accounts: db.prepare('SELECT id, earned_balance, locked_balance FROM accounts ORDER BY id').all(),
    validators: db.prepare('SELECT * FROM validators ORDER BY account_id').all(),
    params: db.prepare('SELECT key, value, updated_at, updated_by FROM protocol_params ORDER BY key').all(),
    paramChanges: db
      .prepare('SELECT key, old_value, new_value, updated_at, block_number, proposal_id FROM protocol_param_changes ORDER BY id')
      .all(),
    evidence: db.prepare('SELECT * FROM applied_evidence ORDER BY evidence_hash').all(),
    jail: db.prepare('SELECT * FROM validator_jail ORDER BY account_id').all(),
    feePool: db.prepare('SELECT current_balance FROM fee_pool WHERE id = 1').get(),
  };
}
