import { strictApi as api, ApiError, getChainDomain } from './api';
import { signSeatEnroll } from './crypto';

// The computer a miner runs the Alignment Economy on helps keep the record: it
// checks and signs blocks together with every other miner's computer. It starts
// doing that by itself once it is enrolled for its owner, which takes two
// signatures: the computer's (given only to an app running on it) and the
// owner's (made here, the key never leaves the app). The rules are in ae-node
// core/consensus/seats.ts, and node/seat-duty.ts does the rest.

/** What a computer is doing. Mirrors ae-node node/seat-duty.ts SeatActivity. */
export type ComputerActivity =
  | 'not-enrolled'
  | 'voting'
  | 'standby'
  | 'joining'
  | 'leaving'
  | 'catching-up'
  | 'alone'
  | 'waiting'
  | 'stopped';

export interface ComputerStatus {
  activity: ComputerActivity;
  /** In plain words, for waiting and stopped. */
  reason: string | null;
  nodePublicKey: string;
  /** Whose computer it is, or null. */
  accountId: string | null;
  onDuty: { voting: number; standby: number; needed: number };
  /** Is this app running on that computer? */
  thisComputer: boolean;
}

/** `soon`: the computer goes off duty for its old account first; try again in a few seconds. */
export type EnrollResult = { ok: true } | { ok: false; message: string; soon: boolean };

/**
 * Enroll the computer this app runs on for the account. `ok: true` means the
 * node took the message, not that a block holds it yet: GET /node/seat says
 * what the computer is doing.
 */
export async function enrollThisComputer(accountId: string, privateKey: string): Promise<EnrollResult> {
  try {
    const consent = await api.getComputerConsent(accountId);
    const change = signSeatEnroll(accountId, consent.data, privateKey, await getChainDomain());
    await api.enrollComputer(change);
    return { ok: true };
  } catch (err) {
    const said = err instanceof ApiError && typeof err.error?.message === 'string' ? err.error.message : null;
    return {
      ok: false,
      message: said ?? (err instanceof Error ? err.message : 'Could not reach the node on this computer.'),
      soon: err instanceof ApiError && err.code === 'SEAT_BUSY',
    };
  }
}

/** Does the account have a computer enrolled already? Null when the node did not say. */
export async function hasComputer(accountId: string): Promise<boolean | null> {
  try {
    await api.getComputerOf(accountId);
    return true;
  } catch (err) {
    return err instanceof ApiError && err.status === 404 ? false : null;
  }
}

const s = (n: number) => (n === 1 ? '' : 's');

/** Windows gives programs no warning when it shuts down or goes to sleep, so the node has to be stopped first. */
const QUIT_FIRST = 'Before you turn the computer off, quit this app, or press Ctrl+C in the window its node runs in.';

/** The heading and the explanation for what the computer is doing. */
export function describeComputer(c: ComputerStatus): { tone: 'good' | 'busy' | 'bad'; title: string; text: string } {
  const { voting, standby, needed } = c.onDuty;
  switch (c.activity) {
    case 'voting': {
      const title = 'This computer is keeping the record';
      if (voting === 1 && standby === 0) {
        return {
          tone: 'good',
          title,
          text: 'It is the only one on duty right now, so the network pauses while it is off. Once another miner\'s computer is on, it takes over when you shut this one down.',
        };
      }
      if (voting === 1) {
        return {
          tone: 'good',
          title,
          text: `${standby} other computer${s(standby)} stand${standby === 1 ? 's' : ''} by, and take${standby === 1 ? 's' : ''} over when you shut this one down. ${QUIT_FIRST} If it goes to sleep or loses power instead, the network waits until it is back.`,
        };
      }
      return {
        tone: 'good',
        title,
        text: `${voting} computers check and sign every block together. Any ${voting - needed === 1 ? 'one' : voting - needed} of them can be switched off, and the others carry on.`,
      };
    }
    case 'standby':
      return {
        tone: 'good',
        title: 'This computer is standing by',
        text: 'It checks every block, and takes over when the one keeping the record is shut down. With three or more computers on, all of them keep the record together.',
      };
    case 'joining':
      return { tone: 'busy', title: 'This computer is going on duty', text: 'It is caught up and has asked to help keep the record. That takes a block or two.' };
    case 'leaving':
      return { tone: 'busy', title: 'This computer is shutting down', text: 'It is handing over to the others first.' };
    case 'catching-up':
      return { tone: 'busy', title: 'This computer is catching up', text: 'It is fetching the blocks it missed. After that it goes on duty by itself.' };
    case 'alone':
      return { tone: 'busy', title: 'This computer is not connected to any other', text: 'It goes on duty by itself as soon as it finds one.' };
    case 'waiting':
      return { tone: 'busy', title: 'This computer is not on duty yet', text: withStop(c.reason ?? 'It goes on duty by itself when it can') };
    case 'stopped':
      return { tone: 'bad', title: 'This computer has stopped', text: withStop(c.reason ?? 'The log of its node says why') };
    default:
      return {
        tone: 'busy',
        title: 'This computer does not help keep the record yet',
        text: 'Every miner\'s computer checks and signs blocks, so that the network never depends on one machine. After this it does so by itself, whenever it is on.',
      };
  }
}

function withStop(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
