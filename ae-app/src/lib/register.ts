import { api, getChainDomain } from './api';
import { signMinerRegister } from './crypto';

// Miner registration rides the chain: the node accepts the signed operation,
// queues it, and it takes effect when the next block commits (about ten
// seconds on a healthy network). Between "accepted" and "committed" the node
// honestly answers isMiner: false, so the UI needs to remember that a
// registration is in flight or it tells someone who just signed up that they
// are not registered.
const SENT_AT_KEY = 'ae_miner_registration_sent_at';

/** How long a registration may sit before we stop calling it "in progress". */
export const REGISTRATION_STUCK_AFTER_MS = 90_000;

export function markRegistrationSent(): void {
  try { sessionStorage.setItem(SENT_AT_KEY, String(Date.now())); } catch { /* private mode */ }
}

export function clearRegistrationSent(): void {
  try { sessionStorage.removeItem(SENT_AT_KEY); } catch { /* private mode */ }
}

/** Milliseconds since a registration was sent this session, or null if none was. */
export function registrationSentAgoMs(): number | null {
  try {
    const raw = sessionStorage.getItem(SENT_AT_KEY);
    if (!raw) return null;
    const sentAt = Number(raw);
    return Number.isFinite(sentAt) ? Date.now() - sentAt : null;
  } catch {
    return null;
  }
}

/**
 * Turn a register failure into something a person can act on.
 *
 * The raw API string used to go straight to the screen, so the single most
 * likely failure for the second person to join a network (being below the
 * percentHuman floor) surfaced as "percentHuman 0 is below the minimum of
 * 50...", which reads as a defect rather than a next step.
 */
export function explainRegisterFailure(code?: string, raw?: string): string {
  if (code === 'PERCENT_HUMAN_TOO_LOW' || (raw ?? '').includes('percentHuman')) {
    return (
      'You need to prove you are human before you can mine. This network already has ' +
      'enough miners that new ones are reviewed first. Go to Prove Human and ask for a ' +
      'review. Once your score is above 50%, come back here and become a miner.'
    );
  }
  if (code === 'NOT_INDIVIDUAL') {
    return "Only a person's account can mine. This account belongs to an organization.";
  }
  if (code === 'NOT_FOUND') {
    return 'This node does not know your account yet. If you just made it, wait a few seconds and try again.';
  }
  return raw || 'Becoming a miner did not work. Try again.';
}

export type RegisterResult = { ok: true } | { ok: false; message: string };

/**
 * Sign a miner_register operation and hand it to the node.
 *
 * `ok: true` means the node accepted it (or the account is already a miner),
 * NOT that it has committed. Callers show a waiting state until
 * GET /miners/status reports isMiner.
 */
export async function submitMinerRegistration(accountId: string, privateKey: string): Promise<RegisterResult> {
  try {
    const ts = Math.floor(Date.now() / 1000);
    const op = signMinerRegister(accountId, ts, privateKey, await getChainDomain());
    // api.registerMiner wraps the op in a signed request (ae-request-v3).
    const res = await api.registerMiner({ accountId, privateKey }, { op });
    if (res.success) {
      markRegistrationSent();
      return { ok: true };
    }
    // 409 is benign: the account is already a registered miner (register
    // pressed twice, or on another device). The node answers it bare.
    const bare = (res.data as { error?: unknown } | undefined)?.error;
    const said = res.error?.message ?? (typeof bare === 'string' ? bare : undefined);
    if (typeof bare === 'string' && bare.toLowerCase().includes('already registered')) return { ok: true };
    return { ok: false, message: explainRegisterFailure(res.error?.code, said) };
  } catch (err) {
    return { ok: false, message: explainRegisterFailure(undefined, err instanceof Error ? err.message : '') };
  }
}
