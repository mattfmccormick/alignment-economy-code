// What this node has heard from each validator at the height it is deciding,
// and at the next heights: the proposals and votes of every round, not only of
// the round this node happens to be in.
//
// The round driver used to drop any message whose round was not its own
// current round. Two machines in different rounds could then never hear each
// other, so a network that lost its quorum for a minute (two of four machines
// off, or one of two) drifted apart round by round and did not start again
// when the machines came back, not even after restarting all of them. The log
// is what lets the driver (bft-driver.ts):
//
//   - see that enough others are in a later round, and join them there;
//   - see whether a quorum of validators is here at all, and wait instead of
//     running rounds nobody can finish;
//   - hand a round the votes for it that arrived before this node got there;
//   - find out that 2/3 prevoted, or decided, a block in a round this node was
//     not in;
//   - pass on what it heard to validators that cannot hear each other.
//
// Of the newest rounds everything is kept; of older ones, every vote for a
// block. Such a vote can matter however long ago it was cast: a validator
// locked on a block in round 5 can vote for nothing else in round 60, and the
// others agree to that block only once they know that 2/3 prevoted it. They
// may each have had some of those votes and not enough, so one forgotten here
// could mean the height never ends.
//
// A faulty validator can sign two different votes in one round and send each
// to other nodes. Whoever kept only the first would then be missing a vote that
// 2/3 elsewhere is made of, and could stay locked on another block for good.
// So up to MAX_VARIANTS different votes are kept, and when there are more, the
// ones that most other validators agree with: the block 2/3 voted for has more
// honest votes than there can be faulty validators, and no other block has.
// (A vote refused because its block had too few votes yet is taken when it is
// sent again; see network/peer.ts.)
//
// Memory is bounded per validator, and only messages that validator signed are
// kept (the driver checks them first), so one faulty validator can fill only
// its own slots: one proposal and MAX_VARIANTS votes of each kind per round in
// the newest MAX_ROUNDS_PER_SIGNER rounds, and the votes in each of
// MAX_OLD_ROUNDS more.

import type { Proposal } from './proposal.js';
import type { Vote } from './votes.js';

interface RoundMessages {
  proposal?: Proposal;
  /** The first one heard, then different ones for a block (a double-sign). */
  prevote: Vote[];
  precommit: Vote[];
}

interface SignerMessages {
  publicKey: string;
  /**
   * Where it is now, and the latest time it signed anything at (Unix seconds,
   * by its own clock). An honest validator only moves up, so this is the
   * highest round heard from it, whatever its clock did in between.
   *
   * Except when it signs a round more than FAR_BACK lower at a later time: it
   * was faulty, named a round where it never was, and has behaved since. Then
   * it is the lower one: otherwise the others would stay on their way to that
   * far round, and anyone could keep them going by sending the one old vote
   * again. A smaller step back is no proof of that. It is also what an honest
   * validator looks like whose clock was ahead and has been set right, when a
   * vote from before that is heard late.
   */
  lastRound: number;
  lastSignedAt: number;
  /** The newest rounds, everything. */
  rounds: Map<number, RoundMessages>;
  /** Older rounds: only votes that name a block. */
  old: Map<number, RoundMessages>;
}

/** Is this (account, node key) a validator whose messages count? Asked at the time of counting. */
export type IsValidator = (accountId: string, publicKey: string) => boolean;

function signerOf(m: Proposal | Vote): { signer: string; publicKey: string } {
  return 'kind' in m
    ? { signer: m.validatorAccountId, publicKey: m.validatorPublicKey }
    : { signer: m.proposerAccountId, publicKey: m.proposerPublicKey };
}

function lowest(rounds: Map<number, unknown>): number {
  let low = Infinity;
  for (const r of rounds.keys()) if (r < low) low = r;
  return low;
}

export class ConsensusLog {
  /** Rounds kept in full per validator and height, newest first. An honest validator only ever moves up. */
  static readonly MAX_ROUNDS_PER_SIGNER = 8;
  /**
   * Older rounds per validator and height of which the votes for a block are
   * kept. Rounds are counted only while a quorum takes part (bft-driver.ts
   * hold), so a height needs more than four hours of failed rounds to get here.
   */
  static readonly MAX_OLD_ROUNDS = 500;
  /** Rounds a validator must go back to be one that named a false round before. Many more than it can fail while a vote is under way. */
  static readonly FAR_BACK = 100;
  /** Different votes of one kind kept from one validator in one round. An honest one casts one. */
  static readonly MAX_VARIANTS = 3;

