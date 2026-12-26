// Puts this computer on duty and takes it off, without anyone typing a thing.
//
// The rules are the chain's (core/consensus/seats.ts): a computer enrolled for a
// miner goes on duty by saying so, and off by saying so. This is the part of the
// node that says it:
//
//   - running and caught up with the others: on
//   - standing by: checks in every CHECK_IN_EVERY_BLOCKS, and at once when the
//     one keeping the record wants to leave
//   - being shut down (signOff): off, and it waits until the others have taken
//     over before the program ends
//
// A computer that was switched off without a word is taken off duty by the
// others after a while, and says "on" again when it is back.
//
// Nothing here is chain state, and nothing depends on it being right: the chain
// refuses a message that does not fit.

import type { DatabaseSync } from 'node:sqlite';
import { getBlock, getLatestBlock } from '../core/block.js';
import { chainDomain } from '../core/chain-domain.js';
import { STANDBY_LAPSE_BLOCKS, PRESENT_WINDOW_BLOCKS, dutyProblem, getSeatByNodeKey, seatsOnDuty, type Seat } from '../core/consensus/seats.js';
import {
  accountEnrollProblem,
  enqueueValidatorChange,
  handoverWaiting,
  queuedDutySeq,
  signDuty,
  signSeatConsent,
  validateValidatorChangeApplicable,
  type SeatConsent,
  type ValidatorChange,
  type ValidatorChangeDuty,
} from '../core/consensus/validator-change.js';
import { quorumOf } from '../core/consensus/quorum.js';
import type { NodeIdentity } from '../network/node-identity.js';
import { logger } from './logger.js';

/** A computer standing by checks in this often: three chances before it counts as gone. */
export const CHECK_IN_EVERY_BLOCKS = Math.floor(STANDBY_LAPSE_BLOCKS / 3);

/** A message not in a block yet is made anew after this long (the old one may have been lost, or name a block too old). */
const RESEND_MS = 10_000;

/** How often the state is looked at, besides after every block. */
const TICK_MS = 2_000;

/** A message names the block this many before the newest, so that a node a block or two behind can check it too. */
const ANCHOR_DEPTH = 2;

/** Blocks that went by without this computer's "on" before it says that something is wrong: five minutes' worth. */
export const IGNORED_AFTER_BLOCKS = 30;

/** Shut down with an "on" still on its way: how long to wait for it, so that it can be taken back. */
const ON_LANDS_MS = 15_000;

/** A newest block this young (or three block intervals) means caught up, whatever others claim. */
const FRESH_HEAD_MS = 10_000;

/**
 * Is there more of the chain than this node has? A stranger can claim any
 * height, and must not keep a computer off duty with it. But it cannot make
 * blocks: a node whose newest block is fresh has caught up. Only when it is
 * not do the claims count.
 */
export function fallenBehind(o: { height: number; headAgeMs: number; blockIntervalMs: number; syncing: boolean; claimed: number[] }): boolean {
  if (o.headAgeMs < Math.max(FRESH_HEAD_MS, 3 * o.blockIntervalMs)) return false;
  return o.syncing || o.claimed.some((h) => h > o.height);
}

/** A computer that changes hands stays off duty this long at most, waiting for its new account to sign it up. */
export const HAND_OVER_MS = 5 * 60_000;

/** Longest wait, on an ordinary shutdown, for the others to take over. */
export const SIGN_OFF_TIMEOUT_MS = 30_000;

/** What the duty needs from the running node. */
export interface SeatDutyHost {
  /** Connected computers. */
  peers(): number;
  /** Is this node still fetching blocks the others have? */
  behind(): boolean;
  /** Does a connected computer with one of these node keys have the block at this height? */
  hasBlock(nodePublicKeys: string[], height: number): boolean;
  /** Has this node stopped for good (a block that would not apply)? */
  halted(): boolean;
  /** Pass a message on to the others. */
  broadcast(change: ValidatorChange): void;
  /** A message was queued: end the pause between blocks if one is waited for (BftBlockProducer.hurry). */
  hurry(): void;
}

