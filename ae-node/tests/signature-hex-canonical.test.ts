// One accepted spelling per signature and public key (core/hex.ts).
//
// Buffer.from(hex, 'hex') reads hex leniently: it drops a trailing odd
// character, stops at the first non-hex character, and does not care about
// case. A signature with one extra character (or in capitals) therefore
// verified as well as the real one, and every id the node derives from a
// signature string (cases, vouches, miners, panels, tags) came out different
// for each copy: up to sixteen valid copies of every signed operation, each
// filing a new row or filling a per-account limit, without the signer.
//
// Every lane below must accept the real signature and refuse the copies.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { generateKeyPair, deriveAccountId, sign, verify, signTransactionPayload, verifyTransactionPayload } from '../src/core/crypto.js';
import { UNSET_CHAIN_DOMAIN } from '../src/core/chain-domain.js';
import { signRequest, verifyRequestSignature, signSubscribe, verifySubscribeSignature } from '../src/core/request-signing.js';
import { signVouchCreate, verifyVouchOperation } from '../src/verification/vouch-operation.js';
import { signMinerRegister, verifyMinerOperation } from '../src/mining/miner-operation.js';
import { signPanelWithdraw, verifyPanelOperation } from '../src/verification/panel-operation.js';
import { signProductRegister, verifyTaggingOperation } from '../src/tagging/tagging-operation.js';
import { signCourtOperation, verifyCourtOperation, type CourtOperation } from '../src/court/court-operation.js';
import { newProposalId, signParamApproval, verifyParamApproval } from '../src/core/consensus/param-change.js';
import { signDuty, signSeatConsent, signValidatorEnroll, verifyValidatorChange } from '../src/core/consensus/validator-change.js';
import { signInheritanceClaim, verifyInheritanceClaim } from '../src/core/inheritance.js';
import {
  signAccountRegistration,
  accountRegistrationShapeProblem,
  registrationSignatureProblem,
} from '../src/core/account-registration.js';
import { signVote, verifyVote } from '../src/core/consensus/votes.js';
import { signProposal, verifyProposal } from '../src/core/consensus/proposal.js';
import { createMessage, verifyMessage, buildHandshake, verifyHandshake } from '../src/network/messages.js';
import { generateNodeIdentity, generateVrfKeyPair, signNodeMessage, verifyNodeMessage } from '../src/network/node-identity.js';
import { Ed25519VrfProvider } from '../src/core/consensus/Ed25519VrfProvider.js';
import { buildGenesisSet } from '../src/node/genesis-init.js';
import { validateGenesisSpec } from '../src/node/genesis-config.js';
import { SMALL_NETWORK_PARAMS } from '../src/node/solo-network.js';
import type { NetworkMessage } from '../src/network/types.js';

const DOMAIN = UNSET_CHAIN_DOMAIN;
const TS = 1_700_000_000;

/** The same hex said differently: one extra character, a stray letter, capitals. */
function copiesOf(hex: string): Array<[string, string]> {
  return [
    ['one extra hex character', hex + '0'],
    ['one extra non-hex character', hex + 'g'],
    ['capital letters', hex.toUpperCase()],
  ];
}

/** `check(real)` holds and `check(copy)` fails for every copy. */
function refusesCopies(real: string, check: (hex: string) => boolean): void {
  assert.equal(check(real), true, 'the real one verifies');
  for (const [what, copy] of copiesOf(real)) {
    assert.notEqual(copy, real);
    assert.equal(check(copy), false, `a copy with ${what} is refused`);
  }
}

const alice = generateKeyPair();
const aliceId = deriveAccountId(alice.publicKey);

