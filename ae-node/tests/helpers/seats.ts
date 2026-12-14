// Test helper: a chain of people and their computers (core/consensus/seats.ts).
// Every block goes through the apply sequence a running node uses, on every
// node of the test, and the nodes must agree on who votes.
//
//   const net = new SeatNet({ people: ['bob', 'carol'] });   // plus the founder
//   net.bringOn('bob');                                       // enroll, then on
//   net.block({ off: ['founder'] });
//   net.voters();                                             // ['bob']
//
// A block is signed by whoever votes and is not in `away`. Nothing here checks
// that those are enough: call canMakeBlock() first where that is the question.

import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { generateKeyPair, deriveAccountId } from '../../src/core/crypto.js';
import { PRECISION } from '../../src/core/constants.js';
import { chainDomain } from '../../src/core/chain-domain.js';
import { getBlock, getLatestBlock } from '../../src/core/block.js';
import { generateNodeIdentity, generateVrfKeyPair, type NodeIdentity } from '../../src/network/node-identity.js';
import { registerMiner } from '../../src/mining/registration.js';
import { quorumOf } from '../../src/core/consensus/quorum.js';
import { getSeat, seatsOnDuty, type Seat } from '../../src/core/consensus/seats.js';
import {
  signDuty,
  signSeatConsent,
  signValidatorEnroll,
  type ValidatorChange,
  type ValidatorChangeDuty,
  type ValidatorChangeEnroll,
} from '../../src/core/consensus/validator-change.js';
import type { BuildGenesisSetResult } from '../../src/node/genesis-init.js';
import type { CommitCertificate } from '../../src/core/consensus/commit-certificate.js';
import { signVote } from '../../src/core/consensus/votes.js';
import { GENESIS_TS, buildPayload, applyPayload, makeNetwork, networkDomain, openNode, type Lanes } from './lane-chain.js';
import { rememberVrfKey } from './block-vrf.js';

export interface Person {
  name: string;
  accountId: string;
  account: { publicKey: string; privateKey: string };
  /** The computer: its node and VRF keys. */
  computer: NodeIdentity;
}

export interface SeatNetOptions {
  /** People besides the founder, each a miner and 100% verified. */
  people?: string[];
  /** How many of the first people are founders, on duty from the start. Default 1 ('founder'). */
  founders?: number;
  /** How many nodes hold the chain. Default 2. */
  nodes?: number;
  protocolParams?: Record<string, unknown>;
}

export interface BlockOptions extends Omit<Lanes, 'validatorChanges' | 'parentCertificate'> {
  on?: string[];
  off?: string[];
  changes?: ValidatorChange[];
  /** Voters whose signature on the PARENT block is missing. */
  away?: string[];
}

export class SeatNet {
  /** The genesis file and the founders' keys. */
  readonly net: BuildGenesisSetResult;
  readonly dbs: DatabaseSync[];
  readonly people = new Map<string, Person>();
  readonly domain: string;
  private seq = 1;

  constructor(opts: SeatNetOptions = {}) {
    const founders = opts.founders ?? 1;
    const set = makeNetwork({ validators: founders, networkId: 'ae-test-seats', protocolParams: opts.protocolParams });
    this.net = set;
    set.keystores.forEach((ks, i) => {
      const name = founders === 1 ? 'founder' : `founder-${i + 1}`;
      this.people.set(name, {
        name,
        accountId: ks.accountId,
        account: ks.account,
        computer: { publicKey: ks.publicKey, secretKey: ks.secretKey, vrf: ks.vrf },
      });
    });
    for (const name of opts.people ?? []) {
      const account = generateKeyPair();
      const p: Person = { name, accountId: deriveAccountId(account.publicKey), account, computer: newComputer() };
      this.people.set(name, p);
      rememberVrfKey(p.accountId, p.computer.vrf!.secretKey);
      set.spec.accounts.push({
        publicKey: account.publicKey,
        type: 'individual',
        percentHuman: 100,
        earnedBalance: (100n * PRECISION).toString(),
      });
    }
    this.domain = networkDomain(set);
    this.dbs = Array.from({ length: opts.nodes ?? 2 }, () => openNode(set));
    for (const name of opts.people ?? []) {
      for (const db of this.dbs) registerMiner(db, this.person(name).accountId, { id: `miner-${name}`, now: GENESIS_TS });
    }
  }

  get db(): DatabaseSync {
    return this.dbs[0];
  }

  get height(): number {
    return getLatestBlock(this.db)!.number;
  }

