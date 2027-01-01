// Account business logic.
//
// This file deliberately contains no SQL. All persistence goes through
// IAccountStore (see ./stores/IAccountStore.ts). The functions exported here
// keep their original DatabaseSync-taking signatures so the rest of the
// codebase doesn't have to change all at once — internally each one wraps the
// db in a SqliteAccountStore. As callers migrate to take IAccountStore
// directly, these shims become unnecessary.

import { DatabaseSync } from 'node:sqlite';
import { generateKeyPair, deriveAccountId } from './crypto.js';
import { ConflictError, ValidationError } from './errors.js';
import type { Account, AccountCreationResult, AccountType } from './types.js';
import { SqliteAccountStore } from './stores/SqliteAccountStore.js';
import type { AccountListQuery, BalanceField, IAccountStore } from './stores/IAccountStore.js';

export type { BalanceField } from './stores/IAccountStore.js';

/** Construct a fresh SqliteAccountStore wrapping the given db handle. */
export function accountStore(db: DatabaseSync): IAccountStore {
  return new SqliteAccountStore(db);
}

/**
 * Write an account row straight into this database. TEST AND DEV-SCRIPT
 * HELPER ONLY.
 *
 * On a running network an account exists only once a committed block carries
 * its registration (core/account-registration.ts), and the block apply lane is
 * the only writer of new rows. A row made here is invisible to every other
 * node, so never call this from an API route, a gossip handler or anything a
 * node runs on its own. It stays because unit tests and the single-database
 * dev scripts (seed-test) need accounts without a chain.
 *
 * Two key-custody modes: pass a publicKey, or omit it and a keypair is made
 * here and its privateKey returned once.
 *
 * createdAt is in the state root (core/state-root.ts), so it is never this
 * computer's clock: createAccount passes the chain head's timestamp, the way a
 * registration takes its block's, and 0 when there is no chain yet.
 */
export function createAccountWithStore(
  store: IAccountStore,
  type: AccountType,
  currentDay: number = 1,
  percentHuman: number = 0,
  providedPublicKey?: string,
  createdAt: number = 0,
): AccountCreationResult {
  let publicKey: string;
  let privateKey: string;

  if (providedPublicKey) {
    publicKey = providedPublicKey;
    privateKey = ''; // Client custody — server never sees the private key.
  } else {
    const keyPair = generateKeyPair();
    publicKey = keyPair.publicKey;
    privateKey = keyPair.privateKey;
  }

  const id = deriveAccountId(publicKey);

  // Reject duplicate public keys. ML-DSA collision is astronomically unlikely;
  // this catches the case where a client retries account creation with the
  // same mnemonic after a network blip.
  if (store.findById(id)) {
    throw new ConflictError(`Account already exists for this public key: ${id}`, 'ACCOUNT_EXISTS');
  }

  store.insert({
    id,
    publicKey,
    type,
    percentHuman,
    joinedDay: currentDay,
    createdAt,
  });

  const account = store.findById(id)!;
  return { account, publicKey, privateKey };
}

/** The row the block apply lane writes for a registration that rode a block. */
export interface RegisteredAccountRow {
  id: string;
  publicKey: string;
  type: AccountType;
  joinedDay: number;
  createdAt: number;
}

/** Every account type the protocol knows. */
export const VALID_ACCOUNT_TYPES: readonly string[] = ['individual', 'company', 'government', 'ai_bot'];
/** Far beyond any real day number (about 27,000 years), far below 2^53. */
export const MAX_JOINED_DAY = 10_000_000;

/**
 * Write the row for an account whose registration a committed block carried.
 *
 * Only core/account-registration.ts applyAccountRegistration calls this (the
 * block apply lane), after it has checked the registration's signature and
 * proof of work and chosen joinedDay and createdAt from the chain. It used to
 * be the gossip handler too, which is how accounts spread computer to computer
 * outside the chain; that path is gone.
 *
 * Returns true if a row was written, false if the account already existed (a
 * block replayed twice, or the same account registered twice in history).
 *
 * Never trusted from the caller: the id (recomputed from the public key and
 * required to match) and balances (always 0, moved only by replayed
 * transactions). percentHuman is 100 for a person and 0 for anything else: on
 * the add chain being added is the proof (docs/add-chain-plan.md).
 */
