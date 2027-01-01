// Invites (docs/add-chain-plan.md): how an existing account adds a new one.
//
// The inviter's wallet makes a random code and puts only the code's public key
// on chain (invite_create). The inviter gives the code to the new person, whose
// wallet signs their account registration with the code's key. So only the two
// of them can use it, and someone who sees the registration on its way to a
// block cannot copy the code into a registration of their own: the signature
// names the new account.
//
//   code  20 Crockford base-32 characters (100 bits), shown as 4 groups of 5
//   seed  sha256("ae-invite-code-v1\n" + code, upper case, no dashes)
//   key   the Ed25519 public key of that seed (64 hex)
//   id    sha256("ae-invite-id\n" + key), first 40 hex
//   use   Ed25519 signature over the lines ae-invite-use-v1, network id,
//         genesis hash, the new account id and its type
//   proof Ed25519 signature over the lines ae-invite-create-v1, network id,
//         genesis hash and the inviter's account id, carried by invite_create:
//         only someone holding the code can put its key on chain, so nobody
//         who sees the operation in flight can claim the invite as theirs

import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ed25519 } from '@noble/curves/ed25519.js';
import { verifyEd25519 } from '../core/ed25519-strict.js';
import { getAccount } from '../core/account.js';
import { getNumberParam } from '../config/params.js';
import { chainDomain, type ChainDomain } from '../core/chain-domain.js';
import { addStandingProblem } from './adds.js';
import { DAY_SEC } from './time.js';

export const INVITE_CODE_PREFIX = 'ae-invite-code-v1';
export const INVITE_ID_PREFIX = 'ae-invite-id';
export const INVITE_USE_PREFIX = 'ae-invite-use-v1';
export const INVITE_CREATE_PREFIX = 'ae-invite-create-v1';
/** Most open invites one account may have at once. */
export const MAX_OPEN_INVITES = 20;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** A code as the chain reads it: upper case, no dashes or spaces; I and L read as 1, O as 0. Null if it is not 20 base-32 characters. */
export function normalizeInviteCode(code: string): string | null {
  const c = code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (c.length !== 20) return null;
  for (const ch of c) if (!ALPHABET.includes(ch)) return null;
  return c;
}

/** A fresh code, in 4 groups of 5. */
export function newInviteCode(): string {
  const bytes = randomBytes(20);
  let out = '';
  for (let i = 0; i < 20; i++) out += ALPHABET[bytes[i] & 31];
  return out.match(/.{5}/g)!.join('-');
}

function seedOf(code: string): Uint8Array {
  const c = normalizeInviteCode(code);
  if (!c) throw new Error('an invite code is 20 letters and numbers');
  return createHash('sha256').update(`${INVITE_CODE_PREFIX}\n${c}`).digest();
}

/** The public key a code's invite is known by on chain. */
export function inviteKeyOf(code: string): string {
  return hex(ed25519.getPublicKey(seedOf(code)));
}

export function inviteIdOf(inviteKey: string): string {
  return createHash('sha256').update(`${INVITE_ID_PREFIX}\n${inviteKey}`).digest('hex').slice(0, 40);
}

export function inviteUseBytes(domain: ChainDomain, accountId: string, type: string): Uint8Array {
  return new TextEncoder().encode([INVITE_USE_PREFIX, domain.networkId, domain.genesisHash, accountId, type].join('\n'));
}

export function inviteCreateBytes(domain: ChainDomain, inviterId: string): Uint8Array {
  return new TextEncoder().encode([INVITE_CREATE_PREFIX, domain.networkId, domain.genesisHash, inviterId].join('\n'));
}

/** The inviter's wallet proves it holds the code when it puts the invite on chain. */
export function signInviteCreate(code: string, domain: ChainDomain, inviterId: string): string {
  return hex(ed25519.sign(inviteCreateBytes(domain, inviterId), seedOf(code)));
}

/** The new person's wallet signs their registration with the code's key. */
export function signInviteUse(code: string, domain: ChainDomain, accountId: string, type: string): string {
  return hex(ed25519.sign(inviteUseBytes(domain, accountId, type), seedOf(code)));
}

export interface InviteRow {
  id: string;
  inviteKey: string;
  inviterId: string;
  createdAt: number;
  expiresAt: number;
  status: 'open' | 'used' | 'cancelled';
  usedBy: string | null;
  usedAt: number | null;
}

function toRow(r: Record<string, unknown>): InviteRow {
  return {
    id: String(r.id),
    inviteKey: String(r.invite_key),
    inviterId: String(r.inviter_id),
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
    status: r.status as InviteRow['status'],
    usedBy: r.used_by === null ? null : String(r.used_by),
    usedAt: r.used_at === null ? null : Number(r.used_at),
  };
}

