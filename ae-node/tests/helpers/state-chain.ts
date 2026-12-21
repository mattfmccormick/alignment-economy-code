// A real chain built by hand, block by block, for state-root and continuation
// tests: a genesis spec with validators and one funded member (alice), honest
// next blocks carrying every operation lane and the parent state root, and
// parent certificates signed by every validator.

import { DatabaseSync } from 'node:sqlite';

import { initializeSchema } from '../../src/db/schema.js';
import { applyGenesisSpec, validateGenesisSpec, type GenesisSpec } from '../../src/node/genesis-config.js';
import type { ContinuationTrust } from '../../src/node/continuation.js';
import { buildGenesisSet, type ValidatorKeystore } from '../../src/node/genesis-init.js';
import { SMALL_NETWORK_PARAMS } from '../../src/node/solo-network.js';
import { bindNetworkId } from '../../src/core/network-id.js';
import { computeBlockHash, computeMerkleRoot, getBlock, getLatestBlock } from '../../src/core/block.js';
import { getParam } from '../../src/config/params.js';
import { generateKeyPair, deriveAccountId, signTransactionPayload } from '../../src/core/crypto.js';
import { NO_GENESIS_HASH } from '../../src/core/chain-domain.js';
import { processTransaction } from '../../src/core/transaction.js';
import { runTransaction } from '../../src/db/connection.js';
import { PRECISION } from '../../src/core/constants.js';
import { computeStateTableDigests, stateRootFromTableDigests } from '../../src/core/state-root.js';
import { signVote } from '../../src/core/consensus/votes.js';
import { computeCertHash, type CommitCertificate } from '../../src/core/consensus/commit-certificate.js';
import { computeVouchOperationsHash, type VouchOperation } from '../../src/verification/vouch-operation.js';
import { computeMinerOperationsHash, type MinerOperation } from '../../src/mining/miner-operation.js';
import { computePanelOperationsHash, type PanelOperation } from '../../src/verification/panel-operation.js';
import { computeTaggingOperationsHash, type TaggingOperation } from '../../src/tagging/tagging-operation.js';
import {
  computeParamChangesHash,
  newProposalId,
  signParamApproval,
  type ParamChange,
} from '../../src/core/consensus/param-change.js';
import { computeStandingOperationsHash, type StandingOperation } from '../../src/core/standing-order.js';
import type { IncomingBlockPayload, WireTransaction } from '../../src/network/block-validator.js';
import { proveTestBlock, rememberVrfKey } from './block-vrf.js';

export interface Member {
  id: string;
  pub: string;
  priv: string;
}

export interface StateChainNetwork {
  spec: GenesisSpec;
  keystores: ValidatorKeystore[];
  alice: Member;
}

/** A genesis spec: `validatorCount` validators (5,000 points) plus alice (1,000 points, 100% human). */
export function stateChainNetwork(opts: {
  networkId: string;
  genesisTimestamp: number;
  validatorCount?: number;
}): StateChainNetwork {
  const count = opts.validatorCount ?? 2;
  const set = buildGenesisSet({
    networkId: opts.networkId,
    validatorCount: count,
    names: Array.from({ length: count }, (_, i) => `validator-${i + 1}`),
    initialEarnedDisplay: 5000,
    genesisTimestamp: opts.genesisTimestamp,
    protocolParams: { ...SMALL_NETWORK_PARAMS },
  });
  for (const ks of set.keystores) rememberVrfKey(ks.accountId, ks.vrf.secretKey);
  const kp = generateKeyPair();
  const alice = { id: deriveAccountId(kp.publicKey), pub: kp.publicKey, priv: kp.privateKey };
  const raw = JSON.parse(JSON.stringify(set.spec)) as { accounts: unknown[] };
  raw.accounts.push({
    publicKey: alice.pub,
    type: 'individual',
    percentHuman: 100,
    earnedBalance: (1000n * PRECISION).toString(),
  });
  return { spec: validateGenesisSpec(raw), keystores: set.keystores, alice };
}

/**
 * A fresh in-memory node database started from `spec`. A continuation spec
 * needs `continuation`: the stopped chain's database, or { trustFile: true }.
 */
export function openStateChainNode(spec: GenesisSpec, opts: { continuation?: ContinuationTrust } = {}): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  applyGenesisSpec(db, spec, opts);
  bindNetworkId(db, spec.networkId);
  return db;
}

/** Precommits from every validator: what the next block seals as its parent certificate. */
export function certificateFromAll(
  keystores: ValidatorKeystore[],
  height: number,
  blockHash: string,
  at: number,
  round = 0,
): CommitCertificate {
  return {
    height,
    round,
    blockHash,
    precommits: keystores.map((ks) =>
      signVote({
        kind: 'precommit',
        height,
        round,
        blockHash,
        validatorAccountId: ks.accountId,
        validatorPublicKey: ks.publicKey,
        validatorSecretKey: ks.secretKey,
        now: at,
      }),
    ),
  };
}

