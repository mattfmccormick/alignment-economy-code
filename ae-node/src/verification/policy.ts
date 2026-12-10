import { DatabaseSync } from 'node:sqlite';
import { getParam, setParam } from '../config/params.js';
import { DEFAULT_VERIFICATION_POLICY } from '../config/defaults.js';
import { verificationPolicyProblem } from '../config/governance.js';
import type { VerificationPolicy } from './types.js';

/**
 * The verification policy in force. Never throws and never returns something
 * the scoring, vouching or decay code cannot use: a stored policy that fails
 * the shape check (governance.ts verificationPolicyProblem) reads as the
 * default. Genesis and on-chain changes already refuse such a policy, so this
 * only matters for a value written some other way, and every node holding the
 * same value reads the same policy.
 *
 * Never writes. A read that wrote would put a row in one node's params that no
 * block carried, and inside a block apply it would change state as a side
 * effect of looking.
 */
export function getPolicy(db: DatabaseSync): VerificationPolicy {
  let stored: unknown;
  try {
    stored = getParam<unknown>(db, 'verification_policy');
  } catch {
    stored = undefined;
  }
  if (verificationPolicyProblem(stored) === null) return stored as VerificationPolicy;
  return structuredClone(DEFAULT_VERIFICATION_POLICY);
}

export function setPolicy(db: DatabaseSync, policy: VerificationPolicy, updatedBy?: string): void {
  setParam(db, 'verification_policy', policy, updatedBy);
}

export function getEvidenceType(db: DatabaseSync, typeId: string): VerificationPolicy['evidenceTypes'][0] | undefined {
  const policy = getPolicy(db);
  return policy.evidenceTypes.find((t) => t.id === typeId);
}
