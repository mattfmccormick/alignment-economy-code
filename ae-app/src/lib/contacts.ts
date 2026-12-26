// Your contacts, shared by every page of the wallet.
//
// Contacts work like a phone's: someone gives you their account number and
// you save it under a name you choose. Only you see the names. They live on
// the node this wallet talks to (not on the chain), so they stay on this
// computer.
//
// One copy is loaded and kept here, so Send, History, the home screen and the
// Contacts page all show the same names, and a change on one shows on all.

import { useEffect, useState } from 'react';
import { api, type Signer } from './api';
import { loadWallet } from './keys';

export interface Contact {
  /** The contact row's id (for rename and remove). */
  id: string;
  accountId: string;
  nickname: string;
  isFavorite: boolean;
  percentHuman: number;
}

/** Longest name, matching the node (ae-node/src/api/routes/contacts.ts). */
export const NAME_MAX = 40;

let owner: string | null = null;
let contacts: Contact[] = [];
let loaded = false;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

/** The node's message from an answer, whichever shape it came in. */
function problemOf(res: { success: boolean; data?: unknown; error?: { message?: string } }, fallback: string): string {
  if (res.error?.message) return res.error.message;
  const bare = res.data as { error?: unknown } | undefined;
  if (bare && typeof bare.error === 'string') return bare.error;
  return fallback;
}

/**
 * Load (or reload) the contacts of the signed-in wallet. After a change, pass
 * fresh: a load that began before the change may not include it, so wait for
 * it and read again.
 */
export function refreshContacts(signer: Signer | null = loadWallet(), fresh = false): Promise<void> {
  if (!signer?.accountId) return Promise.resolve();
  if (owner !== signer.accountId) {
    owner = signer.accountId;
    contacts = [];
    loaded = false;
    inflight = null;
  }
  if (inflight) return fresh ? inflight.then(() => refreshContacts(signer)) : inflight;
  const forOwner = signer.accountId;
  // Through a resolved promise so even a synchronous throw ends in .catch:
  // names are a convenience, and no page may break because they did not load.
  inflight = Promise.resolve()
    .then(() => api.getContacts(signer))
    .then((res) => {
      if (owner !== forOwner) return;
      if (res.success && res.data) {
        contacts = (res.data.contacts ?? []).map((c) => ({
          id: c.id,
          accountId: c.contact_account_id,
          nickname: c.nickname,
          isFavorite: c.is_favorite === 1,
          percentHuman: c.percent_human,
        }));
      }
      loaded = true;
    })
    .catch(() => { loaded = true; })
    .finally(() => {
      inflight = null;
      notify();
    });
  return inflight;
}

/** The contacts, kept current. Loads them the first time a page asks. */
export function useContacts(): {
  contacts: Contact[];
  loaded: boolean;
  nameOf: (accountId: string | null | undefined) => string | undefined;
  contactFor: (accountId: string | null | undefined) => Contact | undefined;
} {
  const [, rerender] = useState(0);
  useEffect(() => {
    const l = () => rerender((n) => n + 1);
    listeners.add(l);
    const wallet = loadWallet();
    if (wallet?.accountId && (owner !== wallet.accountId || (!loaded && !inflight))) void refreshContacts(wallet);
    return () => { listeners.delete(l); };
  }, []);
  const contactFor = (accountId: string | null | undefined) =>
    accountId ? contacts.find((c) => c.accountId === accountId.toLowerCase()) : undefined;
  return { contacts, loaded, nameOf: (id) => contactFor(id)?.nickname, contactFor };
}

/** Why a typed account number cannot be right, or null when it looks fine. */
export function accountIdProblem(raw: string): string | null {
  const id = raw.trim();
  if (!id) return 'Paste their account number';
  if (!/^[0-9a-fA-F]+$/.test(id)) return 'An account number only has the numbers 0-9 and the letters a-f';
  if (id.length !== 40) return `An account number is 40 characters. This one has ${id.length}.`;
  return null;
}

/** Why a name cannot be used, or null when it is fine. */
export function nameProblem(raw: string): string | null {
  const name = raw.trim();
  if (!name) return 'Give them a name';
  if ([...name].length > NAME_MAX) return `Keep the name to ${NAME_MAX} characters or fewer`;
  return null;
}

type Outcome = { ok: true } | { ok: false; message: string };

/** Run one change, read the list again, and say what went wrong if it did. */
async function change(
  signer: Signer,
  call: () => Promise<{ success: boolean; data?: unknown; error?: { message?: string } }>,
  fallback: string,
): Promise<Outcome> {
  try {
    const res = await call();
    if (!res.success) return { ok: false, message: problemOf(res, fallback) };
  } catch {
    return { ok: false, message: 'Could not reach the network. Check your connection and try again.' };
  }
  await refreshContacts(signer, true);
  return { ok: true };
}

/** Save an account number under a name. */
export async function addContact(signer: Signer, accountId: string, nickname: string): Promise<Outcome> {
  const problem = accountIdProblem(accountId) ?? nameProblem(nickname);
  if (problem) return { ok: false, message: problem };
  return change(
    signer,
    () => api.addContact(signer, { contactAccountId: accountId.trim().toLowerCase(), nickname: nickname.trim() }),
    'The contact could not be saved',
  );
}

export async function renameContact(signer: Signer, contact: Contact, nickname: string): Promise<Outcome> {
  const problem = nameProblem(nickname);
  if (problem) return { ok: false, message: problem };
  return change(signer, () => api.updateContact(contact.id, signer, { nickname: nickname.trim() }), 'The name could not be changed');
}

export async function removeContact(signer: Signer, contact: Contact): Promise<Outcome> {
  return change(signer, () => api.deleteContact(contact.id, signer), 'The contact could not be removed');
}

export async function setFavorite(signer: Signer, contact: Contact, isFavorite: boolean): Promise<Outcome> {
  return change(signer, () => api.toggleFavorite(contact.id, signer, { isFavorite }), 'That did not save');
}

/**
 * Save a name for an account, or change the one saved (Mining, All accounts):
 * adds a contact the first time, renames it after that.
 */
export async function nameAccount(accountId: string, nickname: string): Promise<Outcome> {
  const wallet = loadWallet();
  if (!wallet?.accountId || !wallet.privateKey) return { ok: false, message: 'Sign in first' };
  const signer = { accountId: wallet.accountId, privateKey: wallet.privateKey };
  const existing = contacts.find((c) => c.accountId === accountId.toLowerCase());
  return existing ? renameContact(signer, existing, nickname) : addContact(signer, accountId, nickname);
}

/** For tests: forget the loaded contacts. */
export function resetContactsForTest(): void {
  owner = null;
  contacts = [];
  loaded = false;
  inflight = null;
  notify();
}
