// The court across a continuation genesis (node/continuation.ts).
//
// A continuation carries every court table exactly as the old chain left it
// (the import checks the state root first). Two things in those rows only make
// sense on the old chain, and this fixes both, once, right after the import:
//
// - Heights. The new chain counts from 0 again, with the old head H as its 0,
//   so every carried height becomes height - H (as if the old chain had
//   carried on). A case waiting for its jury seed would otherwise wait for a
//   block that never comes, or read a block from the wrong chain: it gets a
//   fresh seed from the new chain's first JURY_SEED_BLOCKS blocks, drawn from the pool
//   it already fixed (nobody can know the new chain's blocks yet).
// - Sealed votes. A commitment binds the network id and genesis hash it was
//   made on (vote-commitment.ts), and both change, so a carried sealed vote can
//   never be revealed: its juror would be punished as a no-show for nothing.
//   A case whose jury is voting or revealing goes back to a fresh jury round on
//   the new chain: that round's jurors lose nothing and leave no service record
//   (their escrow goes back in full unless the new pool or another case needs
//   it), its sealed votes are deleted, and a new jury is drawn from a pool
//   fixed now, with a fresh seed. Earlier rounds (already revealed
//   and tallied) are kept.
//
// Deterministic: every operator imports the same rows with the same genesis
// timestamp, so every node makes the same changes.

import type { DatabaseSync } from 'node:sqlite';
import { getCourtCase, JURY_SEED_BLOCKS } from './case-apply.js';
import { releaseIdleEscrow, snapshotJuryPool } from './jury.js';
import { seatedJurors } from './votes.js';

export function carryCourtIntoContinuation(db: DatabaseSync, previousHeight: number, genesisTimestamp: number): void {
  const h = previousHeight;
  db.prepare('UPDATE court_cases SET filed_height = filed_height - ?, closed_height = closed_height - ? ').run(h, h);
  db.prepare('UPDATE court_arguments SET height = height - ?').run(h);
  db.prepare('UPDATE court_score_history SET height = height - ?').run(h);
  db.prepare("UPDATE court_cases SET jury_seed_height = ? WHERE status = 'jury_pending'").run(JURY_SEED_BLOCKS);
  db.prepare("UPDATE court_cases SET jury_seed_height = jury_seed_height - ? WHERE status <> 'jury_pending' AND jury_seed_height IS NOT NULL").run(h);

  const voting = db.prepare("SELECT id FROM court_cases WHERE status IN ('voting', 'revealing') ORDER BY id").all() as Array<{ id: string }>;
  for (const { id } of voting) {
    const c = getCourtCase(db, id)!;
    const dropped = seatedJurors(db, id, c.round).map((j) => j.jurorAccountId);
    db.prepare('DELETE FROM court_votes WHERE case_id = ? AND round = ?').run(id, c.round);
    db.prepare('DELETE FROM court_jurors WHERE case_id = ? AND round = ?').run(id, c.round);
    db.prepare(
      "UPDATE court_cases SET status = 'jury_pending', jury_seed_height = ?, seated_at = NULL, commit_deadline = NULL, reveal_deadline = NULL WHERE id = ?",
    ).run(JURY_SEED_BLOCKS, id);
    snapshotJuryPool(db, getCourtCase(db, id)!, c.round, genesisTimestamp);
    // The dropped round's jurors keep their escrow if the new pool (or
    // anything else) needs it; otherwise it goes back in full.
    for (const a of dropped) releaseIdleEscrow(db, a, `court:${id}:juror-stake-returned-at-continuation:${c.round}`, genesisTimestamp);
  }
}
