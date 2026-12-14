// The messages that put a computer on and off duty, and the block lane that
// carries them (Block.validatorChanges). What they mean, and who votes as a
// result, is in seats.ts.
//
//   enroll   Ties a computer (its node key and its VRF key) to an account.
//            Three signatures: the account's (ML-DSA), the computer's (its node
//            key) and a proof made with the VRF key. With the first two, nobody
//            can enroll somebody else's computer for themselves, or put their
//            own computer on somebody else's account. With the third, nobody can
//            take a VRF key they saw on chain and block its owner's enrollment.
//   on, off  "I am running and caught up" and "I am shutting down", signed by
//            the computer alone, so that it can come and go without anyone
//            typing a thing. They can change nothing but this one computer's
//            own duty.
//
// Replays. An enrollment carries a timestamp and has to be newer than the last
// one applied for the account (signed-op-sequence.ts). on and off carry a
// counter, which has to grow, and the number and hash of a recent block
// (DUTY_ANCHOR_MAX_AGE_BLOCKS), so they need no clock: a laptop whose time is
// wrong still gets on duty, and a message from last week is worthless.
//
// All signatures cover the chain they are for (chainOpSigningString: network id
// and genesis hash).
//
// A message that cannot apply is skipped, the same way on every node, and never
// stops a block.

import { DatabaseSync } from 'node:sqlite';
import { sign, verify, sha256 } from '../crypto.js';
import { UNSET_CHAIN_DOMAIN, chainOpSigningBytes, chainOpSigningString, type ChainDomain } from '../chain-domain.js';
import { signNodeMessage, verifyNodeMessage } from '../../network/node-identity.js';
import { canonicalHexToBytes } from '../hex.js';
import { getAccount } from '../account.js';
import { ECVRF_PROOF_BYTES, ecvrfProve, ecvrfVerify, vrfPublicKeyProblem } from './ecvrf.js';
import { signedOpSequenceProblem, recordSignedOp } from './signed-op-sequence.js';
import { runTransaction } from '../../db/connection.js';
import { getMinerByAccount } from '../../mining/registration.js';
import { blockStore } from '../block.js';
import {
  DUTY_ANCHOR_MAX_AGE_BLOCKS,
  DUTY_COOLDOWN_BLOCKS,
  PRESENT_WINDOW_BLOCKS,
  dutyProblem,
  getSeat,
  maxVoters,
  seatsOnDuty,
} from './seats.js';

export type ValidatorChange = ValidatorChangeEnroll | ValidatorChangeDuty;

/** A computer's own agreement to be enrolled for an account (signSeatConsent). */
export interface SeatConsent {
  /** Hex Ed25519 key the node signs with on the network (32 bytes / 64 chars). */
  nodePublicKey: string;
  /** Hex VRF key it proves its blocks with. */
  vrfPublicKey: string;
  /** Unix seconds. The account signs the same one. */
  timestamp: number;
  /** Ed25519 signature by the node key. */
  nodeSignature: string;
  /** ECVRF proof by the VRF key. */
  vrfProof: string;
}

export interface ValidatorChangeEnroll extends SeatConsent {
  type: 'enroll';
  /** The person the computer belongs to. */
  accountId: string;
  /** ML-DSA-65 signature by the account. */
  signature: string;
}

