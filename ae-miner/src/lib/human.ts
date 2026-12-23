// The miner app's side of proof of human (lib/human-ops.ts has the operations):
// whether the network has switched to these rules, this miner's seats, and
// sending an operation signed here.

import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, getChainDomain, isSignatureRefused, type Signer } from './api';
import type { ChainDomain } from './crypto';
import { sameDomain, signHumanOp, type Flag, type FlagOpenOp, type FlagWithdrawOp, type HumanAccount, type HumanOp, type HumanStatus } from './human-ops';

/**
 * GET /human/status, read once per page. A node from before these rules has no
 * such address; that reads as "not switched yet", so every page shows what it
 * showed before.
 */
export function useHumanStatus(): { loaded: boolean; status: HumanStatus | null; active: boolean } {
  const [state, setState] = useState<{ loaded: boolean; status: HumanStatus | null }>({ loaded: false, status: null });
  useEffect(() => {
    let live = true;
    // Through a resolved promise so even a synchronous throw ends in .catch:
    // no page may break because this did not load.
    Promise.resolve()
      .then(() => api.getHumanStatus())
      .then((r) => { if (live) setState({ loaded: true, status: r?.data ?? null }); })
      .catch(() => { if (live) setState({ loaded: true, status: null }); });
    return () => { live = false; };
  }, []);
  return { ...state, active: state.status?.active === true };
}

/** GET /human/accounts/:id while the rules hold. `refresh` reads it again. */
export function useHumanAccount(accountId: string | null, active: boolean): { account: HumanAccount | null; error: string | null; refresh: () => void } {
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
        setAccount(r.data);
        setError(null);
      })
      .catch(() => { if (live) setError('Could not reach the node. Check it is running and try again.'); });
    return () => { live = false; };
  }, [accountId, active, round]);
  const refresh = useCallback(() => setRound((n) => n + 1), []);
  return { account, error, refresh };
}

/**
 * Sign an op for this node's chain and send it (throws ApiError when the node
 * refuses it); answers the op as sent and the chain it was signed for. If the
 * node refuses the signature because it moved to another chain (a fresh
 * genesis), sign once more for that one.
 */
export async function sendSignedHumanOp<T extends HumanOp>(build: (domain: ChainDomain) => T): Promise<{ op: T; domain: ChainDomain }> {
  const domain = await getChainDomain();
  const op = build(domain);
  try {
    await api.sendHumanOperation(op);
    return { op, domain };
  } catch (err) {
    const message = err instanceof ApiError && typeof err.error?.message === 'string' ? err.error.message : undefined;
    if (!(err instanceof ApiError) || !isSignatureRefused({ code: err.code, message })) throw err;
    const fresh = await getChainDomain().catch(() => domain);
    if (sameDomain(fresh, domain)) throw err;
    const again = build(fresh);
    await api.sendHumanOperation(again);
    return { op: again, domain: fresh };
  }
}

const nowSec = () => Math.floor(Date.now() / 1000);

export function sendFlagOpen(signer: Signer, f: Pick<FlagOpenOp, 'targetId' | 'otherId' | 'evidenceHash'>): Promise<{ op: FlagOpenOp; domain: ChainDomain }> {
  return sendSignedHumanOp((d) => signHumanOp<FlagOpenOp>({ type: 'flag_open', accountId: signer.accountId, ...f, timestamp: nowSec() }, signer.privateKey, d));
}

export function sendFlagWithdraw(signer: Signer, flagId: string): Promise<{ op: FlagWithdrawOp; domain: ChainDomain }> {
  return sendSignedHumanOp((d) => signHumanOp<FlagWithdrawOp>({ type: 'flag_withdraw', accountId: signer.accountId, flagId, timestamp: nowSec() }, signer.privateKey, d));
}

/** What to say once the node took an operation: it counts with the next block. */
export const SENT_TEXT = 'Sent. It counts once the next block carries it, usually about 10 seconds.';

// ─── The note behind a flag ─────────────────────────────────────────────
//
// Only the note's fingerprint (sha256) goes on chain. The note itself stays on
// this computer, so the flagger can show it later to whoever asks, and anyone
// can check it against the fingerprint.

const NOTES_KEY = 'ae-miner-flag-notes';

export function saveFlagNote(evidenceHash: string, note: string): void {
  try {
    const all = JSON.parse(localStorage.getItem(NOTES_KEY) ?? '{}') as Record<string, string>;
    all[evidenceHash] = note;
    localStorage.setItem(NOTES_KEY, JSON.stringify(all));
  } catch { /* the note is not kept, the flag still works */ }
}

export function loadFlagNote(evidenceHash: string): string | null {
  try {
    const all = JSON.parse(localStorage.getItem(NOTES_KEY) ?? '{}') as Record<string, string>;
    return typeof all[evidenceHash] === 'string' ? all[evidenceHash] : null;
  } catch {
    return null;
  }
}

/** A node's reason ("not enough earned points for the flag deposit") as a sentence. */
export function sentence(text: string): string {
  const m = text.trim();
  if (!m) return m;
  const s = m.charAt(0).toUpperCase() + m.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

export const flagKindText = (f: Pick<Flag, 'kind'>): string => (f.kind === 'pair' ? 'One person with two accounts' : 'Flag on one account');

/** Why a typed account number cannot be right, or null. */
export function accountIdProblem(raw: string): string | null {
  const id = raw.trim();
  if (!id) return 'Paste the full account number';
  if (!/^[0-9a-fA-F]+$/.test(id)) return 'An account number only has the numbers 0-9 and the letters a-f';
  if (id.length !== 40) return `An account number is 40 characters. This one has ${id.length}.`;
  return null;
}
