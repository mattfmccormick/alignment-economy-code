// Test helper for the on-chain court: several nodes on one genesis that
// includes extra people (a challenger, a defendant, jurors), committing blocks
// that carry court operations through the same apply sequence the live commit
// path and catch-up sync use.
//
//   const net = makeCourtNetwork({ jurors: 6 });
//   const nodes = [openCourtNode(net), openCourtNode(net), openCourtNode(net)];
//   const file = net.sign(nodes[0], 'alice', { type: 'court_file', ... });
//   commitCourt(nodes, { court: [file] });
//
// Miners are registered directly on every node with a fixed id (the same rows
// everywhere), standing in for the miner lane.
//
// Every block carries its parent's state root, and every node checks it before
// applying, as the live vote gate and catch-up sync do. So any court table (or
// balance) that differs between nodes fails the test at the next block.

import type { DatabaseSync } from 'node:sqlite';
import { generateKeyPair, deriveAccountId } from '../../src/core/crypto.js';
import { PRECISION } from '../../src/core/constants.js';
import { runTransaction } from '../../src/db/connection.js';
import { blockStore, computeBlockHash, computeMerkleRoot, getLatestBlock } from '../../src/core/block.js';
import { SqliteValidatorSet } from '../../src/core/consensus/SqliteValidatorSet.js';
import { applyBlockOperations, applyBlockParamChanges } from '../../src/core/consensus/apply-operations.js';
import { commitBlockSideEffects } from '../../src/mining/rewards.js';
import {
  checkBlockContentIntegrity,
  checkBlockOperationSignatures,
  payloadToBlock,
  type IncomingBlockPayload,
} from '../../src/network/block-validator.js';
import { registerMiner } from '../../src/mining/registration.js';
import { registerValidator } from '../../src/core/consensus/registration.js';
import { generateNodeIdentity } from '../../src/network/node-identity.js';
import {
  chainBinding,
  computeCourtOperationsHash,
  signCourtOperation,
  type CourtOperation,
  type UnsignedCourtOperation,
} from '../../src/court/court-operation.js';
import { COURT_CONSENSUS_TABLES } from '../../src/court/tables.js';
import {
  checkParentStateRoot,
  computeStateTableDigests,
  recordStateRoot,
  stateRootFromTableDigests,
} from '../../src/core/state-root.js';
import { makeNetwork, openNode, GENESIS_TS } from './lane-chain.js';
import type { BuildGenesisSetResult } from '../../src/node/genesis-init.js';
import { proveTestBlock, testVrfPublicKey } from './block-vrf.js';
import { blockVrfProblem } from '../../src/core/consensus/block-vrf.js';

export { GENESIS_TS };

export interface CourtActor {
  name: string;
  accountId: string;
  publicKey: string;
  privateKey: string;
}