  private readonly heights = new Map<number, Map<string, SignerMessages>>();

  /** Would add() keep this message? (Cheap: lets the caller skip checking a signature for nothing.) */
  wants(m: Proposal | Vote): boolean {
    const { signer, publicKey } = signerOf(m);
    const s = this.heights.get(m.height)?.get(signer);
    if (!s) return true;
    if (s.publicKey !== publicKey) return true;
    const round = s.rounds.get(m.round);
    if (round) return 'kind' in m ? this.slotFor(m, round) !== null : round.proposal === undefined;
    if (s.rounds.size < ConsensusLog.MAX_ROUNDS_PER_SIGNER || m.round > lowest(s.rounds)) return true;
    if (!('kind' in m) || m.blockHash === null) return false;
    const old = s.old.get(m.round);
    if (old) return this.slotFor(m, old) !== null;
    return s.old.size < ConsensusLog.MAX_OLD_ROUNDS || m.round > lowest(s.old);
  }

  /** Is exactly this vote kept already? */
  holds(v: Vote): boolean {
    const s = this.heights.get(v.height)?.get(v.validatorAccountId);
    const r = s && s.publicKey === v.validatorPublicKey ? ConsensusLog.round(s, v.round) : undefined;
    return r !== undefined && r[v.kind].some((k) => k.blockHash === v.blockHash);
  }

  /** Where this vote goes among the ones the same validator cast in that round, or null: not kept. */
  private slotFor(v: Vote, round: RoundMessages): number | null {
    const kept = round[v.kind];
    if (kept.length === 0) return 0;
    if (v.blockHash === null || kept.some((k) => k.blockHash === v.blockHash)) return null;
    if (kept.length < ConsensusLog.MAX_VARIANTS) return kept.length;
    let slot: number | null = null;
    let fewest = this.votesWith(v);
    for (let i = 1; i < kept.length; i++) {
      const n = this.votesWith(kept[i]);
      if (n < fewest) [slot, fewest] = [i, n];
    }
    return slot;
  }

  /** How many other validators cast the same vote in the same round? */
  private votesWith(v: Vote): number {
    let n = 0;
    for (const [signer, s] of this.heights.get(v.height) ?? []) {
      if (signer !== v.validatorAccountId && ConsensusLog.round(s, v.round)?.[v.kind].some((k) => k.blockHash === v.blockHash)) n++;
    }
    return n;
  }

  /** Keep a message (already checked). False when it is kept already, or its slots are taken, or its round is too old. */
  add(m: Proposal | Vote): boolean {
    if (!this.wants(m)) return false;
    const { signer, publicKey } = signerOf(m);
    let signers = this.heights.get(m.height);
    if (!signers) {
      signers = new Map();
      this.heights.set(m.height, signers);
    }
    let s = signers.get(signer);
    if (!s || s.publicKey !== publicKey) {
      // A different key for the same account: the validator re-registered with
      // a new one. The caller admitted this message, so this key is the live one.
      s = { publicKey, lastRound: m.round, lastSignedAt: m.timestamp, rounds: new Map(), old: new Map() };
      signers.set(signer, s);
    }
    let round = s.rounds.get(m.round) ?? s.old.get(m.round);
    if (!round) {
      round = { prevote: [], precommit: [] };
      s.rounds.set(m.round, round);
    }
    if ('kind' in m) round[m.kind][this.slotFor(m, round)!] = m;
    else round.proposal = m;
    const farBack = m.timestamp > s.lastSignedAt && s.lastRound - m.round > ConsensusLog.FAR_BACK;
    if (m.round > s.lastRound || farBack) s.lastRound = m.round;
    s.lastSignedAt = Math.max(s.lastSignedAt, m.timestamp);
    if (s.rounds.size > ConsensusLog.MAX_ROUNDS_PER_SIGNER) this.retire(s, lowest(s.rounds));
    return true;
  }

