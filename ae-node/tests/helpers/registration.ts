// Test helpers for on-chain account registration.
//
// A new account needs proof of work (core/account-registration.ts). At the
// production default of 20 bits that is about a second per account, so tests
// lower the difficulty on their own database with lowerRegistrationPow (8 bits
// is the governance floor, a few hundred hashes) and build registrations with
// testRegistration.
//
// commitPendingAccountRegistrations does what a committed block does for the
// registration lane: drain this node's queue (at most the per-block cap) and
// apply it through the same apply lane BftBlockProducer and catch-up sync use.

import type { DatabaseSync } from 'node:sqlite';
import { setParam } from '../../src/config/params.js';
import { generateKeyPair, type KeyPair } from '../../src/core/crypto.js';
import { chainDomain, type ChainDomain } from '../../src/core/chain-domain.js';
import { getLatestBlock } from '../../src/core/block.js';
import { runTransaction } from '../../src/db/connection.js';
import {
  drainAccountRegistrations,
  removeAppliedAccountRegistrations,
  signAccountRegistration,
  REGISTRATION_POW_BITS_PARAM,
  type AccountRegistration,
} from '../../src/core/account-registration.js';
import { applyBlockAccountRegistrations } from '../../src/core/consensus/apply-operations.js';
import type { AccountType } from '../../src/core/types.js';
import { createAccount } from '../../src/core/account.js';
import { insertFounder } from '../../src/people/tables.js';
import { inviteIdOf, inviteKeyOf, newInviteCode } from '../../src/people/invites.js';

export const TEST_POW_BITS = 8;

/** Set this database's registration difficulty to something a test can afford. */
export function lowerRegistrationPow(db: DatabaseSync, bits: number = TEST_POW_BITS): void {
  setParam(db, REGISTRATION_POW_BITS_PARAM, bits);
}

/** The founder that test invites come from, one per database (made on first use). */
const inviters = new WeakMap<DatabaseSync, string>();

export function testInviter(db: DatabaseSync): string {
  let id = inviters.get(db);
  if (id && db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id)) return id;
  id = createAccount(db, 'individual', 1, 100).account.id;
  insertFounder(db, id, 0);
  inviters.set(db, id);
  return id;
}

/**
 * A fresh invite code, open on every database in `dbs` (the first one's test
 * founder makes it; the others get the same founder and invite rows, as if
 * both had applied the same blocks).
 */
export function testInviteCode(dbs: DatabaseSync | DatabaseSync[]): string {
  const list = Array.isArray(dbs) ? dbs : [dbs];
  const inviterId = testInviter(list[0]);
  const code = newInviteCode();
  const key = inviteKeyOf(code);
  for (const db of list) {
    if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(inviterId)) {
      const row = list[0].prepare('SELECT * FROM accounts WHERE id = ?').get(inviterId) as Record<string, unknown>;
      const cols = Object.keys(row);
      db.prepare(`INSERT INTO accounts (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
      insertFounder(db, inviterId, 0);
      inviters.set(db, inviterId);
    }
    db.prepare("INSERT INTO invites (id, invite_key, inviter_id, created_at, expires_at, status) VALUES (?, ?, ?, 0, 4000000000, 'open')").run(inviteIdOf(key), key, inviterId);
  }
  return code;
}

/**
 * A complete, valid registration for `kp` on this database's chain, with an
 * open invite from the database's test founder (pass `inviteCode: null` for
 * none, or a code from testInviteCode to share one across databases). Pass
 * networkId (or a whole domain) to sign one for another chain instead.
 */
export function testRegistration(
  db: DatabaseSync,
  kp: KeyPair = generateKeyPair(),
  opts: { type?: AccountType; powBits?: number; networkId?: string; domain?: ChainDomain; inviteCode?: string | null } = {},
): AccountRegistration {
  const own = chainDomain(db);
  const inviteCode = opts.inviteCode === undefined ? testInviteCode(db) : opts.inviteCode;
  return signAccountRegistration({
    domain: opts.domain ?? { ...own, networkId: opts.networkId ?? own.networkId },
    publicKey: kp.publicKey,
    privateKey: kp.privateKey,
    type: opts.type,
    powBits: opts.powBits ?? TEST_POW_BITS,
    inviteCode: inviteCode ?? undefined,
  });
}

/**
 * Commit this node's queued registrations the way a block does. Returns what
 * the "block" carried, in apply order.
 */
export function commitPendingAccountRegistrations(
  db: DatabaseSync,
  blockTimestamp: number = Math.floor(Date.now() / 1000),
): AccountRegistration[] {
  const height = (getLatestBlock(db)?.number ?? 0) + 1;
  const regs = drainAccountRegistrations(db);
  runTransaction(db, () => applyBlockAccountRegistrations(db, regs, blockTimestamp, height));
  removeAppliedAccountRegistrations(db, regs);
  return regs;
}