export interface Lanes {
  transactions?: WireTransaction[];
  vouchOperations?: VouchOperation[];
  minerOperations?: MinerOperation[];
  panelOperations?: PanelOperation[];
  taggingOperations?: TaggingOperation[];
  paramChanges?: ParamChange[];
  standingOperations?: StandingOperation[];
  /** A rules marker (core/rules-upgrade.ts). */
  rulesUpgrade?: string;
}

/** The next block on `db`'s head, carrying the root of `db`'s state, as an honest proposer builds it. */
export function nextStateChainBlock(
  db: DatabaseSync,
  timestamp: number,
  lanes: Lanes,
  parentCertificate: CommitCertificate | null,
): IncomingBlockPayload {
  const head = getLatestBlock(db)!;
  const txs = lanes.transactions ?? [];
  const txIds = txs.map((t) => t.id);
  const merkleRoot = computeMerkleRoot(txIds);
  const parentStateTables = computeStateTableDigests(db);
  const parentStateRoot = stateRootFromTableDigests(parentStateTables)!;
  const prevCommitCertHash = parentCertificate ? computeCertHash(parentCertificate) : null;
  const h = <T>(list: T[] | undefined, f: (l: T[]) => string) => (list && list.length > 0 ? f(list) : null);
  const hash = computeBlockHash(
    head.number + 1,
    head.hash,
    timestamp,
    merkleRoot,
    1,
    prevCommitCertHash,
    null,
    null,
    h(lanes.vouchOperations, computeVouchOperationsHash),
    h(lanes.minerOperations, computeMinerOperationsHash),
    h(lanes.panelOperations, computePanelOperationsHash),
    h(lanes.taggingOperations, computeTaggingOperationsHash),
    null,
    h(lanes.paramChanges, computeParamChangesHash),
    parentStateRoot,
    null,
    null,
    h(lanes.standingOperations, computeStandingOperationsHash),
  );
  // Named and VRF-proven by its proposer (helpers/block-vrf.ts).
  return proveTestBlock(db, {
    number: head.number + 1,
    day: 1,
    timestamp,
    previousHash: head.hash,
    hash,
    merkleRoot,
    transactionCount: txIds.length,
    rebaseEvent: null,
    prevCommitCertHash,
    txIds,
    transactions: txs,
    parentStateRoot,
    parentStateTables,
    ...(parentCertificate ? { parentCertificate } : {}),
    ...lanes,
  });
}

/**
 * A real signed earned-points payment in wire form, priced on a throwaway
 * copy of `onState` (fee and net amount are the derived values).
 */
export function signedPayment(
  onState: DatabaseSync,
  networkId: string,
  from: { accountId: string; privateKey: string },
  to: string,
  points: bigint,
  timestamp: number,
): WireTransaction {
  const amount = points * PRECISION;
  const payload = {
    from: from.accountId,
    to,
    amount: amount.toString(),
    pointType: 'earned' as const,
    isInPerson: false,
    recipientIsHuman: false,
    memo: 'state chain',
  };
  const genesisHash = getBlock(onState, 0)?.hash ?? NO_GENESIS_HASH;
  const signature = signTransactionPayload(payload, timestamp, from.privateKey, { networkId, genesisHash });
  // Priced inside a transaction that is then rolled back, so `onState` is unchanged.
  const rollback = new Error('price only');
  let wire: WireTransaction | null = null;
  try {
    runTransaction(onState, () => {
      const { transaction: tx } = processTransaction(onState, {
        from: from.accountId,
        to,
        amount,
        pointType: 'earned',
        isInPerson: false,
        recipientIsHuman: false,
        memo: 'state chain',
        timestamp,
        signature,
      });
      wire = {
        id: tx.id,
        from: tx.from,
        to: tx.to,
        amount: tx.amount.toString(),
        fee: tx.fee.toString(),
        netAmount: tx.netAmount.toString(),
        pointType: tx.pointType,
        isInPerson: tx.isInPerson,
        recipientIsHuman: tx.recipientIsHuman,
        memo: tx.memo,
        signature: tx.signature,
        receiverSignature: null,
        timestamp: tx.timestamp,
      } as WireTransaction;
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
  return wire!;
}

/**
 * A parameter change approved by every validator in `keystores`, against
 * `db`'s chain as it stands: its genesis, the value in force now, and an
 * expiry well past the head.
 */
export function paramChangeFromAll(
  db: DatabaseSync,
  networkId: string,
  keystores: ValidatorKeystore[],
  key: string,
  value: unknown,
): ParamChange {
  const what = {
    proposalId: newProposalId(),
    key,
    value,
    previousValue: getParam(db, key),
    expiresAtHeight: getLatestBlock(db)!.number + 1000,
  };
  const genesisHash = getBlock(db, 0)!.hash;
  return {
    ...what,
    approvals: keystores.map((ks) => ({
      validatorAccountId: ks.accountId,
      signature: signParamApproval({ networkId, genesisHash, ...what }, ks.account.privateKey),
    })),
  };
}
