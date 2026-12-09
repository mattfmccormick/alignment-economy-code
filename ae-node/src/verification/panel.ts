// Verification panel reads.
//
// Panels are created and scored on chain: verification/panel-operation.ts
// applies panel_create and panel_score operations at block commit, with the
// completion target snapshotted from chain state, so every node writes the
// same median into percentHuman. The node-local createPanel / submitPanelScore
// path this file used to hold wrote percentHuman on one node only and was
// removed; nothing may write a panel outside the operation lane.

import { DatabaseSync } from 'node:sqlite';
import { SqliteVerificationStore } from '../core/stores/SqliteVerificationStore.js';
import type { IVerificationStore } from '../core/stores/IVerificationStore.js';
import type { VerificationPanel, PanelReview } from './types.js';

export function verificationStore(db: DatabaseSync): IVerificationStore {
  return new SqliteVerificationStore(db);
}

export function getPanelForAccount(db: DatabaseSync, accountId: string): VerificationPanel | null {
  return verificationStore(db).findLatestPanelForAccount(accountId);
}

export function getPanelReviews(db: DatabaseSync, panelId: string): PanelReview[] {
  return verificationStore(db).findReviewsByPanel(panelId);
}
