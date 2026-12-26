// The wallet builds and signs court operations itself
// (ae-app/src/lib/court-ops.ts): for the people in a case, and for jurors on its
// Mining pages (the miner app that once had its own copy is now part of the
// wallet). Its bytes, ids, salts and seals must match the node's exactly, or
// every court action from a real app would be refused. This signs with the app
// code and checks with the node code.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair } from '../src/core/crypto.js';
import {
  courtCanonicalBytes,
  deriveCaseId,
  verifyCourtOperation,
  type CourtOperation,
  type CourtOpFile,
} from '../src/court/court-operation.js';
import { computeVoteCommitment, deriveVoteSalt } from '../src/court/vote-commitment.js';
import * as walletOps from '../../ae-app/src/lib/court-ops.js';

const binding = { networkId: 'ae-test-court', genesisHash: 'ab'.repeat(32) };
const kp = generateKeyPair();
const accountId = 'a'.repeat(40);

const samples: walletOps.UnsignedCourtOp[] = [
  { type: 'court_file', accountId, timestamp: 1_790_000_100, defendantId: 'b'.repeat(40), caseType: 'duplicate_account', counterpartId: 'c'.repeat(40), stakePercent: 12.5, text: 'Two accounts, one face. "Quoted", and ünïcode.', attachments: [{ name: 'photo.jpg', hash: 'd'.repeat(64) }] },
  { type: 'court_argue', accountId, timestamp: 1_790_000_101, caseId: 'e'.repeat(40), text: '', attachments: [], offers: ['call', 'in_person'] },
  { type: 'court_withdraw', accountId, timestamp: 1_790_000_102, caseId: 'e'.repeat(40) },
  { type: 'court_demand_trial', accountId, timestamp: 1_790_000_103, caseId: 'e'.repeat(40) },
  { type: 'court_vote_commit', accountId, timestamp: 1_790_000_104, caseId: 'e'.repeat(40), round: 2, commitment: 'f'.repeat(64) },
  { type: 'court_vote_reveal', accountId, timestamp: 1_790_000_105, caseId: 'e'.repeat(40), round: 1, vote: 'not_human', salt: '0'.repeat(64) },
  { type: 'court_appeal', accountId, timestamp: 1_790_000_106, caseId: 'e'.repeat(40), stakePercent: 0 },
];

describe('court operations signed by the wallet', () => {
  it('every operation type verifies on the node, and only for this chain', () => {
    for (const unsigned of samples) {
      assert.equal(walletOps.courtCanonicalBytes(unsigned, binding), courtCanonicalBytes({ ...unsigned, signature: '' } as CourtOperation, binding));
      const op = walletOps.signCourtOp(unsigned, kp.privateKey, binding) as unknown as CourtOperation;
      assert.equal(verifyCourtOperation(op, kp.publicKey, binding), true, unsigned.type);
      assert.equal(verifyCourtOperation(op, kp.publicKey, { ...binding, genesisHash: 'cd'.repeat(32) }), false, `${unsigned.type} on another genesis`);
      assert.equal(verifyCourtOperation(op, kp.publicKey, { ...binding, networkId: 'ae-other' }), false, `${unsigned.type} on another network`);
    }
  });

  it('the case id, vote salt and vote seal match the node', () => {
    const file = walletOps.signCourtOp(samples[0], kp.privateKey, binding);
    assert.equal(walletOps.courtCaseIdFor(file, binding), deriveCaseId(file as unknown as CourtOpFile, binding));
    const salt = walletOps.deriveVoteSalt(kp.privateKey, binding, 'e'.repeat(40), 2);
    assert.equal(salt, deriveVoteSalt(kp.privateKey, binding, 'e'.repeat(40), 2));
    assert.notEqual(salt, walletOps.deriveVoteSalt(kp.privateKey, binding, 'e'.repeat(40), 1), 'a fresh salt per round');
    assert.equal(
      walletOps.computeVoteCommitment(binding, 'e'.repeat(40), 2, accountId, 'human', salt),
      computeVoteCommitment(binding, 'e'.repeat(40), 2, accountId, 'human', salt),
    );
  });
});
