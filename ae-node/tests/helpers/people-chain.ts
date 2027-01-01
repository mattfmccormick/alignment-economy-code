// Test helper for the add chain (src/people/, docs/add-chain-plan.md): nodes on
// one genesis, committing blocks that carry add-chain operations and new-account
// registrations through the same apply sequence the live commit path and
// catch-up sync use, day cycle included.
//
//   const net = makePeopleNetwork({ founders: ['root'] });
//   const nodes = [openPeopleNode(net), openPeopleNode(net)];
//   net.join(nodes, 'root', 'alice');           // root invites, alice joins
//   commitPeople(nodes, { human: [net.flag(nodes[0], 'root', 'alice')] });
//
// Every block carries its parent's state root and every node checks it, so an
// add-chain table (or balance) that differs between nodes fails the test at the
// next block.

import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { generateKeyPair, deriveAccountId, sha256 } from '../../src/core/crypto.js';
import { PRECISION } from '../../src/core/constants.js';
import { runTransaction } from '../../src/db/connection.js';
import { blockStore, computeMerkleRoot, getLatestBlock } from '../../src/core/block.js';
import { chainDomain } from '../../src/core/chain-domain.js';
import { SqliteValidatorSet } from '../../src/core/consensus/SqliteValidatorSet.js';
import { applyBlockAccountRegistrations, applyBlockOperations, applyBlockParamChanges } from '../../src/core/consensus/apply-operations.js';
import { applyChainDayCycle } from '../../src/core/day-cycle.js';
import { commitBlockSideEffects } from '../../src/mining/rewards.js';
import { checkBlockContentIntegrity, checkBlockOperationSignatures, payloadToBlock, type IncomingBlockPayload } from '../../src/network/block-validator.js';
import { checkParentStateRoot, computeStateTableDigests, recordStateRoot, stateRootFromTableDigests } from '../../src/core/state-root.js';
import { signHumanOperation, type HumanOperation, type UnsignedHumanOperation } from '../../src/human/operations.js';
import { signAccountRegistration, type AccountRegistration } from '../../src/core/account-registration.js';
import { inviteIdOf, inviteKeyOf, newInviteCode, signInviteCreate } from '../../src/people/invites.js';
import type { AccountType } from '../../src/core/types.js';
import type { BuildGenesisSetResult } from '../../src/node/genesis-init.js';
import { makeNetwork, openNode, GENESIS_TS } from './lane-chain.js';
import { proveTestBlock } from './block-vrf.js';
import { lowerRegistrationPow, TEST_POW_BITS } from './registration.js';

export { GENESIS_TS };
export const DAY = 86_400;

export interface Person {
  name: string;
  accountId: string;
  publicKey: string;
  privateKey: string;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface PeopleNetwork {
  set: BuildGenesisSetResult;
  people: Map<string, Person>;
  person(name: string): Person;
  id(name: string): string;
  /** Sign an add-chain op as `name` (accountId and timestamp filled in; timestamp defaults to the next block's). */
  sign<T extends UnsignedHumanOperation>(db: DatabaseSync, name: string, op: DistributiveOmit<T, 'accountId' | 'timestamp'> & { timestamp?: number }): T & { signature: string };
  /** A fresh invite code from `name`, and the op that puts it on chain. */
  invite(db: DatabaseSync, name: string): { code: string; inviteId: string; op: HumanOperation };
  /** A new person's registration using `code` (their keys are remembered under `name`). */
  register(db: DatabaseSync, name: string, code: string | null, type?: AccountType): AccountRegistration;
  /** `adder` invites and `name` joins, in two blocks on every node. */
  join(dbs: DatabaseSync[], adder: string, name: string, type?: AccountType): void;
  flag(db: DatabaseSync, by: string, target: string, note?: string): HumanOperation;
  answer(db: DatabaseSync, by: string, caseId: string, answer: 'real' | 'fake'): HumanOperation;
  readd(db: DatabaseSync, by: string, target: string): HumanOperation;
}

export interface MakePeopleNetworkOptions {
  /** Founders (genesis person accounts) by name. Default ['root']. */
  founders?: string[];
  /** Earned points each founder starts with (whole points). Default 10,000. */
  earned?: number;
  protocolParams?: Record<string, unknown>;
}

export function makePeopleNetwork(opts: MakePeopleNetworkOptions = {}): PeopleNetwork {
  const set = makeNetwork({ validators: 3, networkId: 'ae-test-people', protocolParams: opts.protocolParams });
  const people = new Map<string, Person>();
  for (const name of opts.founders ?? ['root']) {
    const kp = generateKeyPair();
    people.set(name, { name, accountId: deriveAccountId(kp.publicKey), publicKey: kp.publicKey, privateKey: kp.privateKey });
    set.spec.accounts.push({ publicKey: kp.publicKey, type: 'individual', percentHuman: 100, earnedBalance: (BigInt(opts.earned ?? 10_000) * PRECISION).toString() });
  }
  const nextTs = (db: DatabaseSync) => getLatestBlock(db)!.timestamp + 10;
  const net: PeopleNetwork = {
    set,
    people,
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
    invite(db, name) {
      const code = newInviteCode();
      const inviteKey = inviteKeyOf(code);
      const inviteProof = signInviteCreate(code, chainDomain(db), net.id(name));
      return { code, inviteId: inviteIdOf(inviteKey), op: net.sign(db, name, { type: 'invite_create', inviteKey, inviteProof }) };
    },
    register(db, name, code, type = 'individual') {
      const kp = generateKeyPair();
      people.set(name, { name, accountId: deriveAccountId(kp.publicKey), publicKey: kp.publicKey, privateKey: kp.privateKey });
      return signAccountRegistration({ domain: chainDomain(db), publicKey: kp.publicKey, privateKey: kp.privateKey, type, powBits: TEST_POW_BITS, inviteCode: code ?? undefined });
    },
    join(dbs, adder, name, type) {
      const inv = net.invite(dbs[0], adder);
      commitPeople(dbs, { human: [inv.op] });
      commitPeople(dbs, { registrations: [net.register(dbs[0], name, inv.code, type)] });
      assert.ok(dbs[0].prepare('SELECT 1 FROM accounts WHERE id = ?').get(net.id(name)), `${name} joined`);
    },
    flag: (db, by, target, note = 'x') => net.sign(db, by, { type: 'flag_open', targetId: net.id(target), noteHash: sha256(`note:${note}`) }),
    answer: (db, by, caseId, answer) => net.sign(db, by, { type: 'case_answer', caseId, answer }),
    readd: (db, by, target) => net.sign(db, by, { type: 'readd', targetId: net.id(target) }),
  };
  return net;
}

export function openPeopleNode(net: PeopleNetwork): DatabaseSync {
  const db = openNode(net.set);
  lowerRegistrationPow(db);
  return db;
}

export interface PeopleBlockOptions {
  human?: HumanOperation[];
  registrations?: AccountRegistration[];
  /** Seconds after the parent block (default 10). */
  advance?: number;
}

export function buildPeoplePayload(db: DatabaseSync, opts: PeopleBlockOptions = {}): IncomingBlockPayload {
  const prev = getLatestBlock(db)!;
  const parentStateTables = computeStateTableDigests(db);
  const human = opts.human ?? [];
  const registrations = opts.registrations ?? [];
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
    ...(human.length > 0 ? { humanOperations: human } : {}),
    ...(registrations.length > 0 ? { accountRegistrations: registrations } : {}),
  } as IncomingBlockPayload);
}