export function insertRegisteredAccount(store: IAccountStore, reg: RegisteredAccountRow): boolean {
  if (typeof reg.publicKey !== 'string' || !/^[0-9a-f]{3904}$/i.test(reg.publicKey)) {
    throw new ValidationError(
      'Account registration publicKey must be a 1952-byte hex string (ML-DSA-65)',
      'INVALID_PUBLIC_KEY',
    );
  }
  if (!VALID_ACCOUNT_TYPES.includes(reg.type)) {
    throw new ValidationError(`Account registration type ${String(reg.type)} is not valid`, 'INVALID_ACCOUNT_TYPE');
  }
  // A joinedDay too big for SQLite's safe-integer range is stored fine but
  // throws on every later read of the row (mint, rebase), on every node.
  if (!Number.isSafeInteger(reg.joinedDay) || reg.joinedDay < 0 || reg.joinedDay > MAX_JOINED_DAY) {
    throw new ValidationError('Account registration joinedDay must be a whole day number', 'INVALID_JOINED_DAY');
  }
  const derived = deriveAccountId(reg.publicKey);
  if (derived !== reg.id) {
    throw new ValidationError(
      `Account registration id ${reg.id} does not match its public key (expected ${derived})`,
      'ACCOUNT_ID_MISMATCH',
    );
  }
  if (store.findById(derived)) return false;

  store.insert({
    id: derived,
    publicKey: reg.publicKey,
    type: reg.type,
    percentHuman: reg.type === 'individual' ? 100 : 0,
    joinedDay: reg.joinedDay,
    createdAt: reg.createdAt,
  });
  return true;
}

// ─── Back-compat wrappers. These keep the (db, ...) signatures working ──────

export function createAccount(
  db: DatabaseSync,
  type: AccountType,
  currentDay: number = 1,
  percentHuman: number = 0,
  providedPublicKey?: string,
): AccountCreationResult {
  const head = db.prepare('SELECT timestamp FROM blocks ORDER BY number DESC LIMIT 1').get() as
    | { timestamp: number }
    | undefined;
  return createAccountWithStore(accountStore(db), type, currentDay, percentHuman, providedPublicKey, head?.timestamp ?? 0);
}

export function getAccount(db: DatabaseSync, id: string): Account | null {
  return accountStore(db).findById(id);
}

export function getAccountByPublicKey(db: DatabaseSync, publicKey: string): Account | null {
  return accountStore(db).findByPublicKey(publicKey);
}

export function getAllAccounts(db: DatabaseSync): Account[] {
  return accountStore(db).findAll();
}

/** One page of the account list (see IAccountStore.list). */
export function listAccounts(db: DatabaseSync, query: AccountListQuery): { accounts: Account[]; total: number } {
  return accountStore(db).list(query);
}

export function getActiveIndividuals(db: DatabaseSync): Account[] {
  return accountStore(db).findActiveIndividuals();
}

export function updateBalance(
  db: DatabaseSync,
  accountId: string,
  field: BalanceField,
  newValue: bigint,
): void {
  accountStore(db).updateBalance(accountId, field, newValue);
}

export function updatePercentHuman(db: DatabaseSync, accountId: string, percentHuman: number): void {
  accountStore(db).updatePercentHuman(accountId, percentHuman);
}

export function deactivateAccount(db: DatabaseSync, accountId: string): void {
  accountStore(db).deactivate(accountId);
}

export function countActiveParticipants(db: DatabaseSync): number {
  return accountStore(db).countActiveParticipants();
}

export function getTotalEarnedPool(db: DatabaseSync): bigint {
  return accountStore(db).totalEarnedPool();
}
