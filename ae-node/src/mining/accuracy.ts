// Miner accuracy, as the proposer draw reads it. All persistence goes through
// IMiningStore. The jury record it reads is empty on a chain that never had a
// court, so every miner weighs 100 there.

import { DatabaseSync } from 'node:sqlite';
import { miningStore } from './registration.js';

export function getJuryAccuracy(db: DatabaseSync, minerId: string): number {
  const store = miningStore(db);
  const voted = store.countJuryServicesVoted(minerId);
  if (voted === 0) return -1;
  const correct = store.countJuryServicesCorrect(minerId);
  return (correct / voted) * 100;
}

/**
 * The accuracy that weights a validator's proposer draws
 * (core/consensus/SqliteValidatorSet.ts): jury accuracy only, from
 * miner_jury_service, which court settlement writes from block data (a
 * consensus table); 100 with no jury record. It never reads
 * miner_verification_assignments: that legacy table is outside the state root
 * (core/state-root.ts), so a stray row on one node would change its weights,
 * and with them who it thinks proposes from round 8 on (proposer-roster.ts),
 * without any check noticing. Nothing writes the table on a chain today, so
 * this is the composite accuracy those nodes already compute.
 */
export function getProposerAccuracy(db: DatabaseSync, minerId: string): number {
  const jury = getJuryAccuracy(db, minerId);
  return jury === -1 ? 100 : jury;
}
