// The wallet's side of proof of human (lib/human-ops.ts has the operations):
// whether the network has switched to these rules, this account's flags and
// renew-by date, and sending an operation signed here.

import { useCallback, useEffect, useState } from 'react';
import { api, getChainDomain, isSignatureRefused, type ApiResponse, type Signer } from './api';
import type { ChainDomain } from './crypto';
import {
  CLOSE_CODE_LIFETIME_SEC,
  MEETING_CLOCK_SKEW_SEC,
  MEETING_CODE_LIFETIME_SEC,
  SEAT_GRACE_SEC,
  codeTimeProblem,
  decodeCloseCode,
  decodeMeetingCode,
  sameDomain,
  signHumanOp,
  verifyHumanBytes,
  type Check,
  type Flag,
  type FlagOpenOp,
  type FlagWithdrawOp,
  type HumanAccount,
  type HumanOp,
  type HumanStatus,
  type MeetingAttestOp,
  type RecheckRequestOp,
  type SameOwnerProofOp,
} from './human-ops';

/**
 * GET /human/status, read once per page. A node from before these rules has
 * no such address; that reads as "not switched yet", so every page shows what
 * it showed before.
 */
export function useHumanStatus(): { loaded: boolean; status: HumanStatus | null; active: boolean } {
  const [state, setState] = useState<{ loaded: boolean; status: HumanStatus | null }>({ loaded: false, status: null });
  useEffect(() => {
    let live = true;
    // Through a resolved promise so even a synchronous throw ends in .catch:
    // no page may break because this did not load.
    Promise.resolve()
      .then(() => api.getHumanStatus())
      .then((r) => { if (live) setState({ loaded: true, status: r?.success ? r.data : null }); })
      .catch(() => { if (live) setState({ loaded: true, status: null }); });
    return () => { live = false; };
  }, []);
  return { ...state, active: state.status?.active === true };
}

/**
 * GET /human/accounts/:id while the rules hold. `refresh` reads it again.
 * `error` says why the last look failed (Mining, My checks shows it); the
 * account last read stays until a look succeeds.
 */
export function useHumanAccount(
  accountId: string | null,
  active: boolean,
): { account: HumanAccount | null; error: string | null; refresh: () => void } {
  const [account, setAccount] = useState<HumanAccount | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!accountId || !active) return;
    let live = true;
    Promise.resolve()
      .then(() => api.getHumanAccount(accountId))
      .then((r) => {
        if (!live) return;
        if (r.success) {
          setAccount(r.data);
          setError(null);
        } else {
          setError(reasonText(r.error, 'Could not reach the node. Check it is running and try again.'));
        }
      })
      .catch(() => { if (live) setError('Could not reach the node. Check it is running and try again.'); });
    return () => { live = false; };
  }, [accountId, active, round]);
  const refresh = useCallback(() => setRound((n) => n + 1), []);
  return { account, error, refresh };
}

/** The node's answer, and the op as sent (with the chain it was signed for) when it was taken. */
export type Sent<T extends HumanOp = HumanOp> = ApiResponse<{ status: string }> & { sent?: { op: T; domain: ChainDomain } };

const problem = (code: string, message: string): Sent<never> => ({ success: false, data: { status: '' }, error: { code, message } });

/**
 * Sign an op for this node's chain and send it. If the node refuses the
 * signature because it moved to another chain (a fresh genesis), sign once more
 * for that one.
 */
export async function sendSignedHumanOp<T extends HumanOp>(build: (domain: ChainDomain) => T): Promise<Sent<T>> {
  let domain: ChainDomain;
  try {
    domain = await getChainDomain();
  } catch (e) {
    return problem('NETWORK_ID_UNAVAILABLE', e instanceof Error ? e.message : 'Could not reach the node.');
  }
  const send = async (d: ChainDomain): Promise<Sent<T>> => {
    const op = build(d);
    const answer = await api.sendHumanOperation(op);
    return answer.success ? { ...answer, sent: { op, domain: d } } : answer;
  };
  const first = await send(domain);
  if (first.success || !isSignatureRefused(first.error)) return first;
  let fresh: ChainDomain;
  try {
    fresh = await getChainDomain();
  } catch {
    return first;
  }
  return sameDomain(fresh, domain) ? first : send(fresh);
}