/**
 * What this computer is doing:
 *
 *   not-enrolled  no miner has registered on it
 *   voting        keeping the record
 *   standby       checking every block, and ready to take over
 *   joining       its message is on the way into a block
 *   leaving       shutting down, waiting to be let go
 *   catching-up   fetching the blocks it missed
 *   alone         connected to nobody, so nobody can hear it
 *   waiting       it may not be on duty right now (`reason`)
 *   stopped       this node stopped (`reason`)
 */
export type SeatActivity =
  | 'not-enrolled'
  | 'voting'
  | 'standby'
  | 'joining'
  | 'leaving'
  | 'catching-up'
  | 'alone'
  | 'waiting'
  | 'stopped';

export interface SeatStatus {
  activity: SeatActivity;
  /** In plain words, for waiting and stopped. */
  reason: string | null;
  /** This computer's public keys. */
  nodePublicKey: string;
  vrfPublicKey: string | null;
  /** Whose computer it is, once enrolled. */
  accountId: string | null;
  /** All computers on duty: how many vote, how many stand by, how many votes a block takes. */
  onDuty: { voting: number; standby: number; needed: number };
}

export type SignOffResult =
  /** The others carry on without this computer. */
  | 'off'
  /** It was not on duty: nobody misses it. */
  | 'not-on-duty'
  /** It is the only one keeping the record, so the network pauses until it is back. */
  | 'only-one'
  /** Connected to nobody. */
  | 'alone'
  /** Nobody took over in time. */
  | 'timeout';

export class SeatDuty {
  private timer: ReturnType<typeof setInterval> | null = null;
  private leaving = false;
  /** Asked to work for another account than `from`: off duty until it does, so that it can change hands. */
  private handingOver: { from: string; until: number } | null = null;
  private last: { change: ValidatorChangeDuty; at: number } | null = null;
  /** The newest block when this computer first asked to go on duty, until it is. */
  private askingSince: number | null = null;
  private loggedActivity = '';