describe('ML-DSA signatures and keys have exactly one accepted spelling', () => {
  it('the core verify (every account-signed lane goes through it)', () => {
    const bytes = new TextEncoder().encode('hello');
    const sig = sign(bytes, alice.privateKey);
    refusesCopies(sig, (s) => verify(bytes, s, alice.publicKey));
    refusesCopies(alice.publicKey, (pk) => verify(bytes, sig, pk));
  });

  it('payments', () => {
    const payload = { from: aliceId, to: 'b'.repeat(40), amount: '1', pointType: 'earned', isInPerson: false, recipientIsHuman: false, memo: '' };
    const sig = signTransactionPayload(payload, TS, alice.privateKey, DOMAIN);
    refusesCopies(sig, (s) => verifyTransactionPayload(payload, TS, s, alice.publicKey, DOMAIN));
  });

  it('signed API requests and WebSocket subscribes', () => {
    const req = { ...DOMAIN, method: 'POST', path: '/api/v1/contacts', accountId: aliceId, timestamp: TS, nonce: '0'.repeat(32), payload: {} };
    const sig = signRequest(req, alice.privateKey);
    refusesCopies(sig, (s) => verifyRequestSignature(req, s, alice.publicKey));
    const sub = { ...DOMAIN, accountId: aliceId, role: 'participant', timestamp: TS, nonce: '0'.repeat(32) };
    const subSig = signSubscribe(sub, alice.privateKey);
    refusesCopies(subSig, (s) => verifySubscribeSignature(sub, s, alice.publicKey));
  });

  it('vouches', () => {
    const op = signVouchCreate({ voucherId: aliceId, vouchedId: 'b'.repeat(40), stakePercent: 5, timestamp: TS, voucherPrivateKey: alice.privateKey, domain: DOMAIN });
    refusesCopies(op.signature, (s) => verifyVouchOperation({ ...op, signature: s }, alice.publicKey, DOMAIN));
  });

  it('miner sign-ups', () => {
    const op = signMinerRegister({ accountId: aliceId, timestamp: TS, accountPrivateKey: alice.privateKey, domain: DOMAIN });
    refusesCopies(op.signature, (s) => verifyMinerOperation({ ...op, signature: s }, alice.publicKey, DOMAIN));
  });

  it('verification panels', () => {
    const op = signPanelWithdraw({ accountId: aliceId, panelId: 'c'.repeat(40), timestamp: TS, accountPrivateKey: alice.privateKey, domain: DOMAIN });
    refusesCopies(op.signature, (s) => verifyPanelOperation({ ...op, signature: s }, alice.publicKey, DOMAIN));
  });

  it('tags', () => {
    const op = signProductRegister({ accountId: aliceId, name: 'Chair', category: 'furniture', timestamp: TS, accountPrivateKey: alice.privateKey, domain: DOMAIN });
    refusesCopies(op.signature, (s) => verifyTaggingOperation({ ...op, signature: s }, alice.publicKey, DOMAIN));
  });

  it('court operations', () => {
    const op = signCourtOperation({ type: 'court_withdraw', accountId: aliceId, timestamp: TS, caseId: 'd'.repeat(40) }, alice.privateKey, DOMAIN);
    refusesCopies(op.signature, (s) => verifyCourtOperation({ ...op, signature: s } as CourtOperation, alice.publicKey, DOMAIN));
  });

  it('parameter-change approvals', () => {
    const what = { ...DOMAIN, genesisHash: 'e'.repeat(64), proposalId: newProposalId(), key: 'mining.panel_size', value: 5, previousValue: 3, expiresAtHeight: 100 };
    const sig = signParamApproval(what, alice.privateKey);
    refusesCopies(sig, (s) => verifyParamApproval(what, s, alice.publicKey));
  });

  it('enrolling a computer, and its messages on and off duty', () => {
    const node = generateNodeIdentity();
    const consent = signSeatConsent({ accountId: aliceId, node, vrf: generateVrfKeyPair(), timestamp: TS, domain: DOMAIN });
    const enroll = signValidatorEnroll({ accountId: aliceId, accountPrivateKey: alice.privateKey, consent, domain: DOMAIN });
    refusesCopies(enroll.signature, (s) => verifyValidatorChange({ ...enroll, signature: s }, alice.publicKey, DOMAIN));
    refusesCopies(enroll.nodeSignature, (s) =>
      verifyValidatorChange(
        signValidatorEnroll({ accountId: aliceId, accountPrivateKey: alice.privateKey, consent: { ...consent, nodeSignature: s }, domain: DOMAIN }),
        alice.publicKey,
        DOMAIN,
      ),
    );
    const off = signDuty({ type: 'off', accountId: aliceId, nodePublicKey: node.publicKey, nodeSecretKey: node.secretKey, seq: 1, height: 1, blockHash: 'ab'.repeat(32), domain: DOMAIN });
    refusesCopies(off.signature, (s) => verifyValidatorChange({ ...off, signature: s }, alice.publicKey, DOMAIN));
  });

  it('inheritance claims', () => {
    const claim = { networkId: DOMAIN.networkId, genesisHash: DOMAIN.genesisHash, deceasedId: 'f'.repeat(40), beneficiaryId: aliceId, timestamp: TS };
    const sig = signInheritanceClaim(claim, alice.privateKey);
    refusesCopies(sig, (s) => verifyInheritanceClaim(claim, s, alice.publicKey));
  });

  it('account registrations', () => {
    const reg = signAccountRegistration({ domain: DOMAIN, publicKey: alice.publicKey, privateKey: alice.privateKey, powBits: 0 });
    refusesCopies(reg.signature, (s) => registrationSignatureProblem({ ...reg, signature: s }, DOMAIN) === null);
    refusesCopies(reg.signature, (s) => accountRegistrationShapeProblem({ ...reg, signature: s }) === null);
  });

  it('account keys in a genesis file', () => {
    const set = buildGenesisSet({
      networkId: 'ae-test',
      validatorCount: 1,
      names: ['validator-1'],
      initialEarnedDisplay: 5000,
      genesisTimestamp: TS,
      protocolParams: { ...SMALL_NETWORK_PARAMS },
    });
    const withKey = (publicKey: string): boolean => {
      const raw = JSON.parse(JSON.stringify(set.spec)) as { accounts: Array<{ publicKey: string }> };
      raw.accounts[0].publicKey = publicKey;
      try {
        validateGenesisSpec(raw);
        return true;
      } catch {
        return false;
      }
    };
    refusesCopies(set.spec.accounts[0].publicKey, withKey);
  });
});

