// Test helper for the proof-of-human rules (human/, rules 2026-12-23.1):
// several nodes on one genesis with named people and miners, committing blocks
// that carry review, proof-of-human and court operations and the rules marker,
// through the same apply sequence the live commit path and catch-up sync use.
//
//   const net = makeHumanNetwork({ miners: 6, people: { newcomer: { percentHuman: 0 } } });
//   const nodes = [openHumanNode(net), openHumanNode(net)];
//   switchToHumanRules(nodes);
//   commitHuman(nodes, { human: [net.flag(nodes[0], 'miner-1', 'newcomer')] });
//
// Every block carries its parent's state root and every node checks it, so any
// proof-of-human table (or balance) that differs between nodes fails the test
// at the next block.

import type { DatabaseSync } from 'node:sqlite';
import { generateKeyPair, deriveAccountId, sha256 } from '../../src/core/crypto.js';
import { PRECISION } from '../../src/core/constants.js';
import { runTransaction } from '../../src/db/connection.js';
import { blockStore, computeMerkleRoot, getLatestBlock } from '../../src/core/block.js';
import { chainDomain } from '../../src/core/chain-domain.js';
import { SqliteValidatorSet } from '../../src/core/consensus/SqliteValidatorSet.js';
import { applyBlockOperations, applyBlockParamChanges } from '../../src/core/consensus/apply-operations.js';
import { blockVrfProblem } from '../../src/core/consensus/block-vrf.js';
import { commitBlockSideEffects } from '../../src/mining/rewards.js';
import { registerMiner } from '../../src/mining/registration.js';
import {
  checkBlockContentIntegrity,
  checkBlockOperationSignatures,
  payloadToBlock,
  type IncomingBlockPayload,
} from '../../src/network/block-validator.js';
import { checkParentStateRoot, computeStateTableDigests, recordStateRoot, stateRootFromTableDigests } from '../../src/core/state-root.js';
import { signPanelCreate, signPanelScore, type PanelOperation } from '../../src/verification/panel-operation.js';
import { signHumanBytes, signHumanOperation, type HumanOperation, type UnsignedHumanOperation } from '../../src/human/operations.js';
import { HUMAN_RULES } from '../../src/human/rules.js';
import { JURY_SEED_BLOCKS } from '../../src/court/case-apply.js';
import type { CourtOperation } from '../../src/court/court-operation.js';
import { makeNetwork, openNode, GENESIS_TS } from './lane-chain.js';
import type { BuildGenesisSetResult } from '../../src/node/genesis-init.js';
import { proveTestBlock } from './block-vrf.js';

export { GENESIS_TS };

export interface Person {
  name: string;
  accountId: string;
  publicKey: string;
  privateKey: string;
}

export interface PersonSpec {
  percentHuman?: number;
  /** Earned points (whole points). Default 10,000. */
  earned?: number;
}

