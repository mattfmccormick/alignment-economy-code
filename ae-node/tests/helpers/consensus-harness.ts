// Test harness for driving one node's consensus loop by hand: a manual clock,
// an in-memory peer that records what the node broadcasts, signed proposals
// and votes from remote validators, and candidate-block payloads.
//
//   const clock = new ManualClock();
//   const peer = new BusPeer();
//   const producer = new BftBlockProducer({ ..., peerManager: peer.asPeerManager(), clock, startupDelayMs: 0 });
//   producer.start();
//   peer.deliverBlock(payload, remote);              // new_block from a peer
//   peer.deliverProposal(proposalFrom(remote, 1, 0, hash));
//   peer.deliverVote(voteFrom(remote, 'prevote', 1, 0, hash));
//   peer.votesBroadcast('prevote')                    // what this node voted

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import { blockStore, computeBlockHash, computeMerkleRoot, getLatestBlock } from '../../src/core/block.js';
import { computeStateRoot } from '../../src/core/state-root.js';
import type { IBftClock, TimerId } from '../../src/core/consensus/bft-driver.js';
import type { IValidatorSet } from '../../src/core/consensus/IValidatorSet.js';
import { signProposal, type Proposal } from '../../src/core/consensus/proposal.js';
import { signVote, type Vote } from '../../src/core/consensus/votes.js';
import { VoteSet } from '../../src/core/consensus/vote-aggregator.js';
import {
  buildCommitCertificate,
  computeCertHash,
  type CommitCertificate,
} from '../../src/core/consensus/commit-certificate.js';
import type { IncomingBlockPayload } from '../../src/network/block-validator.js';
import type { PeerManager } from '../../src/network/peer.js';
import { createAccount } from '../../src/core/account.js';
import { registerValidator } from '../../src/core/consensus/registration.js';
import { scheduledProposer } from '../../src/core/consensus/proposer-roster.js';
import { PRECISION } from '../../src/core/constants.js';
import type { TestValidator } from './bft-chain.js';
import { proveTestBlock } from './block-vrf.js';
import { blockSeed } from '../../src/core/consensus/block-vrf.js';

/** A clock that only moves when the test says so. */
export class ManualClock implements IBftClock {
  private nextId = 1;
  private now = 0;
  private readonly timers = new Map<number, { at: number; cb: () => void }>();

  setTimeout(cb: () => void, ms: number): TimerId {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + ms, cb });
    return id;
  }

  clearTimeout(id: TimerId): void {
    this.timers.delete(id as number);
  }

  /** Move time forward, firing every timer that falls due, in order. */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let due: [number, { at: number; cb: () => void }] | null = null;
      for (const entry of this.timers) {
        if (entry[1].at <= target && (!due || entry[1].at < due[1].at)) due = entry;
      }
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].cb();
    }
    this.now = target;
  }
}

/** Stands in for PeerManager: tests deliver messages, broadcasts are recorded. */
export class BusPeer extends EventEmitter {
  readonly sent: Array<{ type: string; data: Record<string, unknown> }> = [];

  broadcast(type: string, data: unknown): void {
    this.sent.push({ type, data: data as Record<string, unknown> });
  }

  asPeerManager(): PeerManager {
    return this as unknown as PeerManager;
  }

  /** How many times listeners asked to relay a delivered block (peer.ts relay callback). */
  relayed = 0;

  /**
   * A new_block as peer.ts emits it: payload, relaying sender id, relaying
   * sender key, and the once-only relay callback (counted in `relayed`).
   * Returns whether a listener relayed this delivery.
   */
  deliverBlock(payload: IncomingBlockPayload, senderId: string, senderPublicKey: string): boolean {
    let relayedThis = false;
    this.emit('block:received', payload, senderId, senderPublicKey, () => {
      if (relayedThis) return;
      relayedThis = true;
      this.relayed++;
    });
    return relayedThis;
  }

  deliverProposal(p: Proposal): void {
    this.emit('proposal:received', p);
  }

  deliverVote(v: Vote): void {
    this.emit(v.kind === 'prevote' ? 'prevote:received' : 'precommit:received', v);
  }

  votesBroadcast(kind: 'prevote' | 'precommit'): Vote[] {
    return this.sent.filter((m) => m.type === kind).map((m) => m.data as unknown as Vote);
  }

  blocksBroadcast(): Array<Record<string, unknown>> {
    return this.sent.filter((m) => m.type === 'new_block').map((m) => m.data);
  }
}

/**
 * `chainDomain`: the chain the signature is for. A node built on a database
 * checks against chainDomainFor(db); pure in-memory tests leave the default.
 */
export function proposalFrom(
  v: TestValidator,
  height: number,
  round: number,
  blockHash: string,
  chainDomain?: string,
): Proposal {
  return signProposal({
    height,
    round,
    blockHash,
    proposerAccountId: v.accountId,
    proposerPublicKey: v.identity.publicKey,
    proposerSecretKey: v.identity.secretKey,
    chainDomain,
  });
}