  /** Move a round out of the newest ones, keeping only its votes for a block. */
  private retire(s: SignerMessages, round: number): void {
    const { prevote, precommit } = s.rounds.get(round)!;
    s.rounds.delete(round);
    const forBlocks = (votes: Vote[]) => votes.filter((v) => v.blockHash !== null);
    const kept = { prevote: forBlocks(prevote), precommit: forBlocks(precommit) };
    if (kept.prevote.length + kept.precommit.length === 0) return;
    s.old.set(round, kept);
    if (s.old.size > ConsensusLog.MAX_OLD_ROUNDS) s.old.delete(lowest(s.old));
  }

  private static round(s: SignerMessages, round: number): RoundMessages | undefined {
    return s.rounds.get(round) ?? s.old.get(round);
  }

  /** Forget every height below `height`: decided. */
  dropBelow(height: number): void {
    for (const h of [...this.heights.keys()]) if (h < height) this.heights.delete(h);
  }

  /** The round every validator heard at `height` signed its last message in, in no particular order, leaving out `except`. */
  newestRounds(height: number, isValidator: IsValidator, except?: string): number[] {
    const out: number[] = [];
    for (const [signer, s] of this.heights.get(height) ?? []) {
      if (signer !== except && isValidator(signer, s.publicKey)) out.push(s.lastRound);
    }
    return out;
  }

  /** Everything heard for one round, proposals first, in the order the validators were first heard. */
  messagesFor(height: number, round: number): Array<Proposal | Vote> {
    const proposals: Proposal[] = [];
    const prevotes: Vote[] = [];
    const precommits: Vote[] = [];
    for (const s of this.heights.get(height)?.values() ?? []) {
      const r = ConsensusLog.round(s, round);
      if (!r) continue;
      if (r.proposal) proposals.push(r.proposal);
      prevotes.push(...r.prevote);
      precommits.push(...r.precommit);
    }
    return [...proposals, ...prevotes, ...precommits];
  }

  /** One validator's votes in one round, prevote first. */
  votesBy(height: number, round: number, signer: string): Vote[] {
    const s = this.heights.get(height)?.get(signer);
    const r = s && ConsensusLog.round(s, round);
    return r ? [...r.prevote, ...r.precommit] : [];
  }

  /** The votes each validator cast in the round it signed its last message in, for every validator but `except`. */
  newestVotes(height: number, isValidator: IsValidator, except?: string): Vote[][] {
    const out: Vote[][] = [];
    for (const [signer, s] of this.heights.get(height) ?? []) {
      if (signer === except || !isValidator(signer, s.publicKey)) continue;
      const votes = this.votesBy(height, s.lastRound, signer);
      if (votes.length > 0) out.push(votes);
    }
    return out;
  }

  /** Did this vote's signer cast two or more different ones in its round? */
  doubleVoted(v: Vote): boolean {
    const s = this.heights.get(v.height)?.get(v.validatorAccountId);
    return s !== undefined && s.publicKey === v.validatorPublicKey && (ConsensusLog.round(s, v.round)?.[v.kind].length ?? 0) > 1;
  }

  /** Rounds with at least one vote of this kind for a block (not NIL) at `height`. */
  roundsWith(kind: Vote['kind'], height: number): number[] {
    const out = new Set<number>();
    for (const s of this.heights.get(height)?.values() ?? []) {
      for (const [round, m] of [...s.old, ...s.rounds]) if (m[kind].some((v) => v.blockHash !== null)) out.add(round);
    }
    return [...out];
  }

  /** The prevotes (or precommits) for `blockHash` in one round, one per validator. */
  votesFor(kind: Vote['kind'], height: number, round: number, blockHash: string, isValidator: IsValidator): Vote[] {
    const out: Vote[] = [];
    for (const [signer, s] of this.heights.get(height) ?? []) {
      const v = ConsensusLog.round(s, round)?.[kind].find((k) => k.blockHash === blockHash);
      if (v && isValidator(signer, s.publicKey)) out.push(v);
    }
    return out;
  }

  /** Every block (not NIL) anyone cast this kind of vote for in one round. */
  blocksWith(kind: Vote['kind'], height: number, round: number): string[] {
    const out = new Set<string>();
    for (const s of this.heights.get(height)?.values() ?? []) {
      for (const v of ConsensusLog.round(s, round)?.[kind] ?? []) if (v.blockHash !== null) out.add(v.blockHash);
    }
    return [...out];
  }
}
