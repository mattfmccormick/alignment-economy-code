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
// 1. Key possession. An ML-DSA-65 signature by the account's own key over five
//    lines joined with "\n" (UTF-8, no trailing newline):
//
//      ae-account-register-v2
//      <networkId>        from GET /api/v1/status
//      <genesisHash>      from GET /api/v1/status (block 0's hash)
//      <accountId>        derived from the public key
//      <type>             individual | company | government | ai_bot
//
//    So nobody can register someone else's public key first (or as a
//    different account type), and a registration made for one chain (a test
//    network, or an earlier launch under the same name) does not work on
//    another.
//
// 2. Work. sha256 over five lines joined with "\n" (UTF-8):
//
//      ae-account-pow-v2
//      <networkId>
//      <publicKey>        lowercase hex
//      <sigHash>          sha256 (lowercase hex) of the signature's raw bytes
//      <nonce>            base-10 integer, 0 to 2^53-1, no leading zeros
//
//    must start with at least requiredRegistrationPowBits zero bits (counted
//    from the first byte, most significant bit first). The client signs first,
//    then searches for the nonce. The nonce comes last so a client hashes the
//    fixed prefix once and only the nonce on each try.
//
//    The proof covers the signature (December 2026). Before, it covered only
//    the key, so one proof could be sent with any number of junk signatures,
//    and each one cost this node a full ML-DSA check (thousands of times the
//    cost of a hash) before it was refused. Now every signature this node
//    checks first cost its sender the full proof of work.
//
//    How much work. accounts.registration_pow_bits (default 20, about a
//    million hashes, a second or two on a phone) when sign-ups are calm. When
//    more than REGISTRATION_POW_TARGET_PER_WINDOW accounts joined in the last
//    REGISTRATION_POW_WINDOW_SEC (by block time), one more bit each time the
//    count doubles, at most REGISTRATION_POW_MAX_EXTRA_BITS more. Counted from
//    the accounts table at the block's own timestamp, so every node asks the
//    same of every block; GET /status reports the number in force now.
//
// Cheapest checks first, everywhere: shape, already on chain, already queued,
// queue room, the id, the proof of work, and only then the signature. Both
// proofs are checked at the API, on gossip receipt and in block validation (a
// block carrying a registration that fails either, or more registrations than
// the cap, is invalid). The apply lane checks again and skips.
//
// The queue (pending_account_registrations) remembers who sent each entry:
// 'local' for this node's own API, 'peer:<id>' for gossip. One peer may hold
// at most MAX_PENDING_REGISTRATIONS_PER_PEER entries, gossip stops being
// accepted when the queue is nine-tenths full (the rest is kept for this
// node's own users), and this node's blocks take its own users' registrations
// first, then one from each peer in turn. A flood from one peer can slow that
// peer's sign-ups, not everyone's.
//
// Nothing waits forever (December 2026, second pass). Only a proposer drains
// its queue, so before, a registration sent to a node that never proposes (or
// one every proposer missed) said "pending" forever. Now every node re-checks
// its queue every minute (maintainAccountRegistrationQueue, run by the node
// runner): an entry older than ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC, or
// whose proof of work is below the difficulty in force now, is dropped and
// GET /accounts/:id says so (`dropped`, with a reason), and the survivors
// that have been quiet longest are sent to peers again. A fresh registration
// for an account already waiting (the wallet makes one after a drop, or when
// one sits too long) takes the old one's place when it comes from this node's
// own API, and is passed on to peers when it comes by gossip, so it reaches
// nodes that never got the first (at most one per account in
// REGISTRATION_RELAY_WINDOW_SEC, decided before any proof-of-work or signature
// work, so a stream of fresh registrations for one account costs the network
// nothing). The queue is this node's own business: the
// lifetime runs on this node's clock and never touches chain state.
//
// What a registration does NOT carry: a balance, a percentHuman, a join day or
// a creation time. The row starts empty, at percentHuman 100 for a person and 0
// for a business (being added is the proof, docs/add-chain-plan.md); joinedDay is the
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
import { chainDomain, type ChainDomain } from './chain-domain.js';
import { cycleStateStore } from './stores/SqliteCycleStateStore.js';
import { getParam } from '../config/params.js';
import type { AccountType } from './types.js';
import { getInvite, inviteIdOf, inviteKeyOf, inviteUseProblem, markInviteUsed, signInviteUse } from '../people/invites.js';
import { recordJoin } from '../people/adds.js';

export const ACCOUNT_REGISTRATION_SIGNATURE_PREFIX = 'ae-account-register-v2';
export const ACCOUNT_REGISTRATION_POW_PREFIX = 'ae-account-pow-v2';
export const REGISTRATION_POW_BITS_PARAM = 'accounts.registration_pow_bits';
export const MAX_REGISTRATIONS_PER_BLOCK_PARAM = 'accounts.max_registrations_per_block';

