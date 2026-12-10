// The on-chain court's consensus tables, for the state-root registry.
//
// Every row in these tables is written only while a committed block applies
// (court/case-apply.ts, jury.ts, votes.ts, settlement.ts, sweep.ts), so two
// nodes at the same height must hold identical rows. A state root over the
// consensus tables should include all of them. Not listed: the node-local
// queue pending_court_operations (each node's own, never compared).
//
// Columns are listed with each table's natural order key, so a registry can
// hash rows in a deterministic order.
export const COURT_CONSENSUS_TABLES = [
  { table: 'court_cases', orderBy: 'id' },
  { table: 'court_case_parties', orderBy: 'case_id, role' },
  { table: 'court_jurors', orderBy: 'case_id, round, juror_account_id' },
  { table: 'court_votes', orderBy: 'case_id, round, juror_account_id' },
  { table: 'court_arguments', orderBy: 'id' },
  { table: 'court_held_stakes', orderBy: 'case_id, vouch_id' },
  { table: 'court_juror_duty', orderBy: 'case_id, round, juror_account_id' },
] as const;

export type CourtConsensusTable = (typeof COURT_CONSENSUS_TABLES)[number]['table'];
