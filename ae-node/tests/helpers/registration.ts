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

export const TEST_POW_BITS = 8;

/** Set this database's registration difficulty to something a test can afford. */
export function lowerRegistrationPow(db: DatabaseSync, bits: number = TEST_POW_BITS): void {
  setParam(db, REGISTRATION_POW_BITS_PARAM, bits);
}

/**
 * A complete, valid registration for `kp` on this database's chain. Pass
 * networkId (or a whole domain) to sign one for another chain instead.
 */
export function testRegistration(
  db: DatabaseSync,
  kp: KeyPair = generateKeyPair(),
  opts: { type?: AccountType; powBits?: number; networkId?: string; domain?: ChainDomain } = {},
): AccountRegistration {
  const own = chainDomain(db);
  return signAccountRegistration({
    domain: opts.domain ?? { ...own, networkId: opts.networkId ?? own.networkId },
    publicKey: kp.publicKey,
    privateKey: kp.privateKey,
    type: opts.type,
    powBits: opts.powBits ?? TEST_POW_BITS,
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