/** How far back (block time) the sign-up count for the proof-of-work difficulty looks. */
export const REGISTRATION_POW_WINDOW_SEC = 3600;
/** Sign-ups per window that cost only the base difficulty. Past it, one more bit each time the count doubles. */
export const REGISTRATION_POW_TARGET_PER_WINDOW = 360;
/** The most bits a busy hour adds to the base difficulty (8 bits = 256 times the work). */
export const REGISTRATION_POW_MAX_EXTRA_BITS = 8;

/**
 * Most registrations one node holds waiting for a block. Each one already cost
 * its sender the proof of work, but the queue is local disk, and at 25 per
 * block it drains in a few minutes even when full.
 */
export const MAX_PENDING_ACCOUNT_REGISTRATIONS = 10_000;
/**
 * How long a registration may wait in this node's queue before the re-check
 * lets it go (and GET /accounts/:id reports it dropped, so the wallet sends a
 * fresh one rather than wait forever on one no block will take). This node's
 * clock; the queue is not chain state.
 */
export const ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC = 3600;
/** The re-check sends a waiting registration to peers again once it has been quiet this long. */
export const REGISTRATION_REGOSSIP_EVERY_SEC = 60;
/**
 * A gossiped fresh registration for an account this node already holds (and
 * still counts) is passed on at most once in this long, and only once the
 * account's last registration here is this old. Shorter than the wallet's
 * one-minute wait before it makes a fresh one, so a real one always passes.
 */
export const REGISTRATION_RELAY_WINDOW_SEC = 45;
/** Most registrations one re-check sends again (this node's own users' first). */
export const REGISTRATION_REGOSSIP_PER_CHECK = 50;
/** Most queued registrations that came from any one peer. */
export const MAX_PENDING_REGISTRATIONS_PER_PEER = 1_000;
/** Past this many queued, gossip is refused; the rest is kept for this node's own users. */
export const PEER_REGISTRATION_QUEUE_LIMIT = 9_000;

/** ML-DSA-65: 1952-byte public key, 3309-byte signature, as hex. */
const PUBLIC_KEY_HEX_LENGTH = 3904;
const SIGNATURE_HEX_LENGTH = 6618;
const REGISTRATION_FIELDS = new Set(['accountId', 'publicKey', 'type', 'nonce', 'signature', 'inviteId', 'inviteSignature']);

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
  /**
   * The invite this account joins through (people/invites.ts), and the invite
   * code's Ed25519 signature over this account and type. Every account after
   * the founders needs one; null only in a registration that will be refused.
   */
  inviteId: string | null;
  inviteSignature: string | null;
}

export interface RegistrationProblem {
  code: string;
  message: string;
}

// ── Signed and hashed strings ────────────────────────────────────────

/** The exact text a registration signature covers. */
export function accountRegistrationSigningString(input: {
  networkId: string;
  genesisHash: string;
  accountId: string;
  type: string;
}): string {
  return [ACCOUNT_REGISTRATION_SIGNATURE_PREFIX, input.networkId, input.genesisHash, input.accountId, input.type].join(
    '\n',
  );
}

/** sha256 (lowercase hex) of a hex signature's raw bytes: the line the proof of work binds it by. */
export function registrationSignatureHash(signatureHex: string): string {
  return createHash('sha256').update(Buffer.from(signatureHex, 'hex')).digest('hex');
}

