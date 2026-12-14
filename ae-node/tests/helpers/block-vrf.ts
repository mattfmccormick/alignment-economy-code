// Test helper: give hand-built blocks the proposer VRF proof every block after
// genesis must carry (src/core/consensus/block-vrf.ts).
//
// Validators made by the test helpers (bft-chain makeValidator, lane-chain
// makeNetwork) remember their VRF secret keys here, so a test can prove a
// payload as whichever validator is scheduled to propose it:
//
//   const payload = proveTestBlock(db, candidatePayload({...}));   // the first round that has a proposer
//   proveTestBlock(db, payload, { round: 1 });                     // round-1 proposer
//   proveTestBlock(db, payload, { proposer: v });                  // a given validator
//   proveTestBlock(db, payload, { proposerId: id });               // one registered with testVrfPublicKey(id)
//
// The payload's hash is recomputed, so prove before signing anything over it.

import type { DatabaseSync } from 'node:sqlite';
import { blockStore } from '../../src/core/block.js';
import { blockSeed, leavesNeutralSeed, proveBlockVrf } from '../../src/core/consensus/block-vrf.js';
import { chainDomainFor } from '../../src/core/consensus/chain-domain.js';
import { scheduledProposer as scheduledOn } from '../../src/core/consensus/proposer-roster.js';
import { SqliteValidatorSet } from '../../src/core/consensus/SqliteValidatorSet.js';
import { computeBlockPayloadHash, type IncomingBlockPayload } from '../../src/network/block-validator.js';
import { Ed25519VrfProvider } from '../../src/core/consensus/Ed25519VrfProvider.js';
import { generateNodeIdentity, type NodeIdentity } from '../../src/network/node-identity.js';

const vrfKeys = new Map<string, string>();

/** Remember a validator's VRF secret key (the helpers that make validators call this). */
export function rememberVrfKey(accountId: string, vrfSecretKey: string): void {
  vrfKeys.set(accountId, vrfSecretKey);
}

export function vrfKeyOf(accountId: string): string | undefined {
  return vrfKeys.get(accountId);
}

/** A node key pair with a VRF key pair, as a validator's key file holds them. */
export function validatorNodeIdentity(): NodeIdentity & { vrf: { publicKey: string; secretKey: string } } {
  return { ...generateNodeIdentity(), vrf: Ed25519VrfProvider.generateKeyPair() };
}

/** A fresh VRF key pair for `accountId`: the secret is remembered, the public key returned (to register). */
export function testVrfPublicKey(accountId: string): string {
  const pair = Ed25519VrfProvider.generateKeyPair();
  vrfKeys.set(accountId, pair.secretKey);
  return pair.publicKey;
}

/** The validator scheduled to propose `height` in `round` on this database (its head must be height - 1). */
export function scheduledProposer(db: DatabaseSync, height: number, round = 0): string {
  const parent = blockStore(db).findByNumber(height - 1);
  if (!parent) throw new Error(`no block ${height - 1} on this database`);
  const p = scheduledOn(db, new SqliteValidatorSet(db), height, blockSeed(parent), round);
  if (!p) throw new Error(`no active validator is scheduled for height ${height} round ${round}`);
  return p.accountId;
}

/**
 * The first round of `height` with a proposer. Round 0 unless the one drawn
 * went off duty since the roster was fixed (core/consensus/proposer-roster.ts).
 */
export function firstRoundWithProposer(db: DatabaseSync, height: number): number {
  const seed = blockSeed(blockStore(db).findByNumber(height - 1)!);
  const set = new SqliteValidatorSet(db);
  for (let round = 0; round < 64; round++) if (scheduledOn(db, set, height, seed, round)) return round;
  return 0;
}

/**
 * Set the payload's proposerId, proposerRound and vrfProof (as the scheduled
 * proposer of `round`, by default the first that has one, or `proposer`; a block after round 0 also gets its
 * parentSeed), and recompute its hash. Mutates and returns it.
 */
export function proveTestBlock<P extends IncomingBlockPayload>(
  db: DatabaseSync,
  payload: P,
  opts: {
    round?: number;
    proposer?: { accountId: string; vrfSecretKey: string };
    /** A validator whose VRF key is remembered here. */
    proposerId?: string;
  } = {},
): P {
  const parent = blockStore(db).findByNumber(payload.number - 1);
  if (!parent) throw new Error(`no block ${payload.number - 1} on this database`);
  const named = opts.proposer?.accountId ?? opts.proposerId;
  const round = opts.round ?? (named ? 0 : firstRoundWithProposer(db, payload.number));
  const proposerId = named ?? scheduledProposer(db, payload.number, round);
  const secret = opts.proposer?.vrfSecretKey ?? vrfKeys.get(proposerId);
  if (!secret) throw new Error(`no VRF secret key remembered for ${proposerId}`);
  const parentSeed = blockSeed(parent);
  payload.proposerId = proposerId;
  payload.proposerRound = round;
  payload.vrfProof = proveBlockVrf(secret, chainDomainFor(db), payload.number, round, parentSeed);
  payload.parentSeed = leavesNeutralSeed(round) ? parentSeed : null;
  payload.hash = computeBlockPayloadHash(payload);
  return payload;
}