describe('Ed25519 signatures and keys have exactly one accepted spelling', () => {
  const node = generateNodeIdentity();
  const nodeId = 'validator-1';

  it('votes (and so commit certificates and double-sign evidence, which are made of votes)', () => {
    const vote = signVote({
      kind: 'precommit',
      height: 1,
      round: 0,
      blockHash: 'ab'.repeat(32),
      validatorAccountId: nodeId,
      validatorPublicKey: node.publicKey,
      validatorSecretKey: node.secretKey,
      now: TS,
    });
    refusesCopies(vote.signature, (s) => verifyVote({ ...vote, signature: s }, { nowSec: TS }));
    refusesCopies(node.publicKey, (pk) => verifyVote({ ...vote, validatorPublicKey: pk }, { nowSec: TS }));
  });

  it('block proposals', () => {
    const p = signProposal({
      height: 1,
      round: 0,
      blockHash: 'ab'.repeat(32),
      proposerAccountId: nodeId,
      proposerPublicKey: node.publicKey,
      proposerSecretKey: node.secretKey,
      now: TS,
    });
    refusesCopies(p.signature, (s) => verifyProposal({ ...p, signature: s }, { nowSec: TS }));
  });

  it('gossip messages, handshakes and node-signed payloads', () => {
    const msg = JSON.parse(createMessage('ping' as NetworkMessage['type'], { a: 1 }, nodeId, node)) as NetworkMessage;
    refusesCopies(msg.signature, (s) => verifyMessage({ ...msg, signature: s }));
    refusesCopies(msg.publicKey, (pk) => verifyMessage({ ...msg, publicKey: pk }));

    const hs = buildHandshake(node, { nodeId, version: '1', blockHeight: 0, networkId: 'ae-test', genesisHash: 'ab'.repeat(32), nonce: 'n1' });
    refusesCopies(hs.signature, (s) => verifyHandshake({ ...hs, signature: s }));

    const sig = signNodeMessage(node.secretKey, 'payload');
    refusesCopies(sig, (s) => verifyNodeMessage(node.publicKey, 'payload', s));
    refusesCopies(node.publicKey, (pk) => verifyNodeMessage(pk, 'payload', sig));
  });

  it('VRF proofs (proposer selection)', () => {
    const vrf = new Ed25519VrfProvider();
    const keys = Ed25519VrfProvider.generateKeyPair();
    const { proof } = vrf.generateProof('seed', keys.secretKey);
    refusesCopies(proof, (p) => vrf.verifyProof('seed', keys.publicKey, p));
    refusesCopies(keys.publicKey, (pk) => vrf.verifyProof('seed', pk, proof));
  });
});