/** Everything the proof-of-work string holds before the nonce, newline included. */
export function accountRegistrationPowPrefix(networkId: string, publicKey: string, signatureHex: string): string {
  return `${ACCOUNT_REGISTRATION_POW_PREFIX}\n${networkId}\n${publicKey}\n${registrationSignatureHash(signatureHex)}\n`;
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
export function registrationPowZeroBits(
  networkId: string,
  publicKey: string,
  signatureHex: string,
  nonce: number,
): number {
  const digest = createHash('sha256')
    .update(accountRegistrationPowPrefix(networkId, publicKey, signatureHex) + String(nonce))
    .digest();
  return leadingZeroBits(digest);
}

/**
 * Find a nonce that meets `bits`. For scripts and tests; the apps and the SDK
 * carry their own copies that yield to the UI between batches. Hashes the
 * fixed prefix once and copies that state for each try.
 */
export function findRegistrationNonce(
  networkId: string,
  publicKey: string,
  signatureHex: string,
  bits: number,
  start = 0,
): number {
  const base = createHash('sha256').update(accountRegistrationPowPrefix(networkId, publicKey, signatureHex));
  for (let nonce = start; nonce <= Number.MAX_SAFE_INTEGER; nonce++) {
    if (leadingZeroBits(base.copy().update(String(nonce)).digest()) >= bits) return nonce;
  }
  throw new Error('no proof-of-work nonce found');
}

/**
 * Build a complete registration: the signature, then the proof of work over
 * it. For scripts and tests (the node never holds a user's private key).
 */
export function signAccountRegistration(input: {
  domain: ChainDomain;
  publicKey: string;
  privateKey: string;
  type?: AccountType;
  powBits: number;
  /** The invite code the new person was given (people/invites.ts). */
  inviteCode?: string;
}): AccountRegistration {
  const publicKey = input.publicKey.toLowerCase();
  const accountId = deriveAccountId(publicKey);
  const type = input.type ?? 'individual';
  const signature = sign(
    new TextEncoder().encode(
      accountRegistrationSigningString({
        networkId: input.domain.networkId,
        genesisHash: input.domain.genesisHash,
        accountId,
        type,
      }),
    ),
    input.privateKey,
  );
  const nonce = findRegistrationNonce(input.domain.networkId, publicKey, signature, input.powBits);
  const invite = input.inviteCode
    ? { inviteId: inviteIdOf(inviteKeyOf(input.inviteCode)), inviteSignature: signInviteUse(input.inviteCode, input.domain, accountId, type) }
    : { inviteId: null, inviteSignature: null };
  return { accountId, publicKey, type, nonce, signature, ...invite };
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
  if (!Object.hasOwn(r, 'inviteId') || !Object.hasOwn(r, 'inviteSignature')) return 'registration must name its invite (inviteId, inviteSignature)';
  if (r.inviteId !== null && (typeof r.inviteId !== 'string' || !/^[0-9a-f]{40}$/.test(r.inviteId))) return 'inviteId must be 40 lowercase hex characters, or null';
  if (r.inviteSignature !== null && (typeof r.inviteSignature !== 'string' || !/^[0-9a-f]{128}$/.test(r.inviteSignature))) {
    return 'inviteSignature must be an Ed25519 signature in lowercase hex, or null';
  }
  if ((r.inviteId === null) !== (r.inviteSignature === null)) return 'inviteId and inviteSignature come together';
  return null;
}

/**
 * Why this registration may not join at `atSec`, or null: every account after
 * the founders joins through an invite whose code signed it (people/invites.ts).
 * Reads chain state, so it is checked when the registration is sent and again
 * when its block applies.
 */
export function registrationInviteProblem(db: DatabaseSync, reg: AccountRegistration, atSec: number): RegistrationProblem | null {
  if (reg.inviteId === null || reg.inviteSignature === null) {
    return { code: 'INVITE_REQUIRED', message: 'a new account needs an invite: ask someone on the network to add you' };
  }
  const problem = inviteUseProblem(db, chainDomain(db), reg.inviteId, reg.inviteSignature, reg.accountId, reg.type, atSec);
  return problem ? { code: 'INVALID_INVITE', message: problem } : null;
}

/**
 * The cheap half: shape, id derived from the key, proof of work (a few
 * hashes). No signature check. Every caller runs this before
 * registrationSignatureProblem, so a signature is only ever checked once its
 * sender paid the proof of work for that exact signature.
 */
export function registrationWorkProblem(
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
  const got = registrationPowZeroBits(networkId, r.publicKey, r.signature, r.nonce);
  if (got < powBits) {
    return {
      code: 'INVALID_POW',
      message: `proof of work too weak: this network needs ${powBits} leading zero bits right now, nonce ${r.nonce} gives ${got}`,
    };
  }
  return null;
}

/** The expensive half: the ML-DSA signature by the account's own key. Assumes the shape passed. */
export function registrationSignatureProblem(reg: AccountRegistration, domain: ChainDomain): RegistrationProblem | null {
  const signed = new TextEncoder().encode(
    accountRegistrationSigningString({
      networkId: domain.networkId,
      genesisHash: domain.genesisHash,
      accountId: reg.accountId,
      type: reg.type,
    }),
  );
  if (!verify(signed, reg.signature, reg.publicKey)) {
    return {
      code: 'INVALID_SIGNATURE',
      message: `signature does not verify against the account's own key for this chain (network ${domain.networkId})`,
    };
  }
  return null;
}

/**
 * Everything that makes a registration acceptable on its own, or the first
 * thing wrong with it: shape, id, proof of work, then the signature (cheapest
 * first). Does not look at whether the account already exists; callers decide
 * what that means.
 */
export function accountRegistrationProblem(
  reg: unknown,
  domain: ChainDomain,
  powBits: number,
): RegistrationProblem | null {
  return (
    registrationWorkProblem(reg, domain.networkId, powBits) ??
    registrationSignatureProblem(reg as AccountRegistration, domain)
  );
}

/** The base proof-of-work difficulty (a protocol param): what a calm hour asks. */
export function registrationPowBits(db: DatabaseSync): number {
  return wholeNumberParam(db, REGISTRATION_POW_BITS_PARAM, 0, 256);
}

/** How many bits a window with `recent` sign-ups adds to the base. */
export function extraRegistrationPowBits(recent: number): number {
  let extra = 0;
  while (extra < REGISTRATION_POW_MAX_EXTRA_BITS && recent > REGISTRATION_POW_TARGET_PER_WINDOW * 2 ** extra) extra++;
  return extra;
}

/** Accounts that joined in the window ending at `atSec` (block time, from the accounts table). */
export function recentRegistrationCount(db: DatabaseSync, atSec: number): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM accounts WHERE created_at > ?')
    .get(Math.floor(atSec) - REGISTRATION_POW_WINDOW_SEC) as { n: number };
  return Number(row.n);
}