export function voteFrom(
  v: TestValidator,
  kind: 'prevote' | 'precommit',
  height: number,
  round: number,
  blockHash: string | null,
  chainDomain?: string,
): Vote {
  return signVote({
    kind,
    height,
    round,
    blockHash,
    validatorAccountId: v.accountId,
    validatorPublicKey: v.identity.publicKey,
    validatorSecretKey: v.identity.secretKey,
    chainDomain,
  });
}

/** A commit certificate signed by every validator in `signers`. */
export function certificateByAll(
  set: IValidatorSet,
  signers: TestValidator[],
  height: number,
  blockHash: string,
  chainDomain?: string,
): CommitCertificate {
  const precommits = new VoteSet('precommit', height, 0, set, { chainDomain });
  for (const v of signers) precommits.addVote(voteFrom(v, 'precommit', height, 0, blockHash, chainDomain));
  const cert = buildCommitCertificate(precommits);
  assert.ok(cert, 'signers must reach quorum');
  return cert;
}

/**
 * A well-formed candidate for height `number` on top of `previousHash`,
 * sealing `parentCertificate` when given. `day` varies the hash, so a test can
 * mint as many distinct blocks as it likes.
 *
 * `proveOn`: name the block's proposer and carry its VRF proof, as every
 * block after genesis must (helpers/block-vrf.ts). The database holds the
 * parent; the proposer is the one scheduled for `round` (default 0), or
 * `proposerId` (a validator whose VRF key the helpers remember). Left out,
 * the block carries no proof (and a vote gate refuses it).
 */
export function candidatePayload(opts: {
  number: number;
  previousHash: string;
  proveOn?: DatabaseSync;
  round?: number;
  proposerId?: string;
  parentCertificate?: CommitCertificate;
  day?: number;
  timestamp?: number;
  /** The parent state root to carry (core/state-root.ts). Omitted: none. */
  parentStateRoot?: string | null;
}): IncomingBlockPayload {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const day = opts.day ?? 1;
  const merkleRoot = computeMerkleRoot([]);
  const prevCommitCertHash = opts.parentCertificate ? computeCertHash(opts.parentCertificate) : null;
  const parentStateRoot = opts.parentStateRoot ?? null;
  const payload: IncomingBlockPayload = {
    number: opts.number,
    day,
    timestamp,
    previousHash: opts.previousHash,
    hash: computeBlockHash(
      opts.number,
      opts.previousHash,
      timestamp,
      merkleRoot,
      day,
      prevCommitCertHash,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      parentStateRoot,
    ),
    ...(parentStateRoot ? { parentStateRoot } : {}),
    merkleRoot,
    transactionCount: 0,
    rebaseEvent: null,
    txIds: [],
    transactions: [],
    prevCommitCertHash,
    ...(opts.parentCertificate ? { parentCertificate: opts.parentCertificate } : {}),
  };
  return opts.proveOn ? proveTestBlock(opts.proveOn, payload, { round: opts.round, proposerId: opts.proposerId }) : payload;
}

/**
 * Register `v` as a further validator (funded, 100% human) in this database.
 * From here on the set stays as it is, however many there are: with no miner
 * among them none is fit to vote, and then all of them keep voting (core/
 * consensus/seats.ts). On a real chain two would become one voting and one
 * standing by after the first block.
 */
export function addValidator(db: DatabaseSync, v: TestValidator): void {
  const acct = createAccount(db, 'individual', 1, 100);
  db.prepare('UPDATE accounts SET id = ? WHERE id = ?').run(v.accountId, acct.account.id);
  db.prepare('UPDATE accounts SET earned_balance = ? WHERE id = ?').run((500n * PRECISION).toString(), v.accountId);
  registerValidator(db, {
    accountId: v.accountId,
    nodePublicKey: v.identity.publicKey,
    vrfPublicKey: v.vrfPublicKey,
    now: 1_000, // the same on every node
  });
  db.exec('UPDATE miners SET is_active = 0');
}

/**
 * Two validators, `a` and `b`, ordered so that `remote` is the proposer at
 * (height 1, round 0) on this genesis and `local` is not.
 */
export function splitProposer(
  set: IValidatorSet,
  db: DatabaseSync,
  a: TestValidator,
  b: TestValidator,
): { local: TestValidator; remote: TestValidator } {
  const seed = blockSeed(getLatestBlock(db)!);
  const p = scheduledProposer(db, set, 1, seed, 0)!;
  return p.accountId === a.accountId ? { local: b, remote: a } : { local: a, remote: b };
}

/**
 * The honest next block on this database's head (sealing the head's
 * certificate past block 1, carrying the root of the head's state, and proven
 * by the proposer scheduled for `round`; `round` null: no proof, for a node
 * whose validator keys the test helpers do not hold).
 */
export function nextBlockOn(db: DatabaseSync, day = 1, round: number | null = 0): IncomingBlockPayload {
  const head = getLatestBlock(db)!;
  const parentCertificate =
    head.number >= 1 ? (blockStore(db).findCommitCertificate(head.number) ?? undefined) : undefined;
  return candidatePayload({
    number: head.number + 1,
    previousHash: head.hash,
    parentCertificate,
    day,
    parentStateRoot: computeStateRoot(db),
    ...(round === null ? {} : { proveOn: db, round }),
  });
}