/** Check and apply a payload as the commit path does. Throws if it would be refused. */
export function applyPeoplePayload(db: DatabaseSync, payload: IncomingBlockPayload): void {
  const integrity = checkBlockContentIntegrity(payload);
  if (!integrity.valid) throw new Error(`block refused: ${integrity.error}`);
  const sigs = checkBlockOperationSignatures(db, payload);
  if (!sigs.valid) throw new Error(`block refused: ${sigs.error}`);
  const mismatch = checkParentStateRoot(db, payload);
  if (mismatch) throw new Error(`block refused: ${mismatch.message}`);
  const block = payloadToBlock(payload);
  runTransaction(db, () => {
    const store = blockStore(db);
    store.insert(block, false);
    store.saveValidatorSnapshot(block.number, new SqliteValidatorSet(db).listActive());
    applyBlockAccountRegistrations(db, payload.accountRegistrations ?? [], block.timestamp, block.number);
    applyBlockOperations(db, { humanOperations: payload.humanOperations ?? [] }, block.timestamp, block.number);
    commitBlockSideEffects(db, block.number, block.hash, block.timestamp);
    applyBlockParamChanges(db, [], block.timestamp, block.number);
    applyChainDayCycle(db, block.timestamp, block.number);
    recordStateRoot(db, block.number);
  });
}

/** Build one block on the first node and apply it on every node. */
export function commitPeople(dbs: DatabaseSync[], opts: PeopleBlockOptions = {}): IncomingBlockPayload {
  const payload = buildPeoplePayload(dbs[0], opts);
  for (const db of dbs) applyPeoplePayload(db, payload);
  return payload;
}

/** Commit blocks until `seconds` have passed, `step` seconds apart (the last one may be shorter). */
export function passTime(dbs: DatabaseSync[], seconds: number, step = 6 * 3600): void {
  let left = seconds;
  while (left > 0) {
    const advance = Math.min(step, left);
    commitPeople(dbs, { advance });
    left -= advance;
  }
}

export function balances(db: DatabaseSync, accountId: string): { earned: bigint; locked: bigint; active: bigint } {
  const r = db.prepare('SELECT earned_balance, locked_balance, active_balance FROM accounts WHERE id = ?').get(accountId) as {
    earned_balance: string;
    locked_balance: string;
    active_balance: string;
  };
  return { earned: BigInt(r.earned_balance), locked: BigInt(r.locked_balance), active: BigInt(r.active_balance) };
}

export function statusOf(db: DatabaseSync, accountId: string): string | null {
  const r = db.prepare('SELECT status FROM adds WHERE account_id = ?').get(accountId) as { status: string } | undefined;
  return r?.status ?? null;
}