export interface ValidatorChangeDuty {
  type: 'on' | 'off';
  /** The account the computer is enrolled for. */
  accountId: string;
  /** The computer's node key; it signs this. */
  nodePublicKey: string;
  /** Grows with every message of this computer. */
  seq: number;
  /** A recent block, by number and hash. */
  height: number;
  blockHash: string;
  /** Ed25519 signature by the node key. */
  signature: string;
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const ACCOUNT_ID_RE = /^[0-9a-f]{40}$/;
const ENROLL_FIELDS = ['type', 'accountId', 'nodePublicKey', 'vrfPublicKey', 'timestamp', 'nodeSignature', 'vrfProof', 'signature'];
const DUTY_FIELDS = ['type', 'accountId', 'nodePublicKey', 'seq', 'height', 'blockHash', 'signature'];

/**
 * A message's own canonical text: the same string for the same message however
 * its JSON was ordered. Signatures cover it behind the chain prefix.
 */
function canonicalBytesFor(change: ValidatorChange): string {
  if (change.type === 'enroll') {
    return ['seat-enroll', change.accountId, change.nodePublicKey, change.vrfPublicKey, change.timestamp].join('|');
  }
  return [`seat-${change.type}`, change.accountId, change.nodePublicKey, change.seq, change.height, change.blockHash].join('|');
}

/** What the computer signs when it agrees to be enrolled. Never equal to what the account signs. */
function consentText(domain: ChainDomain, accountId: string, c: Omit<SeatConsent, 'nodeSignature' | 'vrfProof'>): string {
  return chainOpSigningString(domain, ['seat-consent', accountId, c.nodePublicKey, c.vrfPublicKey, c.timestamp].join('|'));
}

/** This computer's agreement to be enrolled for `accountId`. */
export function signSeatConsent(input: {
  accountId: string;
  node: { publicKey: string; secretKey: string };
  vrf: { publicKey: string; secretKey: string };
  timestamp: number;
  domain?: ChainDomain;
}): SeatConsent {
  const base = { nodePublicKey: input.node.publicKey, vrfPublicKey: input.vrf.publicKey, timestamp: input.timestamp };
  const text = consentText(input.domain ?? UNSET_CHAIN_DOMAIN, input.accountId, base);
  const vrfSecret = canonicalHexToBytes(input.vrf.secretKey, 32);
  if (!vrfSecret) throw new Error('VRF secret key must be 32 bytes of lower-case hex');
  return {
    ...base,
    nodeSignature: signNodeMessage(input.node.secretKey, text),
    vrfProof: Buffer.from(ecvrfProve(vrfSecret, new TextEncoder().encode(text))).toString('hex'),
  };
}

/** Enroll a computer that agreed to it: the account's side. */
export function signValidatorEnroll(input: {
  accountId: string;
  accountPrivateKey: string;
  consent: SeatConsent;
  domain?: ChainDomain;
}): ValidatorChangeEnroll {
  const unsigned: ValidatorChangeEnroll = { type: 'enroll', accountId: input.accountId, ...input.consent, signature: '' };
  const bytes = chainOpSigningBytes(input.domain ?? UNSET_CHAIN_DOMAIN, canonicalBytesFor(unsigned));
  return { ...unsigned, signature: sign(bytes, input.accountPrivateKey) };
}

/** An on or off message of this computer. */
export function signDuty(
  input: Omit<ValidatorChangeDuty, 'signature'> & { nodeSecretKey: string; domain?: ChainDomain },
): ValidatorChangeDuty {
  const { nodeSecretKey, domain, ...fields } = input;
  const unsigned: ValidatorChangeDuty = { ...fields, signature: '' };
  return { ...unsigned, signature: signNodeMessage(nodeSecretKey, chainOpSigningString(domain ?? UNSET_CHAIN_DOMAIN, canonicalBytesFor(unsigned))) };
}

/** Why this is not a well-formed message, or null. Looks at nothing but the message. */
export function validatorChangeShapeProblem(change: unknown): string | null {
  if (change === null || typeof change !== 'object' || Array.isArray(change)) return 'not an object';
  const c = change as Record<string, unknown>;
  if (c.type !== 'enroll' && c.type !== 'on' && c.type !== 'off') return 'unknown type';
  // No extra fields: they would be stored with the block and covered by nothing.
  const allowed = c.type === 'enroll' ? ENROLL_FIELDS : DUTY_FIELDS;
  for (const k of Object.keys(c)) if (!allowed.includes(k)) return `unexpected field ${JSON.stringify(k.slice(0, 40))}`;
  if (typeof c.accountId !== 'string' || !ACCOUNT_ID_RE.test(c.accountId)) return 'accountId must be 40 lower-case hex characters';
  if (canonicalHexToBytes(c.nodePublicKey, 32) === null) return 'nodePublicKey must be 64 lower-case hex characters';
  if (typeof c.signature !== 'string' || c.signature.length > 8000) return 'signature must be a string';
  if (c.type === 'enroll') {
    if (!Number.isSafeInteger(c.timestamp) || (c.timestamp as number) < 0) return 'timestamp must be a whole number of seconds';
    const vrf = vrfPublicKeyProblem(c.vrfPublicKey);
    if (vrf) return vrf;
    if (canonicalHexToBytes(c.nodeSignature, 64) === null) return 'nodeSignature must be 128 lower-case hex characters';
    if (canonicalHexToBytes(c.vrfProof, ECVRF_PROOF_BYTES) === null) return `vrfProof must be ${ECVRF_PROOF_BYTES} bytes of lower-case hex`;
    return null;
  }
  if (!Number.isSafeInteger(c.seq) || (c.seq as number) < 1) return 'seq must be a positive whole number';
  if (!Number.isSafeInteger(c.height) || (c.height as number) < 0) return 'height must be a block number';
  if (typeof c.blockHash !== 'string' || !HEX64_RE.test(c.blockHash)) return 'blockHash must be 64 lower-case hex characters';
  return null;
}

/**
 * Check a message's shape and every signature on it, on the chain named by
 * `domain` (chainDomain(db)). Pure: `accountPublicKey` is the account's key
 * (only an enrollment uses it). That a computer is the one enrolled for the
 * account is chain state, checked when the message applies. Never throws.
 */
export function verifyValidatorChange(change: ValidatorChange, accountPublicKey: string, domain: ChainDomain): boolean {
  try {
    if (validatorChangeShapeProblem(change) !== null) return false;
    const text = canonicalBytesFor(change);
    if (change.type !== 'enroll') {
      return verifyNodeMessage(change.nodePublicKey, chainOpSigningString(domain, text), change.signature);
    }
    const consent = consentText(domain, change.accountId, change);
    return (
      verifyNodeMessage(change.nodePublicKey, consent, change.nodeSignature) &&
      ecvrfVerify(
        canonicalHexToBytes(change.vrfPublicKey, 32)!,
        new TextEncoder().encode(consent),
        canonicalHexToBytes(change.vrfProof, ECVRF_PROOF_BYTES)!,
      ) !== null &&
      verify(chainOpSigningBytes(domain, text), change.signature, accountPublicKey)
    );
  } catch {
    return false;
  }
}

/** Everything a message says, its signatures included, as the block hash covers it. */
function digestPart(c: ValidatorChange): string {
  const own = c.type === 'enroll' ? `#${c.nodeSignature}#${c.vrfProof}` : '';
  return `${canonicalBytesFor(c)}${own}#${c.signature}`;
}

/**
 * Digest of a block's validator changes, folded into the block hash: each one's
 * content and signatures, in the order the block ships them, which is the order
 * they apply in. (Leaving out either would let a proposer send different nodes
 * different changes under one block hash.)
 */
export function computeValidatorChangesHash(changes: ValidatorChange[]): string {
  if (changes.length === 0) return sha256('no-changes');
  return sha256(changes.map(digestPart).join('|'));
}

// ─── Applying ─────────────────────────────────────────────────────────────

function nextHeight(db: DatabaseSync): number {
  return (blockStore(db).findLatest()?.number ?? 0) + 1;
}

/** The seats of other accounts that hold one of these keys. */
function otherHolders(db: DatabaseSync, change: ValidatorChangeEnroll): Array<{ account_id: string; is_active: number }> {
  return db
    .prepare('SELECT account_id, is_active FROM validators WHERE account_id <> ? AND (node_public_key = ? OR vrf_public_key = ?)')
    .all(change.accountId, change.nodePublicKey, change.vrfPublicKey) as Array<{ account_id: string; is_active: number }>;
}

/** Why this account cannot enroll a computer it has not enrolled yet, whichever it is, or null. */
export function accountEnrollProblem(db: DatabaseSync, accountId: string): string | null {
  const account = getAccount(db, accountId);
  if (!account) return `Account not found: ${accountId}`;
  if (!account.isActive) return 'This account is closed';
  if (account.type !== 'individual') return "Only a person's account can enroll a computer";
  // A miner's computer keeps the record, and an enrollment takes room in a block
  // for good: accounts are cheap to make, becoming a miner is not.
  if (!getMinerByAccount(db, accountId)?.isActive) return 'This account is not a miner yet: register as a miner first';
  // A voter's keys cannot change under it: the network would wait for a
  // signature the old computer makes and the chain no longer knows.
  if (getSeat(db, accountId)?.voting) {
    const others = seatsOnDuty(db).some((s) => s.accountId !== accountId);
    return (
      'Another computer of this account is keeping the record right now. ' +
      (others
        ? 'Shut that one down first; then this one can take its place'
        : "It is the only one that does. Somebody else's computer has to be on first; then shut that one down, and this one can take its place")
    );
  }
  return null;
}

function enrollProblem(db: DatabaseSync, change: ValidatorChangeEnroll, nowSec: number): string | null {
  const replay = signedOpSequenceProblem(db, 'validator', change.accountId, change.timestamp, nowSec);
  if (replay) return replay;
  const seat = getSeat(db, change.accountId);
  if (seat && seat.nodePublicKey === change.nodePublicKey && seat.vrfPublicKey === change.vrfPublicKey) {
    return 'This computer is already enrolled for this account';
  }
  const problem = accountEnrollProblem(db, change.accountId);
  if (problem) return problem;
  if (otherHolders(db, change).some((o) => o.is_active === 1)) {
    return 'This computer is keeping the record for another account right now. It has to go off duty for that one first';
  }
  return null;
}

function dutyChangeProblem(db: DatabaseSync, change: ValidatorChangeDuty, height: number): string | null {
  const seat = getSeat(db, change.accountId);
  if (!seat) return 'No computer is enrolled for this account';
  if (seat.nodePublicKey !== change.nodePublicKey) return 'Another computer is enrolled for this account';
  if (change.seq <= seat.dutySeq) return 'A newer message of this computer was already applied';
  if (change.height >= height || height - change.height > DUTY_ANCHOR_MAX_AGE_BLOCKS) {
    return `It names block ${change.height}, which is not one of the last ${DUTY_ANCHOR_MAX_AGE_BLOCKS}`;
  }
  if (blockStore(db).findByNumber(change.height)?.hash !== change.blockHash) return `Block ${change.height} has another hash`;

  const onDuty = seat.voting || seat.readyHeight !== null;
  if (change.type === 'off') {
    if (!onDuty) return 'This computer is off duty already';
    return seat.leaving ? 'This computer has already asked to go off' : null;
  }
  const unfit = dutyProblem(db, change.accountId, height);
  if (unfit) return unfit;
  if (seat.voting) return seat.leaving ? null : 'This computer is voting already';
  if (onDuty) {
    // A check-in. One every other block is all it ever takes (seat-duty.ts checkInDue).
    return height - seat.readyHeight! < PRESENT_WINDOW_BLOCKS - 1 ? 'This computer has checked in just now' : null;
  }
  if (seat.offHeight > 0 && height - seat.offHeight < DUTY_COOLDOWN_BLOCKS) {
    return `This computer went off duty at block ${seat.offHeight}; it can come back from block ${seat.offHeight + DUTY_COOLDOWN_BLOCKS}`;
  }
  const voting = (db.prepare('SELECT COUNT(*) AS c FROM validators WHERE is_active = 1').get() as { c: number }).c;
  if (voting >= maxVoters(db)) return `All ${voting} places are taken; this computer can come on duty when one is free`;
  return null;
}

/**
 * Can this message apply to the chain as it stands? The reason it cannot, or
 * null. Apply skips with it; the API and the gossip gate refuse with it.
 */
export function validateValidatorChangeApplicable(
  db: DatabaseSync,
  change: ValidatorChange,
  /** The block's timestamp at apply; this computer's clock when asked beforehand. */
  nowSec: number = Math.floor(Date.now() / 1000),
  /** The block's height at apply; left out when asked beforehand (then: the next block). */
  blockHeight?: number,
): string | null {
  const shape = validatorChangeShapeProblem(change);
  if (shape) return shape;
  return change.type === 'enroll' ? enrollProblem(db, change, nowSec) : dutyChangeProblem(db, change, blockHeight ?? nextHeight(db));
}

/**
 * Apply one message from a committed block, or skip it. Signatures were checked
 * before anyone voted on the block (block-validator.ts). Returns whether it
 * applied. Who votes next is decided once, after all of the block's operations
 * (seats.ts settleSeats).
 */
export function applyValidatorChange(
  db: DatabaseSync,
  change: ValidatorChange,
  blockTimestampSec: number,
  blockHeight: number = nextHeight(db),
): boolean {
  if (validateValidatorChangeApplicable(db, change, blockTimestampSec, blockHeight) !== null) return false;
  runTransaction(db, () => {
    if (change.type === 'enroll') {
      const before = getSeat(db, change.accountId);
      // The computer agreed (nodeSignature), so it is this account's now: a seat
      // another account had on it ends.
      for (const o of otherHolders(db, change)) db.prepare('DELETE FROM validators WHERE account_id = ?').run(o.account_id);
      db.prepare(
        `INSERT INTO validators (account_id, node_public_key, vrf_public_key, is_active, registered_at) VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(account_id) DO UPDATE SET node_public_key = excluded.node_public_key, vrf_public_key = excluded.vrf_public_key,
           registered_at = excluded.registered_at, ready_height = NULL, present_since = NULL, leaving = 0`,
      ).run(change.accountId, change.nodePublicKey, change.vrfPublicKey, blockTimestampSec);
      // Standing by with the old computer: that ends here.
      if (before && before.readyHeight !== null) {
        db.prepare('UPDATE validators SET off_height = ? WHERE account_id = ?').run(blockHeight, change.accountId);
      }
      // Another computer counts its own messages, from the start.
      if (before && before.nodePublicKey !== change.nodePublicKey) {
        db.prepare('UPDATE validators SET duty_seq = 0 WHERE account_id = ?').run(change.accountId);
      }
      recordSignedOp(db, 'validator', change.accountId, change.timestamp);
      return;
    }
    const seat = getSeat(db, change.accountId)!;
    db.prepare('UPDATE validators SET duty_seq = ? WHERE account_id = ?').run(change.seq, change.accountId);
    if (change.type === 'off') {
      if (seat.voting) db.prepare('UPDATE validators SET leaving = 1 WHERE account_id = ?').run(change.accountId);
      else {
        db.prepare('UPDATE validators SET ready_height = NULL, present_since = NULL, off_height = ? WHERE account_id = ?').run(
          blockHeight,
          change.accountId,
        );
      }
    } else if (seat.voting) {
      db.prepare('UPDATE validators SET leaving = 0 WHERE account_id = ?').run(change.accountId);
    } else {
      db.prepare('UPDATE validators SET ready_height = ?, present_since = COALESCE(present_since, ?) WHERE account_id = ?').run(
        blockHeight,
        blockHeight,
        change.accountId,
      );
    }
  });
  return true;
}

// ─── This node's queue ────────────────────────────────────────────────────
//
// Messages waiting for a block. Every node holds the ones it heard (they are
// gossiped), so whichever one proposes next can carry them. Not chain state.

/** Most messages one block may carry. */
export const MAX_VALIDATOR_CHANGES_PER_BLOCK = 100;
/**
 * Most enrollments among them. They are 7 KB each, and can wait. A block with
 * more is refused (network/block-validator.ts).
 */
export const MAX_ENROLLMENTS_PER_BLOCK = 10;

/** Most messages waiting at one node. Past it only ones from this node itself are taken. */
export const MAX_PENDING_VALIDATOR_CHANGES = 2_000;
/** Most of them from one peer. */
const MAX_PENDING_PER_SOURCE = 500;

interface PendingRow {
  id: number;
  change_json: string;
}

function parseRow(row: PendingRow): ValidatorChange | null {
  try {
    const c = JSON.parse(row.change_json) as ValidatorChange;
    return validatorChangeShapeProblem(c) === null ? c : null;
  } catch {
    return null;
  }
}

/** Is `a` a newer message of the same kind than `b`, from the same account? */
function supersedes(a: ValidatorChange, b: ValidatorChange): boolean {
  if (a.type === 'enroll') return b.type === 'enroll' && a.timestamp > b.timestamp;
  return b.type !== 'enroll' && a.nodePublicKey === b.nodePublicKey && a.seq > b.seq;
}

/**
 * Take a signed message into the queue. The caller has verified it. One
 * enrollment waits per account, and one on/off message per computer: a newer one replaces the
 * older, and an older or repeated one is refused. Returns false when refused,
 * which also tells the gossip layer not to pass it on.
 */
export function enqueueValidatorChange(db: DatabaseSync, change: ValidatorChange, source = 'local'): boolean {
  const rows = db
    .prepare('SELECT id, change_json FROM pending_validator_changes WHERE account_id = ?')
    .all(change.accountId) as unknown as PendingRow[];
  const replaced: number[] = [];
  for (const row of rows) {
    const queued = parseRow(row);
    if (queued === null || supersedes(change, queued)) replaced.push(row.id);
    else if (canonicalBytesFor(queued) === canonicalBytesFor(change) || supersedes(queued, change)) return false;
    // Two enrollments with one timestamp, or two messages with one seq: the first stands.
    else if (queued.type === 'enroll' ? change.type === 'enroll' : change.type !== 'enroll' && queued.nodePublicKey === change.nodePublicKey) return false;
  }
  if (source !== 'local' && replaced.length === 0) {
    const count = (where: string, ...args: string[]) =>
      (db.prepare(`SELECT COUNT(*) AS c FROM pending_validator_changes ${where}`).get(...args) as { c: number }).c;
    if (count('') >= MAX_PENDING_VALIDATOR_CHANGES || count('WHERE source = ?', source) >= MAX_PENDING_PER_SOURCE) return false;
  }
  for (const id of replaced) db.prepare('DELETE FROM pending_validator_changes WHERE id = ?').run(id);
  db.prepare('INSERT INTO pending_validator_changes (account_id, change_json, created_at, source) VALUES (?, ?, ?, ?)').run(
    change.accountId,
    JSON.stringify(change),
    Math.floor(Date.now() / 1000),
    source,
  );
  return true;
}

/** The highest number an on/off message of this computer waiting here carries, or 0. */
export function queuedDutySeq(db: DatabaseSync, seat: { accountId: string; nodePublicKey: string }): number {
  const rows = db
    .prepare('SELECT id, change_json FROM pending_validator_changes WHERE account_id = ?')
    .all(seat.accountId) as unknown as PendingRow[];
  return Math.max(
    0,
    ...rows.map(parseRow).map((c) => (c && c.type !== 'enroll' && c.nodePublicKey === seat.nodePublicKey ? c.seq : 0)),
  );
}

/**
 * The messages a block built now would carry: the ones that apply to the chain
 * as it stands. Whoever is leaving first, then whoever is coming, then a few
 * enrollments, so that no flood of those keeps a computer from handing over; of
 * each kind this node's own first, then in the order they came. Ones that no
 * longer can (applied already, too old, replaced) are dropped from the queue.
 */
export function drainValidatorChanges(db: DatabaseSync, limit: number = MAX_VALIDATOR_CHANGES_PER_BLOCK): ValidatorChange[] {
  const rows = db
    .prepare("SELECT id, change_json FROM pending_validator_changes ORDER BY source <> 'local', created_at, id")
    .all() as unknown as PendingRow[];
  if (rows.length === 0) return [];
  const height = nextHeight(db);
  const now = Math.floor(Date.now() / 1000);
  const out: ValidatorChange[] = [];
  const drop = db.prepare('DELETE FROM pending_validator_changes WHERE id = ?');
  const rank = { off: 0, on: 1, enroll: 2 };
  const parsed = rows.map((row) => ({ row, change: parseRow(row) }));
  parsed.sort((a, b) => (a.change ? rank[a.change.type] : -1) - (b.change ? rank[b.change.type] : -1));
  let enrollments = 0;
  for (const { row, change } of parsed) {
    if (out.length >= limit) break;
    if (!change || validateValidatorChangeApplicable(db, change, now, height) !== null) {
      if (!change || isSpent(db, change, height)) drop.run(row.id);
      continue;
    }
    if (change.type === 'enroll' && ++enrollments > MAX_ENROLLMENTS_PER_BLOCK) break;
    out.push(change);
  }
  return out;
}

/** Can this message never apply any more (as opposed to: not in this block)? */
function isSpent(db: DatabaseSync, change: ValidatorChange, height: number): boolean {
  if (change.type === 'enroll') {
    return enrollProblem(db, change, Math.floor(Date.now() / 1000)) !== null;
  }
  const seat = getSeat(db, change.accountId);
  if (height - change.height > DUTY_ANCHOR_MAX_AGE_BLOCKS) return true;
  return seat !== null && seat.nodePublicKey === change.nodePublicKey && change.seq <= seat.dutySeq;
}

/**
 * Is a computer that keeps the record waiting to be let go, so that the next
 * block should not wait out the usual pause? Whoever closes a laptop should not
 * have to wait for it. Three moments: a voter's off message is waiting, or a
 * voter wants to leave and the one that can take over has just checked in, or
 * the newest block let somebody go (the next one shows it that the others carry
 * on). Every node hears the messages and holds the block, so they agree.
 */
export function handoverWaiting(db: DatabaseSync): boolean {
  const height = nextHeight(db);
  if (height > 1 && db.prepare('SELECT 1 FROM validators WHERE off_height = ? AND is_active = 0 LIMIT 1').get(height - 1)) return true;
  const rows = db
    .prepare('SELECT id, change_json FROM pending_validator_changes ORDER BY id DESC LIMIT 200')
    .all() as unknown as PendingRow[];
  if (rows.length === 0) return false;
  const someoneLeaves = db.prepare('SELECT 1 FROM validators WHERE is_active = 1 AND leaving = 1 LIMIT 1').get() !== undefined;
  return rows.map(parseRow).some((c) => {
    if (c === null || c.type === 'enroll' || dutyChangeProblem(db, c, height) !== null) return false;
    const voting = getSeat(db, c.accountId)!.voting;
    return c.type === 'off' ? voting : someoneLeaves && !voting;
  });
}

/** Drop the messages a committed block carried. Returns how many were waiting here. */
export function removeAppliedValidatorChanges(db: DatabaseSync, applied: ValidatorChange[]): number {
  let removed = 0;
  const rowsOf = db.prepare('SELECT id, change_json FROM pending_validator_changes WHERE account_id = ?');
  const drop = db.prepare('DELETE FROM pending_validator_changes WHERE id = ?');
  for (const change of applied) {
    for (const row of rowsOf.all(change.accountId) as unknown as PendingRow[]) {
      const queued = parseRow(row);
      if (queued !== null && canonicalBytesFor(queued) !== canonicalBytesFor(change)) continue;
      drop.run(row.id);
      removed++;
    }
  }
  return removed;
}

/** This node's own messages still waiting, to send again to peers that may have missed them. */
export function pendingValidatorChanges(db: DatabaseSync, limit = 200): ValidatorChange[] {
  const rows = db
    .prepare("SELECT id, change_json FROM pending_validator_changes ORDER BY source <> 'local', created_at DESC, id DESC LIMIT ?")
    .all(limit) as unknown as PendingRow[];
  return rows.map(parseRow).filter((c): c is ValidatorChange => c !== null);
}

/** How many messages wait at this node. */
export function pendingValidatorChangeCount(db: DatabaseSync): number {
  return (db.prepare('SELECT COUNT(*) AS cnt FROM pending_validator_changes').get() as { cnt: number }).cnt;
}