export function getInvite(db: DatabaseSync, id: string): InviteRow | null {
  const r = db.prepare('SELECT * FROM invites WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? toRow(r) : null;
}

export function invitesOf(db: DatabaseSync, inviterId: string, limit = 200): InviteRow[] {
  return (db.prepare('SELECT * FROM invites WHERE inviter_id = ? ORDER BY created_at DESC, id LIMIT ?').all(inviterId, limit) as Array<Record<string, unknown>>).map(toRow);
}

function openInviteCount(db: DatabaseSync, inviterId: string, atSec: number): number {
  const r = db.prepare("SELECT COUNT(*) AS c FROM invites WHERE inviter_id = ? AND status = 'open' AND expires_at >= ?").get(inviterId, atSec) as { c: number };
  return Number(r.c);
}

/** Why `accountId` may not make an invite at `atSec`, or null. */
export function inviteCreateProblem(db: DatabaseSync, accountId: string, inviteKey: string, inviteProof: string, atSec: number): string | null {
  const standing = addStandingProblem(db, accountId);
  if (standing) return standing;
  if (!/^[0-9a-f]{64}$/.test(inviteKey)) return 'inviteKey must be an Ed25519 public key in lowercase hex';
  if (typeof inviteProof !== 'string' || !/^[0-9a-f]{128}$/.test(inviteProof)) return 'inviteProof must be an Ed25519 signature in lowercase hex';
  if (!verifyEd25519(Buffer.from(inviteProof, 'hex'), inviteCreateBytes(chainDomain(db), accountId), Buffer.from(inviteKey, 'hex'))) {
    return 'the invite proof does not match this invite and account';
  }
  if (db.prepare('SELECT 1 FROM invites WHERE invite_key = ?').get(inviteKey)) return 'this invite is already on the chain';
  if (openInviteCount(db, accountId, atSec) >= MAX_OPEN_INVITES) {
    return `you have ${MAX_OPEN_INVITES} invites nobody has used yet; cancel one or wait for one to run out`;
  }
  return null;
}

export function applyInviteCreate(db: DatabaseSync, accountId: string, inviteKey: string, inviteProof: string, ts: number): boolean {
  if (inviteCreateProblem(db, accountId, inviteKey, inviteProof, ts) !== null) return false;
  const days = getNumberParam(db, 'people.invite_days');
  db.prepare(
    "INSERT INTO invites (id, invite_key, inviter_id, created_at, expires_at, status, used_by, used_at) VALUES (?, ?, ?, ?, ?, 'open', NULL, NULL)",
  ).run(inviteIdOf(inviteKey), inviteKey, accountId, ts, ts + Math.round(days * DAY_SEC));
  return true;
}

export function inviteCancelProblem(db: DatabaseSync, accountId: string, inviteId: string): string | null {
  const inv = getInvite(db, inviteId);
  if (!inv) return 'invite not found';
  if (inv.inviterId !== accountId) return 'only the account that made an invite can cancel it';
  if (inv.status !== 'open') return `this invite is already ${inv.status}`;
  return null;
}

export function applyInviteCancel(db: DatabaseSync, accountId: string, inviteId: string): boolean {
  if (inviteCancelProblem(db, accountId, inviteId) !== null) return false;
  db.prepare("UPDATE invites SET status = 'cancelled' WHERE id = ?").run(inviteId);
  return true;
}

/**
 * Why a registration may not use this invite at `atSec`, or null: the invite
 * is open and unexpired, its maker may still add people, and the code's key
 * signed this exact account and type on this chain.
 */
export function inviteUseProblem(
  db: DatabaseSync,
  domain: ChainDomain,
  inviteId: string,
  inviteSignature: string,
  accountId: string,
  type: string,
  atSec: number,
): string | null {
  const inv = getInvite(db, inviteId);
  if (!inv) return 'this invite is not on the chain (it may not have reached a block yet)';
  if (inv.status === 'used') return 'this invite was already used';
  if (inv.status === 'cancelled') return 'this invite was cancelled';
  if (inv.expiresAt < atSec) return 'this invite ran out; ask for a new one';
  const inviter = getAccount(db, inv.inviterId);
  if (!inviter) return 'the account that made this invite is not on the chain';
  const standing = addStandingProblem(db, inv.inviterId);
  if (standing) return `the account that made this invite cannot add people now: ${standing}`;
  if (!/^[0-9a-f]{128}$/.test(inviteSignature)) return 'inviteSignature must be an Ed25519 signature in lowercase hex';
  const ok = verifyEd25519(Buffer.from(inviteSignature, 'hex'), inviteUseBytes(domain, accountId, type), Buffer.from(inv.inviteKey, 'hex'));
  return ok ? null : 'the invite code does not match this invite';
}

export function markInviteUsed(db: DatabaseSync, inviteId: string, accountId: string, ts: number): void {
  db.prepare("UPDATE invites SET status = 'used', used_by = ?, used_at = ? WHERE id = ? AND status = 'open'").run(accountId, ts, inviteId);
}

/** A closing account's open invites go. */
export function cancelInvitesOf(db: DatabaseSync, accountId: string): void {
  db.prepare("UPDATE invites SET status = 'cancelled' WHERE inviter_id = ? AND status = 'open'").run(accountId);
}