export interface HumanNetwork {
  set: BuildGenesisSetResult;
  people: Map<string, Person>;
  /** Names registered as miners on every node at open. */
  miners: string[];
  person(name: string): Person;
  id(name: string): string;
  /** Sign a proof-of-human op as `name` (accountId and timestamp filled in; timestamp defaults to the next block's). */
  sign<T extends UnsignedHumanOperation>(db: DatabaseSync, name: string, op: DistributiveOmit<T, 'accountId' | 'timestamp'> & { timestamp?: number }): T & { signature: string };
  /** Add a co-signature by `name` over the op's bytes. */
  cosign(db: DatabaseSync, name: string, op: HumanOperation): string;
  /** A review request by `name`. */
  requestReview(db: DatabaseSync, name: string, timestamp?: number): PanelOperation;
  /** A score by miner `name` on `panelId`. */
  score(db: DatabaseSync, name: string, panelId: string, score: number, timestamp?: number): PanelOperation;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface MakeHumanNetworkOptions {
  /** Miners named miner-1 … miner-N (percent human 100). Default 6. */
  miners?: number;
  /** Other people, by name. */
  people?: Record<string, PersonSpec>;
  protocolParams?: Record<string, unknown>;
}

export function makeHumanNetwork(opts: MakeHumanNetworkOptions = {}): HumanNetwork {
  const set = makeNetwork({ validators: 3, networkId: 'ae-test-human', protocolParams: opts.protocolParams });
  const people = new Map<string, Person>();
  const minerNames = Array.from({ length: opts.miners ?? 6 }, (_, i) => `miner-${i + 1}`);
  const specs: Array<[string, PersonSpec]> = [...minerNames.map((n): [string, PersonSpec] => [n, {}]), ...Object.entries(opts.people ?? {})];
  for (const [name, spec] of specs) {
    const kp = generateKeyPair();
    const person = { name, accountId: deriveAccountId(kp.publicKey), publicKey: kp.publicKey, privateKey: kp.privateKey };
    people.set(name, person);
    set.spec.accounts.push({
      publicKey: kp.publicKey,
      type: 'individual',
      percentHuman: spec.percentHuman ?? 100,
      earnedBalance: (BigInt(spec.earned ?? 10_000) * PRECISION).toString(),
    });
  }
  const nextTs = (db: DatabaseSync) => getLatestBlock(db)!.timestamp + 10;
  const net: HumanNetwork = {
    set,
    people,
    miners: minerNames,
    person(name) {
      const p = people.get(name);
      if (!p) throw new Error(`no person ${name}`);
      return p;
    },
    id: (name) => net.person(name).accountId,
    sign(db, name, op) {
      const p = net.person(name);
      const unsigned = { ...op, accountId: p.accountId, timestamp: op.timestamp ?? nextTs(db) } as unknown as UnsignedHumanOperation;
      return signHumanOperation(unsigned, p.privateKey, chainDomain(db)) as never;
    },
    cosign: (db, name, op) => signHumanBytes(op, net.person(name).privateKey, chainDomain(db)),
    requestReview: (db, name, timestamp) =>
      signPanelCreate({ accountId: net.id(name), timestamp: timestamp ?? nextTs(db), accountPrivateKey: net.person(name).privateKey, domain: chainDomain(db) }),
    score: (db, name, panelId, score, timestamp) =>
      signPanelScore({
        accountId: net.id(name),
        panelId,
        score,
        timestamp: timestamp ?? nextTs(db),
        accountPrivateKey: net.person(name).privateKey,
        domain: chainDomain(db),
      }),
  };
  return net;
}

export function openHumanNode(net: HumanNetwork): DatabaseSync {
  const db = openNode(net.set);
  // The founders run the computers that make blocks; the named miners are the
  // ones drawn as reviewers, so the founders are not miners here.
  db.exec('UPDATE miners SET is_active = 0');
  for (const name of net.miners) registerMiner(db, net.id(name), { id: `miner-${name}`, now: GENESIS_TS });
  return db;
}

export interface HumanBlockOptions {
  panel?: PanelOperation[];
  human?: HumanOperation[];
  court?: CourtOperation[];
  /** Seconds after the parent block (default 10). */
  advance?: number;
  rulesUpgrade?: string;
}

export function buildHumanPayload(db: DatabaseSync, opts: HumanBlockOptions = {}): IncomingBlockPayload {
  const prev = getLatestBlock(db)!;
  const parentStateTables = computeStateTableDigests(db);
  const panel = opts.panel ?? [];
  const human = opts.human ?? [];
  const court = opts.court ?? [];
  // proveTestBlock names the proposer and sets the hash over every lane.
  return proveTestBlock(db, {
    number: prev.number + 1,
    day: prev.day,
    timestamp: prev.timestamp + (opts.advance ?? 10),
    previousHash: prev.hash,
    hash: '',
    merkleRoot: computeMerkleRoot([]),
    transactionCount: 0,
    rebaseEvent: null,
    txIds: [],
    transactions: [],
    parentStateRoot: stateRootFromTableDigests(parentStateTables)!,
    parentStateTables,
    ...(panel.length > 0 ? { panelOperations: panel } : {}),
    ...(human.length > 0 ? { humanOperations: human } : {}),
    ...(court.length > 0 ? { courtOperations: court } : {}),
    ...(opts.rulesUpgrade ? { rulesUpgrade: opts.rulesUpgrade } : {}),
  } as IncomingBlockPayload);
}

/** Why this node would refuse the payload, or null. */
export function humanPayloadProblem(db: DatabaseSync, payload: IncomingBlockPayload): string | null {
  const integrity = checkBlockContentIntegrity(payload);
  if (!integrity.valid) return integrity.error ?? 'integrity';
  const sigs = checkBlockOperationSignatures(db, payload);
  if (!sigs.valid) return sigs.error ?? 'signatures';
  const mismatch = checkParentStateRoot(db, payload);
  if (mismatch) return mismatch.message;
  return blockVrfProblem(db, payload);
}

/** Check and apply a payload as the commit path does. Throws if it would be refused. */
export function applyHumanPayload(db: DatabaseSync, payload: IncomingBlockPayload): void {
  const problem = humanPayloadProblem(db, payload);
  if (problem) throw new Error(`block refused: ${problem}`);
  const block = payloadToBlock(payload);
  runTransaction(db, () => {
    const store = blockStore(db);
    store.insert(block, false);
    store.saveValidatorSnapshot(block.number, new SqliteValidatorSet(db).listActive());
    applyBlockOperations(
      db,
      {
        panelOperations: payload.panelOperations ?? [],
        courtOperations: payload.courtOperations ?? [],
        humanOperations: payload.humanOperations ?? [],
        rulesUpgrade: payload.rulesUpgrade ?? null,
      },
      block.timestamp,
      block.number,
    );
    commitBlockSideEffects(db, block.number, block.hash, block.timestamp);
    applyBlockParamChanges(db, [], block.timestamp, block.number);
    recordStateRoot(db, block.number);
  });
}

/** Build one block on the first node and apply it on every node. */
export function commitHuman(dbs: DatabaseSync[], opts: HumanBlockOptions = {}): IncomingBlockPayload {
  const payload = buildHumanPayload(dbs[0], opts);
  for (const db of dbs) applyHumanPayload(db, payload);
  return payload;
}

/** Commit `n` empty blocks, each `advance` seconds after the last. */
export function advanceHuman(dbs: DatabaseSync[], n: number, advance = 10): void {
  for (let i = 0; i < n; i++) commitHuman(dbs, { advance });
}

/** The switch block, then one more so the rules hold and the first sweep marks their start. */
export function switchToHumanRules(dbs: DatabaseSync[]): void {
  commitHuman(dbs, { rulesUpgrade: HUMAN_RULES });
  commitHuman(dbs);
}

/** Enough blocks for a check opened in the last block to be drawn. */
export function waitForDraw(dbs: DatabaseSync[]): void {
  advanceHuman(dbs, JURY_SEED_BLOCKS + 2);
}

/** The id of the panel a block made from this create op. */
export function panelIdOf(db: DatabaseSync, accountId: string): string {
  const r = db.prepare("SELECT id FROM verification_panels WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(accountId) as
    | { id: string }
    | undefined;
  if (!r) throw new Error(`no panel for ${accountId}`);
  return r.id;
}

/** Who holds a seat on `subject` right now, by name. */
export function seatedNames(net: HumanNetwork, db: DatabaseSync, subject: string): string[] {
  const names = new Map([...net.people.values()].map((p) => [p.accountId, p.name]));
  return (db.prepare("SELECT account_id FROM review_seats WHERE subject = ? AND status = 'seated' ORDER BY seat").all(subject) as Array<{ account_id: string }>).map(
    (r) => names.get(r.account_id) ?? r.account_id,
  );
}

export function balances(db: DatabaseSync, accountId: string): { earned: bigint; locked: bigint; active: bigint } {
  const r = db.prepare('SELECT earned_balance, locked_balance, active_balance FROM accounts WHERE id = ?').get(accountId) as {
    earned_balance: string;
    locked_balance: string;
    active_balance: string;
  };
  return { earned: BigInt(r.earned_balance), locked: BigInt(r.locked_balance), active: BigInt(r.active_balance) };
}

export const evidence = (label: string): string => sha256(`evidence:${label}`);

export function percentHuman(db: DatabaseSync, accountId: string): number {
  return Number((db.prepare('SELECT percent_human FROM accounts WHERE id = ?').get(accountId) as { percent_human: number }).percent_human);
}
