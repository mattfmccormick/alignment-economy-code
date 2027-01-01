// Sending add-chain operations signed on this device (lib/people.ts), and the
// hooks the People pages read with.

import { useCallback, useEffect, useState } from 'react';
import { api, getChainDomain, isSignatureRefused, type ApiResponse, type Signer } from './api';
import type { ChainDomain } from './crypto';
import {
  caseIdOf,
  inviteIdOfCode,
  inviteKeyOf,
  newInviteCode,
  noteHashOf,
  normalizeInviteCode,
  signInviteCreate,
  signPeopleOp,
  type CaseAnswerOp,
  type FlagOpenOp,
  type FlagWithdrawOp,
  type InviteCancelOp,
  type InviteCreateOp,
  type PeopleAccount,
  type PeopleOp,
  type PeopleStatus,
  type ReaddOp,
} from './people';

export type Sent<T extends PeopleOp = PeopleOp> = ApiResponse<{ status: string }> & { sent?: { op: T; domain: ChainDomain } };

const problem = (code: string, message: string): Sent<never> => ({ success: false, data: { status: '' }, error: { code, message } });
const nowSec = () => Math.floor(Date.now() / 1000);
const same = (a: ChainDomain, b: ChainDomain) => a.networkId === b.networkId && a.genesisHash === b.genesisHash;

/** Sign for this node's chain and send; if the node moved to another chain, sign once more for that one. */
export async function sendSignedPeopleOp<T extends PeopleOp>(build: (domain: ChainDomain) => T): Promise<Sent<T>> {
  let domain: ChainDomain;
  try {
    domain = await getChainDomain();
  } catch (e) {
    return problem('NETWORK_ID_UNAVAILABLE', e instanceof Error ? e.message : 'Could not reach the node.');
  }
  const send = async (d: ChainDomain): Promise<Sent<T>> => {
    const op = build(d);
    const answer = await api.sendPeopleOperation(op);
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
  return same(fresh, domain) ? first : send(fresh);
}

/** Make a fresh invite code and put its key on chain. The code itself never leaves this device until you give it to someone. */
export async function sendInviteCreate(signer: Signer): Promise<Sent<InviteCreateOp> & { code?: string; inviteId?: string }> {
  const code = newInviteCode();
  const inviteKey = inviteKeyOf(code);
  const res = await sendSignedPeopleOp((d) =>
    signPeopleOp<InviteCreateOp>(
      { type: 'invite_create', accountId: signer.accountId, inviteKey, inviteProof: signInviteCreate(code, d, signer.accountId), timestamp: nowSec() },
      signer.privateKey,
      d,
    ),
  );
  return res.success ? { ...res, code, inviteId: inviteIdOfCode(code) } : res;
}

export function sendInviteCancel(signer: Signer, inviteId: string): Promise<Sent<InviteCancelOp>> {
  return sendSignedPeopleOp((d) => signPeopleOp<InviteCancelOp>({ type: 'invite_cancel', accountId: signer.accountId, inviteId, timestamp: nowSec() }, signer.privateKey, d));
}

/** Flag an account as fake. Returns the id its case will have, so the app can open it before the block. */
export async function sendFlagOpen(signer: Signer, targetId: string, note: string): Promise<Sent<FlagOpenOp> & { caseId?: string }> {
  const noteHash = noteHashOf(note);
  const res = await sendSignedPeopleOp((d) => signPeopleOp<FlagOpenOp>({ type: 'flag_open', accountId: signer.accountId, targetId, noteHash, timestamp: nowSec() }, signer.privateKey, d));
  if (res.success && res.sent) {
    saveCaseNote(noteHash, note);
    return { ...res, caseId: caseIdOf(res.sent.op, res.sent.domain) };
  }
  return res;
}

export function sendFlagWithdraw(signer: Signer, caseId: string): Promise<Sent<FlagWithdrawOp>> {
  return sendSignedPeopleOp((d) => signPeopleOp<FlagWithdrawOp>({ type: 'flag_withdraw', accountId: signer.accountId, caseId, timestamp: nowSec() }, signer.privateKey, d));
}

export function sendCaseAnswer(signer: Signer, caseId: string, answer: 'real' | 'fake'): Promise<Sent<CaseAnswerOp>> {
  return sendSignedPeopleOp((d) => signPeopleOp<CaseAnswerOp>({ type: 'case_answer', accountId: signer.accountId, caseId, answer, timestamp: nowSec() }, signer.privateKey, d));
}

export function sendReadd(signer: Signer, targetId: string): Promise<Sent<ReaddOp>> {
  return sendSignedPeopleOp((d) => signPeopleOp<ReaddOp>({ type: 'readd', accountId: signer.accountId, targetId, timestamp: nowSec() }, signer.privateKey, d));
}

// ─── Codes and notes kept on this device ───────────────────────────────

const CODES_KEY = 'ae.people.inviteCodes';
const NOTES_KEY = 'ae.people.caseNotes';

function readMap(key: string): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

function writeMap(key: string, map: Record<string, string>): void {
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    /* private mode: not kept */
  }
}

/** The codes this device made, by invite id, so the inviter can show one again. */
export function saveInviteCode(inviteId: string, code: string): void {
  writeMap(CODES_KEY, { ...readMap(CODES_KEY), [inviteId]: normalizeInviteCode(code) ?? code });
}

export function loadInviteCode(inviteId: string): string | null {
  return readMap(CODES_KEY)[inviteId] ?? null;
}

export function saveCaseNote(noteHash: string, note: string): void {
  writeMap(NOTES_KEY, { ...readMap(NOTES_KEY), [noteHash]: note });
}

export function loadCaseNote(noteHash: string): string | null {
  return readMap(NOTES_KEY)[noteHash] ?? null;
}

// ─── Reading ────────────────────────────────────────────────────────────

/** GET /people/accounts/:id. `refresh` reads it again. */
export function usePeopleAccount(accountId: string | null): { loaded: boolean; data: PeopleAccount | null; error: string | null; refresh: () => void } {
  const [state, setState] = useState<{ loaded: boolean; data: PeopleAccount | null; error: string | null }>({ loaded: false, data: null, error: null });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!accountId) return;
    let live = true;
    Promise.resolve()
      .then(() => api.getPeopleAccount(accountId))
      .then((r) => {
        if (!live) return;
        if (r.success) setState({ loaded: true, data: r.data, error: null });
        else setState((s) => ({ loaded: true, data: s.data, error: r.error?.message ?? 'Could not reach the node.' }));
      })
      .catch(() => {
        if (live) setState((s) => ({ loaded: true, data: s.data, error: 'Could not reach the node.' }));
      });
    return () => {
      live = false;
    };
  }, [accountId, round]);
  const refresh = useCallback(() => setRound((n) => n + 1), []);
  return { ...state, refresh };
}

export function usePeopleStatus(): PeopleStatus | null {
  const [status, setStatus] = useState<PeopleStatus | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => api.getPeopleStatus())
      .then((r) => {
        if (live && r.success) setStatus(r.data);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return status;
}

/** The node's words for a refusal, as a sentence. */
export function reasonText(error: { message?: string } | undefined, fallback: string): string {
  const m = error?.message?.trim();
  if (!m) return fallback;
  const s = m.charAt(0).toUpperCase() + m.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

export const SENT_TEXT = 'Sent. It counts once the next block carries it, usually about 10 seconds.';
