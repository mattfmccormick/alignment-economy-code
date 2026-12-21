// The names this miner saved other accounts under: its contacts, kept on the
// node it talks to. They are the same list the wallet shows when both apps use
// the same account. Only the owner can read them, so every call is signed.
//
// One copy is loaded and shared, so All Accounts and the court pages show the
// same names, and naming an account on one shows on all.

import { useEffect, useState } from 'react';
import { api, ApiError, type Signer } from './api';
import { loadMinerWallet } from './keys';

export interface MinerContact {
  id: string;
  accountId: string;
  nickname: string;
}

/** Longest name, matching the node (ae-node/src/api/routes/contacts.ts). */
export const NAME_MAX = 40;

let owner: string | null = null;
let contacts: MinerContact[] = [];
let inflight: Promise<void> | null = null;
let loaded = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

function signer(): Signer | null {
  const w = loadMinerWallet();
  return w?.accountId && w.privateKey ? { accountId: w.accountId, privateKey: w.privateKey } : null;
}

/** Load the contacts again. After a change pass fresh, so a load that began before it is not trusted. */
export function refreshContacts(fresh = false): Promise<void> {
  const s = signer();
  if (!s) return Promise.resolve();
  if (owner !== s.accountId) {
    owner = s.accountId;
    contacts = [];
    loaded = false;
    inflight = null;
  }
  if (inflight) return fresh ? inflight.then(() => refreshContacts()) : inflight;
  const forOwner = s.accountId;
  // Through a resolved promise so even a synchronous throw ends in .catch.
  inflight = Promise.resolve()
    .then(() => api.getContacts(s))
    .then((res) => {
      if (owner !== forOwner || !res.success) return;
      contacts = (res.data.contacts ?? []).map((c) => ({ id: c.id, accountId: c.contact_account_id, nickname: c.nickname }));
    })
    .catch(() => { /* names are a convenience: the page still works without them */ })
    .finally(() => {
      loaded = true;
      inflight = null;
      notify();
    });
  return inflight;
}

export function useContacts(): {
  contacts: MinerContact[];
  nameOf: (id: string | null | undefined) => string | undefined;
  contactFor: (id: string) => MinerContact | undefined;
} {
  const [, rerender] = useState(0);
  useEffect(() => {
    const l = () => rerender((n) => n + 1);
    listeners.add(l);
    const s = signer();
    if (s && (owner !== s.accountId || (!loaded && !inflight))) void refreshContacts();
    return () => { listeners.delete(l); };
  }, []);
  const contactFor = (id: string) => contacts.find((c) => c.accountId === id.toLowerCase());
  return { contacts, nameOf: (id) => (id ? contactFor(id)?.nickname : undefined), contactFor };
}

/** The node's reason for refusing, or what to tell the user when there is none. */
function messageOf(e: unknown): string {
  if (e instanceof ApiError) {
    if (typeof e.error?.message === 'string') return e.error.message;
    if (typeof (e.error as unknown) === 'string') return String(e.error);
    return 'The name was not saved';
  }
  return 'Could not reach the node. Check it is running and try again.';
}

/** Save a name for an account, or change the one saved. */
export async function nameAccount(accountId: string, nickname: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const s = signer();
  if (!s) return { ok: false, message: 'Sign in first' };
  const name = nickname.trim();
  if (!name) return { ok: false, message: 'Give them a name' };
  if ([...name].length > NAME_MAX) return { ok: false, message: `Keep the name to ${NAME_MAX} characters or fewer` };
  const existing = contacts.find((c) => c.accountId === accountId);
  try {
    const res = existing
      ? await api.renameContact(existing.id, s, { nickname: name })
      : await api.addContact(s, { contactAccountId: accountId, nickname: name });
    if (!res.success) return { ok: false, message: 'The name was not saved' };
  } catch (e) {
    return { ok: false, message: messageOf(e) };
  }
  await refreshContacts(true);
  return { ok: true };
}

/** For tests: forget the loaded contacts. */
export function resetContactsForTest(): void {
  owner = null;
  contacts = [];
  loaded = false;
  inflight = null;
}