const nowSec = () => Math.floor(Date.now() / 1000);

export function sendFlagOpen(signer: Signer, f: Pick<FlagOpenOp, 'targetId' | 'otherId' | 'evidenceHash'>): Promise<Sent<FlagOpenOp>> {
  return sendSignedHumanOp((d) => signHumanOp<FlagOpenOp>({ type: 'flag_open', accountId: signer.accountId, ...f, timestamp: nowSec() }, signer.privateKey, d));
}

export function sendFlagWithdraw(signer: Signer, flagId: string): Promise<Sent<FlagWithdrawOp>> {
  return sendSignedHumanOp((d) => signHumanOp<FlagWithdrawOp>({ type: 'flag_withdraw', accountId: signer.accountId, flagId, timestamp: nowSec() }, signer.privateKey, d));
}

export function sendRecheckRequest(signer: Signer, flagId: string): Promise<Sent<RecheckRequestOp>> {
  return sendSignedHumanOp((d) => signHumanOp<RecheckRequestOp>({ type: 'recheck_request', accountId: signer.accountId, flagId, timestamp: nowSec() }, signer.privateKey, d));
}

/** A node's reason ("not enough earned points for the flag deposit") as a sentence. */
export function reasonText(error: { message?: string } | undefined, fallback: string): string {
  const m = (error?.message ?? '').trim();
  if (!m) return fallback;
  const s = m.charAt(0).toUpperCase() + m.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

/** Any text (a node's reason, an error) as a sentence: a capital first, a full stop last. */
export function sentence(text: string): string {
  return reasonText({ message: text }, '');
}

/** What to say once the node took an operation: it counts with the next block. */
export const SENT_TEXT = 'Sent. It counts once the next block carries it, usually about 10 seconds.';

// ─── The note behind a flag ─────────────────────────────────────────────
//
// Only the note's fingerprint (sha256) goes on chain. The note itself stays on
// this device, so the flagger can show it later to whoever asks, and anyone can
// check it against the fingerprint.

const NOTES_KEY = 'ae-wallet-flag-notes';

export function saveFlagNote(evidenceHash: string, note: string): void {
  try {
    const all = JSON.parse(localStorage.getItem(NOTES_KEY) ?? '{}') as Record<string, string>;
    all[evidenceHash] = note;
    localStorage.setItem(NOTES_KEY, JSON.stringify(all));
  } catch { /* private mode: the note is not kept, the flag still works */ }
}

export function loadFlagNote(evidenceHash: string): string | null {
  try {
    const all = JSON.parse(localStorage.getItem(NOTES_KEY) ?? '{}') as Record<string, string>;
    return typeof all[evidenceHash] === 'string' ? all[evidenceHash] : null;
  } catch {
    return null;
  }
}

// ─── Checking a code from another device ────────────────────────────────

type Lookup<T> = (id: string) => Promise<ApiResponse<T>>;

export type MeetingReview =
  | { ok: true; op: MeetingAttestOp; check: Check }
  | { ok: false; problem: string };

/**
 * Check a miner's meeting code before the person countersigns it: it is for
 * this network and this account, still fresh, names an open check of this
 * account on which the miner holds a seat, and the miner really signed it.
 */
export async function reviewMeetingCode(
  text: string,
  ctx: { me: string; domain: ChainDomain; now: number; getCheck: Lookup<Check>; getAccount: Lookup<{ publicKey: string }> },
): Promise<MeetingReview> {
  const read = decodeMeetingCode(text);
  if (!read.ok) return read;
  const { op, domain } = read.code;
  if (!sameDomain(domain, ctx.domain)) return { ok: false, problem: 'This meeting code is for another Alignment Economy network than the one this wallet uses.' };
  if (op.personId !== ctx.me) {
    return { ok: false, problem: `This meeting code is for account ${op.personId}, not this one. Ask the miner to check they chose the right person.` };
  }
  const late = codeTimeProblem(op.timestamp, ctx.now, MEETING_CODE_LIFETIME_SEC, MEETING_CLOCK_SKEW_SEC);
  if (late) return { ok: false, problem: late };
  const found = await ctx.getCheck(op.subject);
  if (!found.success) return { ok: false, problem: 'The network has no check with the number in this code.' };
  const check = found.data;
  if (!check.people.includes(ctx.me)) return { ok: false, problem: 'This code names a check of another account.' };
  if (check.draw.status === 'drawing') return { ok: false, problem: 'This check has no miners yet. The network picks them a few minutes after it opens.' };
  if (check.draw.status !== 'open') return { ok: false, problem: 'This check is finished, so a meeting no longer counts for it.' };
  const seat = check.seats.find((s) => s.accountId === op.accountId && s.status === 'seated');
  if (!seat) return { ok: false, problem: `Account ${op.accountId} is not a miner drawn for this check.` };
  // The network takes a meeting signed by the miner's deadline, landing up to 10 minutes after it.
  if (seat.deadline !== null && (op.timestamp > seat.deadline || ctx.now > seat.deadline + SEAT_GRACE_SEC)) {
    return { ok: false, problem: "This miner's time on this check has run out, so the meeting would not count." };
  }
  if (check.meetings.some((m) => m.minerAccountId === op.accountId && m.personId === ctx.me)) {
    return { ok: false, problem: 'This miner already has a meeting with you on this check. Nothing more to confirm.' };
  }
  const miner = await ctx.getAccount(op.accountId);
  if (!miner.success || !verifyHumanBytes(op, op.signature, miner.data.publicKey, ctx.domain)) {
    return { ok: false, problem: "The miner's signature on this code does not check out. Ask them to make a new one." };
  }
  return { ok: true, op, check };
}

export type CloseReview =
  | { ok: true; op: SameOwnerProofOp }
  | { ok: false; problem: string };

/**
 * Check an older account's closing code before the newer account countersigns
 * it: it is for this network, names this account as the one to close, is still
 * fresh, the older account signed it, and that account really is the older one.
 */
export async function reviewCloseCode(
  text: string,
  ctx: { me: string; domain: ChainDomain; now: number; getAccount: Lookup<{ publicKey: string; createdAt: number; isActive?: boolean }> },
): Promise<CloseReview> {
  const read = decodeCloseCode(text);
  if (!read.ok) return read;
  const { op, domain } = read.code;
  if (!sameDomain(domain, ctx.domain)) return { ok: false, problem: 'This closing code is for another Alignment Economy network than the one this wallet uses.' };
  if (op.olderId === ctx.me) return { ok: false, problem: 'This code was made on this account. Open it on the wallet of the account to close.' };
  if (op.newerId !== ctx.me) return { ok: false, problem: `This code closes account ${op.newerId}, not this one.` };
  const late = codeTimeProblem(op.timestamp, ctx.now, CLOSE_CODE_LIFETIME_SEC);
  if (late) return { ok: false, problem: late };
  const [older, mine] = await Promise.all([ctx.getAccount(op.olderId), ctx.getAccount(ctx.me)]);
  if (!older.success || !mine.success) return { ok: false, problem: "Couldn't look up both accounts on the network. Try again in a moment." };
  if (!verifyHumanBytes(op, op.olderSignature, older.data.publicKey, ctx.domain)) {
    return { ok: false, problem: "The older account's signature on this code does not check out. Make a new code on its wallet." };
  }
  if (older.data.createdAt > mine.data.createdAt || (older.data.createdAt === mine.data.createdAt && op.olderId > ctx.me)) {
    return { ok: false, problem: `This account is the older of the two. Only the newer account can be closed: make the code on this wallet and scan it on the wallet of ${op.olderId}.` };
  }
  return { ok: true, op };
}

export const flagKindText = (f: Pick<Flag, 'kind'>): string => (f.kind === 'pair' ? 'One person with two accounts' : 'Flag on one account');
