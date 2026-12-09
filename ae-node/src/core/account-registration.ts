// Account registrations: the only way a new account comes to exist.
//
// Why this exists
// ---------------
// An account used to appear the moment POST /accounts inserted a local row,
// and a `new_account` gossip message made the same row on whichever peers were
// online. Neither was part of the chain, so:
//   - a node that missed the gossip refused every block that used the account;
//   - a brand-new node could not sync past such a block;
//   - making accounts cost nothing, and every active individual counts in the
//     daily rebase (countActiveParticipants), so a loop of POSTs shifted
//     everyone's share of the economy.
//
// Now an account exists on a node only once a committed block carries its
// registration. POST /accounts and gossip receivers validate and queue; the
// proposer drains its queue into the block it builds (at most
// `accounts.max_registrations_per_block`); every node, live or syncing months
// later, writes the row from the block. Outside genesis and test helpers, the
// block apply lane (applyAccountRegistration) is the only writer of new rows.
//
// What a registration proves
// --------------------------
// 1. Key possession. An ML-DSA-65 signature by the account's own key over four
//    lines joined with "\n" (UTF-8, no trailing newline):
//
//      ae-account-register-v1
//      <networkId>        from GET /api/v1/status
//      <accountId>        derived from the public key
//      <type>             individual | company | government | ai_bot
//
//    So nobody can register someone else's public key first (or as a
//    different account type), and a registration made for a test network does
//    not work on the real one.
//
// 2. Work. sha256 over four lines joined with "\n" (UTF-8):
//
//      ae-account-pow-v1
//      <networkId>
//      <publicKey>        lowercase hex
//      <nonce>            base-10 integer, 0 to 2^53-1, no leading zeros
//
//    must start with at least `accounts.registration_pow_bits` zero bits
//    (counted from the first byte, most significant bit first). At the default
//    of 20 that is about a million hashes, a second or two on a phone: cheap
//    for one account, expensive for ten thousand. The nonce comes last so a
//    client hashes the fixed prefix once and only the nonce on each try.
//
// Both are checked at the API, on gossip receipt and in block validation (a
// block carrying a registration that fails either, or more registrations than
// the cap, is invalid). The apply lane checks again and skips.
//
// What a registration does NOT carry: a balance, a percentHuman, a join day or
// a creation time. The row starts empty at percentHuman 0; joinedDay is the
// chain's current day when the block applies and createdAt is the block's
// timestamp, so every node writes the same values whatever the submitter said.
//
// Ordering: registrations apply BEFORE the block's transactions, so a new
// account can be paid inside the block that creates it.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sha256, sign, verify, deriveAccountId } from './crypto.js';
import { accountStore, insertRegisteredAccount, VALID_ACCOUNT_TYPES } from './account.js';
import { UnavailableError, ValidationError } from './errors.js';
import { getNetworkId } from './network-id.js';
import { cycleStateStore } from './stores/SqliteCycleStateStore.js';
import { getParam } from '../config/params.js';
import type { AccountType } from './types.js';

export const ACCOUNT_REGISTRATION_SIGNATURE_PREFIX = 'ae-account-register-v1';
export const ACCOUNT_REGISTRATION_POW_PREFIX = 'ae-account-pow-v1';
export const REGISTRATION_POW_BITS_PARAM = 'accounts.registration_pow_bits';
export const MAX_REGISTRATIONS_PER_BLOCK_PARAM = 'accounts.max_registrations_per_block';

/**
 * Most registrations one node holds waiting for a block. Each one already cost
 * its sender the proof of work, but the queue is local disk, and at 25 per
 * block it drains in a few minutes even when full.
 */
export const MAX_PENDING_ACCOUNT_REGISTRATIONS = 10_000;

/** ML-DSA-65: 1952-byte public key, 3309-byte signature, as hex. */
const PUBLIC_KEY_HEX_LENGTH = 3904;
const SIGNATURE_HEX_LENGTH = 6618;
const REGISTRATION_FIELDS = new Set(['accountId', 'publicKey', 'type', 'nonce', 'signature']);

/** One account joining the ledger, as submitted, gossiped and carried by a block. */
export interface AccountRegistration {
  accountId: string;
  /** Lowercase hex ML-DSA-65 public key. */
  publicKey: string;
  type: AccountType;
  /** Proof-of-work nonce (see the header comment). */
  nonce: number;
  /** ML-DSA-65 signature by `publicKey` over accountRegistrationSigningString. */
  signature: string;
}

export interface RegistrationProblem {
  code: string;
  message: string;
}

// ── Signed and hashed strings ────────────────────────────────────────