/**
 * The proof-of-work difficulty a registration needs in a block with timestamp
 * `atSec`: the base, plus a bit each time the last hour's sign-ups doubled past
 * the target. Reads only chain state (accounts.created_at is the timestamp of
 * the block that created each account), so every node gets the same number for
 * the same block. Block validation and apply compute it once per block, before
 * any of the block's own registrations are written. The API and this node's
 * queue use the wall clock, which is close enough for admission.
 */
export function requiredRegistrationPowBits(db: DatabaseSync, atSec: number = Math.floor(Date.now() / 1000)): number {
  return Math.min(256, registrationPowBits(db) + extraRegistrationPowBits(recentRegistrationCount(db, atSec)));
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
 * fails accountRegistrationProblem at the difficulty in force for this block's
 * timestamp makes the whole block invalid. Every registration's proof of work
 * is checked before any signature.
 */
export function blockAccountRegistrationsProblem(
  db: DatabaseSync,
  regs: unknown,
  blockTimestampSec: number,
): string | null {
  if (regs === undefined || regs === null) return null;
  if (!Array.isArray(regs)) return 'accountRegistrations must be an array';
  const cap = maxRegistrationsPerBlock(db);
  if (regs.length > cap) return `block carries ${regs.length} account registrations; at most ${cap} are allowed`;
  if (regs.length === 0) return null;
  if (!Number.isSafeInteger(blockTimestampSec)) return 'block timestamp must be a whole number';
  const domain = chainDomain(db);
  const bits = requiredRegistrationPowBits(db, blockTimestampSec);
  const seen = new Set<string>();
  for (let i = 0; i < regs.length; i++) {
    const problem = registrationWorkProblem(regs[i], domain.networkId, bits);
    if (problem) return `accountRegistrations[${i}]: ${problem.message}`;
    const id = (regs[i] as AccountRegistration).accountId;
    if (seen.has(id)) return `accountRegistrations[${i}]: account ${id} is registered twice in one block`;
    seen.add(id);
  }
  for (let i = 0; i < regs.length; i++) {
    const problem = registrationSignatureProblem(regs[i] as AccountRegistration, domain);
    if (problem) return `accountRegistrations[${i}]: ${problem.message}`;
  }
  return null;
}

// ── Hashing and applying ─────────────────────────────────────────────

/** Fixed field order, pipe-delimited; no field can contain a pipe. */
function canonicalBytesFor(reg: AccountRegistration): string {
  return `${reg.accountId}|${reg.publicKey}|${reg.type}|${reg.nonce}#${reg.signature}#${reg.inviteId ?? ''}#${reg.inviteSignature ?? ''}`;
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
 * into the same skip on every node. Deterministic: the network id and genesis
 * hash come from the chain, the difficulty from protocol params and the
 * accounts table at the block's timestamp (pass `powBits` computed once per
 * block, before its first registration is written), joinedDay from the chain's
 * day counter and createdAt from the block timestamp. No wall clock.
 *
 * Returns false (a no-op) when the account already exists, checked before any
 * signature work.
 */
export function applyAccountRegistration(
  db: DatabaseSync,
  reg: AccountRegistration,
  blockTimestampSec: number,
  powBits: number = requiredRegistrationPowBits(db, blockTimestampSec),
  height = 0,
): boolean {
  const shape = accountRegistrationShapeProblem(reg);
  if (shape) throw new ValidationError(`Account registration refused: ${shape}`, 'INVALID_REGISTRATION');
  if (accountStore(db).findById(reg.accountId)) return false;
  const problem = accountRegistrationProblem(reg, chainDomain(db), powBits);
  if (problem) throw new ValidationError(`Account registration refused: ${problem.message}`, problem.code);
  // The invite last: it reads chain state this block may have changed.
  const invite = registrationInviteProblem(db, reg, blockTimestampSec);
  if (invite) throw new ValidationError(`Account registration refused: ${invite.message}`, invite.code);
  const inviterId = getInvite(db, reg.inviteId!)!.inviterId;
  const written = insertRegisteredAccount(accountStore(db), {
    id: reg.accountId,
    publicKey: reg.publicKey,
    type: reg.type,
    joinedDay: cycleStateStore(db).getState().currentDay,
    createdAt: blockTimestampSec,
  });
  if (!written) return false;
  markInviteUsed(db, reg.inviteId!, reg.accountId, blockTimestampSec);
  recordJoin(db, reg.accountId, inviterId, blockTimestampSec, height);
  return true;
}

// ── The local queue ──────────────────────────────────────────────────

/**
 * 'queued': now waiting here (new, or in place of an older one for the same
 * account). 'relayed': a valid fresh registration for an account whose first
 * one is still waiting here; this node keeps its own and passes this one on.
 */
export type SubmitOutcome = 'queued' | 'relayed' | 'already_queued' | 'exists';

/** Who handed this node a registration: its own API, or a peer by node id. */
export type RegistrationSource = 'local' | `peer:${string}`;

/** Why this node let a waiting registration go, for GET /accounts/:id. */
export interface RegistrationDrop {
  reason: 'expired' | 'weak_pow' | 'invalid';
  message: string;
  /** This node's clock, seconds. */
  at: number;
}

const DROP_MESSAGES: Record<RegistrationDrop['reason'], string> = {
  expired: 'No block took this registration within an hour, so this node let it go. Send a fresh one.',
  weak_pow:
    'More people are joining right now, so the network asks for more proof of work than this registration has. Send a fresh one.',
  invalid: 'This registration no longer checks out, so this node let it go. Send a fresh one.',
};

// The last drops per database (a test process opens many), bounded, oldest
// forgotten first. Node-local and in memory: after a restart a dropped
// registration reads as not found, which the wallet also treats as a drop.
const DROP_MEMORY = 4096;
const droppedRegistrations = new WeakMap<DatabaseSync, Map<string, RegistrationDrop>>();

function rememberDrop(db: DatabaseSync, accountId: string, reason: RegistrationDrop['reason'], atSec: number): void {
  let drops = droppedRegistrations.get(db);
  if (!drops) {
    drops = new Map();
    droppedRegistrations.set(db, drops);
  }
  drops.delete(accountId);
  drops.set(accountId, { reason, message: DROP_MESSAGES[reason], at: atSec });
  if (drops.size > DROP_MEMORY) {
    const oldest = drops.keys().next().value;
    if (oldest !== undefined) drops.delete(oldest);
  }
}

/** Why this node dropped the registration it held for `accountId`, or null (never held, or queued again since). */
export function registrationDropFor(db: DatabaseSync, accountId: string): RegistrationDrop | null {
  return droppedRegistrations.get(db)?.get(accountId) ?? null;
}

/** Leading zero bits of a stored registration's proof of work, or null when it cannot be read. */
function storedPowBits(json: string, networkId: string): number | null {
  try {
    const reg = JSON.parse(json) as unknown;
    if (accountRegistrationShapeProblem(reg) !== null) return null;
    const r = reg as AccountRegistration;
    return registrationPowZeroBits(networkId, r.publicKey, r.signature, r.nonce);
  } catch {
    return null;
  }
}

// Signatures that failed, so the same forged registration sent again (by the
// API, or by gossip from a peer that does not dedupe) is refused without a
// second ML-DSA check. Bounded; oldest forgotten first. Keyed by the
// signature's hash and the chain, so it never refuses a valid registration.
const REJECTED_SIGNATURE_MEMORY = 4096;
const rejectedSignatures = new Set<string>();

function rememberRejected(key: string): void {
  rejectedSignatures.add(key);
  if (rejectedSignatures.size > REJECTED_SIGNATURE_MEMORY) {
    const oldest = rejectedSignatures.values().next().value;
    if (oldest !== undefined) rejectedSignatures.delete(oldest);
  }
}

// When this node last passed on a fresh registration for each account it
// holds one for (this node's clock, in memory, per database). Bounded above
// the queue's own size; oldest forgotten first. After a restart the first
// fresh one per account may pass at once, which is still one per account.
const RELAY_MEMORY = MAX_PENDING_ACCOUNT_REGISTRATIONS * 2;
const lastRelayAt = new WeakMap<DatabaseSync, Map<string, number>>();

function relayedRecently(db: DatabaseSync, accountId: string, nowSec: number): boolean {
  const at = lastRelayAt.get(db)?.get(accountId);
  return at !== undefined && nowSec - at < REGISTRATION_RELAY_WINDOW_SEC;
}

function rememberRelay(db: DatabaseSync, accountId: string, nowSec: number): void {
  let m = lastRelayAt.get(db);
  if (!m) {
    m = new Map();
    lastRelayAt.set(db, m);
  }
  m.delete(accountId);
  m.set(accountId, nowSec);
  if (m.size > RELAY_MEMORY) {
    const oldest = m.keys().next().value;
    if (oldest !== undefined) m.delete(oldest);
  }
}

/**
 * Accept a registration from the API or from gossip: validate it and queue it
 * for the next block this node proposes. Never writes an account row.
 *
 * Cheapest checks first: shape, already an account ('exists'), already queued,
 * room in the queue for this source, the id and proof of work, and only then
 * the signature. Throws a ValidationError for a bad registration and an
 * UnavailableError when the queue (or this peer's share of it) is full.
 *
 * Already queued: the same registration again is 'already_queued'. One that
 * differs (a fresh one the wallet made because the first sat too long) is
 * checked in full, then takes the old one's place when it came from this
 * node's own API (the hour starts again, and it is the one sent from now on),
 * or is passed on ('relayed') when it came by gossip, so it reaches nodes that
 * never got the first. Gossip passes on at most one such registration per
 * account per REGISTRATION_RELAY_WINDOW_SEC, and only once ours has waited
 * that long; any other is 'already_queued', decided before any proof-of-work
 * or signature check. A waiting one that expired or no longer meets the
 * difficulty is always replaced (a peer's replacement counts against that
 * peer's share, checked first).
 */
export function submitAccountRegistration(
  db: DatabaseSync,
  reg: unknown,
  source: RegistrationSource = 'local',
  nowSec: number = Math.floor(Date.now() / 1000),
): SubmitOutcome {
  const shape = accountRegistrationShapeProblem(reg);
  if (shape) throw new ValidationError(shape, 'INVALID_REGISTRATION');
  const r = reg as AccountRegistration;
  if (accountStore(db).findById(r.accountId)) return 'exists';
  const domain = chainDomain(db);
  const powBits = requiredRegistrationPowBits(db, nowSec);
  const held = db
    .prepare(
      'SELECT id, registration_json, created_at, source FROM pending_account_registrations WHERE account_id = ?',
    )
    .get(r.accountId) as { id: number; registration_json: string; created_at: number; source: string } | undefined;
  let heldStillGood = false;
  if (held) {
    const heldBits = storedPowBits(held.registration_json, domain.networkId);
    heldStillGood =
      heldBits !== null && heldBits >= powBits && nowSec - Number(held.created_at) < ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC;
    let sameOne = false;
    try {
      sameOne = (JSON.parse(held.registration_json) as { signature?: unknown }).signature === r.signature;
    } catch {
      sameOne = false;
    }
    if (heldStillGood && sameOne) return 'already_queued';
    if (source !== 'local') {
      if (heldStillGood) {
        // A different, fresh one from gossip while ours still counts. Passed
        // on at most once per account per REGISTRATION_RELAY_WINDOW_SEC, and
        // only once ours has waited that long (the wallet makes a fresh one
        // after a minute), decided here before any proof-of-work or
        // signature work. Before, every one was checked in full and relayed
        // network-wide with no cap: an attacker queued an account once, then
        // streamed new valid registrations for it (their own key, so they can
        // sign as many as they like), and every node paid an ML-DSA check
        // for each and passed it on. We hold one already, so nothing is lost.
        if (nowSec - Number(held.created_at) < REGISTRATION_RELAY_WINDOW_SEC || relayedRecently(db, r.accountId, nowSec)) {
          return 'already_queued';
        }
      } else if (held.source !== 'local' && held.source !== source) {
        // Replacing a stale one moves the entry into this peer's share, so the
        // share is checked first, as for a new entry.
        if (countPendingFromSource(db, source) >= MAX_PENDING_REGISTRATIONS_PER_PEER) {
          throw new UnavailableError(`this peer already has ${MAX_PENDING_REGISTRATIONS_PER_PEER} registrations waiting here`, 'REGISTRATION_QUEUE_FULL');
        }
      }
    }
  } else {
    const queued = countPendingAccountRegistrations(db);
    if (queued >= MAX_PENDING_ACCOUNT_REGISTRATIONS) {
      throw new UnavailableError(
        'This node has too many new accounts waiting for a block. Try again in a few minutes.',
        'REGISTRATION_QUEUE_FULL',
      );
    }
    if (source !== 'local') {
      if (queued >= PEER_REGISTRATION_QUEUE_LIMIT) {
        throw new UnavailableError('registration queue is nearly full; keeping the rest for this node\'s own users', 'REGISTRATION_QUEUE_FULL');
      }
      if (countPendingFromSource(db, source) >= MAX_PENDING_REGISTRATIONS_PER_PEER) {
        throw new UnavailableError(`this peer already has ${MAX_PENDING_REGISTRATIONS_PER_PEER} registrations waiting here`, 'REGISTRATION_QUEUE_FULL');
      }
    }
  }
  const work = registrationWorkProblem(r, domain.networkId, powBits);
  if (work) throw new ValidationError(work.message, work.code);
  const rejectKey = `${domain.networkId}\n${domain.genesisHash}\n${registrationSignatureHash(r.signature)}\n${r.accountId}\n${r.type}`;
  if (rejectedSignatures.has(rejectKey)) {
    throw new ValidationError('this registration was already refused: its signature does not verify', 'INVALID_SIGNATURE');
  }
  const bad = registrationSignatureProblem(r, domain);
  if (bad) {
    rememberRejected(rejectKey);
    throw new ValidationError(bad.message, bad.code);
  }
  const invite = registrationInviteProblem(db, r, nowSec);
  if (invite) throw new ValidationError(invite.message, invite.code);
  if (held) {
    // A gossiped fresh one while ours still stands: pass it on, keep ours (so
    // two good registrations for one account never take turns replacing each
    // other across the network).
    if (heldStillGood && source !== 'local') {
      rememberRelay(db, r.accountId, nowSec);
      return 'relayed';
    }
    db.prepare(
      `UPDATE pending_account_registrations
          SET registration_json = ?, created_at = ?, source = ?, pow_bits = ?, gossiped_at = ?
        WHERE id = ?`,
    ).run(
      JSON.stringify(r),
      nowSec,
      held.source === 'local' ? 'local' : source,
      registrationPowZeroBits(domain.networkId, r.publicKey, r.signature, r.nonce),
      nowSec,
      held.id,
    );
    droppedRegistrations.get(db)?.delete(r.accountId);
    return 'queued';
  }
  queueAccountRegistration(db, r, source, nowSec);
  return 'queued';
}

/**
 * Put a registration in the queue as is. Callers validate first
 * (submitAccountRegistration); drainAccountRegistrations re-checks anyway. A
 * second registration for an account already queued is ignored.
 */
export function queueAccountRegistration(
  db: DatabaseSync,
  reg: AccountRegistration,
  source: RegistrationSource = 'local',
  nowSec: number = Math.floor(Date.now() / 1000),
): void {
  const bits = storedPowBits(JSON.stringify(reg), chainDomain(db).networkId);
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO pending_account_registrations
         (account_id, registration_json, created_at, source, pow_bits, gossiped_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(reg.accountId, JSON.stringify(reg), nowSec, source, bits, nowSec);
  if (Number(result.changes) > 0) droppedRegistrations.get(db)?.delete(reg.accountId);
}

/**
 * The periodic re-check every node runs on its own queue (the node runner,
 * once a minute). Only a proposer drains its queue, so without this an entry
 * on a node that never proposes, or one every proposer missed, would wait
 * forever. In order:
 *   1. entries whose account now exists (landed through another node's
 *      block, or learned by sync) go, with nothing to report;
 *   2. entries older than ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC go
 *      ('expired');
 *   3. entries that cannot be read go ('invalid');
 *   4. entries whose proof of work is below the difficulty in force at
 *      `nowSec` go ('weak_pow');
 *   5. up to `resendLimit` survivors quiet for REGISTRATION_REGOSSIP_EVERY_SEC
 *      or more (this node's own users' first, then the longest quiet) are
 *      returned for the caller to send to peers again.
 * Every drop is remembered (registrationDropFor) so GET /accounts/:id can tell
 * the waiting wallet to send a fresh registration. This node's clock and
 * queue only: nothing here touches chain state.
 */
export function maintainAccountRegistrationQueue(
  db: DatabaseSync,
  nowSec: number = Math.floor(Date.now() / 1000),
  resendLimit: number = REGISTRATION_REGOSSIP_PER_CHECK,
): { dropped: number; resend: AccountRegistration[] } {
  db.prepare('DELETE FROM pending_account_registrations WHERE account_id IN (SELECT id FROM accounts)').run();
  let dropped = 0;
  const dropRows = (rows: Array<{ id: number; account_id: string }>, reason: RegistrationDrop['reason']): void => {
    const del = db.prepare('DELETE FROM pending_account_registrations WHERE id = ?');
    for (const row of rows) {
      del.run(row.id);
      rememberDrop(db, row.account_id, reason, nowSec);
      dropped++;
    }
  };
  dropRows(
    db
      .prepare('SELECT id, account_id FROM pending_account_registrations WHERE created_at <= ?')
      .all(nowSec - ACCOUNT_REGISTRATION_QUEUE_LIFETIME_SEC) as Array<{ id: number; account_id: string }>,
    'expired',
  );
  const networkId = chainDomain(db).networkId;
  const unread = db
    .prepare('SELECT id, account_id, registration_json FROM pending_account_registrations WHERE pow_bits IS NULL')
    .all() as Array<{ id: number; account_id: string; registration_json: string }>;
  const setBits = db.prepare('UPDATE pending_account_registrations SET pow_bits = ? WHERE id = ?');
  const bad: Array<{ id: number; account_id: string }> = [];
  for (const row of unread) {
    const bits = storedPowBits(row.registration_json, networkId);
    if (bits === null) bad.push(row);
    else setBits.run(bits, row.id);
  }
  dropRows(bad, 'invalid');
  dropRows(
    db
      .prepare('SELECT id, account_id FROM pending_account_registrations WHERE pow_bits < ?')
      .all(requiredRegistrationPowBits(db, nowSec)) as Array<{ id: number; account_id: string }>,
    'weak_pow',
  );
  const quiet = db
    .prepare(
      `SELECT id, registration_json FROM pending_account_registrations
        WHERE COALESCE(gossiped_at, 0) <= ?
        ORDER BY CASE WHEN source = 'local' THEN 0 ELSE 1 END, COALESCE(gossiped_at, 0), id
        LIMIT ?`,
    )
    .all(nowSec - REGISTRATION_REGOSSIP_EVERY_SEC, Math.max(0, resendLimit)) as Array<{
    id: number;
    registration_json: string;
  }>;
  const mark = db.prepare('UPDATE pending_account_registrations SET gossiped_at = ? WHERE id = ?');
  const resend: AccountRegistration[] = [];
  for (const row of quiet) {
    mark.run(nowSec, row.id);
    resend.push(JSON.parse(row.registration_json) as AccountRegistration);
  }
  return { dropped, resend };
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

function countPendingFromSource(db: DatabaseSync, source: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM pending_account_registrations WHERE source = ?')
    .get(source) as { n: number };
  return Number(row.n);
}

/**
 * Registrations for the next block this node proposes, at most `limit` (the
 * per-block cap by default): this node's own users' first, oldest first, then
 * one from each peer in turn (each peer's oldest, then each peer's second, and
 * so on), so one peer flooding the queue cannot crowd out the others.
 *
 * Re-checks every entry, cheapest first, and deletes the ones that can no
 * longer go in a block: accounts that already exist (registered through another
 * node's block, or learned by sync; checked before any signature work), and
 * entries that no longer pass (a malformed row, or a proof of work below the
 * difficulty in force at `nowSec`, which a busy hour raises; the wallet sends a
 * fresh registration when its pending one disappears, and GET /accounts/:id
 * says why). Without this one bad row would make every block this node
 * proposes invalid, forever.
 *
 * The proposer passes the timestamp of the block it is building as `nowSec`
 * (December 2026), so it asks exactly the difficulty validators will ask of
 * that block. Before, it used its own clock at the moment of draining.
 */
export function drainAccountRegistrations(
  db: DatabaseSync,
  limit: number = maxRegistrationsPerBlock(db),
  nowSec: number = Math.floor(Date.now() / 1000),
): AccountRegistration[] {
  const domain = chainDomain(db);
  const bits = requiredRegistrationPowBits(db, nowSec);
  const store = accountStore(db);
  const picked: AccountRegistration[] = [];
  const pickedIds: number[] = [];
  const drop = db.prepare('DELETE FROM pending_account_registrations WHERE id = ?');
  const page = db.prepare(
    `SELECT id, account_id, registration_json FROM (
       SELECT id, account_id, registration_json,
              CASE WHEN source = 'local' THEN 0 ELSE 1 END AS grp,
              ROW_NUMBER() OVER (PARTITION BY source ORDER BY id) AS rk
         FROM pending_account_registrations
        WHERE id NOT IN (SELECT value FROM json_each(?))
     )
     ORDER BY grp ASC, rk ASC, id ASC
     LIMIT ?`,
  );
  while (picked.length < limit) {
    const rows = page.all(JSON.stringify(pickedIds), limit - picked.length) as Array<{
      id: number;
      account_id: string;
      registration_json: string;
    }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      let reg: unknown;
      try {
        reg = JSON.parse(row.registration_json);
      } catch {
        reg = null;
      }
      const shapeOk = accountRegistrationShapeProblem(reg) === null;
      const landed = shapeOk && Boolean(store.findById((reg as AccountRegistration).accountId));
      const problem = shapeOk && !landed ? accountRegistrationProblem(reg, domain, bits) : null;
      if (shapeOk && !landed && problem === null) {
        picked.push(reg as AccountRegistration);
        pickedIds.push(row.id);
      } else {
        drop.run(row.id);
        // Tell a waiting wallet why (an account that landed needs no note).
        if (!landed) {
          rememberDrop(db, row.account_id, problem?.code === 'INVALID_POW' ? 'weak_pow' : 'invalid', nowSec);
        }
      }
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