  constructor(
    private readonly db: DatabaseSync,
    private readonly identity: NodeIdentity,
    private readonly host: SeatDutyHost,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * This computer's agreement to be enrolled for `accountId`, for its owner to
   * sign. While it votes for another account the chain would refuse that
   * (validator-change.ts), so it goes off duty first: then this throws a
   * SeatBusyError, and whoever asked asks again in a moment.
   */
  consent(accountId: string): SeatConsent {
    const { vrf } = this.identity;
    if (!vrf) throw new Error('This computer has no usable VRF key in its key file, so it cannot keep the record');
    const seat = this.seat();
    if (seat?.voting && seat.accountId !== accountId) {
      // It goes off duty only for an account that can have it.
      const problem = accountEnrollProblem(this.db, accountId);
      if (problem) throw new SeatBusyError(problem, false);
      if (!seatsOnDuty(this.db).some((s) => s.accountId !== seat.accountId && !s.leaving)) throw new SeatBusyError(ONLY_ONE, false);
      this.handingOver = { from: seat.accountId, until: performance.now() + HAND_OVER_MS };
      this.last = null;
      this.tick();
      throw new SeatBusyError('This computer still keeps the record for its old account. It is handing that over to the others, which takes a block or two', true);
    }
    return signSeatConsent({
      accountId,
      node: this.identity,
      vrf,
      timestamp: Math.floor(Date.now() / 1000),
      domain: chainDomain(this.db),
    });
  }

  /** Look at the state and say what has to be said. Every TICK_MS, after every block, and when a message came in. */
  tick(): void {
    try {
      this.act();
    } catch (err) {
      logger.warn('duty', `Could not check this computer's duty: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private act(): void {
    const seat = this.seat();
    if (!seat) return;
    const { handingOver } = this;
    if (handingOver && (seat.accountId !== handingOver.from || performance.now() >= handingOver.until)) this.handingOver = null;
    if (this.leaving) {
      if (!seat.leaving && this.isOnDuty(seat)) this.say('off', seat);
      return;
    }
    if (this.isOnDuty(seat)) this.askingSince = null;
    const status = this.status();
    if (status.activity !== this.loggedActivity) {
      this.loggedActivity = status.activity;
      logger.info('duty', describe(status));
    }
    if (this.handingOver) {
      if (!seat.leaving && seat.voting) this.say('off', seat);
      return;
    }
    if (this.keyProblem(seat) || this.host.halted() || this.host.behind()) return;
    if (seat.voting) {
      // Asked to go off, and then it was started again before the others took over.
      if (seat.leaving) this.say('on', seat);
      return;
    }
    if (this.host.peers() === 0) return;
    if (seat.readyHeight !== null && !this.checkInDue(seat)) return;
    this.say('on', seat);
  }

  /**
   * Tell the others that this computer is going off, and wait until they carry
   * on without it. The node has to keep running meanwhile: its own vote is
   * needed for the block that lets it go. Call once, before the node stops.
   */
  async signOff(timeoutMs: number = SIGN_OFF_TIMEOUT_MS): Promise<SignOffResult> {
    const started = performance.now();
    const until = started + timeoutMs;
    let seat = this.seat();
    if (!seat || this.host.halted()) return 'not-on-duty';
    if (!this.isOnDuty(seat)) {
      // Asked to go on a moment ago: let that land, then take it back. Else it
      // would be put on duty after it has gone, and the others would count on it.
      if (!this.isAsking(seat) || this.host.peers() === 0) return 'not-on-duty';
      this.leaving = true;
      const landed = started + Math.min(ON_LANDS_MS, timeoutMs);
      while (!this.isOnDuty(seat)) {
        if (performance.now() >= landed) return 'not-on-duty';
        await pause(100);
        seat = this.seat();
        if (!seat) return 'not-on-duty';
      }
    }
    const me = seat.accountId;
    const others = seatsOnDuty(this.db).filter((s) => s.accountId !== me && !s.leaving);
    if (seat.voting && others.length === 0) return 'only-one';
    if (this.host.peers() === 0) return 'alone';
    this.leaving = true;
    this.last = null;
    this.tick();
    if (!seat.voting) {
      // Standing by: no block waits for it. Just let the message out.
      await pause(300);
      return 'off';
    }
    while (performance.now() < until) {
      await pause(100);
      const now = this.seat();
      if (!now || (!now.voting && this.othersCarryOn(now.offHeight))) return 'off';
      this.tick();
    }
    return 'timeout';
  }

  status(): SeatStatus {
    const seat = this.seat();
    const all = seatsOnDuty(this.db);
    const voting = all.filter((s) => s.voting).length;
    const base = {
      nodePublicKey: this.identity.publicKey,
      vrfPublicKey: this.identity.vrf?.publicKey ?? null,
      accountId: seat?.accountId ?? null,
      onDuty: { voting, standby: all.length - voting, needed: quorumOf(voting) },
    };
    const is = (activity: SeatActivity, reason: string | null = null): SeatStatus => ({ activity, reason, ...base });
    if (this.host.halted()) return is('stopped', 'This node stopped because it could not follow the network. Its log says why');
    if (!seat) return is('not-enrolled');
    const keys = this.keyProblem(seat);
    if (keys) return is('stopped', keys);
    if (this.leaving || this.handingOver) return is('leaving');
    if (seat.voting) return is('voting');
    if (this.host.behind()) return is('catching-up');
    if (seat.readyHeight !== null) return is('standby');
    const head = this.head();
    const unfit = dutyProblem(this.db, seat.accountId, head + 1);
    if (unfit) return is('waiting', unfit);
    if (this.host.peers() === 0) return is('alone');
    const cannot = validateValidatorChangeApplicable(this.db, this.make('on', seat));
    if (cannot) return is('waiting', cannot);
    const ignored = this.askingSince === null ? 0 : head - this.askingSince;
    if (ignored < IGNORED_AFTER_BLOCKS) return is('joining');
    return is(
      'waiting',
      `It asked to go on duty ${ignored} blocks ago and the network has not let it. Either it cannot reach the others, ` +
        'or the ones keeping the record leave it out: talk to their owners',
    );
  }

  private seat(): Seat | null {
    return getSeatByNodeKey(this.db, this.identity.publicKey);
  }

  private isOnDuty(seat: Seat): boolean {
    return seat.voting || seat.readyHeight !== null;
  }

  /** Is an "on" of this computer on its way into a block? */
  private isAsking(seat: Seat): boolean {
    return this.last?.change.type === 'on' && this.last.change.seq > seat.dutySeq;
  }

  /** A seat enrolled with another VRF key than this computer has: its blocks would prove nothing. */
  private keyProblem(seat: Seat): string | null {
    if (seat.vrfPublicKey === this.identity.vrf?.publicKey) return null;
    return 'The VRF key in this computer\'s key file is not the one it was enrolled with. Register this computer again: open Mining in the wallet on this computer';
  }

  private head(): number {
    return getLatestBlock(this.db)?.number ?? 0;
  }

  /** Is it time for a computer standing by to say that it is still there? */
  private checkInDue(seat: Seat): boolean {
    const since = this.head() - seat.readyHeight!;
    if (since >= CHECK_IN_EVERY_BLOCKS) return true;
    // Somebody wants to leave, and takes the ones that were there just now.
    return since >= PRESENT_WINDOW_BLOCKS - 1 && (seatsOnDuty(this.db).some((s) => s.leaving) || handoverWaiting(this.db));
  }

  /**
   * Has one of the computers that vote now got the block that let this one go?
   * Then the network no longer needs it. Only they are asked: their node keys
   * are on the chain, so nobody else can answer in their place.
   */
  private othersCarryOn(offHeight: number): boolean {
    if (this.head() > offHeight) return true;
    const voters = seatsOnDuty(this.db).filter((s) => s.voting).map((s) => s.nodePublicKey);
    return this.host.hasBlock(voters, offHeight);
  }

  private make(type: 'on' | 'off', seat: Seat): ValidatorChangeDuty {
    const anchor = getBlock(this.db, Math.max(0, this.head() - ANCHOR_DEPTH))!;
    return signDuty({
      type,
      accountId: seat.accountId,
      nodePublicKey: this.identity.publicKey,
      // Counts up over restarts too, and over a clock that was put back: past
      // what the chain has, and past what is still waiting for a block.
      seq: Math.max(seat.dutySeq, this.last?.change.seq ?? 0, queuedDutySeq(this.db, seat), Date.now() - 1) + 1,
      height: anchor.number,
      blockHash: anchor.hash,
      nodeSecretKey: this.identity.secretKey,
      domain: chainDomain(this.db),
    });
  }

  private say(type: 'on' | 'off', seat: Seat): void {
    const waiting = this.last && this.last.change.type === type && this.last.change.seq > seat.dutySeq;
    if (waiting && performance.now() - this.last!.at < RESEND_MS) return;
    const change = this.make(type, seat);
    if (validateValidatorChangeApplicable(this.db, change) !== null) return;
    this.last = { change, at: performance.now() };
    if (!enqueueValidatorChange(this.db, change)) return;
    if (!this.isOnDuty(seat)) this.askingSince ??= this.head();
    this.host.broadcast(change);
    this.host.hurry();
  }
}

const ONLY_ONE =
  'This computer is the only one that keeps the record, so it cannot change hands now. Another computer has to be on first';

/** This computer cannot agree yet; `soon`: asking again in a moment will do. */
export class SeatBusyError extends Error {
  constructor(message: string, readonly soon: boolean) {
    super(message);
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One line for the log. */
function describe(s: SeatStatus): string {
  const others = `${s.onDuty.voting} computer(s) keeping the record, ${s.onDuty.standby} standing by`;
  switch (s.activity) {
    case 'voting':
      return `This computer keeps the record now (${others}; a block takes ${s.onDuty.needed} vote(s))`;
    case 'standby':
      return `This computer stands by: it checks every block and takes over when the one keeping the record is shut down (${others})`;
    case 'joining':
      return 'This computer is ready and asks to go on duty';
    case 'catching-up':
      return 'This computer fetches the blocks it missed before it goes on duty';
    case 'alone':
      return 'This computer is not connected to any other, so it cannot go on duty yet';
    case 'waiting':
    case 'stopped':
      return `This computer is not on duty. ${s.reason ?? ''}`;
    default:
      return `This computer: ${s.activity}`;
  }
}