/** The exact text a registration signature covers. */
export function accountRegistrationSigningString(input: {
  networkId: string;
  accountId: string;
  type: string;
}): string {
  return [ACCOUNT_REGISTRATION_SIGNATURE_PREFIX, input.networkId, input.accountId, input.type].join('\n');
}

/** Everything the proof-of-work string holds before the nonce, newline included. */
export function accountRegistrationPowPrefix(networkId: string, publicKey: string): string {
  return `${ACCOUNT_REGISTRATION_POW_PREFIX}\n${networkId}\n${publicKey}\n`;
}

/** Number of leading zero bits in a digest, most significant bit of byte 0 first. */
export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

/** How many leading zero bits this nonce's proof-of-work hash has. */
export function registrationPowZeroBits(networkId: string, publicKey: string, nonce: number): number {
  const digest = createHash('sha256')
    .update(accountRegistrationPowPrefix(networkId, publicKey) + String(nonce))
    .digest();
  return leadingZeroBits(digest);
}

/**
 * Find a nonce that meets `bits`. For scripts and tests; the apps and the SDK
 * carry their own copies that yield to the UI between batches. Hashes the
 * fixed prefix once and copies that state for each try.
 */
export function findRegistrationNonce(networkId: string, publicKey: string, bits: number, start = 0): number {
  const base = createHash('sha256').update(accountRegistrationPowPrefix(networkId, publicKey));
  for (let nonce = start; nonce <= Number.MAX_SAFE_INTEGER; nonce++) {
    if (leadingZeroBits(base.copy().update(String(nonce)).digest()) >= bits) return nonce;
  }
  throw new Error('no proof-of-work nonce found');
}

/**
 * Build a complete registration: proof of work, then the signature. For
 * scripts and tests (the node never holds a user's private key).
 */
export function signAccountRegistration(input: {
  networkId: string;
  publicKey: string;
  privateKey: string;
  type?: AccountType;
  powBits: number;
}): AccountRegistration {
  const publicKey = input.publicKey.toLowerCase();
  const accountId = deriveAccountId(publicKey);
  const type = input.type ?? 'individual';
  const nonce = findRegistrationNonce(input.networkId, publicKey, input.powBits);
  const signature = sign(
    new TextEncoder().encode(accountRegistrationSigningString({ networkId: input.networkId, accountId, type })),
    input.privateKey,
  );
  return { accountId, publicKey, type, nonce, signature };
}

// ── Checks ───────────────────────────────────────────────────────────

/**
 * Why this registration is malformed, or null. Pure (no database), so it runs
 * before a block's hash is even recomputed: a proposer cannot ship a
 * registration whose fields would throw later, outside any per-operation
 * protection. Unknown fields are refused too, because the block hash covers
 * only the fields defined here and anything else would ride along unsealed.
 */
export function accountRegistrationShapeProblem(reg: unknown): string | null {
  if (reg === null || typeof reg !== 'object' || Array.isArray(reg)) return 'registration is not an object';
  const r = reg as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!REGISTRATION_FIELDS.has(key)) return `registration has an unexpected field "${key}"`;
  }
  if (typeof r.accountId !== 'string' || !/^[0-9a-f]{40}$/.test(r.accountId)) {
    return 'accountId must be 40 lowercase hex characters';
  }
  if (typeof r.publicKey !== 'string' || r.publicKey.length !== PUBLIC_KEY_HEX_LENGTH || !/^[0-9a-f]+$/.test(r.publicKey)) {
    return 'publicKey must be an ML-DSA-65 key in lowercase hex';
  }
  if (typeof r.type !== 'string' || !VALID_ACCOUNT_TYPES.includes(r.type)) return 'type is not a valid account type';
  if (typeof r.nonce !== 'number' || !Number.isSafeInteger(r.nonce) || r.nonce < 0) {
    return 'nonce must be a whole number from 0 to 2^53-1';
  }
  if (typeof r.signature !== 'string' || r.signature.length !== SIGNATURE_HEX_LENGTH || !/^[0-9a-f]+$/.test(r.signature)) {
    return 'signature must be an ML-DSA-65 signature in lowercase hex';
  }
  return null;
}

/**
 * Everything that makes a registration acceptable on its own, or the first
 * thing wrong with it: shape, id derived from the key, proof of work, then the
 * signature (cheapest check first). Does not look at whether the account
 * already exists; callers decide what that means.
 */
