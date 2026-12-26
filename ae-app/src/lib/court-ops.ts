// Signed court operations, built and signed on this device.
//
// The court runs on chain: filing, arguing, withdrawing, demanding a trial,
// appealing and jury votes are each a court operation the person signs here,
// with their own key, and the node only checks, queues and gossips it. The
// bytes signed must match ae-node's courtCanonicalBytes exactly
// (ae-node/src/court/court-operation.ts). Like every other operation they
// start with the chain domain (crypto.ts chainOpSigningString: this network's
// id and its genesis block hash, from GET /status), so an operation signed for
// a test network or an older chain can never be replayed on this one.
//
// The wallet's court pages and its Mining pages (a juror's vote) both use it.

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { chainOpSigningString, type ChainDomain } from './crypto';

export type CourtCaseType = 'not_human' | 'duplicate_account';
export type CourtOffer = 'call' | 'in_person';
export type JuryVote = 'human' | 'not_human';

export interface CourtAttachmentRef {
  name: string;
  hash: string;
}

/** Which network and which chain an operation is for (GET /status). */
export type ChainBinding = ChainDomain;

export type UnsignedCourtOp =
  | { type: 'court_file'; accountId: string; timestamp: number; defendantId: string; caseType: CourtCaseType; counterpartId: string; stakePercent: number; text: string; attachments: CourtAttachmentRef[] }
  | { type: 'court_argue'; accountId: string; timestamp: number; caseId: string; text: string; attachments: CourtAttachmentRef[]; offers: CourtOffer[] }
  | { type: 'court_withdraw'; accountId: string; timestamp: number; caseId: string }
  | { type: 'court_demand_trial'; accountId: string; timestamp: number; caseId: string }
  | { type: 'court_vote_commit'; accountId: string; timestamp: number; caseId: string; round: number; commitment: string }
  | { type: 'court_vote_reveal'; accountId: string; timestamp: number; caseId: string; round: number; vote: JuryVote; salt: string }
  | { type: 'court_appeal'; accountId: string; timestamp: number; caseId: string; stakePercent: number };

export type CourtOp = UnsignedCourtOp & { signature: string };

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const utf8 = (s: string) => new TextEncoder().encode(s);

function fieldsFor(op: UnsignedCourtOp): unknown[] {
  const files = (a: CourtAttachmentRef[]) => a.map((x) => [x.name, x.hash]);
  switch (op.type) {
    case 'court_file':
      return [op.type, op.accountId, op.timestamp, op.defendantId, op.caseType, op.counterpartId, op.stakePercent, op.text, files(op.attachments)];
    case 'court_argue':
      return [op.type, op.accountId, op.timestamp, op.caseId, op.text, files(op.attachments), op.offers];
    case 'court_withdraw':
    case 'court_demand_trial':
      return [op.type, op.accountId, op.timestamp, op.caseId];
    case 'court_vote_commit':
      return [op.type, op.accountId, op.timestamp, op.caseId, op.round, op.commitment];
    case 'court_vote_reveal':
      return [op.type, op.accountId, op.timestamp, op.caseId, op.round, op.vote, op.salt];
    case 'court_appeal':
      return [op.type, op.accountId, op.timestamp, op.caseId, op.stakePercent];
  }
}

/** The exact string the signature covers (ae-node courtCanonicalBytes). */
export function courtCanonicalBytes(op: UnsignedCourtOp, binding: ChainBinding): string {
  return chainOpSigningString(binding, `ae.court.op.v1|${JSON.stringify(fieldsFor(op))}`);
}

export function signCourtOp(op: UnsignedCourtOp, privateKeyHex: string, binding: ChainBinding): CourtOp {
  const sig = ml_dsa65.sign(utf8(courtCanonicalBytes(op, binding)), hexToBytes(privateKeyHex));
  return { ...op, signature: bytesToHex(sig) } as CourtOp;
}

/** The case id a court_file operation will get (ae-node deriveCaseId, seeded like core/chain-domain.ts derivedIdSeed). */
export function courtCaseIdFor(op: CourtOp, binding: ChainBinding): string {
  return bytesToHex(sha256(utf8(`ae.court.case.v1\n${binding.networkId}\n${binding.genesisHash}\n${op.signature}`))).slice(0, 40);
}

/**
 * A juror's salt for one case and round: an HMAC keyed by their own private
 * key, so the app can rebuild it at reveal time without storing anything, and
 * nobody without the key can guess it (ae-node deriveVoteSalt).
 */
export function deriveVoteSalt(privateKeyHex: string, binding: ChainBinding, caseId: string, round: number): string {
  return bytesToHex(hmac(sha256, hexToBytes(privateKeyHex), utf8(`ae.court.salt.v1|${binding.networkId}|${binding.genesisHash}|${caseId}|${round}`)));
}

/** The sealed vote: a hash of the vote and the salt (ae-node computeVoteCommitment). */
export function computeVoteCommitment(binding: ChainBinding, caseId: string, round: number, jurorAccountId: string, vote: JuryVote, salt: string): string {
  return bytesToHex(sha256(utf8(`ae.court.vote.v1|${binding.networkId}|${binding.genesisHash}|${caseId}|${round}|${jurorAccountId}|${vote}|${salt}`)));
}