export interface CourtNetwork {
  set: BuildGenesisSetResult;
  actors: Map<string, CourtActor>;
  /** Names registered as miners on every node at open. */
  miners: string[];
  actor(name: string): CourtActor;
  /** Sign a court operation as `name`, bound to `db`'s network and genesis. Timestamp defaults to the next block's. */
  sign(db: DatabaseSync, name: string, op: DistributiveOmit<UnsignedCourtOperation, 'accountId' | 'timestamp'> & { timestamp?: number }): CourtOperation;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Short court windows (seconds, as fractional days) so a case runs in a few blocks. */
export const FAST_COURT_PARAMS: Record<string, number> = {
  'court.arbitration_response_days': 100 / 86_400,
  'court.court_voting_days': 100 / 86_400,
  'court.vote_reveal_days': 100 / 86_400,
  'court.appeal_window_days': 100 / 86_400,
  'court.min_challenge_stake_points': 100,
  'court.min_juror_stake_points': 10,
};

export interface MakeCourtNetworkOptions {
  jurors?: number;
  validators?: number;
  /** Earned balance of every extra account, in points. */
  earned?: number;
  protocolParams?: Record<string, unknown>;
  /** Extra non-miner people besides alice (challenger, a miner) and bob (defendant). */
  extra?: string[];
}

export function makeCourtNetwork(opts: MakeCourtNetworkOptions = {}): CourtNetwork {
  const set = makeNetwork({
    validators: opts.validators ?? 3,
    networkId: 'ae-test-court',
    protocolParams: { ...FAST_COURT_PARAMS, ...(opts.protocolParams ?? {}) },
  });
  const actors = new Map<string, CourtActor>();
  const jurorNames = Array.from({ length: opts.jurors ?? 6 }, (_, i) => `juror-${i + 1}`);
  const names = ['alice', 'bob', ...(opts.extra ?? []), ...jurorNames];
  const earned = BigInt(opts.earned ?? 10_000) * PRECISION;
  for (const name of names) {
    const kp = generateKeyPair();
    const actor = { name, accountId: deriveAccountId(kp.publicKey), publicKey: kp.publicKey, privateKey: kp.privateKey };
    actors.set(name, actor);
    set.spec.accounts.push({ publicKey: kp.publicKey, type: 'individual', percentHuman: 100, earnedBalance: earned.toString() });
  }
  const net: CourtNetwork = {
    set,
    actors,
    miners: ['alice', ...jurorNames],
    actor(name) {
      const a = actors.get(name);
      if (!a) throw new Error(`no actor ${name}`);
      return a;
    },
    sign(db, name, op) {
      const a = net.actor(name);
      const timestamp = op.timestamp ?? getLatestBlock(db)!.timestamp + 10;
      return signCourtOperation({ ...op, accountId: a.accountId, timestamp } as UnsignedCourtOperation, a.privateKey, chainBinding(db));
    },
  };
  return net;
}

export function openCourtNode(net: CourtNetwork): DatabaseSync {
  const db = openNode(net.set);
  // The founders are miners too, and would sit on juries. These tests are about
  // named jurors, so here the founders are not (with none of them fit to vote,
  // all of them keep voting: core/consensus/seats.ts).
  db.exec('UPDATE miners SET is_active = 0');
  for (const name of net.miners) registerMiner(db, net.actor(name).accountId, { id: `miner-${name}`, now: GENESIS_TS });
  return db;
}

/**
 * Put this miner's computer on duty on every node. The founders' go off with the
 * next block (they are not miners here), so these are the ones that vote.
 */
export function seatComputer(net: CourtNetwork, nodes: DatabaseSync[], name: string): string {
  const { accountId } = net.actor(name);
  const keys = { nodePublicKey: generateNodeIdentity().publicKey, vrfPublicKey: testVrfPublicKey(accountId) };
  for (const db of nodes) registerValidator(db, { accountId, ...keys, now: getLatestBlock(db)!.timestamp });
  return accountId;
}

/** The people whose computers vote, by name, sorted. */
export function votingNames(net: CourtNetwork, db: DatabaseSync): string[] {
  const names = new Map([...net.actors.values()].map((a) => [a.accountId, a.name]));
  return new SqliteValidatorSet(db).listActive().map((v) => names.get(v.accountId) ?? v.accountId).sort();
}

export interface CourtBlockOptions {
  court?: CourtOperation[];
  /** Seconds after the parent block (default 10). */
  advance?: number;
  /** A rules marker for this block (core/rules-upgrade.ts). */
  rulesUpgrade?: string;
}

export function buildCourtPayload(db: DatabaseSync, opts: CourtBlockOptions = {}): IncomingBlockPayload {
  const prev = getLatestBlock(db)!;
  const number = prev.number + 1;
  const timestamp = prev.timestamp + (opts.advance ?? 10);
  const merkleRoot = computeMerkleRoot([]);
  const court = opts.court ?? [];
  const parentStateTables = computeStateTableDigests(db);
  const parentStateRoot = stateRootFromTableDigests(parentStateTables)!;
  const hash = computeBlockHash(
    number, prev.hash, timestamp, merkleRoot, prev.day,
    null, null, null, null, null, null, null, null, null,
    parentStateRoot,
    court.length > 0 ? computeCourtOperationsHash(court) : null,
  );
  // Named and proven by its proposer (helpers/block-vrf.ts): its VRF
  // output is the block's seed, which juries are drawn from.
  return proveTestBlock(db, {
    number,
    day: prev.day,
    timestamp,
    previousHash: prev.hash,
    hash,
    merkleRoot,
    transactionCount: 0,
    rebaseEvent: null,
    txIds: [],
    transactions: [],
    parentStateRoot,
    parentStateTables,
    ...(court.length > 0 ? { courtOperations: court } : {}),
    ...(opts.rulesUpgrade ? { rulesUpgrade: opts.rulesUpgrade } : {}),
  });
}

/** Check and apply a payload as the commit path does. Throws if it would be refused. */
export function applyCourtPayload(db: DatabaseSync, payload: IncomingBlockPayload): void {
  const integrity = checkBlockContentIntegrity(payload);
  if (!integrity.valid) throw new Error(`block refused: ${integrity.error}`);
  const sigs = checkBlockOperationSignatures(db, payload);
  if (!sigs.valid) throw new Error(`block refused: ${sigs.error}`);
  const mismatch = checkParentStateRoot(db, payload);
  if (mismatch) throw new Error(`block refused: ${mismatch.message}`);
  const vrf = blockVrfProblem(db, payload);
  if (vrf) throw new Error(`block refused: ${vrf}`);
  const block = payloadToBlock(payload);
  runTransaction(db, () => {
    const store = blockStore(db);
    store.insert(block, false);
    store.saveValidatorSnapshot(block.number, new SqliteValidatorSet(db).listActive());
    applyBlockOperations(
      db,
      { courtOperations: payload.courtOperations ?? [], rulesUpgrade: payload.rulesUpgrade ?? null },
      block.timestamp,
      block.number,
    );
    commitBlockSideEffects(db, block.number, block.hash, block.timestamp);
    applyBlockParamChanges(db, [], block.timestamp, block.number);
    recordStateRoot(db, block.number);
  });
}

/** Build one block on the first node and apply it on every node. */
export function commitCourt(dbs: DatabaseSync[], opts: CourtBlockOptions = {}): IncomingBlockPayload {
  const payload = buildCourtPayload(dbs[0], opts);
  for (const db of dbs) applyCourtPayload(db, payload);
  return payload;
}

/** Commit `n` empty blocks, each `advance` seconds after the last. */
export function advanceBlocks(dbs: DatabaseSync[], n: number, advance = 10): void {
  for (let i = 0; i < n; i++) commitCourt(dbs, { advance });
}

/** Every court table and balance, for comparing nodes. */
export function courtState(db: DatabaseSync): unknown {
  const out: Record<string, unknown> = {
    accounts: db.prepare('SELECT id, earned_balance, locked_balance, percent_human, is_active FROM accounts ORDER BY id').all(),
    vouches: db.prepare('SELECT id, stake_amount, is_active FROM vouches ORDER BY id').all(),
    miners: db.prepare('SELECT id, is_active FROM miners ORDER BY id').all(),
  };
  for (const t of COURT_CONSENSUS_TABLES) out[t.table] = db.prepare(`SELECT * FROM ${t.table} ORDER BY ${t.orderBy.join(', ')}`).all();
  return out;
}

export function balances(db: DatabaseSync, accountId: string): { earned: bigint; locked: bigint } {
  const r = db.prepare('SELECT earned_balance, locked_balance FROM accounts WHERE id = ?').get(accountId) as {
    earned_balance: string;
    locked_balance: string;
  };
  return { earned: BigInt(r.earned_balance), locked: BigInt(r.locked_balance) };
}

export function totalSupply(db: DatabaseSync): bigint {
  let sum = 0n;
  for (const r of db.prepare('SELECT earned_balance, locked_balance FROM accounts').all() as Array<{ earned_balance: string; locked_balance: string }>) {
    sum += BigInt(r.earned_balance) + BigInt(r.locked_balance);
  }
  return sum;
}

export function caseRow(db: DatabaseSync, caseId: string): Record<string, unknown> {
  return db.prepare('SELECT * FROM court_cases WHERE id = ?').get(caseId) as Record<string, unknown>;
}