export function accountRegistrationProblem(
  reg: unknown,
  networkId: string,
  powBits: number,
): RegistrationProblem | null {
  const shape = accountRegistrationShapeProblem(reg);
  if (shape) return { code: 'INVALID_REGISTRATION', message: shape };
  const r = reg as AccountRegistration;
  if (deriveAccountId(r.publicKey) !== r.accountId) {
    return { code: 'ACCOUNT_ID_MISMATCH', message: `accountId ${r.accountId} does not match its public key` };
  }
  const got = registrationPowZeroBits(networkId, r.publicKey, r.nonce);
  if (got < powBits) {
    return {
      code: 'INVALID_POW',
      message: `proof of work too weak: this network needs ${powBits} leading zero bits, nonce ${r.nonce} gives ${got}`,
    };
  }
  const signed = new TextEncoder().encode(
    accountRegistrationSigningString({ networkId, accountId: r.accountId, type: r.type }),
  );
  if (!verify(signed, r.signature, r.publicKey)) {
    return {
      code: 'INVALID_SIGNATURE',
      message: `signature does not verify against the account's own key for network ${networkId}`,
    };
  }
  return null;
}

/** The proof-of-work difficulty in force on this chain (a protocol param). */
export function registrationPowBits(db: DatabaseSync): number {
  return wholeNumberParam(db, REGISTRATION_POW_BITS_PARAM, 0, 256);
}

/** The most registrations one block may carry (a protocol param). */
export function maxRegistrationsPerBlock(db: DatabaseSync): number {
  return wholeNumberParam(db, MAX_REGISTRATIONS_PER_BLOCK_PARAM, 1, 10_000);
}

// Governance keeps these in bounds; this only makes sure an odd stored value
// (a dev override, a fraction) still reads as the same whole number on every
// node instead of throwing.
function wholeNumberParam(db: DatabaseSync, key: string, low: number, high: number): number {
  const n = Math.floor(Number(getParam<number>(db, key)));
  if (!Number.isFinite(n)) throw new Error(`protocol param ${key} is not a number`);
  return Math.min(high, Math.max(low, n));
}

/**
 * Why a block's registration lane is invalid, or null. Run by block
 * validation (catch-up sync and the pre-vote gate), after the pure shape check:
 * more than the per-block cap, the same account twice, or any registration that
 * fails accountRegistrationProblem makes the whole block invalid.
 */
export function blockAccountRegistrationsProblem(db: DatabaseSync, regs: unknown): string | null {
  if (regs === undefined || regs === null) return null;
  if (!Array.isArray(regs)) return 'accountRegistrations must be an array';
  const cap = maxRegistrationsPerBlock(db);
  if (regs.length > cap) return `block carries ${regs.length} account registrations; at most ${cap} are allowed`;
  const networkId = getNetworkId(db);
  const bits = registrationPowBits(db);
  const seen = new Set<string>();
  for (let i = 0; i < regs.length; i++) {
    const problem = accountRegistrationProblem(regs[i], networkId, bits);
    if (problem) return `accountRegistrations[${i}]: ${problem.message}`;
    const id = (regs[i] as AccountRegistration).accountId;
    if (seen.has(id)) return `accountRegistrations[${i}]: account ${id} is registered twice in one block`;
    seen.add(id);
  }
  return null;
}

// ── Hashing and applying ─────────────────────────────────────────────

/** Fixed field order, pipe-delimited; no field can contain a pipe. */
function canonicalBytesFor(reg: AccountRegistration): string {
  return `${reg.accountId}|${reg.publicKey}|${reg.type}|${reg.nonce}#${reg.signature}`;
}

/**
 * Hash of the whole registration set, folded into the block hash. In shipped
 * (= apply) order, signature included, the same way every other lane commits
 * to its operations: what validators sign is exactly what every node applies.
 * Mirrors computeValidatorChangesHash, including the empty-set sentinel.
 */
export function computeAccountRegistrationsHash(regs: AccountRegistration[]): string {
  if (regs.length === 0) return sha256('no-account-registrations');
  return sha256(regs.map(canonicalBytesFor).join('|'));
}

/**
 * Apply one registration from a committed block. The block apply lane calls
 * this (through applyOrSkip), and nothing else creates account rows on a
 * running node.
 *
 * Re-checks the registration (block validation already did; this is the
 * backstop) and throws a ValidationError if it fails, which applyOrSkip turns
 * into the same skip on every node. Deterministic: the network id comes from
 * genesis, the difficulty from protocol params, joinedDay from the chain's day
 * counter and createdAt from the block timestamp. No wall clock.
 *
 * Returns false (a no-op) when the account already exists.
 */
export function applyAccountRegistration(
  db: DatabaseSync,
  reg: AccountRegistration,
  blockTimestampSec: number,
): boolean {
  const problem = accountRegistrationProblem(reg, getNetworkId(db), registrationPowBits(db));
  if (problem) throw new ValidationError(`Account registration refused: ${problem.message}`, problem.code);
  return insertRegisteredAccount(accountStore(db), {
    id: reg.accountId,
    publicKey: reg.publicKey,
    type: reg.type,
    joinedDay: cycleStateStore(db).getState().currentDay,
    createdAt: blockTimestampSec,
  });
}