  person(name: string): Person {
    const p = this.people.get(name);
    if (!p) throw new Error(`no person ${name}`);
    return p;
  }

  nameOf(accountId: string): string {
    for (const p of this.people.values()) if (p.accountId === accountId) return p.name;
    return accountId;
  }

  seat(name: string): Seat {
    return getSeat(this.db, this.person(name).accountId)!;
  }

  /** Names of the ones voting, sorted. */
  voters(): string[] {
    return seatsOnDuty(this.db).filter((s) => s.voting).map((s) => this.nameOf(s.accountId)).sort();
  }

  /** Names of the ones standing by, sorted. */
  standby(): string[] {
    return seatsOnDuty(this.db).filter((s) => !s.voting).map((s) => this.nameOf(s.accountId)).sort();
  }

  /** Can the next block be made with these computers gone? */
  canMakeBlock(away: Iterable<string> = []): boolean {
    const gone = new Set(away);
    const voters = this.voters();
    return voters.filter((v) => !gone.has(v)).length >= quorumOf(voters.length);
  }

  enroll(name: string, opts: { computer?: NodeIdentity; timestamp?: number; accountOf?: string } = {}): ValidatorChangeEnroll {
    const p = this.person(name);
    const computer = opts.computer ?? p.computer;
    const domain = chainDomain(this.db);
    const timestamp = opts.timestamp ?? getLatestBlock(this.db)!.timestamp + 5;
    const consent = signSeatConsent({ accountId: p.accountId, node: computer, vrf: computer.vrf!, timestamp, domain });
    return signValidatorEnroll({
      accountId: p.accountId,
      accountPrivateKey: this.person(opts.accountOf ?? name).account.privateKey,
      consent,
      domain,
    });
  }

  duty(type: 'on' | 'off', name: string, over: Partial<ValidatorChangeDuty> & { computer?: NodeIdentity } = {}): ValidatorChangeDuty {
    const { computer, ...rest } = over;
    const p = this.person(name);
    const key = computer ?? p.computer;
    const anchor = getBlock(this.db, rest.height ?? this.height)!;
    return signDuty({
      type,
      accountId: p.accountId,
      nodePublicKey: key.publicKey,
      seq: this.seq++,
      height: anchor.number,
      blockHash: anchor.hash,
      ...rest,
      nodeSecretKey: key.secretKey,
      domain: chainDomain(this.db),
    });
  }

  /** Who signed the newest block: every voter that is not `away`. */
  private certificate(away: string[]): CommitCertificate | undefined {
    const head = getLatestBlock(this.db)!;
    if (head.number === 0) return undefined;
    const signers = this.votersOfHead.filter((name) => !away.includes(name));
    return {
      height: head.number,
      round: 0,
      blockHash: head.hash,
      precommits: signers.map((name) => {
        const p = this.person(name);
        return signVote({
          kind: 'precommit',
          height: head.number,
          round: 0,
          blockHash: head.hash,
          validatorAccountId: p.accountId,
          validatorPublicKey: p.computer.publicKey,
          validatorSecretKey: p.computer.secretKey,
          now: head.timestamp,
          chainDomain: this.domain,
        });
      }),
    };
  }

  /** The ones whose votes the newest block took: the voters before it applied. */
  private votersOfHead: string[] = [];

  /** Commit one block on every node, and check that they agree on the seats. */
  block(opts: BlockOptions = {}): void {
    const { on = [], off = [], changes = [], away = [], ...lanes } = opts;
    const validatorChanges = [...changes, ...on.map((n) => this.duty('on', n)), ...off.map((n) => this.duty('off', n))];
    const parentCertificate = this.certificate(away);
    const before = this.voters();
    const payload = buildPayload(this.db, { ...lanes, validatorChanges, parentCertificate });
    for (const db of this.dbs) applyPayload(db, payload);
    this.votersOfHead = before;
    const seats = this.dbs.map((db) => db.prepare('SELECT * FROM validators ORDER BY account_id').all());
    for (const s of seats.slice(1)) assert.deepEqual(s, seats[0], 'every node has the same seats');
  }

  blocks(n: number, opts: BlockOptions = {}): void {
    for (let i = 0; i < n; i++) this.block(opts);
  }

  /** Enroll someone's computer and bring it on duty, as their computer does once it is caught up. */
  bringOn(name: string): void {
    this.block({ changes: [this.enroll(name)] });
    this.block({ on: [name] });
  }
}

export function newComputer(): NodeIdentity {
  return { ...generateNodeIdentity(), vrf: generateVrfKeyPair() };
}
