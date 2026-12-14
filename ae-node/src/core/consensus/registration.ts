// Seat a computer directly, without the messages a running network uses
// (validator-change.ts): how a new network gets its first voters
// (node/genesis-config.ts), and how tests set up theirs.
//
// The person becomes a miner too, if they are not one already. Only a miner's
// computer may be on duty (seats.ts dutyProblem), so a founder who was not one
// would be voted out in the first block.

import { DatabaseSync } from 'node:sqlite';
import { runTransaction } from '../../db/connection.js';
import { getAccount } from '../account.js';
import { sha256 } from '../crypto.js';
import { SqliteValidatorSet } from './SqliteValidatorSet.js';
import type { ValidatorInfo } from './IValidatorSet.js';
import { blockStore } from '../block.js';
import { getMinerByAccount, registerMiner } from '../../mining/registration.js';
import { canonicalHexToBytes } from '../hex.js';
import { vrfPublicKeyProblem } from './ecvrf.js';
import { dutyProblem } from './seats.js';

export interface RegisterValidatorInput {
  /** The person the computer belongs to. Must exist, be open, and be verified as human. */
  accountId: string;
  /** Hex Ed25519 key the node signs with on the network (32 bytes / 64 lower-case hex). */
  nodePublicKey: string;
  /** Hex VRF key. */
  vrfPublicKey: string;
  /** Override the timestamp (genesis, deterministic replays, tests). */
  now?: number;
  /**
   * The block that seats it: it signs from the next one on. Genesis passes 0.
   * Left out, it is this node's head, so it signs the next block.
   */
  atHeight?: number;
}

/**
 * Enroll a computer and put it on duty as a voter at once. Throws, changing
 * nothing, when it may not be.
 */
export function registerValidator(db: DatabaseSync, input: RegisterValidatorInput): ValidatorInfo {
  // Lower-case only: the one spelling a key has (core/hex.ts). Votes are
  // matched to their seat by this text.
  if (canonicalHexToBytes(input.nodePublicKey, 32) === null) throw new Error('nodePublicKey must be 32 bytes as 64 lower-case hex characters');
  const vrfKey = vrfPublicKeyProblem(input.vrfPublicKey);
  if (vrfKey) throw new Error(vrfKey);
  if (!getAccount(db, input.accountId)) throw new Error(`Account not found: ${input.accountId}`);

  const set = new SqliteValidatorSet(db);
  if (set.findByAccountId(input.accountId)?.isActive) throw new Error(`Account ${input.accountId} is already a registered validator`);
  const taken = db
    .prepare('SELECT node_public_key FROM validators WHERE account_id <> ? AND (node_public_key = ? OR vrf_public_key = ?)')
    .get(input.accountId, input.nodePublicKey, input.vrfPublicKey) as { node_public_key: string } | undefined;
  if (taken) {
    throw new Error(`${taken.node_public_key === input.nodePublicKey ? 'nodePublicKey' : 'vrfPublicKey'} already used by another validator`);
  }

  const now = input.now ?? Math.floor(Date.now() / 1000);
  const height = input.atHeight ?? blockStore(db).findLatest()?.number ?? 0;
  runTransaction(db, () => {
    if (!getMinerByAccount(db, input.accountId)?.isActive) {
      registerMiner(db, input.accountId, { id: sha256(`ae-seated-miner-v1|${input.accountId}`).slice(0, 40), now });
    }
    const unfit = dutyProblem(db, input.accountId, height + 1);
    if (unfit) throw new Error(unfit);
    set.insert({ accountId: input.accountId, nodePublicKey: input.nodePublicKey, vrfPublicKey: input.vrfPublicKey, registeredAt: now, seatedHeight: height });
  });
  return set.findByAccountId(input.accountId)!;
}
