// Invite codes (the add chain: ae-node src/people/invites.ts).
//
// Everyone on the network was added by someone already on it. To add a
// person, their wallet makes a random invite code and puts only the code's
// public key on chain. The new person's wallet signs their registration with
// the code's key (Ed25519), so only they can use it and nobody who sees the
// registration on its way can copy it onto another account.
//
//   code  20 letters and numbers (Crockford base 32), shown as 4 groups of 5
//   seed  sha256("ae-invite-code-v1\n" + code, upper case, no dashes)
//   key   the Ed25519 public key of that seed
//   id    sha256("ae-invite-id\n" + key), first 40 hex
//   use   Ed25519 signature over the lines ae-invite-use-v1, network id,
//         genesis hash, the new account id and its type

import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from './crypto.js';
import type { ChainDomain } from './signing.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const utf8 = (s: string) => new TextEncoder().encode(s);

/** A code as the chain reads it (upper case, no dashes or spaces; I and L read as 1, O as 0), or null. */
export function normalizeInviteCode(code: string): string | null {
  const c = code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (c.length !== 20) return null;
  for (const ch of c) if (!ALPHABET.includes(ch)) return null;
  return c;
}

function seedOf(code: string): Uint8Array {
  const c = normalizeInviteCode(code);
  if (!c) throw new Error('An invite code is 20 letters and numbers.');
  return sha256(utf8(`ae-invite-code-v1\n${c}`));
}

/** The public key the code's invite is known by on chain. */
export function inviteKeyOf(code: string): string {
  return bytesToHex(ed25519.getPublicKey(seedOf(code)));
}

/** The invite's id on chain (GET /people/invites/:id). */
export function inviteIdOf(inviteKey: string): string {
  return bytesToHex(sha256(utf8(`ae-invite-id\n${inviteKey}`))).slice(0, 40);
}

export function inviteIdOfCode(code: string): string {
  return inviteIdOf(inviteKeyOf(code));
}

/**
 * The inviter proves it holds the code when it puts the invite on chain
 * (invite_create's inviteProof): the code's key over the lines
 * ae-invite-create-v1, network id, genesis hash and the inviter's account id.
 */
export function signInviteCreate(code: string, domain: ChainDomain, inviterId: string): string {
  const bytes = utf8(['ae-invite-create-v1', domain.networkId, domain.genesisHash, inviterId].join('\n'));
  return bytesToHex(ed25519.sign(bytes, seedOf(code)));
}

/** The new account's registration, signed with the code's key. */
export function signInviteUse(code: string, domain: ChainDomain, accountId: string, type: string): string {
  const bytes = utf8(['ae-invite-use-v1', domain.networkId, domain.genesisHash, accountId, type].join('\n'));
  return bytesToHex(ed25519.sign(bytes, seedOf(code)));
}