// ── The local queue ──────────────────────────────────────────────────

export type SubmitOutcome = 'queued' | 'already_queued' | 'exists';

/**
 * Accept a registration from the API or from gossip: validate it and queue it
 * for the next block this node proposes. Never writes an account row.
 *
 * Idempotent: an account that already exists returns 'exists', one already in
 * the queue returns 'already_queued' (the first registration queued for an
 * account wins). Throws a ValidationError for a bad registration and an
 * UnavailableError when the queue is full.
 */
export function submitAccountRegistration(db: DatabaseSync, reg: unknown): SubmitOutcome {
  const problem = accountRegistrationProblem(reg, getNetworkId(db), registrationPowBits(db));
  if (problem) throw new ValidationError(problem.message, problem.code);
  const r = reg as AccountRegistration;
  if (accountStore(db).findById(r.accountId)) return 'exists';
  if (isAccountRegistrationPending(db, r.accountId)) return 'already_queued';
  if (countPendingAccountRegistrations(db) >= MAX_PENDING_ACCOUNT_REGISTRATIONS) {
    throw new UnavailableError(
      'This node has too many new accounts waiting for a block. Try again in a few minutes.',
      'REGISTRATION_QUEUE_FULL',
    );
  }
  queueAccountRegistration(db, r);
  return 'queued';
}

/**
 * Put a registration in the queue as is. Callers validate first
 * (submitAccountRegistration); drainAccountRegistrations re-checks anyway. A
 * second registration for an account already queued is ignored.
 */
export function queueAccountRegistration(db: DatabaseSync, reg: AccountRegistration): void {
  db.prepare(
    `INSERT OR IGNORE INTO pending_account_registrations (account_id, registration_json, created_at)
     VALUES (?, ?, ?)`,
  ).run(reg.accountId, JSON.stringify(reg), Math.floor(Date.now() / 1000));
}

/** Is a registration for this account waiting in this node's queue? */
export function isAccountRegistrationPending(db: DatabaseSync, accountId: string): boolean {
  return Boolean(
    db.prepare('SELECT 1 AS x FROM pending_account_registrations WHERE account_id = ?').get(accountId),
  );
}

function countPendingAccountRegistrations(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM pending_account_registrations').get() as { n: number };
  return Number(row.n);
}

/**
 * Registrations for the next block this node proposes, oldest first, at most
 * `limit` (the per-block cap by default).
 *
 * Re-checks every entry and deletes the ones that can no longer go in a block:
 * accounts that already exist (registered through another node's block, or
 * learned by sync), and entries that no longer pass (a malformed row, or a
 * difficulty raised since they were queued). Without this one bad row would
 * make every block this node proposes invalid, forever.
 */
export function drainAccountRegistrations(
  db: DatabaseSync,
  limit: number = maxRegistrationsPerBlock(db),
): AccountRegistration[] {
  const networkId = getNetworkId(db);
  const bits = registrationPowBits(db);
  const store = accountStore(db);
  const picked: AccountRegistration[] = [];
  const drop = db.prepare('DELETE FROM pending_account_registrations WHERE id = ?');
  const page = db.prepare(
    `SELECT id, registration_json FROM pending_account_registrations
     WHERE id > ? ORDER BY id ASC LIMIT ?`,
  );
  let afterId = 0;
  while (picked.length < limit) {
    const rows = page.all(afterId, limit) as Array<{ id: number; registration_json: string }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      if (picked.length >= limit) break;
      afterId = row.id;
      let reg: unknown;
      try {
        reg = JSON.parse(row.registration_json);
      } catch {
        reg = null;
      }
      const usable =
        accountRegistrationProblem(reg, networkId, bits) === null &&
        !store.findById((reg as AccountRegistration).accountId);
      if (usable) picked.push(reg as AccountRegistration);
      else drop.run(row.id);
    }
  }
  return picked;
}

/**
 * Drop queue entries that have landed in a block. Matched on accountId, which
 * is unique per registration (an account can only join once). Idempotent, and
 * a no-op on nodes that never queued these.
 */
export function removeAppliedAccountRegistrations(db: DatabaseSync, applied: AccountRegistration[]): number {
  if (applied.length === 0) return 0;
  let removed = 0;
  const del = db.prepare('DELETE FROM pending_account_registrations WHERE account_id = ?');
  for (const reg of applied) {
    if (typeof reg?.accountId !== 'string') continue;
    removed += Number(del.run(reg.accountId).changes ?? 0);
  }
  return removed;
}
