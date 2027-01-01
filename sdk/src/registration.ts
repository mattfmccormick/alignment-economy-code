// New-account registration, byte for byte what ae-node checks
// (ae-node/src/core/account-registration.ts).
//
// A node no longer creates an account the moment it is asked. The account
// rides a block, and to get there the registration carries two proofs:
//
//   Signature by the account's own ML-DSA-65 key over five lines joined with
//   "\n" (no trailing newline):
//     ae-account-register-v2
//     <networkId>        from GET /api/v1/status
//     <genesisHash>      from GET /api/v1/status (the chain's block 0 hash)
//     <accountId>        first 20 bytes of sha256(publicKey), hex
//     <type>             individual | company | government | ai_bot
//
//   Proof of work over that signature: sha256 of
//     "ae-account-pow-v2\n<networkId>\n<publicKey>\n<sigHash>\n<nonce>"
//   (publicKey lowercase hex, sigHash the sha256 of the signature's raw bytes
//   as lowercase hex, nonce a base-10 integer) must start with `powBits` zero
//   bits. Sign first, then search. GET /status reports the number as
//   accountRegistration.powBits: the protocol base (default 20, about a million
//   tries), plus a bit more in an hour when many accounts join.
//
// POST /accounts then answers { accountId, pending: true }; the account exists
// once a block carries it (AlignmentEconomyClient.waitForAccount). If a busy
// hour raises the difficulty before it lands, the node drops it from its queue;
// send a fresh registration made with the new number.

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, deriveAccountId, hexToBytes } from './crypto.js';
import type { AccountType } from './types.js';
import type { ChainDomain } from './signing.js';
import { inviteIdOfCode, signInviteUse } from './invites.js';

export const ACCOUNT_REGISTRATION_SIGNATURE_PREFIX = 'ae-account-register-v2';
export const ACCOUNT_REGISTRATION_POW_PREFIX = 'ae-account-pow-v2';
/** The protocol default difficulty, used when a node does not report one. */
export const DEFAULT_REGISTRATION_POW_BITS = 20;

/** Exactly what POST /accounts takes for a new account (plus accountId, which the node re-derives). */
export interface AccountRegistration {
  accountId: string;
  publicKey: string;
  type: AccountType;
  nonce: number;
  signature: string;
  /** The invite of the person adding this account (src/invites.ts); null with no code. */
  inviteId: string | null;
  /** The registration signed with the invite code's key; null with no code. */
  inviteSignature: string | null;
}

export interface RegistrationProgress {
  /** Hashes tried so far. */
  tries: number;
  /** Rough share of the expected work done, 0 to 99. */
  percent: number;
}

export function accountRegistrationSigningString(input: {
  networkId: string;
  genesisHash: string;
  accountId: string;
  type: AccountType;
}): string {
  return [ACCOUNT_REGISTRATION_SIGNATURE_PREFIX, input.networkId, input.genesisHash, input.accountId, input.type].join(
    '\n',
  );
}

/** sha256 (lowercase hex) of a hex signature's raw bytes: how the proof of work names the signature. */
export function registrationSignatureHash(signatureHex: string): string {
  return bytesToHex(sha256(hexToBytes(signatureHex)));
}

/** Leading zero bits of a digest, most significant bit of the first byte first. */
export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

function powPrefix(networkId: string, publicKey: string, signatureHex: string): string {
  return `${ACCOUNT_REGISTRATION_POW_PREFIX}\n${networkId}\n${publicKey.toLowerCase()}\n${registrationSignatureHash(signatureHex)}\n`;
}

/** The zero bits `nonce` earns for this key and signature on this network. */
export function registrationPowZeroBits(networkId: string, publicKey: string, signatureHex: string, nonce: number): number {
  return leadingZeroBits(sha256(new TextEncoder().encode(powPrefix(networkId, publicKey, signatureHex) + String(nonce))));
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * The first nonce (counting up from 0) whose hash has `bits` leading zero
 * bits. Runs in slices of about `sliceMs` and yields between them, so a UI
 * stays responsive and a server keeps serving.
 */
export async function findRegistrationNonce(
  networkId: string,
  publicKey: string,
  signatureHex: string,
  bits: number,
  opts: { onProgress?: (p: RegistrationProgress) => void; signal?: AbortSignal; sliceMs?: number } = {},
): Promise<number> {
  const encoder = new TextEncoder();
  // Hash the fixed prefix once; each try only adds the nonce digits.
  const base = sha256.create().update(encoder.encode(powPrefix(networkId, publicKey, signatureHex)));
  const work = sha256.create();
  const digest = new Uint8Array(32);
  const expected = 2 ** bits;
  const sliceMs = opts.sliceMs ?? 30;
  let nonce = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new Error('Account registration was cancelled');
    const sliceEnd = Date.now() + sliceMs;
    do {
      for (let i = 0; i < 2048; i++, nonce++) {
        base._cloneInto(work);
        work.update(encoder.encode(String(nonce)));
        work.digestInto(digest);
        if (leadingZeroBits(digest) >= bits) return nonce;
      }
    } while (Date.now() < sliceEnd);
    opts.onProgress?.({ tries: nonce, percent: Math.min(99, Math.floor(100 * (1 - Math.exp(-nonce / expected)))) });
    await yieldToEventLoop();
  }
}

/** Sign a registration with the account's own key, then do the proof of work over that signature. */
export async function signAccountRegistration(args: {
  /** The chain to join: networkId and genesisHash from GET /status. */
  domain: ChainDomain;
  publicKey: string;
  privateKey: string;
  type?: AccountType;
  powBits: number;
  /** The invite code of the person adding this account. A network on the add chain refuses an account without one. */
  inviteCode?: string | null;
  onProgress?: (p: RegistrationProgress) => void;
  signal?: AbortSignal;
}): Promise<AccountRegistration> {
  const publicKey = args.publicKey.toLowerCase();
  const type = args.type ?? 'individual';
  const accountId = deriveAccountId(publicKey);
  const message = new TextEncoder().encode(
    accountRegistrationSigningString({
      networkId: args.domain.networkId,
      genesisHash: args.domain.genesisHash,
      accountId,
      type,
    }),
  );
  const signature = bytesToHex(ml_dsa65.sign(message, hexToBytes(args.privateKey)));
  const nonce = await findRegistrationNonce(args.domain.networkId, publicKey, signature, args.powBits, {
    onProgress: args.onProgress,
    signal: args.signal,
  });
  const code = args.inviteCode?.trim() || null;
  const inviteId = code ? inviteIdOfCode(code) : null;
  const inviteSignature = code ? signInviteUse(code, args.domain, accountId, type) : null;
  return { accountId, publicKey, type, nonce, signature, inviteId, inviteSignature };
}
